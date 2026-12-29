import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { Migration } from "$lib/migrate/types";
import { authStore } from "$lib/server/core/auth/schema";
import { closeStore, getDb, initStore } from "$lib/server/core/db";
import { insertGhesImportJob } from "../database/import-jobs";
import { insertMigration, MIGRATION_COLS, rowToMigration } from "../database/migrations";
import { migrateStore } from "../database/schema";
import { getRegisteredMigrationExecutor } from "../executors/registry";
import { recoverOrphans, restart } from "../manager";
import {
  configureMigrationSourceRuntime,
  type MigrationSourceRuntime,
} from "../ports/source-runtime";
import { DESTINATION_FIELDS } from "../saved-destination";
import { createMigrationSchema } from "../schemas";
import { activeMigrationRuns } from "./active";
import { guardDispatch } from "./dispatch-guard";
import { drainMigrationQueue } from "./queue";

// Offline: every provider boundary below is instrumented and must stay unused.

const ENV = {
  GHEC_TARGET_ORGS: "landing",
  BITBUCKET_SOURCE_URL: "https://bitbucket.example.invalid",
  BITBUCKET_SOURCE_USERNAME: "synthetic-user",
  BITBUCKET_SOURCE_TOKEN: "synthetic-source-auth",
  GHEC_TARGET_TOKEN: "synthetic-target-auth",
  ARCHIVE_DIR: "/archives",
  GHES_TARGET_URL: "https://ghes.example.invalid",
};
const saved = new Map<string, string | undefined>();

beforeEach(() => {
  for (const [key, value] of Object.entries(ENV)) {
    saved.set(key, process.env[key]);
    process.env[key] = value;
  }
  initStore(":memory:", [migrateStore, authStore]);
});
afterEach(() => {
  closeStore();
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  saved.clear();
});

/** A Bitbucket Server to GHEC run exactly as a real start saves it. */
function run(id: string, state: Migration["state"]): Migration {
  return {
    id,
    batchId: null,
    githubMigrationId: null,
    sourceProvider: "bitbucket-server",
    sourceApiUrl: "https://bitbucket.example.invalid/rest/api/1.0",
    targetProfileId: "ghec",
    targetPlatform: "ghec",
    targetApiUrl: "https://api.github.com",
    sourceOrg: "PROJ",
    sourceRepo: "widget",
    targetOrg: "landing",
    targetRepo: "widget",
    state,
    failureReason: null,
    migrationLogUrl: null,
    warningsCount: 0,
    sourceCounts: null,
    targetCounts: null,
    sourceSizeKb: null,
    startedAt: "2026-11-01T00:00:00.000Z",
    completedAt: null,
    elapsedSeconds: null,
    authMode: "env-pat",
    requestOptions: JSON.stringify({
      sourceRepo: "PROJ/widget",
      targetProfileId: "ghec",
      targetOrg: "landing",
      targetRepo: "widget",
      targetRepoVisibility: "private",
    }),
  };
}

type Field = (typeof DESTINATION_FIELDS)[number];
type Mutation = { field: Field; kind: string; apply(record: Migration): Migration; cause: string };

const cause = (subject: string, problem: string) =>
  `Saved destination is inconsistent: ${subject} ${problem}`;

/** A different, well-formed value for each stored field. */
const OTHER_VALUE: Record<Field["key"], string> = {
  targetProfileId: "ghes",
  targetPlatform: "ghes",
  // The baseline contradiction: valid GHEC options with a saved appliance API URL.
  targetApiUrl: "https://ghes.example.invalid/api/v3",
  targetOrg: "elsewhere",
  targetRepo: "other-name",
};

/** Option values admission's schema rejects before any profile lookup. */
const INVALID_OPTION: Record<string, unknown> = {
  targetProfileId: "Not A Profile",
  targetOrg: "",
  targetRepo: 42,
};

function withOptions(record: Migration, change: (options: Record<string, unknown>) => void) {
  const options = JSON.parse(record.requestOptions ?? "{}") as Record<string, unknown>;
  change(options);
  return { ...record, requestOptions: JSON.stringify(options) };
}

// Derived from the field list, so a field added there gets every applicable case.
const mutations: Mutation[] = DESTINATION_FIELDS.flatMap((field): Mutation[] => {
  const differs = cause(`${field.column} column`, "differs from the admitted destination");
  const column: Mutation = {
    field,
    kind: "contradictory column",
    apply: (record) => ({ ...record, [field.key]: OTHER_VALUE[field.key] }),
    cause: differs,
  };
  const option = field.option;
  if (option === null) return [column];
  return [
    column,
    {
      field,
      kind: "missing option",
      apply: (record) =>
        withOptions(record, (options) => {
          delete options[option];
        }),
      cause: cause(`${option} option`, "is missing"),
    },
    {
      field,
      kind: "invalid option",
      apply: (record) =>
        withOptions(record, (options) => {
          options[option] = INVALID_OPTION[option];
        }),
      cause: cause(`${option} option`, "is invalid"),
    },
    {
      field,
      kind: "contradictory option",
      apply: (record) =>
        withOptions(record, (options) => {
          options[option] = OTHER_VALUE[field.key];
        }),
      // The options name the configured GHES profile, which the GHEC columns contradict.
      cause:
        option === "targetProfileId"
          ? cause("target_profile_id column", "differs from the admitted destination")
          : differs,
    },
  ];
});

const row = (id: string) =>
  getDb().query("SELECT * FROM migrations WHERE id = ?").get(id) as Record<string, unknown>;
const checkpoints = () => getDb().query("SELECT * FROM ghes_import_jobs ORDER BY id").all();

/** Records any source client, executor or network use; all must stay at zero. */
function instrument() {
  const calls: string[] = [];
  // Every source client and source URL lookup goes through this port; any use is recorded.
  const recording = new Proxy({} as MigrationSourceRuntime, {
    get(_target, name) {
      return () => {
        calls.push(`source runtime ${String(name)}`);
        throw new Error("source runtime must not be reached");
      };
    },
  });
  const real = configureMigrationSourceRuntime(recording);
  const network = spyOn(globalThis, "fetch").mockRejectedValue(
    new Error("Provider network is disabled"),
  );
  const routes = [
    ["github", "ghec"],
    ["gitlab", "ghec"],
    ["gitlab", "ghes"],
    ["bitbucket-server", "ghec"],
    ["bitbucket-server", "ghes"],
  ] as const;
  const executors = routes.flatMap(([sourceProvider, targetPlatform]) => {
    const executor = getRegisteredMigrationExecutor({ sourceProvider, targetPlatform });
    const deny = (operation: string) => async () => {
      calls.push(`${sourceProvider} ${targetPlatform} ${operation}`);
      throw new Error("executor must not be reached");
    };
    return [
      spyOn(executor, "run").mockImplementation(deny("run")),
      spyOn(executor, "resume").mockImplementation(deny("resume")),
    ];
  });
  return {
    get calls() {
      return [...calls, ...network.mock.calls.map(() => "network")];
    },
    [Symbol.dispose]() {
      for (const spy of executors) spy.mockRestore();
      network.mockRestore();
      if (real) configureMigrationSourceRuntime(real);
    },
  };
}

function seedCheckpoint(id: string) {
  insertGhesImportJob({
    id: `${id}-checkpoint`,
    migrationId: id,
    phase: "exporting",
    exporterJobId: "saved-export",
    archivePath: null,
    archiveSha256: null,
    ghesImportId: "saved-guid",
    sourceWasArchived: true,
    failureReason: null,
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-01T00:00:00.000Z",
  });
}

/** Only the outcome changed: every other column, saved option and ID is as it was. */
function expectOnlyOutcome(before: Record<string, unknown>, id: string, failureReason: string) {
  const { state: _s, failure_reason: _f, completed_at: _c, ...kept } = before;
  const after = row(id);
  expect(after).toEqual({
    ...kept,
    state: "reconciliation_required",
    failure_reason: failureReason,
    completed_at: expect.any(String),
  });
}

describe("destination field completeness", () => {
  const without = (values: Iterable<string>, excluded: readonly string[]) =>
    [...values].filter((value) => !excluded.includes(value)).sort();

  test("the validator covers every stored and admitted destination field", () => {
    // Fields sharing the prefix that are not the destination are named here, so a
    // newly added one fails until it is classified or added to the validator.
    const columns = getDb()
      .query<{ name: string }, []>("PRAGMA table_info(migrations)")
      .all()
      .map(({ name }) => name)
      .filter((name) => name.startsWith("target_"));
    expect(
      without(columns, [
        "target_counts",
        "target_counts_attempts",
        "target_counts_due_at",
        "target_counts_observed_at",
      ]),
    ).toEqual(DESTINATION_FIELDS.map(({ column }) => column).sort());
    const options = Object.keys(createMigrationSchema.shape).filter((key) =>
      key.startsWith("target"),
    );
    expect(without(options, ["targetToken", "targetApp", "targetRepoVisibility"])).toEqual(
      DESTINATION_FIELDS.flatMap(({ option }) => (option ? [option] : [])).sort(),
    );
    insertMigration(run("shape", "failed"));
    const stored = getDb()
      .query(`SELECT ${MIGRATION_COLS} FROM migrations WHERE id = 'shape'`)
      .get() as Record<string, unknown>;
    const keys = Object.keys(rowToMigration(stored)).filter((key) => key.startsWith("target"));
    expect(without(keys, ["targetCounts", "targetCountsObservedAt"])).toEqual(
      DESTINATION_FIELDS.map(({ key }) => key).sort(),
    );
  });

  test("every field has a contradictory-column case and each option field every option case", () => {
    for (const field of DESTINATION_FIELDS) {
      expect(mutations.filter((m) => m.field === field).map((m) => m.kind)).toEqual(
        field.option
          ? ["contradictory column", "missing option", "invalid option", "contradictory option"]
          : ["contradictory column"],
      );
    }
  });
});

const cases = mutations.map((m) => [`${m.field.key} ${m.kind}`, m] as const);

describe.each(["queued", "running"] as const)("startup recovery of a %s run", (state) => {
  test.each(cases)("fails %s before any client or provider access", (_name, mutation) => {
    const record = mutation.apply({
      ...run(`${state}-run`, state),
      githubMigrationId: "remote-id",
    });
    insertMigration(record);
    seedCheckpoint(record.id);
    const before = row(record.id);
    const savedCheckpoints = checkpoints();
    using providers = instrument();

    recoverOrphans();

    expectOnlyOutcome(before, record.id, mutation.cause);
    expect(checkpoints()).toEqual(savedCheckpoints);
    expect(activeMigrationRuns.isActive(record.id)).toBe(false);
    expect(activeMigrationRuns.takeQueued(record.id)).toBeUndefined();
    // A failed run keeps its saved IDs: restart refuses it instead of resetting them.
    const settled = row(record.id);
    expect(() => restart(record.id, { targetRepoVisibility: "private" })).toThrow();
    expect(row(record.id)).toEqual(settled);
    expect(checkpoints()).toEqual(savedCheckpoints);
    expect(providers.calls).toEqual([]);
  });
});

describe("queue dispatch", () => {
  test.each(cases)("fails a queued run with %s before launching it", (_name, mutation) => {
    const record = mutation.apply(run("drained", "queued"));
    insertMigration(record);
    seedCheckpoint(record.id);
    const before = row(record.id);
    const savedCheckpoints = checkpoints();
    activeMigrationRuns.enqueue(record.id, { sourceRepo: "PROJ/widget", targetOrg: "landing" });
    using providers = instrument();
    const launched: string[] = [];

    drainMigrationQueue((id) => {
      launched.push(id);
      return true;
    });

    expect(launched).toEqual([]);
    // The drain claims the run as pending before checking; the result is still failed.
    expectOnlyOutcome(before, record.id, mutation.cause);
    expect(checkpoints()).toEqual(savedCheckpoints);
    expect(providers.calls).toEqual([]);
  });

  test("a consistent queued run is still dispatched", () => {
    insertMigration(run("consistent", "queued"));
    activeMigrationRuns.enqueue("consistent", { sourceRepo: "PROJ/widget", targetOrg: "landing" });
    const launched: string[] = [];
    drainMigrationQueue((id) => {
      launched.push(id);
      return true;
    });
    expect(launched).toEqual(["consistent"]);
  });
});

test("the dispatch guard continues with the resolved destination or refuses", () => {
  const record = run("resolved", "queued");
  for (const entry of ["queue", "recovery", "restart"] as const) {
    expect(guardDispatch(record, entry)).toMatchObject({ migration: record, refusal: null });
    expect(guardDispatch({ ...record, targetApiUrl: OTHER_VALUE.targetApiUrl }, entry)).toEqual({
      migration: null,
      executor: null,
      state: "failed",
      refusal: cause("target_api_url column", "differs from the admitted destination"),
    });
  }
});
