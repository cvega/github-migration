// An unapproved user or team that GHES reports at import time is a missing
// decision, not an uncertain remote write: the run fails naming each one, no
// import is submitted, and the GUID and mapping checkpoint stay so a restart
// re-reads conflicts. Every GHES edition sends approved mappings upfront. Every remote
// collaborator is an in-process fake; nothing reaches a provider.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describeLogEvent } from "$lib/migrate/event-summary";
import { exportedTeamSlug } from "$lib/migrate/ghes-decisions";
import type { Migration, MigrationEvent } from "$lib/migrate/types";
import { authStore } from "$lib/server/core/auth/schema";
import { createUser } from "$lib/server/core/auth/users";
import { closeStore, getDb, initStore } from "$lib/server/core/db";
import * as github from "$lib/server/core/github";
import { BITBUCKET_CLOUD_API_URL } from "$lib/source/editions";
import { mappingKey, mappingSource } from "$lib/source/mapping-key";
import { openTestStore, seedBitbucketGrantProfile } from "../../../../test-store.fixture";
import { getEvents, insertEvent } from "../database/events";
import { releaseReviewedAttempt } from "../database/ghes-slot";
import {
  groupedArchiveFailures,
  savedReviewStatus,
  saveGroupedImportPlan,
} from "../database/grouped-imports";
import { listIdentityMappings, saveIdentityMappings } from "../database/identity-mappings";
import { saveApprovedMapping } from "../database/identity-mappings.fixture";
import { getGhesImportJobByMigrationId, insertGhesImportJob } from "../database/import-jobs";
import {
  getMigration,
  hasUnreconciledGhesImport,
  insertMigration,
  isGhesSlotHeld,
  requiresManualImportReview,
  updateMigrationState,
} from "../database/migrations";
import { emptyGitLabRoles, insertSavedMigration } from "../database/saved-destination.fixture";
import { migrateStore } from "../database/schema";
import {
  approveVerification,
  claimVerificationSend,
  readVerification,
} from "../database/verification-hold";
import { getExecutorForMigration } from "../executors/registry";
import type { ExporterWorker } from "../exporters/worker";
import { parseIdentityCsv } from "../identity-input";
import { cancel, confirmRestart, continueArchiveReview, restart as restartGroup } from "../manager";
import { activeMigrationRuns } from "../runs/active";
import { emitGroupedStep } from "../runs/events";
import { createMigrationRunFinisher } from "../runs/finish";
import { launchGroupedImport, settleGroup } from "../runs/grouped-dispatch";
import {
  claimNextGroupedImport,
  prepareRetryPolicy,
  requeueGroupedMapping,
  setGroupedMemberPolicy,
} from "../runs/queue";
import { recoverInterruptedMigrations } from "../runs/startup-recovery";
import { importedRepository, ownedArchive } from "./archive.fixture";
import { bitbucketArchiveRecords } from "./archive-records";
import { checkGroupedExportBeforeUpload } from "./grouped-check";
import {
  type ExporterGhesSourceAdapter,
  type GhesImportClient,
  resumeExporterGhesMigration,
  runExporterGhesMigration,
  runGroupedGhesImport,
} from "./import";
import { GhesMigratorBusyError, GhesSshClient, RejectedGhesMapRows } from "./ssh";
import {
  type ByteOutput,
  byteConnection,
  bytesOf,
  INVALID_UTF8,
  MULTIBYTE_SPLITS,
  splitAt,
  utf8,
} from "./ssh-bytes.fixture";

function restart(...args: Parameters<typeof restartGroup>) {
  const held = getMigration("second")!;
  insertSavedMigration({ ...held, id: "appliance-holder", batchId: null, state: "running" });
  try {
    return restartGroup(...args);
  } finally {
    getDb().run("DELETE FROM migrations WHERE id='appliance-holder'");
  }
}

const GUID = "migration-guid-123";
const HEADER = "model_name,source_url,target_url,recommended_action\n";
const EMPTY = { stdout: "", stderr: "" };

interface Edition {
  name: string;
  provider: "gitlab" | "bitbucket-server";
  apiUrl: string;
  organization: string;
  repository: string;
  user: string;
  team: string;
}

const EDITIONS: Edition[] = [
  {
    name: "GitLab self-managed",
    provider: "gitlab",
    apiUrl: "https://gitlab.example/api/v4",
    organization: "https://gitlab.example/group",
    repository: "https://gitlab.example/group/project",
    user: "https://gitlab.example/users/jsmith",
    team: "https://gitlab.example/groups/project_admin_access",
  },
  {
    name: "GitLab.com",
    provider: "gitlab",
    apiUrl: "https://gitlab.com/api/v4",
    organization: "https://gitlab.com/group",
    repository: "https://gitlab.com/group/project",
    user: "https://gitlab.com/users/jsmith",
    team: "https://gitlab.com/groups/project_admin_access",
  },
  {
    name: "Bitbucket Data Center",
    provider: "bitbucket-server",
    apiUrl: "https://bitbucket.example/rest/api/1.0",
    organization: "https://bitbucket.example/projects/PROF01",
    repository: "https://bitbucket.example/projects/PROF01/repos/project",
    user: "https://bitbucket.example/users/jsmith",
    team: "https://bitbucket.example/admin/groups/view?name=project_admin_access#PROF01",
  },
  {
    name: "Bitbucket Cloud",
    provider: "bitbucket-server",
    apiUrl: BITBUCKET_CLOUD_API_URL,
    organization: "https://bitbucket.org/workspace",
    repository: "https://bitbucket.org/workspace/project",
    user: "https://bitbucket.org/jsmith",
    team: "https://bitbucket.org/workspace/groups/project_admin_access",
  },
];

const archives = new Map(
  await Promise.all(
    EDITIONS.map(
      async (edition) =>
        [edition.repository, await ownedArchive(edition.organization, edition.repository)] as const,
    ),
  ),
);

type Kind = "user" | "team";
const TARGET = {
  user: "https://ghes.example/jsmith",
  team: "https://ghes.example/orgs/target/teams/project_admin_access",
};
const NAME = { user: "jsmith", team: "project_admin_access" };
const SCOPE = { user: "on ghes.example", team: "in target" };

let scratch: string;

beforeEach(() => {
  openTestStore();
  scratch = mkdtempSync(join(tmpdir(), "ghes-identity-decisions-"));
});
afterEach(() => {
  closeStore();
  rmSync(scratch, { recursive: true, force: true });
});

function migration(edition: Edition, id: string): Migration {
  return {
    id,
    batchId: null,
    githubMigrationId: null,
    sourceProvider: edition.provider,
    sourceApiUrl: edition.apiUrl,
    targetProfileId: "ghes",
    targetPlatform: "ghes",
    targetApiUrl: "https://ghes.example/api/v3",
    sourceOrg: "group",
    sourceRepo: "project",
    targetOrg: "target",
    targetRepo: "project",
    state: "running",
    failureReason: null,
    migrationLogUrl: null,
    warningsCount: 0,
    sourceCounts: null,
    targetCounts: null,
    sourceSizeKb: null,
    startedAt: new Date().toISOString(),
    completedAt: null,
    elapsedSeconds: null,
    authMode: "env-pat",
    requestOptions: "{}",
  };
}

interface Harness {
  record: Migration;
  calls: string[];
  ssh: GhesImportClient;
  source: ExporterGhesSourceAdapter;
  /** Conflict CSVs GHES reports, one per lookup; later lookups report none. */
  conflicts: string[];
  run(): Promise<Migration>;
}

function harness(edition: Edition, id: string, archived: Kind[] = []): Harness {
  const record = migration(edition, id);
  insertMigration(record, true, emptyGitLabRoles(record));
  const calls: string[] = [];
  const archivePath = join(scratch, `${id}.tar.gz`);
  writeFileSync(archivePath, archives.get(edition.repository)!);
  const phase = () => getGhesImportJobByMigrationId(record.id)?.phase ?? "none";
  const log = (name: string) => calls.push(`${name}@${phase()}`);
  const conflicts: string[] = [];
  const worker: ExporterWorker = {
    submit: async () => ({ jobId: "export" }),
    inspect: async (jobId) => ({
      jobId,
      state: "succeeded",
      archive: { path: archivePath, sha256: "a".repeat(64) },
    }),
    cancel: async () => {},
    cleanup: async () => {},
  };
  const records =
    `model_name,source_url,target_url,state\norganization,${edition.organization},,exported\nrepository,${edition.repository},,exported\n` +
    archived.map((kind) => `${kind},${edition[kind]},,exported\n`).join("");
  const ssh: GhesImportClient = {
    connect: async () => {},
    disconnect: () => {},
    remoteArchivePath: () => "/remote/archive.tar.gz",
    availableUploadBytes: async () => 1e9,
    uploadArchive: async () => {
      log("ssh.upload");
      return "/remote/archive.tar.gz";
    },
    prepare: async () => {
      log("ssh.prepare");
      return GUID;
    },
    conflicts: async () => {
      log("ssh.conflicts");
      return { stdout: conflicts.shift() ?? HEADER, stderr: "" };
    },
    mappingRecords: async (_guid, includeIdentities) => {
      expect(includeIdentities).toBe(true);
      log("ssh.mappingRecords");
      return { stdout: records, stderr: "" };
    },
    map: async () => {
      log("ssh.map");
      return EMPTY;
    },
    import: async () => {
      log("ssh.import");
      return EMPTY;
    },
    repositoryAudit: async () => importedRepository,
    auditFailures: async () => EMPTY,
    unlock: async () => EMPTY,
    removeArchive: async () => EMPTY,
  };
  const created: string[] = [];
  const source: ExporterGhesSourceAdapter = {
    conflictBasedCloudTeams: edition.apiUrl === BITBUCKET_CLOUD_API_URL,
    provider: edition.provider,
    displayName: edition.name,
    getConfig: () =>
      ({
        profile: { apiUrl: "https://ghes.example/api/v3", webUrl: "https://ghes.example" },
      }) as never,
    assertSource: () => {},
    createWorker: () => worker,
    createSshClient: () => {
      let imported = false;
      const prepared = new Set<string>();
      return {
        ...ssh,
        async import(path, guid) {
          const result = await ssh.import(path, guid);
          imported = true;
          return result;
        },
        async map(guid, csv) {
          for (const row of csv.split("\n")) {
            if (row && !row.startsWith("model_name,")) prepared.add(row);
            if (row.startsWith("team,"))
              created.push(row.replace(/,import$/, ",imported").replace(/,merge$/, ",merged"));
            if (row.startsWith("user,") && row.endsWith(",rename"))
              created.push(row.replace(/,rename$/, ",renamed"));
          }
          return ssh.map(guid, csv);
        },
        async mappingRecords(guid, all) {
          if (created.length && imported)
            return {
              stdout: "model_name,source_url,target_url,state\n" + [...new Set(created)].join("\n"),
              stderr: "",
            };
          if (prepared.size && !imported)
            return {
              stdout: "model_name,source_url,target_url,state\n" + [...prepared].join("\n"),
              stderr: "",
            };
          return ssh.mappingRecords(guid, all);
        },
      };
    },
    verifyTargetUser: async (_config, login) => {
      log(`source.verify ${login}`);
    },
    readImportedRepository: async (_config, owner, name) => ({ owner, name, type: "Organization" }),
    fetchTargetCounts: async () => ({
      commits: 0,
      branches: 0,
      tags: 0,
      issues: 0,
      pullRequests: 0,
      releases: 0,
    }),
    sourceWasLocked: async () => true,
    wait: async () => {},
  };
  return {
    record,
    calls,
    ssh,
    source,
    conflicts,
    run: () =>
      runExporterGhesMigration(
        { id: record.id, sourceProvider: record.sourceProvider, emit: insertEvent },
        source,
      ),
  };
}

function conflictRow(edition: Edition, kind: Kind): string {
  return `${kind},${kind === "user" ? edition.user : edition.team},${TARGET[kind]},${kind === "user" ? "map" : "merge"}\n`;
}

function sourceKind(edition: Edition, kind: Kind): string {
  return `ghe-migrator:${edition.provider}${kind === "team" ? ":team" : ""}`;
}

function approve(
  h: Harness,
  edition: Edition,
  kind: Kind,
  targetLogin: string,
  decision: "map" | "create" = "map",
): void {
  saveApprovedMapping({
    targetApiUrl: h.record.targetApiUrl,
    targetOrg: h.record.targetOrg,
    sourceKind: sourceKind(edition, kind),
    sourceIdentity: mappingKey(
      edition.apiUrl,
      edition.apiUrl === BITBUCKET_CLOUD_API_URL && kind === "team"
        ? `workspace/groups/${NAME[kind]}`
        : NAME[kind],
    ),
    targetLogin,
    decision,
  });
}

function decisionSteps(id: string) {
  return getEvents(id).flatMap((event: MigrationEvent) =>
    event.eventType === "step" && event.payload.identityDecisions
      ? [event.payload.identityDecisions]
      : [],
  );
}

const CASES = EDITIONS.flatMap((edition) =>
  (["user", "team"] as const).map((kind) => ({ edition, kind })),
);

describe("GHES identity decisions missing at import", () => {
  test.each(EDITIONS.slice(0, 3))(
    "$name: decisions for archive-only people and teams gate import",
    async (edition) => {
      const h = harness(edition, "archive-only", ["user", "team"]);
      const registration = activeMigrationRuns.claim(h.record.id)!;
      const stopped = await h.run();
      createMigrationRunFinisher(() => {}).settleResult(h.record.id, registration.token, stopped);
      expect(getMigration(h.record.id)).toMatchObject({
        state: "reconciliation_required",
        failureReason: expect.stringContaining("project_admin_access has no approved mapping"),
      });
      expect(stopped.failureReason).toContain("jsmith has no approved mapping");
      expect(getGhesImportJobByMigrationId(h.record.id)).toMatchObject({
        ghesImportId: GUID,
        phase: "preparing",
      });
      expect(isGhesSlotHeld()).toBe(false);
      approve(h, edition, "user", "approved-user");
      expect(h.calls.filter((call) => /ssh\.(map|import)@/.test(call))).toEqual([]);
      approve(h, edition, "team", "approved-team");
      confirmRestart(h.record.id, `${h.record.targetOrg}/${h.record.targetRepo}`);
      h.calls.length = 0;
      let sent = "";
      h.ssh.map = async (_guid, csv) => {
        sent = csv;
        return EMPTY;
      };
      expect((await h.run()).state).toBe("succeeded");
      expect(h.calls.filter((call) => /ssh\.(upload|prepare)@/.test(call))).toEqual([]);
      expect(sent).toContain(`user,${edition.user},https://ghes.example/approved-user,map`);
      expect(sent).toContain(
        `team,${edition.team},https://ghes.example/orgs/target/teams/approved-team,merge`,
      );
    },
  );

  test("an undecided archive-only Bitbucket Cloud user stops the first map and import", async () => {
    const edition = EDITIONS.find((edition) => edition.apiUrl === BITBUCKET_CLOUD_API_URL)!;
    const h = harness(edition, "cloud-archive-user", ["user", "team"]);
    const result = await h.run();
    expect(h.calls.filter((call) => /ssh\.(map|import)@/.test(call))).toEqual([]);
    expect(result.failureReason).toContain("jsmith has no approved mapping");
    expect(decisionSteps(h.record.id)).toEqual([
      { count: 1, names: [{ kind: "user", name: "jsmith" }] },
    ]);
    expect(getGhesImportJobByMigrationId(h.record.id)).toMatchObject({
      ghesImportId: GUID,
      phase: "preparing",
    });
  });

  test("a GitLab archive identity also reported as a conflict still needs review", async () => {
    const edition = EDITIONS[0]!;
    const h = harness(edition, "archive-conflict", ["user"]);
    h.conflicts.push(HEADER + conflictRow(edition, "user"));
    expect((await h.run()).state).toBe("reconciliation_required");
    expect(decisionSteps(h.record.id)).toEqual([
      { count: 1, names: [{ kind: "user", name: NAME.user }] },
    ]);
    expect(h.calls.filter((call) => /ssh\.(map|import)@/.test(call))).toEqual([]);
  });

  test.each(CASES)(
    "$edition.name: an unapproved $kind after the first mapping pass fails with its name and no import",
    async ({ edition, kind }) => {
      const h = harness(edition, `decide-${kind}`);
      h.conflicts.push(HEADER + conflictRow(edition, kind));

      const result = await h.run();

      expect(result.state).toBe("failed");
      expect(result.failureReason).toBe(
        `1 decision needed before GHES import ${GUID}: ${NAME[kind]} already exists ${SCOPE[kind]}. Nothing was imported. The prepared archive is kept on GHES.`,
      );
      expect(h.calls.filter((call) => call.startsWith("ssh.import"))).toEqual([]);
      expect(h.calls.filter((call) => call.startsWith("ssh.map@")).length).toBe(1);
      expect(getGhesImportJobByMigrationId(h.record.id)).toMatchObject({
        phase: "mapping",
        ghesImportId: GUID,
        failureReason: result.failureReason,
      });
      expect(decisionSteps(h.record.id)).toEqual([
        { count: 1, names: [{ kind, name: NAME[kind] }] },
      ]);
      expect(listIdentityMappings(h.record.targetApiUrl, h.record.targetOrg)).toContainEqual(
        expect.objectContaining({
          sourceKind: sourceKind(edition, kind),
          sourceIdentity: mappingKey(
            edition.apiUrl,
            edition.apiUrl === BITBUCKET_CLOUD_API_URL && kind === "team"
              ? `workspace/groups/${NAME[kind]}`
              : NAME[kind],
          ),
          targetLogin: null,
          status: "unmapped",
        }),
      );
      // A named decision is not an uncertain write: no review, no held appliance, restart allowed.
      const registration = activeMigrationRuns.claim(h.record.id);
      if (!registration) throw new Error("Migration run could not be claimed");
      createMigrationRunFinisher(() => {}).settleResult(h.record.id, registration.token, result);
      expect(getMigration(h.record.id)).toMatchObject({
        state: "failed",
        failureReason: result.failureReason,
      });
      expect(hasUnreconciledGhesImport(h.record.id)).toBe(false);
      expect(isGhesSlotHeld()).toBe(false);
      expect(requiresManualImportReview(h.record.id)).toBe(false);
    },
  );

  test.each(EDITIONS)("$name: names every unapproved user and team together", async (edition) => {
    const h = harness(edition, "decide-both");
    h.conflicts.push(`${HEADER}${conflictRow(edition, "user")}${conflictRow(edition, "team")}`);

    const result = await h.run();

    expect(result.state).toBe("failed");
    expect(result.failureReason).toBe(
      `2 decisions needed before GHES import ${GUID}: jsmith already exists on ghes.example; project_admin_access already exists in target. Nothing was imported. The prepared archive is kept on GHES.`,
    );
    expect(decisionSteps(h.record.id)).toEqual([
      {
        count: 2,
        names: [
          { kind: "user", name: "jsmith" },
          { kind: "team", name: "project_admin_access" },
        ],
      },
    ]);
    expect(h.calls.some((call) => call.startsWith("ssh.import"))).toBe(false);
  });

  test.each(EDITIONS)(
    "$name: restart after approval re-reads conflicts from mapping and imports once",
    async (edition) => {
      const h = harness(edition, "decide-restart");
      h.conflicts.push(`${HEADER}${conflictRow(edition, "user")}${conflictRow(edition, "team")}`);
      expect((await h.run()).state).toBe("failed");
      approve(h, edition, "user", "jsmith");
      approve(h, edition, "team", "project_admin_access");
      h.calls.length = 0;
      let mapped = false;
      h.ssh.map = async () => {
        h.calls.push(`ssh.map@${getGhesImportJobByMigrationId(h.record.id)?.phase}`);
        mapped = true;
        return EMPTY;
      };
      h.ssh.conflicts = async () => {
        h.calls.push(`ssh.conflicts@${getGhesImportJobByMigrationId(h.record.id)?.phase}`);
        return {
          stdout: mapped
            ? HEADER
            : `${HEADER}${conflictRow(edition, "user")}${conflictRow(edition, "team")}`,
          stderr: "",
        };
      };

      const result = await h.run();

      expect(result.state).toBe("succeeded");
      expect(h.calls.some((call) => call.startsWith("ssh.upload"))).toBe(false);
      expect(h.calls.some((call) => call.startsWith("ssh.prepare"))).toBe(false);
      expect(h.calls.filter((call) => call.startsWith("ssh.import"))).toEqual([
        "ssh.import@importing",
      ]);
    },
  );

  test("caps the recorded names and keeps the full count", async () => {
    const edition = EDITIONS[0]!;
    const h = harness(edition, "decide-many");
    const rows = Array.from(
      { length: 205 },
      (_, index) =>
        `user,https://gitlab.example/users/person-${index},https://ghes.example/person-${index},map\n`,
    );
    h.conflicts.push(`${HEADER}${rows.join("")}`);

    const result = await h.run();

    expect(result.state).toBe("failed");
    expect(result.failureReason).toStartWith(
      `205 decisions needed before GHES import ${GUID}: person-0 already exists on ghes.example;`,
    );
    expect(result.failureReason).toContain("and 200 more. Nothing was imported.");
    const [recorded] = decisionSteps(h.record.id);
    expect(recorded?.count).toBe(205);
    expect(recorded?.names).toHaveLength(200);
  });

  test("still requires review when GHES reports a conflict after a repeated mapping", async () => {
    const edition = EDITIONS[0]!;
    const h = harness(edition, "decide-repeat");
    approve(h, edition, "team", "project_admin_access");
    const team = `${HEADER}${conflictRow(edition, "team")}`;
    h.conflicts.push(team, team, team);

    const result = await h.run();

    expect(result.state).toBe("reconciliation_required");
    expect(result.failureReason).toContain("GHES conflicts remain");
    expect(decisionSteps(h.record.id)).toEqual([]);
  });
});

/** A GitLab source whose export lock is observed and released through recorded calls. */
function withGitLabLock(h: Harness, archivedBeforeExport: boolean): string[] {
  const source: string[] = [];
  h.source.sourceWasLocked = async () => {
    source.push("observe");
    return archivedBeforeExport;
  };
  h.source.unlockSource = async () => {
    source.push("unlock");
  };
  return source;
}

describe("GitLab export lock across a decision stop", () => {
  const gitlab = EDITIONS[0]!;

  test("keeps the lock this run took until the restarted import finishes, then releases it once", async () => {
    const h = harness(gitlab, "lock-owned", ["user"]);
    const source = withGitLabLock(h, false);

    const stopped = await h.run();

    // The prepared archive is the export; unlocking now would let the source change under it.
    expect(stopped.state).toBe("reconciliation_required");
    expect(source).toEqual(["observe"]);
    expect(getGhesImportJobByMigrationId(h.record.id)).toMatchObject({
      phase: "preparing",
      ghesImportId: GUID,
      sourceWasArchived: false,
    });

    // A second stop for decisions still holds the lock.
    expect((await h.run()).state).toBe("reconciliation_required");
    expect(source).toEqual(["observe"]);

    approve(h, gitlab, "user", "jsmith");
    h.calls.length = 0;
    const result = await h.run();

    expect(result.state).toBe("succeeded");
    expect(source).toEqual(["observe", "unlock"]);
    expect(h.calls.filter((call) => /ssh\.(upload|prepare|import)/.test(call))).toEqual([
      "ssh.import@importing",
    ]);
  });

  test("releases an owned lock when the restarted import fails for another reason", async () => {
    const h = harness(gitlab, "lock-owned-failure", ["user"]);
    const source = withGitLabLock(h, false);
    expect((await h.run()).state).toBe("reconciliation_required");
    approve(h, gitlab, "user", "jsmith");
    h.source.verifyTargetUser = async () => {
      throw new Error("Target user not found");
    };

    const result = await h.run();

    expect(result.state).toBe("failed");
    expect(result.failureReason).not.toContain("decision");
    expect(source).toEqual(["observe", "unlock"]);
    expect(getGhesImportJobByMigrationId(h.record.id)).toMatchObject({ ghesImportId: GUID });
  });

  test("never releases a source that was already archived before export", async () => {
    const h = harness(gitlab, "lock-not-owned", ["user"]);
    const source = withGitLabLock(h, true);
    expect((await h.run()).state).toBe("reconciliation_required");
    approve(h, gitlab, "user", "jsmith");

    expect((await h.run()).state).toBe("succeeded");
    expect(source).toEqual(["observe"]);
  });
});

describe("conflict source URLs", () => {
  // Inert markers stand in for provider tokens; the exact key may carry them, nothing shown may.
  const tokened = {
    user: "https://gitlab.example/users/jsmith?private_token=inert-token#inert-fragment",
    team: "https://gitlab.example/groups/project_admin_access?private_token=inert-token",
  };
  const withCredentials = "https://inert-user:inert-secret@gitlab.example/users/other";

  /** Everything an operator or log can see: events, the job checkpoint and the failure. */
  function shown(h: Harness, failureReason: string | null): string {
    return JSON.stringify([
      getEvents(h.record.id),
      getGhesImportJobByMigrationId(h.record.id),
      failureReason,
    ]);
  }

  test("records the exact reported URL as the key and shows only its safe display", async () => {
    const h = harness(EDITIONS[0]!, "url-pending");
    h.conflicts.push(
      `${HEADER}user,${tokened.user},,map\nteam,${tokened.team},,merge\n` +
        `user,${withCredentials},,map\nuser,ftp://inert-host/users/other,,map\n`,
    );

    const result = await h.run();

    expect(result.state).toBe("failed");
    expect(result.failureReason).toBe(
      `4 decisions needed before GHES import ${GUID}: ` +
        "unrecognized identity already exists on ghes.example; " +
        "unrecognized identity already exists in target; " +
        "unrecognized identity already exists on ghes.example; " +
        "unrecognized identity already exists on ghes.example. " +
        "Nothing was imported. The prepared archive is kept on GHES.",
    );
    expect(listIdentityMappings(h.record.targetApiUrl, h.record.targetOrg)).toEqual([]);
    expect(shown(h, result.failureReason)).not.toMatch(/inert-(secret|token|user|fragment|host)/);
  });

  test("an approval for one URL does not apply to the same path with another query", async () => {
    const edition = EDITIONS[0]!;
    const h = harness(edition, "url-query-variant");
    approve(h, edition, "user", "jsmith-ghes");
    h.conflicts.push(`${HEADER}user,${edition.user}?view=2,,map\n`);

    const result = await h.run();

    expect(result.state).toBe("failed");
    expect(result.failureReason).toStartWith("1 decision needed");
    expect(h.calls.filter((call) => call.startsWith("ssh.import"))).toEqual([]);
    expect(
      listIdentityMappings(h.record.targetApiUrl, h.record.targetOrg).map(
        ({ sourceIdentity, status }) => [sourceIdentity, status],
      ),
    ).toEqual([[mappingKey(edition.apiUrl, "jsmith"), "approved"]]);
  });
});

// Sanitized source shapes from a Bitbucket archive and the gl-exporter user
// v4 gitlab-members/all.yml web_url cassette. The appliance rows around them are offline test data.
test.each([
  {
    edition: EDITIONS[0]!,
    kind: "ghe-migrator:gitlab",
    entered: "jsmith",
    reported: "https://gitlab.example/jsmith",
    model: "user",
  },
  {
    // The gl-exporter team serializer includes the owning group and team slug.
    edition: EDITIONS[0]!,
    kind: "ghe-migrator:gitlab:team",
    entered: "engineering/teams/developers",
    reported: "https://gitlab.example/groups/engineering/teams/developers",
    model: "team",
  },
  {
    edition: { ...EDITIONS[2]!, apiUrl: "https://bitbucket.example/stash/rest/api/1.0" },
    kind: "ghe-migrator:bitbucket-server:team",
    entered: "project_admin_access",
    reported: EDITIONS[2]!.team,
    model: "team",
  },
] as const)(
  "CSV before launch resolves $kind with the exact exporter key",
  async ({ edition, kind, entered, reported, model }) => {
    const h = harness(edition, "csv-before-launch");
    const chip = mappingSource(kind, edition.apiUrl);
    const data =
      model === "user"
        ? `source,source_username,ghes_username,decision\n${chip},${entered},chosen,map`
        : `source,source_group,organization,ghes_team,decision\n${chip},${entered},target,chosen,map`;
    const csv = parseIdentityCsv(kind, data, edition.apiUrl, "target");
    saveIdentityMappings(h.record.targetApiUrl, h.record.targetOrg, kind, csv.mappings);
    const maps: string[] = [];
    h.ssh.map = async (_guid, data) => {
      maps.push(data);
      return EMPTY;
    };
    // Bitbucket also sends approved archive records on the first pass.
    h.conflicts.push(`${HEADER}${model},${reported},,map\n`);
    expect((await h.run()).state).toBe("succeeded");
    expect(decisionSteps(h.record.id)).toEqual([]);
    expect(
      listIdentityMappings(h.record.targetApiUrl, h.record.targetOrg).map((row) => row.status),
    ).toEqual(["approved"]);
    expect(maps.join("")).toContain(
      model === "user"
        ? `user,${reported},https://ghes.example/chosen,map\n`
        : `team,${reported},https://ghes.example/orgs/target/teams/chosen,merge\n`,
    );
  },
);

test.each([
  ["other source", mappingKey("https://other.example/stash/rest/api/1.0", "ops")],
  ["other instance context", mappingKey("https://bitbucket.example/other/rest/api/1.0", "ops")],
  ["other group", mappingKey("https://bitbucket.example/stash/rest/api/1.0", "another")],
])("an approval for %s leaves the Bitbucket team undecided", async (_reason, entered) => {
  const edition = { ...EDITIONS[2]!, apiUrl: "https://bitbucket.example/stash/rest/api/1.0" };
  const h = harness(edition, "other-team");
  saveApprovedMapping({
    targetApiUrl: h.record.targetApiUrl,
    targetOrg: h.record.targetOrg,
    sourceKind: sourceKind(edition, "team"),
    sourceIdentity: entered!,
    targetLogin: "chosen",
  });
  h.conflicts.push(
    `${HEADER}team,https://bitbucket.example/admin/groups/view?name=ops#PROF01,,merge\n`,
  );
  expect((await h.run()).state).toBe("failed");
  expect(decisionSteps(h.record.id)).toHaveLength(1);
});

describe("exact identity keys at import", () => {
  const gitlab = EDITIONS[0]!;
  const bitbucket = EDITIONS[2]!;

  function keys(h: Harness): [string, string][] {
    return listIdentityMappings(h.record.targetApiUrl, h.record.targetOrg).map(
      ({ sourceIdentity, status }) => [sourceIdentity, status],
    );
  }

  // A padded or control-bearing compared field is refused, never trimmed or skipped.
  const MALFORMED = [
    [
      "a leading space in source_url",
      (url: string) => `user, ${url},,map`,
      "source_url",
      "whitespace at the start or end",
    ],
    [
      "a trailing space in source_url",
      (url: string) => `user,"${url} ",,map`,
      "source_url",
      "whitespace at the start or end",
    ],
    [
      "a tab in source_url",
      (url: string) => `user,"${url}\t",,map`,
      "source_url",
      "control characters",
    ],
    [
      "a NUL in source_url",
      (url: string) => `user,"${url}\u0000x",,map`,
      "source_url",
      "control characters",
    ],
    [
      "a padded model_name",
      (url: string) => `user ,${url},,map`,
      "model_name",
      "whitespace at the start or end",
    ],
    [
      "a padded target_url",
      (url: string) => `user,${url}, https://ghes.example/jsmith,map`,
      "target_url",
      "whitespace at the start or end",
    ],
    [
      "a padded action",
      (url: string) => `user,${url},,map `,
      "recommended_action",
      "whitespace at the start or end",
    ],
  ] as const;

  test.each(MALFORMED)(
    "GitLab: %s stops with the row named safely, nothing recorded and no import",
    async (_name, row, column, defect) => {
      // A padded model_name is not trusted, so the row is not named as a user.
      const named = column === "model_name" ? "unknown record type" : "user unrecognized identity";
      const h = harness(gitlab, "malformed-gitlab");
      const lock = withGitLabLock(h, false);
      const tokened = `${gitlab.user}?private_token=inert-token`;
      h.conflicts.push(`${HEADER}organization,${gitlab.organization},,map\n${row(tokened)}\n`);

      const result = await h.run();

      expect(result.state).toBe("failed");
      expect(result.failureReason).toBe(
        `GHES import ${GUID} stopped at a malformed ghe-migrator conflicts record 2 for ${named}: ${column} has ${defect}. ` +
          "Nothing was imported. The prepared archive is kept on GHES.",
      );
      expect(h.calls.filter((call) => /ssh\.(map|import)@/.test(call))).toEqual([
        "ssh.map@mapping",
      ]);
      expect(keys(h)).toEqual([]);
      expect(decisionSteps(h.record.id)).toEqual([]);
      expect(getGhesImportJobByMigrationId(h.record.id)).toMatchObject({
        phase: "mapping",
        ghesImportId: GUID,
        failureReason: result.failureReason,
      });
      // The prepared archive is what a restart imports, so the lock this run took stays.
      expect(lock).toEqual(["observe"]);
      expect(
        JSON.stringify([
          getEvents(h.record.id),
          getGhesImportJobByMigrationId(h.record.id),
          result,
        ]),
      ).not.toContain("inert-token");
      const registration = activeMigrationRuns.claim(h.record.id);
      if (!registration) throw new Error("Migration run could not be claimed");
      createMigrationRunFinisher(() => {}).settleResult(h.record.id, registration.token, result);
      expect(getMigration(h.record.id)?.state).toBe("failed");
      expect(isGhesSlotHeld()).toBe(false);
      expect(requiresManualImportReview(h.record.id)).toBe(false);
    },
  );

  test("Bitbucket: a padded user in the upfront mapping records stops before any map", async () => {
    const h = harness(bitbucket, "malformed-bitbucket");
    approve(h, bitbucket, "user", "jsmith");
    h.ssh.mappingRecords = async () => ({
      stdout:
        "model_name,source_url,target_url,state\n" +
        `organization,${bitbucket.organization},,exported\n` +
        `repository,${bitbucket.repository},,exported\n` +
        `user,"${bitbucket.user} ",,exported\n`,
      stderr: "",
    });

    const result = await h.run();

    expect(result.state).toBe("failed");
    expect(result.failureReason).toBe(
      `GHES import ${GUID} stopped at a malformed ghe-migrator mapping records record 3 for user unrecognized identity: ` +
        "source_url has whitespace at the start or end. Nothing was imported. The prepared archive is kept on GHES.",
    );
    expect(h.calls.filter((call) => /ssh\.(map|import)@/.test(call))).toEqual([]);
    // The approved exact key is unchanged and the padded one is never recorded.
    expect(keys(h)).toEqual([[mappingKey(bitbucket.apiUrl, "jsmith"), "approved"]]);
  });

  test("GitLab: a malformed row reported after a mapping pass stops before import", async () => {
    const h = harness(gitlab, "malformed-late");
    h.conflicts.push(`${HEADER}user,"${gitlab.user}\r",,map\n`);

    const result = await h.run();

    expect(result.state).toBe("failed");
    expect(result.failureReason).toContain(
      "malformed ghe-migrator conflicts record 1 for user unrecognized identity: source_url has control characters",
    );
    expect(h.calls.filter((call) => call.startsWith("ssh.map@")).length).toBe(1);
    expect(h.calls.filter((call) => call.startsWith("ssh.import"))).toEqual([]);
    expect(getGhesImportJobByMigrationId(h.record.id)).toMatchObject({
      phase: "mapping",
      ghesImportId: GUID,
    });
    expect(hasUnreconciledGhesImport(h.record.id)).toBe(false);
  });
});

describe("ghe-migrator output bytes at import", () => {
  // Conflicts and mapping records come through the real SSH client over a
  // fake connection, so the bytes reach the importer exactly as GHES sent them.
  const gitlab = EDITIONS[0]!;
  const bitbucket = EDITIONS[2]!;
  const UNREADABLE = (output: string) =>
    `GHES import ${GUID} stopped: ghe-migrator ${output} output is not valid UTF-8. ` +
    "Nothing was imported. The prepared archive is kept on GHES.";

  /** Routes conflicts (and, when given, mapping records) through byte-level SSH. */
  async function overBytes(
    h: Harness,
    conflicts: ByteOutput[],
    records?: ByteOutput,
  ): Promise<void> {
    const client = new GhesSshClient(
      { remoteDirectory: "/remote" } as never,
      byteConnection((command) =>
        command.startsWith("ghe-migrator audit -m")
          ? (records ?? { stdout: [] })
          : (conflicts.shift() ?? { stdout: [utf8(HEADER)] }),
      ) as never,
    );
    await client.connect();
    h.ssh.conflicts = (guid) => client.conflicts(guid);
    if (records)
      h.ssh.mappingRecords = (guid, identities) => client.mappingRecords(guid, identities);
  }

  function keys(h: Harness): [string, string][] {
    return listIdentityMappings(h.record.targetApiUrl, h.record.targetOrg).map(
      ({ sourceIdentity, status }) => [sourceIdentity, status],
    );
  }

  function settle(h: Harness, result: Migration): void {
    const registration = activeMigrationRuns.claim(h.record.id);
    if (!registration) throw new Error("Migration run could not be claimed");
    createMigrationRunFinisher(() => {}).settleResult(h.record.id, registration.token, result);
  }

  test.each(MULTIBYTE_SPLITS)(
    "GitLab: a user URL with %s split after byte %i is recorded as the exact key",
    async (char, offset) => {
      const h = harness(gitlab, "split-key");
      const user = `https://gitlab.example/users/j${char}rg`;
      const prefix = `${HEADER}user,https://gitlab.example/users/j`;
      const csv = `${HEADER}user,${user},${TARGET.user},map\n`;
      await overBytes(h, [{ stdout: splitAt(utf8(csv), utf8(prefix).length + offset) }]);

      const result = await h.run();

      expect(result.failureReason).toStartWith(`1 decision needed before GHES import ${GUID}`);
      expect(keys(h)).toEqual([]);
      expect(h.calls.filter((call) => /ssh\.(map|import)@/.test(call))).toEqual([
        "ssh.map@mapping",
      ]);
    },
  );

  test.each(INVALID_UTF8)(
    "GitLab: conflicts with %s stop as known, keeping GUID, checkpoint and lock",
    async (_defect, bytes) => {
      const h = harness(gitlab, "invalid-conflicts");
      const lock = withGitLabLock(h, false);
      const tokened = "https://gitlab.example/users/j";
      await overBytes(h, [
        {
          stdout: [
            bytesOf(`${HEADER}user,${tokened}`, bytes, "rg?private_token=inert-token,,map\n"),
          ],
        },
      ]);

      const result = await h.run();

      expect(result.state).toBe("failed");
      expect(result.failureReason).toBe(UNREADABLE("conflicts"));
      expect(h.calls.filter((call) => /ssh\.(map|import)@/.test(call))).toEqual([
        "ssh.map@mapping",
      ]);
      expect(keys(h)).toEqual([]);
      expect(decisionSteps(h.record.id)).toEqual([]);
      expect(getGhesImportJobByMigrationId(h.record.id)).toMatchObject({
        phase: "mapping",
        ghesImportId: GUID,
        failureReason: result.failureReason,
      });
      // The prepared archive is what a restart imports, so the lock this run took stays.
      expect(lock).toEqual(["observe"]);
      const shown = JSON.stringify([getEvents(h.record.id), result]);
      expect(shown).not.toContain("inert-token");
      expect(shown).not.toContain("users/j");
      settle(h, result);
      expect(getMigration(h.record.id)?.state).toBe("failed");
      expect(isGhesSlotHeld()).toBe(false);
      expect(requiresManualImportReview(h.record.id)).toBe(false);
    },
  );

  test("GitLab: a restart after unreadable conflicts re-reads them and imports the same archive", async () => {
    const h = harness(gitlab, "invalid-restart");
    const lock = withGitLabLock(h, false);
    await overBytes(h, [
      { stdout: [bytesOf(`${HEADER}user,https://gitlab.example/users/j`, [0x80], ",,map\n")] },
      { stdout: splitAt(utf8(HEADER), 3) },
      { stdout: [utf8(HEADER)] },
    ]);
    expect((await h.run()).failureReason).toBe(UNREADABLE("conflicts"));
    h.calls.length = 0;

    const result = await h.run();

    expect(result.state).toBe("succeeded");
    expect(h.calls.filter((call) => /ssh\.(upload|prepare|import)/.test(call))).toEqual([
      "ssh.import@importing",
    ]);
    // The lock taken for the export is released once, after the import that used it.
    expect(lock).toEqual(["observe", "unlock"]);
  });

  test("Bitbucket: invalid bytes in upfront mapping records stop before any map", async () => {
    const h = harness(bitbucket, "invalid-records");
    approve(h, bitbucket, "user", "jsmith");
    const records = bytesOf(
      "model_name,source_url,target_url,state\n",
      `organization,${bitbucket.organization},,exported\n`,
      `repository,${bitbucket.repository},,exported\n`,
      "user,https://bitbucket.example/users/jsmit",
      [0xff],
      ",,exported\n",
    );
    await overBytes(h, [], { stdout: [records] });

    const result = await h.run();

    expect(result.state).toBe("failed");
    expect(result.failureReason).toBe(UNREADABLE("mapping records"));
    expect(h.calls.filter((call) => /ssh\.(map|import)@/.test(call))).toEqual([]);
    // The approved exact key is unchanged and nothing from the output is recorded.
    expect(keys(h)).toEqual([[mappingKey(bitbucket.apiUrl, "jsmith"), "approved"]]);
  });

  test("Bitbucket: an archive manifest with invalid bytes stops before upload", async () => {
    const h = harness(bitbucket, "invalid-archive");
    approve(h, bitbucket, "user", "jsmith");
    approve(h, bitbucket, "team", "project_admin_access");
    const tar = new Bun.Archive({
      "organizations_1.json": JSON.stringify([{ url: bitbucket.organization }]),
      "repositories_1.json": JSON.stringify([
        {
          url: bitbucket.repository,
          private: true,
          owner: bitbucket.organization,
          name: "project",
        },
      ]),
      "users_1.json": bytesOf('[{"url":"https://bitbucket.example/users/jsmit', [0xff], '"}]'),
    });
    writeFileSync(join(scratch, "invalid-archive.tar.gz"), Bun.gzipSync(await tar.bytes()));
    h.source.localMappingRecords = bitbucketArchiveRecords;

    const result = await h.run();

    expect(result.state).toBe("failed");
    expect(h.calls).toEqual([]);
    const events = JSON.stringify(getEvents(h.record.id));
    // Nothing replaced from the manifest reaches events or keys.
    expect(events).not.toContain("\uFFFD");
    expect(keys(h)).toEqual(
      expect.arrayContaining([
        [mappingKey(bitbucket.apiUrl, "jsmith"), "approved"],
        [mappingKey(bitbucket.apiUrl, NAME.team), "approved"],
      ]),
    );
  });

  test("Bitbucket: a lone surrogate escape in an archive manifest stops before upload", async () => {
    const h = harness(bitbucket, "surrogate-archive");
    approve(h, bitbucket, "user", "jsmith");
    approve(h, bitbucket, "team", "project_admin_access");
    const tar = new Bun.Archive({
      "organizations_1.json": JSON.stringify([{ url: bitbucket.organization }]),
      "repositories_1.json": JSON.stringify([
        {
          url: bitbucket.repository,
          private: true,
          owner: bitbucket.organization,
          name: "project",
        },
      ]),
      // Valid UTF-8 bytes whose JSON escape decodes to an unpaired surrogate.
      "users_1.json": '[{"url":"https://bitbucket.example/users/jsmith\\ud800"}]',
    });
    writeFileSync(join(scratch, "surrogate-archive.tar.gz"), Bun.gzipSync(await tar.bytes()));
    h.source.localMappingRecords = bitbucketArchiveRecords;

    const result = await h.run();

    expect(result.state).toBe("failed");
    expect(h.calls).toEqual([]);
    const events = JSON.stringify(getEvents(h.record.id));
    expect(events).not.toContain("\uFFFD");
    expect(events).not.toContain("\\ud800");
    // Only the approved exact keys exist; the surrogate URL is never a key.
    expect(keys(h)).toEqual(
      expect.arrayContaining([
        [mappingKey(bitbucket.apiUrl, "jsmith"), "approved"],
        [mappingKey(bitbucket.apiUrl, NAME.team), "approved"],
      ]),
    );
    expect(keys(h).every(([key]) => key.isWellFormed() && !key.includes("\uFFFD"))).toBe(true);
  });

  test("GitLab: invalid bytes after a mapping pass stop before import at mapping", async () => {
    const h = harness(gitlab, "invalid-late");
    await overBytes(h, [
      {
        stdout: [bytesOf(`${HEADER}user,https://gitlab.example/users/j`, [0xc0, 0xaf], ",,map\n")],
      },
    ]);

    const result = await h.run();

    expect(result.state).toBe("failed");
    expect(result.failureReason).toBe(UNREADABLE("conflicts"));
    expect(h.calls.filter((call) => call.startsWith("ssh.map@")).length).toBe(1);
    expect(h.calls.filter((call) => call.startsWith("ssh.import"))).toEqual([]);
    expect(getGhesImportJobByMigrationId(h.record.id)).toMatchObject({
      phase: "mapping",
      ghesImportId: GUID,
    });
    expect(keys(h)).toEqual([]);
    expect(hasUnreconciledGhesImport(h.record.id)).toBe(false);
  });
});

async function addTeamManifest(
  path: string,
  edition: Edition,
  name: string,
  repo = edition.repository,
  includeMember = true,
  scenario = "",
) {
  const files = Object.fromEntries(
    await new Bun.Archive(Bun.gunzipSync(await Bun.file(path).bytes())).files(),
  );
  const orgFile = Object.keys(files).find((key) => key.startsWith("organizations_"))!;
  const [{ url: owner }] = JSON.parse(await files[orgFile]!.text());
  const organization = { url: owner, login: "exported-source" };
  const team = {
    url: edition.team,
    organization: scenario === "missing archived owner" ? undefined : owner,
    name,
    members: includeMember ? [{ user: edition.user, role: "member" }] : [],
    permissions: [{ repository: repo, access: "push" }],
  };
  await Bun.write(
    path,
    Bun.gzipSync(
      await new Bun.Archive({
        ...files,
        [orgFile]: JSON.stringify(
          scenario === "duplicate archived owner" ? [organization, organization] : [organization],
        ),
        "teams_1.json": JSON.stringify(
          scenario === "duplicate archived team" ? [team, team] : [team],
        ),
        "users_1.json": JSON.stringify(includeMember ? [{ url: edition.user }] : []),
      }).bytes(),
    ),
  );
  return owner as string;
}

describe("GHES team decisions at import", () => {
  function observe(h: Harness) {
    const maps: string[] = [];
    h.ssh.map = async (_guid, csv) => {
      h.calls.push(`ssh.map@${getGhesImportJobByMigrationId(h.record.id)?.phase}`);
      maps.push(csv);
      return EMPTY;
    };
    return { maps };
  }

  test.each([
    ...EDITIONS.map((edition) => ({
      edition,
      source:
        edition.apiUrl === BITBUCKET_CLOUD_API_URL ? `workspace/groups/${NAME.team}` : NAME.team,
      slug: NAME.team,
    })),
    ...[
      ["dev.ops", "dev.ops", "dev-ops"],
      ["QA & Release", "QA+%26+Release", "qa-release"],
      ["project_admin_access (2)", "project_admin_access+%282%29", "project_admin_access-2"],
      ["Team - Dev", "Team+-+Dev", "team-dev"],
    ].map(([source, query, slug]) => ({
      edition: {
        ...EDITIONS[2]!,
        team: `https://bitbucket.example/admin/groups/view?name=${query}#PROF01`,
      },
      source: source!,
      slug: slug!,
    })),
  ])(
    "$edition.name: create $source imports the exported team only while its scoped slug is free",
    async ({ edition, source, slug }) => {
      expect(exportedTeamSlug(source, sourceKind(edition, "team"), edition.apiUrl)).toBe(slug);
      for (const occupied of [false, true]) {
        const h = harness(edition, occupied ? "team-occupied" : "team-create", ["team"]);
        saveApprovedMapping({
          targetApiUrl: h.record.targetApiUrl,
          targetOrg: h.record.targetOrg,
          sourceKind: sourceKind(edition, "team"),
          sourceIdentity: mappingKey(edition.apiUrl, source),
          targetLogin: slug,
          decision: "create",
        });
        await addTeamManifest(
          join(scratch, h.record.id + ".tar.gz"),
          edition,
          source.split("/").at(-1)!,
        );
        approve(h, edition, "user", NAME.user);
        h.source.createSshClient = () => h.ssh;
        const original = h.ssh.mappingRecords;
        const { maps } = observe(h);
        h.ssh.mappingRecords = async (...args) => {
          expect(args[0]).toBe(GUID);
          const result = await original(...args);
          if (!maps.length) result.stdout += `user,${edition.user},,exported\n`;
          else {
            const imported = h.calls.some((c) => c.startsWith("ssh.import"));
            result.stdout =
              result.stdout
                .replace(
                  `organization,${edition.organization},,exported`,
                  `organization,${edition.organization},https://ghes.example/target,map`,
                )
                .replace(
                  `team,${edition.team},,exported`,
                  `team,${edition.team},https://ghes.example/orgs/${imported ? "target" : "exported-source"}/teams/${slug},${imported ? "imported" : "import"}`,
                ) + `user,${edition.user},${TARGET.user},map\n`;
          }
          return result;
        };
        h.source.readCreatedTeam = async () => ({
          org: "target",
          slug,
          name: slug,
          members: ["member/jsmith"],
          repositories: ["target/project/push"],
        });
        const checked: string[] = [];
        h.source.targetTeamExists = async (_config, org, slug) => {
          checked.push(`${org}/${slug}`);
          return occupied;
        };
        const result = await h.run();
        expect(checked).toEqual([`target/${slug}`]);
        if (occupied) {
          expect(result.state).toBe("failed");
          expect(maps).toHaveLength(0);
          expect(h.calls.some((call) => call.startsWith("ssh.import"))).toBe(false);
        } else {
          expect(result.state).toBe("succeeded");
          expect(maps.join("")).not.toContain(`team,${edition.team},`);
        }
      }
    },
  );

  test.each(EDITIONS)(
    "$name: an approved team is merged, never renamed, and needs no name lookup",
    async (edition) => {
      const h = harness(edition, "team-merge", ["team"]);
      approve(h, edition, "team", "project_admin_access");
      const { maps } = observe(h);

      const result = await h.run();

      expect(result.state).toBe("succeeded");
      expect(maps.join("")).toContain(
        `team,${edition.team},https://ghes.example/orgs/target/teams/project_admin_access,merge\n`,
      );
      expect(maps.join("")).not.toMatch(/^team,.*,rename$/m);
    },
  );
});

// GHES cannot create a user under a login GitHub reserves; ghe-migrator reports
// one as a conflict with no target, and it can only be mapped.
describe("GHES reserved logins at import", () => {
  const RESERVED_EDITIONS = EDITIONS.filter((edition) => edition.user.includes("/users/"));

  test.each(RESERVED_EDITIONS)(
    "$name: an undecided reserved login stops naming it as reserved",
    async (edition) => {
      const h = harness(edition, "reserved-pending");
      // GitHub reserves `support`; GitLab reserves `admin` as a route, so it is no GitLab username.
      const support = edition.user.replace("jsmith", "support");
      h.conflicts.push(`${HEADER}user,${support},,rename\n`);

      const result = await h.run();

      expect(result.state).toBe("failed");
      expect(result.failureReason).toBe(
        `1 decision needed before GHES import ${GUID}: support is reserved on ghes.example. Nothing was imported. The prepared archive is kept on GHES.`,
      );
      expect(decisionSteps(h.record.id)).toEqual([
        { count: 1, names: [{ kind: "user", name: "support", reserved: true }] },
      ]);
      expect(h.calls.filter((call) => call.startsWith("ssh.import"))).toEqual([]);
      expect(listIdentityMappings(h.record.targetApiUrl, h.record.targetOrg)).toContainEqual(
        expect.objectContaining({
          sourceIdentity: mappingKey(edition.apiUrl, "support"),
          status: "unmapped",
        }),
      );
    },
  );

  test("a GHES login that is reserved is named as reserved even for an unrecognized source", async () => {
    const edition = EDITIONS[3]!;
    const h = harness(edition, "reserved-target");
    h.conflicts.push(
      `${HEADER}user,https://bitbucket.org/1f2e3d4c,https://ghes.example/ghost,map\n`,
    );

    const result = await h.run();

    expect(result.state).toBe("failed");
    expect(result.failureReason).toContain(": ghost is reserved on ghes.example.");
  });
});

describe("GHES decision scope at import", () => {
  test.each(EDITIONS)(
    "$name: a user decided for another organization applies; a team merge stays with its organization",
    async (edition) => {
      const h = harness(edition, "decision-scope", ["user"]);
      // Both were decided while importing into another organization on the same instance.
      for (const kind of ["user", "team"] as const)
        saveApprovedMapping({
          targetApiUrl: h.record.targetApiUrl,
          targetOrg: "other",
          sourceKind: sourceKind(edition, kind),
          sourceIdentity: mappingKey(
            edition.apiUrl,
            edition.apiUrl === BITBUCKET_CLOUD_API_URL && kind === "team"
              ? `workspace/groups/${NAME[kind]}`
              : NAME[kind],
          ),
          targetLogin: NAME[kind],
        });
      const maps: string[] = [];
      h.ssh.map = async (_guid, csv) => {
        h.calls.push("ssh.map");
        maps.push(csv);
        return EMPTY;
      };
      h.conflicts.push(HEADER + conflictRow(edition, "team"));

      const result = await h.run();

      expect(result.state).toBe("failed");
      expect(result.failureReason).toBe(
        `1 decision needed before GHES import ${GUID}: project_admin_access already exists in target. Nothing was imported. The prepared archive is kept on GHES.`,
      );
      expect(h.calls.filter((call) => call.startsWith("ssh.import"))).toEqual([]);
      // The importer sent the instance's user decision upfront; nothing maps the other organization's team.
      expect(maps.join("")).not.toContain("/teams/");
      expect(maps.join("")).toContain(`${edition.user},${TARGET.user},map`);
      expect(
        listIdentityMappings(h.record.targetApiUrl, "target").map((row) => [
          row.sourceKind,
          row.targetOrg,
          row.status,
        ]),
      ).toEqual([
        [sourceKind(edition, "user"), null, "approved"],
        [sourceKind(edition, "team"), "target", "unmapped"],
      ]);

      approve(h, edition, "team", "project_admin_access");
      h.calls.length = 0;
      maps.length = 0;
      h.conflicts.push(HEADER + conflictRow(edition, "team"));
      expect((await h.run()).state).toBe("succeeded");
      expect(maps.join("")).toContain(`${edition.user},${TARGET.user},map`);
      expect(maps.join("")).toContain(`${edition.team},${TARGET.team},merge`);
      expect(h.calls.filter((call) => call.startsWith("ssh.import"))).toEqual([
        "ssh.import@importing",
      ]);
    },
  );
});

test("the public GitLab hostname from the prepared repository resolves an approved name", async () => {
  const edition = EDITIONS[0]!;
  const h = harness(edition, "public-gitlab");
  const csv = parseIdentityCsv(
    "ghe-migrator:gitlab",
    "source,source_username,ghes_username,decision\nGitLab · gitlab.example,jsmith,chosen,map",
    edition.apiUrl,
    "target",
  );
  saveIdentityMappings(h.record.targetApiUrl, "target", "ghe-migrator:gitlab", csv.mappings);
  await Bun.write(
    join(scratch, "public-gitlab.tar.gz"),
    await ownedArchive(
      "https://public.gitlab.example/group",
      "https://public.gitlab.example/group/project",
    ),
  );
  const reported = "https://public.gitlab.example/users/jsmith";
  h.ssh.mappingRecords = async () => ({
    stdout: `${HEADER}repository,https://public.gitlab.example/group/project,,rename\n`,
    stderr: "",
  });
  h.conflicts.push(`${HEADER}user,${reported},,map\n`);
  let sent = "";
  h.ssh.map = async (_guid, csv) => {
    sent = csv;
    return EMPTY;
  };
  expect((await h.run()).state).toBe("succeeded");
  expect(sent).toContain(`user,${reported},https://ghes.example/chosen,map`);
});

test.each(
  [EDITIONS[0]!, EDITIONS[2]!].flatMap((edition) =>
    [false, true].map((local) => ({ ...edition, local })),
  ),
)(
  "$name: shared review (local=$local) holds every member for one decision, then maps both destinations in one call",
  async (edition) => {
    const h = harness(edition, "single");
    const base = new URL(edition.apiUrl).origin;
    const archivePath = join(scratch, "shared.tgz");
    const files: Record<string, string> = {};
    const owner =
      edition.provider === "bitbucket-server" ? `${base}/projects/group` : `${base}/groups/group`;
    const repository = (repo: string) =>
      edition.provider === "bitbucket-server" ? `${owner}/repos/${repo}` : `${base}/group/${repo}`;
    const repos = ["first", "second"].map((repo) => {
      insertSavedMigration({
        ...h.record,
        id: repo,
        state: "queued",
        batchId: "shared",
        sourceRepo: repo,
        targetRepo: `dst-${repo}`,
      });
      files[`repositories/group/${repo}.git/HEAD`] = "ref: refs/heads/main";
      return {
        url: repository(repo),
        owner,
        private: true,
        git_url: `tarball://root/repositories/group/${repo}.git`,
      };
    });
    h.ssh.mappingRecords = async (_guid, identities) => ({
      stdout:
        HEADER +
        repos.map(({ url }) => `repository,${url},,rename\n`).join("") +
        (identities ? `user,${edition.user},,exported\nteam,${edition.team},,exported\n` : ""),
      stderr: "",
    });
    insertSavedMigration({
      ...h.record,
      id: "later",
      sourceRepo: "later",
      targetRepo: "later",
      state: "queued",
      batchId: "shared",
    });
    updateMigrationState("single", "succeeded");
    files["repositories_1.json"] = JSON.stringify(repos);
    files["organizations_1.json"] = JSON.stringify([{ url: repos[0]!.owner }]);
    if (edition.local) {
      files["users_1.json"] = JSON.stringify([{ url: edition.user }]);
      files["teams_1.json"] = JSON.stringify([{ url: edition.team }]);
    }
    await Bun.write(archivePath, Bun.gzipSync(await new Bun.Archive(files).bytes()));
    saveGroupedImportPlan("shared", [["first", "second"], ["later"]]);
    const claim = () => claimNextGroupedImport()!;
    let claims = claim();
    const finish = () => {
      for (const c of claims) activeMigrationRuns.finish(c.id, c.token);
    };
    const worker = h.source.createWorker(h.source.getConfig("ghes", edition.apiUrl));
    let exports = 0;
    worker.submit = async (request) => {
      exports++;
      expect(request.additionalRepositories).toEqual(["group/second"]);
      expect(request.lockSource).toBe(false);
      return { jobId: "exp" };
    };
    worker.inspect = async (jobId) => ({
      jobId,
      state: "succeeded",
      archive: {
        path: archivePath,
        sha256: new Bun.CryptoHasher("sha256")
          .update(await Bun.file(archivePath).bytes())
          .digest("hex"),
      },
    });
    h.ssh.repositoryAudit = async () => ({
      stdout:
        "model_name,source_url,target_url,state\n" +
        repos
          .map(
            ({ url }, i) =>
              `repository,${url},https://ghes.example/target/dst-${["first", "second"][i]},renamed\n`,
          )
          .join(""),
      stderr: "",
    });
    const map = () => runGroupedGhesImport(claims, base, h.source, insertEvent);
    try {
      const stopped = await map();
      expect(stopped.state).toBe("reconciliation_required");
      settleGroup(claims, stopped);
      for (const id of ["first", "second"])
        expect(getMigration(id)).toMatchObject({
          state: "reconciliation_required",
          failureReason: expect.stringContaining("jsmith"),
        });
      expect(h.calls.some((call) => call.startsWith("ssh.map@"))).toBe(false);
      expect(requeueGroupedMapping("second", () => true)).toBe(false);
      finish();
      const checkpoint = getGhesImportJobByMigrationId("first");
      expect(checkpoint).toMatchObject({
        phase: edition.local ? "archive_review" : "mapping_review",
        ghesImportId: edition.local ? null : GUID,
        archivePath,
        sourceWasArchived: null,
      });
      expect(savedReviewStatus(getMigration("first")!)).toBe("awaiting_decisions");
      if (edition.local) {
        expect(h.calls.some((call) => call.startsWith("ssh."))).toBe(false);
        expect(requeueGroupedMapping("first", () => true)).toBe(false);
        approve(h, edition, "user", "approved-login");
        expect(requeueGroupedMapping("first", () => true)).toBe(false);
        approve(h, edition, "team", "approved-team");
      }
      expect(isGhesSlotHeld()).toBe(false);
      const later = claim();
      expect(later.map((member) => member.id)).toEqual(["later"]);
      updateMigrationState("later", "succeeded");
      for (const member of later) activeMigrationRuns.finish(member.id, member.token);
      expect(requeueGroupedMapping("first", (member) => member.id !== "second")).toBe(false);
      expect(getMigration("first")?.state).toBe("reconciliation_required");
      expect(requeueGroupedMapping("second", () => true)).toBe(true);
      expect(getMigration("first")?.state).toBe("queued");
      expect(requeueGroupedMapping("first", () => true)).toBe(false);
      const savedUrl = process.env.GHES_TARGET_URL;
      const savedId = process.env.GHES_TARGET_ID;
      try {
        process.env.GHES_TARGET_URL = h.record.targetApiUrl;
        process.env.GHES_TARGET_ID = h.record.targetProfileId;
        recoverInterruptedMigrations(getDb());
      } finally {
        if (savedUrl === undefined) delete process.env.GHES_TARGET_URL;
        else process.env.GHES_TARGET_URL = savedUrl;
        if (savedId === undefined) delete process.env.GHES_TARGET_ID;
        else process.env.GHES_TARGET_ID = savedId;
      }
      expect(
        [getMigration("first"), getMigration("second")].map((m) => [m?.state, m?.failureReason]),
      ).toEqual([
        ["queued", null],
        ["queued", null],
      ]);
      claims = claim();
      expect(getGhesImportJobByMigrationId("first")).toEqual(checkpoint);
      approve(h, edition, "user", "approved-login");
      approve(h, edition, "team", "approved-team");
      expect(savedReviewStatus(getMigration("first")!)).toBe("ready");
      if (edition.local) {
        const readSpace = h.ssh.availableUploadBytes;
        h.ssh.availableUploadBytes = async () => {
          getDb().run("DELETE FROM migration_identity_mappings WHERE source_kind LIKE '%:team'");
          return 1e9;
        };
        expect((await map()).state).toBe("reconciliation_required");
        expect(getGhesImportJobByMigrationId("first")).toMatchObject({
          phase: "archive_review",
          ghesImportId: null,
          archivePath,
        });
        expect(h.calls.some((call) => call.startsWith("ssh.upload"))).toBe(false);
        finish();
        h.ssh.availableUploadBytes = readSpace;
        approve(h, edition, "team", "approved-team");
        expect(requeueGroupedMapping("first", () => true)).toBe(true);
        claims = claim();
      }
      const maps: string[] = [];
      h.ssh.map = async (guid, csv) => {
        expect(guid).toBe(GUID);
        maps.push(csv);
        return EMPTY;
      };
      expect((await map()).state).toBe("succeeded");
      expect(exports).toBe(1);
      expect(maps).toHaveLength(1);
      for (const repo of ["first", "second"])
        expect(maps[0]).toContain(
          `repository,${repository(repo)},https://ghes.example/target/dst-${repo},rename`,
        );
      expect(maps[0]).toContain("approved-login");
      expect(maps[0]).toContain("/teams/approved-team,merge");
      expect(h.calls.some((call) => call.startsWith("ssh.import@"))).toBe(true);
      expect(requeueGroupedMapping("first", () => true)).toBe(false);
    } finally {
      finish();
    }
  },
);

test("a local shared archive check records missing members together and preserves remote checkpoints", async () => {
  const edition = EDITIONS[0]!;
  const h = harness(edition, "single");
  const base = new URL(edition.apiUrl).origin;
  updateMigrationState("single", "succeeded");
  for (const id of ["first", "second"])
    insertSavedMigration({
      ...h.record,
      id,
      state: "queued",
      batchId: "shared",
      sourceRepo: id,
      targetRepo: id,
    });
  saveGroupedImportPlan("shared", [["first", "second"]]);
  const claims = claimNextGroupedImport()!;
  const path = join(scratch, "shared.tgz");
  const owner = `${base}/groups/group`;
  const files: Record<string, string> = {
    "repositories_1.json": JSON.stringify(
      ["first", "second"].map((id) => ({
        url: `${base}/group/${id}`,
        owner,
        private: true,
        git_url: `tarball://root/repositories/group/${id}.git`,
      })),
    ),
    "organizations_1.json": JSON.stringify([{ url: owner }]),
    "repositories/group/first.git/HEAD": "ref: refs/heads/main",
    "repositories/group/second.git/HEAD": "ref: refs/heads/main",
  };
  const write = async () => Bun.write(path, Bun.gzipSync(await new Bun.Archive(files).bytes()));
  await write();
  insertGhesImportJob({
    id: "shared-job",
    migrationId: "first",
    phase: "archive_ready",
    ghesImportId: null,
    archivePath: path,
    archiveSha256: "hash",
    exporterJobId: "exp",
    sourceWasArchived: false,
    failureReason: null,
    createdAt: h.record.startedAt,
    updatedAt: h.record.startedAt,
  });
  const check = () =>
    checkGroupedExportBeforeUpload(claims, edition.provider, base, "https://ghes.example");
  const db = getDb();
  try {
    expect((await check()).message).toBeNull();
    expect(groupedArchiveFailures("second")).toEqual([]);
    delete files["repositories/group/first.git/HEAD"];
    await write();
    const checking = check();
    db.run("UPDATE ghes_import_jobs SET phase = 'preparing', ghes_import_id = 'guid'");
    await expect(checking).rejects.toThrow("checkpoint changed");
    await expect(check()).rejects.toThrow("local archive");
    await expect(runGroupedGhesImport(claims, base, h.source, insertEvent)).rejects.toThrow(
      "unresolved checkpoint",
    );
    expect(groupedArchiveFailures("first")).toEqual([]);
    expect(getGhesImportJobByMigrationId("first")).toMatchObject({
      phase: "preparing",
      ghesImportId: "guid",
    });
    db.run("UPDATE ghes_import_jobs SET phase = 'archive_ready', ghes_import_id = NULL");
    db.run("UPDATE migrations SET pipeline_step = 'archive_upload' WHERE id='second'");
    await expect(check()).rejects.toThrow("checkpoint changed");
    db.run("UPDATE migrations SET pipeline_step = NULL WHERE id='second'");
    db.run(
      "CREATE TRIGGER interrupted BEFORE UPDATE ON migration_batch_items WHEN NEW.migration_id='second' BEGIN SELECT RAISE(ABORT,'interrupted'); END",
    );
    await expect(check()).rejects.toThrow("interrupted");
    expect(getMigration("first")?.state).toBe("pending");
    expect(getGhesImportJobByMigrationId("first")?.phase).toBe("archive_ready");
    expect(groupedArchiveFailures("first")).toEqual([]);
    for (const claim of claims) expect(getEvents(claim.id)).toEqual([]);
    db.run("DROP TRIGGER interrupted");
    const result = await check();
    expect(groupedArchiveFailures("second")).toEqual([
      { id: "first", missing: true, problem: result.problems.get("group/first")! },
      { id: "second", missing: false, problem: null },
    ]);
    for (const member of claims) {
      expect(getMigration(member.id)?.state).toBe("failed");
      expect(getEvents(member.id)).toMatchObject([
        { eventType: "failure", payload: { error: getMigration(member.id)?.failureReason } },
      ]);
    }
    expect(getGhesImportJobByMigrationId("first")).toMatchObject({
      phase: "failed",
      failureReason: result.message,
      sourceWasArchived: false,
      exporterJobId: "exp",
      archivePath: path,
    });
  } finally {
    for (const c of claims) activeMigrationRuns.finish(c.id, c.token);
  }
});

async function sharedExecutorFixture(
  edition = EDITIONS[0]!,
  holdForVerification?: boolean,
  nextImport = false,
) {
  const h = harness(edition, "fixture");
  updateMigrationState("fixture", "succeeded");
  const base = new URL(edition.apiUrl).origin;
  const ids = ["first", "second"];
  for (const id of ids)
    insertSavedMigration({
      ...h.record,
      id,
      sourceRepo: id,
      targetRepo: id,
      state: "queued",
      batchId: "shared",
      requestOptions: JSON.stringify({
        ...JSON.parse(h.record.requestOptions!),
        holdForVerification,
      }),
    });
  if (nextImport)
    insertSavedMigration({
      ...h.record,
      id: "next",
      sourceRepo: "next",
      targetRepo: "next",
      batchId: "shared",
      state: "queued",
      requestOptions: JSON.stringify({
        ...JSON.parse(h.record.requestOptions!),
        holdForVerification,
      }),
    });
  saveGroupedImportPlan("shared", nextImport ? [ids, ["next"]] : [ids]);
  let claims = claimNextGroupedImport()!;
  const finish = () => {
    for (const c of claims) activeMigrationRuns.finish(c.id, c.token);
  };
  const path = join(scratch, "group.tgz");
  const bitbucket = edition.provider === "bitbucket-server";
  const owner = base + (bitbucket ? "/projects/group" : "/groups/group");
  const sourceRepoUrl = (name: string) =>
    bitbucket ? owner + "/repos/" + name : base + "/group/" + name;
  async function archive(names: string[], team?: unknown) {
    const repo = (name: string) => ({
      url: sourceRepoUrl(name),
      owner,
      private: true,
      git_url: "tarball://root/repositories/group/" + name + ".git",
    });
    const files: Record<string, string> = {
      "repositories_1.json": JSON.stringify(names.map(repo)),
      "organizations_1.json": JSON.stringify([{ url: owner, login: "exported-source" }]),
    };
    if (team) files["teams_1.json"] = JSON.stringify([team]);
    for (const name of names)
      files["repositories/group/" + name + ".git/HEAD"] = "ref: refs/heads/main";
    h.ssh.mappingRecords = async () => ({
      stdout: HEADER + names.map((name) => `repository,${repo(name).url},,exported\n`).join(""),
      stderr: "",
    });
    await Bun.write(path, Bun.gzipSync(await new Bun.Archive(files).bytes()));
  }
  await archive(ids);
  const worker = h.source.createWorker(h.source.getConfig("ghes", edition.apiUrl));
  worker.inspect = async (jobId) => ({
    state: "succeeded",
    jobId,
    archive: { path, sha256: "a".repeat(64) },
  });
  const audit = (names: string[]) => ({
    stdout:
      "model_name,source_url,target_url,state\n" +
      names
        .map(
          (name) =>
            `repository,${sourceRepoUrl(name)},https://ghes.example/target/${name},imported\n`,
        )
        .join(""),
    stderr: "",
  });
  h.ssh.repositoryAudit = async () => audit(ids);
  return {
    ...h,
    worker,
    path,
    archive,
    audit,
    get claims() {
      return claims;
    },
    settle: (result: Migration) => settleGroup(claims, result),
    finish,
    run: () =>
      runGroupedGhesImport(claims, base, h.source, (event) => emitGroupedStep(claims, event)),
    reclaim: () => {
      claims = claimNextGroupedImport()!;
    },
  };
}

test("a checked shared hold persists every member and lets the next import claim the appliance", async () => {
  const h = await sharedExecutorFixture(EDITIONS[0]!, true, true);
  for (const claim of h.claims)
    activeMigrationRuns.attach(claim.id, claim.token, Promise.resolve());
  try {
    const result = await h.run();
    expect(result.state).toBe("awaiting_verification");
    expect(claimNextGroupedImport()).toBeNull();
    h.settle(result);
    expect(cancel("second")).toBe(false);
    for (const id of ["first", "second"])
      expect(getMigration(id)?.state).toBe("awaiting_verification");
    expect(h.calls.some((call) => /ssh\.(unlock|removeArchive)/.test(call))).toBe(false);
    h.finish();
    recoverInterruptedMigrations(getDb());
    expect(isGhesSlotHeld()).toBe(false);
    const next = claimNextGroupedImport();
    try {
      expect(next?.map(({ id }) => id)).toEqual(["next"]);
    } finally {
      for (const c of next ?? []) activeMigrationRuns.finish(c.id, c.token);
    }
  } finally {
    h.finish();
  }
});

test("a shared import refuses conflicting hold options before external work", async () => {
  const h = await sharedExecutorFixture(EDITIONS[0]!, true);
  getDb().run(
    "UPDATE migrations SET request_options=json_remove(request_options, '$.holdForVerification') WHERE id='second'",
  );
  try {
    await expect(h.run()).rejects.toThrow("same verification hold policy");
    expect(h.calls).toEqual([]);
    expect(getGhesImportJobByMigrationId("first")).toBeNull();
  } finally {
    h.finish();
  }
});

async function groupedReadersFixture(scenario: string) {
  const edition = EDITIONS[2]!;
  const h = await sharedExecutorFixture(
    edition,
    /verification hold|approved grant/.test(scenario) || undefined,
  );
  const db = getDb();
  const api = edition.apiUrl;
  const owner = `${new URL(api).origin}/projects/group`;
  const team = `${new URL(api).origin}/admin/groups/view?name=readers#group`;
  const sourceIdentity = mappingKey(api, "readers");
  const creating = scenario === "create" || scenario === "restore created";
  const targetTeam = creating ? "readers" : "existing-readers";
  const decision = creating ? "create" : "map";
  await h.archive(["first", "second"], {
    url: team,
    organization: owner,
    name: "readers",
    members: [],
    permissions: ["two outstanding", "second outstanding"].includes(scenario)
      ? []
      : [{ repository: `${owner}/repos/first`, access: "pull" }],
  });
  const hash = new Bun.CryptoHasher("sha256")
    .update(await Bun.file(h.path).arrayBuffer())
    .digest("hex");
  h.worker.inspect = async (jobId) => ({
    jobId,
    state: "succeeded",
    archive: { path: h.path, sha256: scenario === "checksum" ? "a".repeat(64) : hash },
  });
  saveApprovedMapping({
    targetApiUrl: h.record.targetApiUrl,
    targetOrg: "target",
    sourceKind: sourceKind(edition, "team"),
    sourceIdentity,
    targetLogin: targetTeam,
    decision,
  });
  const completed = new Date(Date.parse(h.record.startedAt) - 3600_000).toISOString();
  if (scenario === "other profile")
    db.run(
      `UPDATE migrations SET request_options = json_set(request_options,'$.profileRunId','other') WHERE batch_id='shared'`,
    );
  const exact = { kind: "exact", records: [{ sourceIdentity, permission: "pull" }] };
  const second =
    scenario === "partial"
      ? { kind: "at-least" }
      : scenario === "unavailable"
        ? { kind: "unavailable", reason: "forbidden" }
        : exact;
  seedBitbucketGrantProfile(api, "group", scenario === "expired" ? "2020-01-02" : completed, {
    first: exact,
    second,
  });
  if (scenario === "superseded")
    db.run(
      `INSERT INTO profile_runs(id,source_provider, source_api_url,org,state,started_at,completed_at)
        VALUES ('new','bitbucket-server',?,'group','completed',?,?)`,
      [api, h.record.startedAt, h.record.startedAt],
    );
  return { h, db, api, owner, team, targetTeam, creating, decision, hash };
}

test.each([
  "restore",
  "restore created",
  "verification hold",
  "approved grant readback failed",
  "lost response",
  "wrong readback",
  "unlock failed",
  "abort after unlock",
  "two outstanding",
  "second outstanding",
])("grouped Bitbucket readers after unlock: %s", async (scenario) => {
  const { h, db, owner, team, targetTeam, creating } = await groupedReadersFixture(scenario);
  const held = /verification hold|approved grant/.test(scenario);
  const config = h.source.getConfig("ghes", "");
  Object.assign(config, {
    sshHost: "ghes.example",
    sshPort: 122,
    sshHostFingerprint: "pinned",
    remoteDirectory: "/remote",
  });
  h.source.getConfig = () => config;
  try {
    const records = h.ssh.mappingRecords;
    h.ssh.mappingRecords = async (...args) => {
      const result = await records(...args);
      return { ...result, stdout: result.stdout + `team,${team},,exported\n` };
    };
    if (creating) {
      h.source.createSshClient = () => h.ssh;
      let mapped = false;
      let imported = false;
      h.ssh.map = async () => {
        mapped = true;
        return EMPTY;
      };
      h.ssh.import = async () => {
        imported = true;
        return EMPTY;
      };
      h.ssh.mappingRecords = async (...args) => {
        const rows = await records(...args);
        const org = imported ? "target" : "exported-source";
        const target = mapped ? `https://ghes.example/orgs/${org}/teams/readers` : "";
        return {
          ...rows,
          stdout:
            rows.stdout.replace("recommended_action", "state") +
            `organization,${owner},https://ghes.example/target,map\nteam,${team},${target},${imported ? "imported" : mapped ? "import" : "exported"}\n`,
        };
      };
      h.source.readCreatedTeam = async (_, org, slug) => ({
        org,
        slug,
        name: "Target Team",
        members: [],
        repositories: ["target/first/pull"],
      });
    }
    h.source.targetTeamExists = async () => !creating;
    const calls: string[] = [];
    h.ssh.unlock = async () => {
      calls.push("unlock");
      if (scenario === "unlock failed") throw new Error("lost response");
      if (scenario === "abort after unlock") expect(cancel("second")).toBe(true);
      return EMPTY;
    };
    h.source.grantFetch = async (url, init) => {
      calls.push(init.method!);
      expect(init.redirect).toBe("error");
      const repo =
        scenario === "two outstanding" || (scenario === "second outstanding" && calls.length < 4)
          ? "first"
          : "second";
      expect(String(url)).toBe(
        `https://ghes.example/api/v3/orgs/target/teams/${targetTeam}/repos/target/${repo}`,
      );
      if (init.method === "PUT") {
        expect(JSON.parse(String(init.body))).toEqual({ permission: "pull" });
        if (
          scenario === "lost response" ||
          scenario === "two outstanding" ||
          (scenario === "second outstanding" && repo === "second")
        )
          throw new Error("private provider detail");
        return new Response(null, { status: 204 });
      }
      return Response.json({
        full_name: `target/${repo}`,
        role_name: /readback/.test(scenario) ? "write" : "read",
        permissions: {
          admin: false,
          maintain: false,
          push: /readback/.test(scenario),
          triage: false,
          pull: true,
        },
      });
    };
    const result = await h.run();
    if (held) {
      expect(calls).toEqual([]);
      expect(result.state).toBe("awaiting_verification");
      const row = db
        .query<{ verification_hold: string }, []>(
          "SELECT verification_hold FROM ghes_import_jobs WHERE migration_id = 'first'",
        )
        .get()!;
      expect(JSON.parse(row.verification_hold)).toMatchObject({
        guid: GUID,
        target: { profileId: "ghes", apiUrl: h.record.targetApiUrl, org: "target" },
        members: [
          { id: "first", targetRepo: "first" },
          { id: "second", targetRepo: "second" },
        ],
        archive: { sha256: expect.stringMatching(/^[a-f0-9]{64}$/) },
        audit: {
          failedRecords: 0,
          checkedTeams: true,
          mappingSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
        },
        grants: [{ migrationId: "second", targetTeam, targetRepo: "second", permission: "pull" }],
      });
      h.finish();
      const { user } = await createUser({
        username: "approver",
        password: "fixture-password",
        role: "admin",
      });
      const saved = readVerification("second")!;
      const approve = (allow = (_id: string) => true) =>
        approveVerification(
          "second",
          saved.token,
          user.id,
          () => config,
          (member) => allow(member.id),
        );
      expect(approve((id) => id !== "first")).toBe(false);
      db.run("UPDATE migrations SET started_at = 'different' WHERE id = 'second'");
      expect(approve()).toBe(false);
      db.run("UPDATE migrations SET started_at = ? WHERE id = 'second'", [
        saved.proof.members[1]!.startedAt,
      ]);
      db.run("UPDATE ghes_import_jobs SET slot_attempt = 'different' WHERE migration_id = 'first'");
      expect(approve()).toBe(false);
      db.run("UPDATE ghes_import_jobs SET slot_attempt = ? WHERE migration_id = 'first'", [
        saved.proof.attempt,
      ]);
      insertSavedMigration({ ...h.record, id: "occupied", batchId: null, state: "running" });
      expect(approve()).toBe(true);
      expect(claimNextGroupedImport()).toBeNull();
      expect(calls).toEqual([]);
      updateMigrationState("occupied", "succeeded");
      h.reclaim();
      expect(h.claims.map((claim) => claim.id)).toEqual(["first", "second"]);
      const unlocked = await runExporterGhesMigration(
        {
          id: "first",
          sourceProvider: h.source.provider,
          claims: h.claims,
          emit: () => {},
          verification: (connected, send, current) =>
            claimVerificationSend("first", h.claims, connected, () => true, send, current),
        },
        h.source,
      );
      settleGroup(h.claims, unlocked, true);
      expect(calls).toEqual(["unlock", "PUT", "GET"]);
      expect(getMigration("second")?.state).toBe(
        scenario === "verification hold" ? "succeeded" : "reconciliation_required",
      );
      if (scenario !== "verification hold")
        expect(unlocked.failureReason).toContain("team grants from the source weren't applied");
      return;
    }
    const attempts =
      scenario === "unlock failed" || scenario === "abort after unlock"
        ? []
        : scenario === "lost response" || scenario === "two outstanding"
          ? ["PUT"]
          : scenario === "second outstanding"
            ? ["PUT", "GET", "PUT"]
            : ["PUT", "GET"];
    expect(calls).toEqual(["unlock", ...attempts]);
    expect(result.state).toBe(
      scenario.startsWith("restore") ? "succeeded" : "reconciliation_required",
    );
    if (!scenario.startsWith("restore") && scenario !== "unlock failed") {
      expect(result.failureReason).toBe(
        scenario === "two outstanding"
          ? "2 team grants from the source weren't applied on ghes.example: existing-readers on group/first (pull), existing-readers on group/second (pull). Add them on GHES, then mark this resolved."
          : "1 team grants from the source weren't applied on ghes.example: existing-readers on group/second (pull). Add them on GHES, then mark this resolved.",
      );
      recoverInterruptedMigrations(db);
      for (const id of ["first", "second"]) {
        expect(getMigration(id)?.failureReason).toBe(result.failureReason);
      }
      expect(requiresManualImportReview("first")).toBe(true);
      await expect(h.run()).rejects.toThrow();
      expect(calls).toEqual(["unlock", ...attempts]);
    }
  } finally {
    h.finish();
  }
});

test.each([
  "$.archiveSha256",
  "$.grants[0].targetOrg",
  "$.grants[0].migrationId",
  "$.grants[0].targetTeam",
])("changed Bitbucket grant binding %s stops before unlock", async (field) => {
  const { h, db, team } = await groupedReadersFixture("merge");
  let unlocked = false;
  try {
    const records = h.ssh.mappingRecords;
    h.ssh.mappingRecords = async (...args) => {
      const rows = await records(...args);
      return { ...rows, stdout: rows.stdout + `team,${team},,exported\n` };
    };
    h.ssh.auditFailures = async () => {
      db.run(
        "UPDATE ghes_import_jobs SET missing_team_grants=json_set(missing_team_grants,?,'other')",
        [field],
      );
      return EMPTY;
    };
    h.ssh.unlock = async () => {
      unlocked = true;
      return EMPTY;
    };
    expect((await h.run()).state).toBe("reconciliation_required");
    expect(getGhesImportJobByMigrationId("first")?.phase).toBe("auditing");
    expect(unlocked).toBe(false);
  } finally {
    h.finish();
  }
});

test.each([
  "merge",
  "create",
  "partial",
  "unavailable",
  "superseded",
  "expired",
  "other profile",
  "checksum",
])("grouped Bitbucket readers plan at the upload boundary: %s", async (scenario) => {
  const { h, db, api, owner, team, targetTeam, decision, hash } =
    await groupedReadersFixture(scenario);
  try {
    let uploaded = false;
    let plan: unknown;
    let uploadChecksum: string | undefined;
    h.ssh.uploadArchive = async (_path, _signal, expectedHash) => {
      uploadChecksum = expectedHash;
      uploaded = true;
      const row = db
        .query<{ missing_team_grants: string | null }, []>(
          "SELECT missing_team_grants FROM ghes_import_jobs WHERE migration_id='first' AND phase='transferring'",
        )
        .get();
      plan = row?.missing_team_grants ? JSON.parse(row.missing_team_grants) : null;
      throw new Error("stop at test upload");
    };
    await h.run();
    expect(uploaded).toBe(scenario !== "checksum");
    expect(uploadChecksum).toBe(scenario === "create" || scenario === "merge" ? hash : undefined);
    if (scenario === "create" || scenario === "merge")
      expect(plan).toEqual({
        archiveSha256: hash,
        grants: [
          {
            migrationId: "second",
            sourceApiUrl: api,
            sourceTeam: team,
            sourceRepository: `${owner}/repos/second`,
            decision,
            targetApiUrl: h.record.targetApiUrl,
            targetOrg: "target",
            targetRepo: "second",
            targetTeam,
            permission: "pull",
          },
        ],
      });
    else if (uploaded) expect(plan).toBeNull();
  } finally {
    h.finish();
  }
});

test.each(["import", "audit", "extra", "missing", "destination"])(
  "shared %s failure keeps the GUID for an administrator",
  async (failure) => {
    const h = await sharedExecutorFixture();
    let reads = 0;
    let unlocks = 0;
    h.source.readImportedRepository = async (_config, owner, name) => {
      reads++;
      return {
        owner,
        name,
        type: failure === "destination" && name === "second" ? "User" : "Organization",
      };
    };
    h.ssh.import = async () => {
      if (failure === "import") throw new Error("lost response");
      return EMPTY;
    };
    h.ssh.auditFailures = async () => {
      if (failure === "audit") throw new Error("audit unavailable");
      return EMPTY;
    };
    h.ssh.repositoryAudit = async () =>
      h.audit(
        failure === "extra"
          ? ["first", "second", "extra"]
          : failure === "missing"
            ? ["first"]
            : ["first", "second"],
      );
    h.ssh.unlock = async () => {
      unlocks++;
      return EMPTY;
    };
    try {
      expect(await h.run()).toMatchObject({
        state: "reconciliation_required",
        failureReason: expect.stringContaining("administrator"),
      });
      expect(getGhesImportJobByMigrationId("first")).toMatchObject({
        phase: failure === "import" ? "importing" : "auditing",
        ghesImportId: GUID,
      });
      expect(reads).toBe(failure === "destination" ? 2 : 0);
      expect(unlocks).toBe(0);
      await expect(h.run()).rejects.toThrow("unresolved checkpoint");
    } finally {
      h.finish();
    }
  },
);

describe("shared export restart", () => {
  const saved = {
    GHES_TARGET_ID: process.env.GHES_TARGET_ID,
    GHES_TARGET_URL: process.env.GHES_TARGET_URL,
  };
  beforeEach(() => {
    process.env.GHES_TARGET_ID = "ghes";
    process.env.GHES_TARGET_URL = "https://ghes.example/api/v3";
  });
  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  test.each([
    "success",
    "exhausted",
    "cancel",
    "lost reply",
    "hash mismatch",
    "denied",
    "changed attempt",
    "lost claim",
  ])(
    "single busy prepare retains the upload and retries only the rejected command (%s)",
    async (scenario) => {
      const h = harness(EDITIONS[0]!, "busy");
      const claim = activeMigrationRuns.claim(h.record.id)!;
      getDb().run(
        "INSERT OR IGNORE INTO target_organizations VALUES ('ghes','https://ghes.example/api/v3','target')",
      );
      const previous = setGroupedMemberPolicy(() => scenario !== "denied");
      const delays: number[] = [];
      const paths: string[] = [];
      const worker = h.source.createWorker(h.source.getConfig("ghes", h.record.sourceApiUrl));
      const submit = spyOn(worker, "submit");
      h.ssh.prepare = async (path) => {
        paths.push(path);
        if (paths.length === 1 || scenario === "exhausted") throw new GhesMigratorBusyError();
        if (scenario === "lost reply") throw new Error("lost reply");
        return GUID;
      };
      h.ssh.matchesArchive = async (path, hash) =>
        path === paths[0] && hash === "a".repeat(64) && scenario !== "hash mismatch";
      h.source.wait = async (ms, signal) => {
        delays.push(ms);
        if (scenario === "cancel") activeMigrationRuns.abort(h.record.id);
        if (scenario === "lost claim") activeMigrationRuns.finish(h.record.id, claim.token);
        if (scenario === "changed attempt")
          getDb().run("UPDATE ghes_import_jobs SET slot_attempt='new'");
        signal?.throwIfAborted();
      };
      try {
        const result = await runExporterGhesMigration(
          {
            id: h.record.id,
            sourceProvider: h.record.sourceProvider,
            emit: insertEvent,
            signal: claim.signal,
            prepareRetry: prepareRetryPolicy(
              [{ id: h.record.id, ...claim }],
              [getMigration(h.record.id)!],
              false,
            ),
          },
          h.source,
        );
        const success = scenario === "success";
        const lost = scenario === "lost reply";
        const exhausted = scenario === "exhausted";
        const uncertain = lost || scenario === "lost claim" || scenario === "changed attempt";
        expect(delays).toEqual(exhausted ? [5000, 10000, 20000, 40000] : [5000]);
        expect(paths).toEqual(
          Array(exhausted ? 5 : success || lost ? 2 : 1).fill("/remote/archive.tar.gz"),
        );
        expect(submit).toHaveBeenCalledTimes(1);
        expect(h.calls.filter((x) => x.startsWith("ssh.upload"))).toHaveLength(1);
        expect(h.calls.filter((x) => x.startsWith("ssh.import"))).toHaveLength(success ? 1 : 0);
        expect(result.state).toBe(
          success
            ? "succeeded"
            : uncertain
              ? "reconciliation_required"
              : scenario === "cancel"
                ? "cancelled"
                : "failed",
        );
        expect(getGhesImportJobByMigrationId(h.record.id)).toMatchObject({
          phase: uncertain ? "preparing" : result.state,
          ghesImportId: success ? GUID : null,
          archivePath: expect.stringContaining("busy.tar.gz"),
        });
        if (exhausted) expect(result.failureReason).toContain("5 attempts");
        if (lost) expect(result.failureReason).not.toContain("busy");
      } finally {
        activeMigrationRuns.finish(h.record.id, claim.token);
        submit.mockRestore();
        setGroupedMemberPolicy(previous);
      }
    },
  );

  test.each(["success", "revoked", "lost reply", "cancel", "exhausted"])(
    "shared busy prepare keeps one claim for all members (%s)",
    async (scenario) => {
      const h = await sharedExecutorFixture();
      h.finish();
      for (const id of ["first", "second"]) updateMigrationState(id, "queued");
      getDb().run(
        "INSERT OR IGNORE INTO target_organizations VALUES ('ghes','https://ghes.example/api/v3','target')",
      );
      let waits = 0;
      let attempts = 0;
      const previous = setGroupedMemberPolicy(
        (m) => !(waits && scenario === "revoked" && m.id === "second"),
      );
      h.ssh.prepare = async () => {
        if (++attempts === 1 || scenario === "exhausted") throw new GhesMigratorBusyError();
        if (scenario === "lost reply") throw new Error("lost");
        return GUID;
      };
      h.ssh.matchesArchive = async () => true;
      h.source.wait = async () => {
        waits++;
        if (scenario === "cancel") cancel("second");
      };
      const executor = spyOn(getExecutorForMigration(h.record), "run").mockImplementation(
        (options) => runExporterGhesMigration(options, h.source),
      );
      try {
        launchGroupedImport(() => {});
        while (activeMigrationRuns.isActive("first")) await Bun.sleep(1);
        expect(waits).toBe(scenario === "exhausted" ? 4 : 1);
        const success = scenario === "success";
        const lost = scenario === "lost reply";
        expect(attempts).toBe(scenario === "exhausted" ? 5 : success || lost ? 2 : 1);
        expect(executor).toHaveBeenCalledTimes(1);
        expect(h.calls.filter((x) => x.startsWith("ssh.upload"))).toHaveLength(1);
        expect(h.calls.filter((x) => x.startsWith("ssh.import"))).toHaveLength(success ? 1 : 0);
        for (const id of ["first", "second"])
          expect(getMigration(id)?.state).toBe(
            success
              ? "succeeded"
              : lost
                ? "reconciliation_required"
                : scenario === "cancel"
                  ? "cancelled"
                  : "failed",
          );
        expect(isGhesSlotHeld()).toBe(lost);
      } finally {
        executor.mockRestore();
        setGroupedMemberPolicy(previous);
      }
    },
  );

  test.each(["lost audit", "rejected", "lost map", "aborted", "unsettled"])(
    "mapping review requires settlement and a confirmed command (%s)",
    async (scenario) => {
      const h = await sharedExecutorFixture();
      const db = getDb();
      let mapped = false;
      h.source.createSshClient = () => h.ssh;
      h.ssh.map = async () => {
        mapped = true;
        if (scenario === "lost map") throw new Error("lost response");
        if (scenario !== "lost audit") throw new RejectedGhesMapRows([2]);
        return EMPTY;
      };
      const records = h.ssh.mappingRecords;
      h.ssh.mappingRecords = async (...args) => {
        if (mapped) throw new Error("lost response");
        return records(...args);
      };
      try {
        const stopped = await h.run();
        expect(stopped.state).toBe("reconciliation_required");
        expect(isGhesSlotHeld()).toBe(true);
        if (scenario === "aborted") activeMigrationRuns.abort("second");
        if (scenario !== "unsettled") h.settle(stopped);
        h.finish();
        const released = scenario === "rejected";
        expect(isGhesSlotHeld()).toBe(!released);
        expect(requeueGroupedMapping("first", () => true)).toBe(released);
        expect(h.calls.some((call) => call.startsWith("ssh.import"))).toBe(false);
        if (!released) return;
        h.reclaim();
        expect(isGhesSlotHeld()).toBe(true);
        h.ssh.conflicts = async () => {
          throw new Error("lost on resume");
        };
        const interrupted = await h.run();
        expect(interrupted.state).toBe("reconciliation_required");
        h.settle(interrupted);
        h.finish();
        expect(isGhesSlotHeld()).toBe(true);
        expect(
          db
            .query("SELECT slot_attempt != released_attempt AS changed FROM ghes_import_jobs")
            .get(),
        ).toEqual({ changed: 1 });
        expect(h.calls.filter((call) => call.startsWith("ssh.prepare"))).toHaveLength(1);
      } finally {
        h.finish();
      }
    },
  );

  test.each(["attempt", "guid", "target", "start", "phase", "unchanged", "permission"])(
    "standalone audit release is idempotent and bound to the saved %s",
    async (change) => {
      const h = harness(EDITIONS[0]!, "single");
      const claim = activeMigrationRuns.claim("single")!;
      const finish = createMigrationRunFinisher(() => {});
      const permissionStop = change === "permission";
      if (permissionStop) {
        approve(h, EDITIONS[0]!, "user", "Approved");
        observedRoles("single", 30);
      } else {
        h.ssh.auditFailures = async () => ({
          stdout: HEADER + "repository,https://example.org/group/project,,failed_import\n",
          stderr: "",
        });
      }
      using permission = permissionReader(() => ({
        user: { login: "Approved" },
        role_name: "triage",
        permission: "read",
      }));
      const db = getDb();
      const read = () =>
        db.query("SELECT released_at,release_evidence FROM ghes_import_jobs").get();
      try {
        const result = await runExporterGhesMigration(
          { id: "single", sourceProvider: "gitlab", signal: claim.signal, emit: insertEvent },
          h.source,
        );
        expect(result.state).toBe("reconciliation_required");
        if (permissionStop) {
          expect(result.failureReason).toContain("access on target/project");
          expect(permission).toHaveBeenCalledTimes(1);
          expect(h.calls.some((call) => call.startsWith("ssh.unlock"))).toBe(false);
        }
        expect(isGhesSlotHeld()).toBe(true);
        finish.settleResult("single", claim.token, result);
        const proof = read();
        expect(proof).toEqual({
          released_at: expect.any(String),
          release_evidence: permissionStop ? "permission_readback" : "failed_records",
        });
        expect(isGhesSlotHeld()).toBe(false);
        if (change === "attempt") db.run("UPDATE ghes_import_jobs SET slot_attempt='different'");
        if (change === "guid") db.run("UPDATE ghes_import_jobs SET ghes_import_id='different'");
        if (change === "target")
          db.run("UPDATE migrations SET target_api_url='https://other.example/api/v3'");
        if (change === "start") db.run("UPDATE migrations SET started_at='another attempt'");
        if (change === "phase") db.run("UPDATE ghes_import_jobs SET phase='unlocking'");
        releaseReviewedAttempt("single", claim.signal);
        finish.settleResult("single", claim.token, result);
        expect(read()).toEqual(proof);
        expect(isGhesSlotHeld()).toBe(change !== "unchanged" && !permissionStop);
      } finally {
        activeMigrationRuns.finish("single", claim.token);
      }
    },
  );

  // Run the actual SSH command. Cancellation arrives in a different turn from both
  // submission and the channel response, as it would over HTTP.
  function mapOverSsh(h: Harness, id: string, scenario: string, writes: string[]) {
    const connection = byteConnection(() => ({ stdout: [] }));
    const commands: string[] = [];
    let destroyed = false;
    connection.destroy = () => {
      destroyed = true;
    };
    connection.exec = (command, callback) => {
      commands.push(command);
      const channel = Object.assign(new EventEmitter(), {
        stderr: new EventEmitter(),
        end() {
          writes.push("map");
          setTimeout(() => {
            if (scenario === "abort only") activeMigrationRuns.abort(id);
            else if (scenario === "retired") void activeMigrationRuns.retire(10);
            else if (scenario !== "later command") cancel(id);
            if (scenario === "retire during grace") void activeMigrationRuns.retire(10);
            if (destroyed || scenario === "deadline") return;
            if (scenario === "no close") {
              channel.emit("exit", 0);
              return;
            }
            setTimeout(() => {
              if (scenario === "rejected")
                channel.stderr.emit("data", Buffer.from("row 2: couldn't map"));
              if (scenario !== "missing exit") channel.emit("exit", scenario === "failed" ? 1 : 0);
              if (scenario === "lost reply") connection.emit("close");
              channel.emit("close");
            }, 1);
          }, 1);
        },
      });
      callback(null, channel);
    };
    const client = new GhesSshClient(
      { remoteDirectory: "/remote" } as never,
      connection as never,
      scenario === "deadline" ? 60 : undefined,
      scenario === "no close" ? 60 : undefined,
    );
    h.source.createSshClient = () => h.ssh;
    h.ssh.connect = client.connect.bind(client);
    h.ssh.map = client.map.bind(client);
    h.ssh.disconnect = client.disconnect.bind(client);
    return { commands, destroyed: () => destroyed };
  }

  test.each([
    "acknowledged",
    "missing exit",
    "failed",
    "no close",
    "deadline",
    "retire during grace",
    "retained guid",
    "abort only",
    "new attempt",
    "new guid",
    "stale token",
    "retired",
  ])(
    "standalone map cancellation releases only a freshly acknowledged owned stop (%s)",
    async (scenario) => {
      const h = harness(EDITIONS[0]!, "single");
      const lock = withGitLabLock(h, false);
      if (scenario === "retained guid") {
        insertGhesImportJob({
          id: "retained",
          migrationId: "single",
          phase: "mapping",
          ghesImportId: GUID,
          archivePath: join(scratch, "single.tar.gz"),
          archiveSha256: "a".repeat(64),
          exporterJobId: "export",
          sourceWasArchived: false,
          failureReason: null,
          createdAt: h.record.startedAt,
          updatedAt: h.record.startedAt,
        });
      }
      const claim = activeMigrationRuns.claim("single")!;
      const { commands, destroyed } = mapOverSsh(h, "single", scenario, []);
      const finish = createMigrationRunFinisher(() => {});
      try {
        const result = await runExporterGhesMigration(
          { id: "single", sourceProvider: "gitlab", signal: claim.signal, emit: insertEvent },
          h.source,
        );
        expect(commands).toEqual([`ghe-migrator map -i /dev/stdin -g ${GUID}`]);
        expect(destroyed()).toBe(
          [
            "retired",
            "retire during grace",
            "retained guid",
            "abort only",
            "no close",
            "deadline",
          ].includes(scenario),
        );
        expect(result.state).toBe("reconciliation_required");
        expect(lock).toEqual(scenario === "retained guid" ? [] : ["observe"]);
        expect(h.calls.some((call) => /^ssh\.(conflicts|import)/.test(call))).toBe(false);
        expect(getGhesImportJobByMigrationId("single")).toMatchObject({
          phase: "mapping",
          ghesImportId: GUID,
          sourceWasArchived: false,
          archivePath: expect.stringContaining("single.tar.gz"),
        });
        expect(isGhesSlotHeld()).toBe(true);
        if (scenario === "new attempt")
          getDb().run("UPDATE ghes_import_jobs SET slot_attempt='other'");
        if (scenario === "new guid")
          getDb().run("UPDATE ghes_import_jobs SET ghes_import_id='other'");
        if (scenario === "stale token") activeMigrationRuns.finish("single", claim.token);
        finish.settleResult("single", claim.token, result);
        const released = scenario === "acknowledged";
        expect(isGhesSlotHeld()).toBe(!released);
        expect(getDb().query("SELECT release_evidence FROM ghes_import_jobs").get()).toEqual({
          release_evidence: released ? "cancelled_after_map" : null,
        });
        if (released) {
          expect(getMigration("single")?.state).toBe("reconciliation_required");
          expect(() => restartGroup("single", {})).toThrow("reconciliation_required");
        }
      } finally {
        activeMigrationRuns.finish("single", claim.token);
        activeMigrationRuns.reopen();
      }
    },
  );

  test.each(["stale member", "partial cancellation", "rejected", "interrupted settlement"])(
    "shared map cancellation retains the hold on %s",
    async (scenario) => {
      const h = await sharedExecutorFixture();
      mapOverSsh(h, "second", scenario, []);
      try {
        const result = await h.run();
        expect(result.state).toBe("reconciliation_required");
        for (const id of ["first", "second"]) expect(getMigration(id)?.state).toBe("cancelling");
        if (scenario === "stale member") activeMigrationRuns.finish("second", h.claims[1]!.token);
        if (scenario === "partial cancellation") updateMigrationState("second", "running");
        if (scenario !== "interrupted settlement") h.settle(result);
        h.finish();
        recoverInterruptedMigrations(getDb());
        expect(isGhesSlotHeld()).toBe(true);
        expect(getDb().query("SELECT release_evidence FROM ghes_import_jobs").get()).toEqual({
          release_evidence: null,
        });
        expect(requeueGroupedMapping("first", () => true)).toBe(false);
      } finally {
        h.finish();
      }
    },
  );

  async function queuedSharedBatches(reopenStore: boolean) {
    const reopen = () => {
      closeStore();
      initStore(join(scratch, "queue.db"), [authStore, migrateStore]);
    };
    if (reopenStore) reopen();
    const h = await sharedExecutorFixture();
    h.finish();
    for (const id of ["first", "second"]) updateMigrationState(id, "queued");
    insertSavedMigration({
      ...h.record,
      id: "next",
      batchId: "other",
      state: "queued",
      targetOrg: "another",
    });
    saveGroupedImportPlan("other", [["next"]]);
    getDb().run(
      "INSERT OR IGNORE INTO target_organizations VALUES ('ghes','https://ghes.example/api/v3','target'), ('ghes','https://ghes.example/api/v3','another')",
    );
    const previous = setGroupedMemberPolicy(() => true);
    const starts: string[] = [];
    const writes: string[] = [];
    h.ssh.import = async () => {
      writes.push("import");
      return EMPTY;
    };
    h.ssh.unlock = async () => {
      writes.push("unlock");
      return EMPTY;
    };
    const executor = spyOn(getExecutorForMigration(h.record), "run").mockImplementation(
      async (options) => {
        starts.push(options.id!);
        if (options.id === "next") return { ...getMigration("next")!, state: "succeeded" };
        const result = await runExporterGhesMigration(options, h.source);
        expect(claimNextGroupedImport()).toBeNull();
        return result;
      },
    );
    const drain = () => launchGroupedImport(drain);
    return {
      h,
      starts,
      writes,
      reopen,
      drain,
      restore() {
        executor.mockRestore();
        setGroupedMemberPolicy(previous);
      },
    };
  }

  test.each(["acknowledged", "acknowledged before reopen", "lost reply", "later command"])(
    "shared map cancellation admits the next batch once only after acknowledgement (%s)",
    async (scenario) => {
      const reopenStore = scenario !== "acknowledged";
      const { h, starts, writes, reopen, drain, restore } = await queuedSharedBatches(reopenStore);
      const conflicts = h.ssh.conflicts;
      mapOverSsh(h, "second", scenario, writes);
      h.ssh.conflicts = async (guid) => {
        if (writes.includes("map")) {
          writes.push("conflicts");
          cancel("second");
          throw new Error("connection lost");
        }
        return conflicts(guid);
      };
      h.ssh.removeArchive = async () => {
        writes.push("remove");
        return EMPTY;
      };
      try {
        launchGroupedImport(reopenStore ? () => {} : drain);
        while (activeMigrationRuns.isActive("first") || activeMigrationRuns.isActive("next"))
          await Bun.sleep(1);
        const released = scenario.startsWith("acknowledged");
        expect(starts).toEqual(reopenStore ? ["first"] : ["first", "next"]);
        for (let i = 0; i < 2; i++) {
          if (reopenStore) reopen();
          recoverInterruptedMigrations(getDb());
          expect(requeueGroupedMapping("second", () => true)).toBe(false);
          expect(() => restartGroup("second", {})).toThrow();
          drain();
          drain();
          while (activeMigrationRuns.isActive("next")) await Bun.sleep(1);
          expect(starts).toEqual(released ? ["first", "next"] : ["first"]);
          expect(isGhesSlotHeld()).toBe(!released);
          for (const id of ["first", "second"])
            expect(getMigration(id)?.state).toBe("reconciliation_required");
          expect(getGhesImportJobByMigrationId("first")).toMatchObject({
            phase: "mapping",
            ghesImportId: GUID,
            archivePath: h.path,
          });
          expect(writes).toEqual(scenario === "later command" ? ["map", "conflicts"] : ["map"]);
        }
      } finally {
        restore();
      }
    },
  );

  test.each([
    "destination",
    "permission",
    "permission after reopen",
    "lost audit",
    "lost API",
    "busy",
    "aborted",
    "restart",
  ])(
    "settled shared review admits the next batch only on confirmed mismatch (%s)",
    async (scenario) => {
      const permissionStop = scenario.startsWith("permission");
      const reopenStore = scenario === "restart" || scenario === "permission after reopen";
      const { h, starts, writes, reopen, drain, restore } = await queuedSharedBatches(reopenStore);
      if (permissionStop) {
        approve(h, EDITIONS[0]!, "user", "Approved");
        observedRoles("first", 20);
        observedRoles("second", 30);
      }
      using permission = permissionReader(() => ({
        user: { login: "Approved" },
        role_name: "triage",
        permission: "read",
      }));
      h.ssh.repositoryAudit = async () => {
        if (scenario === "lost audit") throw new Error("connection lost");
        if (scenario === "busy") throw new GhesMigratorBusyError();
        return h.audit(["first", "second"]);
      };
      h.source.readImportedRepository = async (_config, owner, name) => {
        if (scenario === "lost API") throw new Error("connection lost");
        if (scenario === "aborted") activeMigrationRuns.abort("second");
        return { owner, name, type: permissionStop ? "Organization" : "User" };
      };
      try {
        launchGroupedImport(reopenStore ? () => {} : drain);
        while (activeMigrationRuns.isActive("first") || activeMigrationRuns.isActive("next"))
          await Bun.sleep(1);
        for (const id of ["first", "second"])
          expect(getMigration(id)?.state).toBe("reconciliation_required");
        expect(getGhesImportJobByMigrationId("first")).toMatchObject({
          phase: "auditing",
          ghesImportId: GUID,
        });
        if (permissionStop) {
          expect(getMigration("first")?.failureReason).toContain("access on target/second");
          expect(permission).toHaveBeenCalled();
        }
        expect(starts).toEqual(
          scenario === "destination" || (permissionStop && !reopenStore)
            ? ["first", "next"]
            : ["first"],
        );
        const history = getEvents("first");
        const checkpoint = getGhesImportJobByMigrationId("first");
        const released = scenario === "destination" || permissionStop || reopenStore;
        for (let i = 0; i < 2; i++) {
          if (reopenStore) reopen();
          else recoverInterruptedMigrations(getDb());
          drain();
          drain();
          while (activeMigrationRuns.isActive("next")) await Bun.sleep(1);
          expect(starts).toEqual(released ? ["first", "next"] : ["first"]);
          expect(isGhesSlotHeld()).toBe(!released);
          expect(getEvents("first")).toEqual(history);
          expect(getGhesImportJobByMigrationId("first")).toEqual(checkpoint);
          expect(getMigration("second")?.state).toBe("reconciliation_required");
        }
        expect(writes).toEqual(["import"]);
      } finally {
        restore();
      }
    },
  );

  test.each([true, false])(
    "restart after cancellation requires confirmed exporter cleanup (%s)",
    async (confirmed) => {
      const h = await sharedExecutorFixture();
      const previous = setGroupedMemberPolicy(() => true);
      let scanSignal: AbortSignal | undefined;
      h.worker.inspect = async (_jobId, _migrationId, _pollSignal, beginArchiveScan) => {
        scanSignal = beginArchiveScan?.();
        activeMigrationRuns.abort("second");
        scanSignal?.throwIfAborted();
        throw new Error("Expected member cancellation during scan");
      };
      const cleaned: string[] = [];
      h.worker.cleanup = async (job, id) => {
        cleaned.push(job + "/" + id);
        if (!confirmed) throw new Error("unconfirmed");
      };
      try {
        const result = await h.run();
        expect(scanSignal?.aborted).toBe(true);
        expect(cleaned).toEqual(["export/first"]);
        expect(result.state).toBe(confirmed ? "cancelled" : "reconciliation_required");
        h.finish();
        for (const id of ["first", "second"]) updateMigrationState(id, result.state);
        if (confirmed) {
          expect(getGhesImportJobByMigrationId("first")).toBeNull();
          expect(restart("second", {}).state).toBe("queued");
          h.reclaim();
        } else {
          expect(getGhesImportJobByMigrationId("first")?.phase).toBe("exporting");
          expect(() => restart("second", {})).toThrow();
        }
      } finally {
        h.finish();
        setGroupedMemberPolicy(previous);
      }
    },
  );

  test.each([
    "Check cancellation",
    "capacity",
    "export failure",
    "timeout",
    "stop failure",
    "upload",
  ])("%s permits fresh export only after confirmed local cleanup", async (scenario) => {
    const h = await sharedExecutorFixture();
    const previous = setGroupedMemberPolicy(() => true);
    const timeout = process.env.GHES_TARGET_EXPORT_TIMEOUT_MS;
    const inspect = h.worker.inspect;
    const space = h.ssh.availableUploadBytes;
    const stops: string[] = [];
    const cleanups: string[] = [];
    h.worker.cleanup = async (job, owner) => {
      cleanups.push(job + "/" + owner);
      if (scenario === "Check cancellation") activeMigrationRuns.abort("second");
    };
    h.worker.cancel = async (job, owner) => {
      stops.push(job + "/" + owner);
      if (scenario === "stop failure") throw new Error("stop unconfirmed");
    };
    if (scenario === "capacity") h.ssh.availableUploadBytes = async () => 0;
    if (scenario === "export failure")
      h.worker.inspect = async (jobId) => ({ jobId, state: "failed", failureReason: "failed" });
    if (scenario === "timeout" || scenario === "stop failure") {
      process.env.GHES_TARGET_EXPORT_TIMEOUT_MS = "1";
      h.worker.inspect = async (jobId) => ({ jobId, state: "running" });
      h.source.wait = (_ms, signal) => Bun.sleep(5).then(() => signal?.throwIfAborted());
    }
    if (scenario === "upload")
      h.ssh.uploadArchive = async () => {
        throw new Error("lost response");
      };
    try {
      const result = await h.run();
      h.finish();
      for (const id of ["first", "second"]) updateMigrationState(id, result.state);
      if (scenario === "upload" || scenario === "stop failure") {
        expect(result.state).toBe("reconciliation_required");
        expect(getGhesImportJobByMigrationId("first")?.phase).toBe(
          scenario === "upload" ? "transferring" : "exporting",
        );
        expect(() => restart("second", {})).toThrow();
      } else {
        expect(result.state).toBe(scenario === "Check cancellation" ? "cancelled" : "failed");
        expect(cleanups).toContain("export/first");
        if (scenario === "timeout") expect(stops).toEqual(["export/first"]);
        expect(h.calls.some((call) => call.startsWith("ssh.upload"))).toBe(false);
        expect(restart("second", {}).state).toBe("queued");
        h.reclaim();
        delete process.env.GHES_TARGET_EXPORT_TIMEOUT_MS;
        h.worker.inspect = inspect;
        h.worker.cleanup = async () => {};
        h.ssh.availableUploadBytes = space;
        h.worker.submit = async (request) => {
          expect(request.additionalRepositories).toEqual(["group/second"]);
          await h.archive(["first", "second"]);
          return { jobId: "fresh" };
        };
        expect((await h.run()).state).toBe("succeeded");
      }
    } finally {
      if (timeout === undefined) delete process.env.GHES_TARGET_EXPORT_TIMEOUT_MS;
      else process.env.GHES_TARGET_EXPORT_TIMEOUT_MS = timeout;
      h.finish();
      setGroupedMemberPolicy(previous);
    }
  });

  test("restart without the original leader cleans its staging and archive before the new export", async () => {
    const h = await sharedExecutorFixture();
    const previous = setGroupedMemberPolicy(() => true);
    const cleaned: string[] = [];
    h.worker.cleanup = async (job, id) => {
      cleaned.push(job + "/" + id);
    };
    try {
      await h.archive(["second"]);
      expect((await h.run()).state).toBe("failed");
      h.finish();
      expect(restart("second", {}, null, true).state).toBe("queued");
      h.reclaim();
      h.worker.submit = async (req) => {
        expect(req.migrationId).toBe("second");
        expect(req.additionalRepositories).toBeUndefined();
        expect(await Bun.file(h.path).exists()).toBe(false);
        expect(cleaned).toEqual(["export/first", "export/first"]);
        await h.archive(["second"]);
        return { jobId: "next" };
      };
      h.ssh.repositoryAudit = async () => h.audit(["second"]);
      expect((await h.run()).state).toBe("succeeded");
      expect(getMigration("first")?.state).toBe("failed");
      expect(getGhesImportJobByMigrationId("first")).toBeNull();
    } finally {
      h.finish();
      setGroupedMemberPolicy(previous);
    }
  });
});

test("a malformed shared export records a safe failure on every member before upload", async () => {
  const h = await sharedExecutorFixture();
  try {
    await Bun.write(h.path, "not a gzip stream");
    expect((await h.run()).state).toBe("failed");
    expect(groupedArchiveFailures("first").every((row) => !row.missing)).toBe(true);
    for (const id of ["first", "second"]) {
      expect(getMigration(id)?.failureReason).toContain("could not be read");
      expect(getEvents(id).filter((event) => event.eventType === "failure")).toHaveLength(1);
    }
    expect(h.calls).not.toContainEqual(expect.stringContaining("ssh.upload"));
  } finally {
    h.finish();
  }
});

test("shared source-lock requests stop before exporter submission", async () => {
  const h = await sharedExecutorFixture();
  try {
    getDb().run(`UPDATE migrations SET request_options='{"archiveSource":true}' WHERE id='second'`);
    await expect(h.run()).rejects.toThrow("cannot lock source");
    expect(getGhesImportJobByMigrationId("first")).toBeNull();
  } finally {
    h.finish();
  }
});

describe("standalone archive review", () => {
  test.each(EDITIONS.slice(0, 3))(
    "$name keeps and continues the same local export",
    async (edition) => {
      const h = harness(edition, "standalone", ["user", "team"]);
      const path = join(scratch, "standalone.tar.gz");
      const bytes = Bun.gzipSync(
        await new Bun.Archive({
          "organizations_1.json": JSON.stringify([{ url: edition.organization }]),
          "repositories_1.json": JSON.stringify([
            { url: edition.repository, owner: edition.organization, private: true },
          ]),
          "users_1.json": JSON.stringify([{ url: edition.user }]),
          "teams_1.json": JSON.stringify([{ url: edition.team }]),
        }).bytes(),
      );
      await Bun.write(path, bytes);
      const digest = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
      let exports = 0;
      h.source.createWorker = () => ({
        submit: async () => {
          exports++;
          return { jobId: "export" };
        },
        inspect: async (jobId) => ({
          jobId,
          state: "succeeded",
          archive: { path, sha256: digest },
        }),
        cancel: async () => {},
        cleanup: async () => {},
      });
      const stopped = await h.run();
      expect(stopped.state).toBe("reconciliation_required");
      expect(stopped.failureReason).toContain("jsmith");
      expect(stopped.failureReason).toContain("project_admin_access");
      expect(getGhesImportJobByMigrationId(h.record.id)).toMatchObject({
        phase: "archive_review",
        archivePath: path,
        archiveSha256: digest,
        ghesImportId: null,
      });
      expect(h.calls).toEqual([]);
      expect(isGhesSlotHeld()).toBe(false);
      expect(continueArchiveReview(h.record.id, () => true)).toBe(false);
      approve(h, edition, "user", "approved-user");
      approve(h, edition, "team", "approved-team");
      expect(continueArchiveReview(h.record.id, () => false)).toBe(false);
      const saved = {
        GHES_TARGET_URL: process.env.GHES_TARGET_URL,
        GHES_TARGET_ID: process.env.GHES_TARGET_ID,
        GHES_TARGET_ORGS: process.env.GHES_TARGET_ORGS,
      };
      try {
        process.env.GHES_TARGET_ID = "ghes";
        process.env.GHES_TARGET_ORGS = "target";
        process.env.GHES_TARGET_URL = h.record.targetApiUrl;
        getDb()
          .query("UPDATE migrations SET request_options = ? WHERE id = ?")
          .run(
            JSON.stringify({ targetProfileId: "ghes", targetOrg: "target", targetRepo: "project" }),
            h.record.id,
          );
        insertSavedMigration({ ...h.record, id: "busy", state: "running" });
        expect(continueArchiveReview(h.record.id, () => true)).toBe(true);
        expect(getMigration(h.record.id)?.state).toBe("queued");
        expect(h.calls).toEqual([]);
        recoverInterruptedMigrations(getDb());
        expect(getMigration(h.record.id)?.state).toBe("queued");
        activeMigrationRuns.dropQueued(h.record.id);
        updateMigrationState(h.record.id, "pending");
        h.ssh.uploadArchive = async (archive) => {
          expect(archive).toBe(path);
          expect(await Bun.file(archive).bytes()).toEqual(bytes);
          h.calls.push("upload");
          return "/remote/archive.tar.gz";
        };
        const space = h.ssh.availableUploadBytes;
        h.ssh.availableUploadBytes = async () => {
          getDb().run("DELETE FROM migration_identity_mappings WHERE source_kind LIKE '%:team'");
          return 1e9;
        };
        expect(await h.run()).toMatchObject({ state: "reconciliation_required" });
        expect(h.calls).not.toContain("upload");
        h.ssh.availableUploadBytes = space;
        approve(h, edition, "team", "approved-team");
        updateMigrationState(h.record.id, "pending");
        expect(await h.run()).toMatchObject({ state: "succeeded" });
        expect(exports).toBe(1);
        expect(h.calls.filter((call) => call === "upload")).toHaveLength(1);
      } finally {
        for (const [key, value] of Object.entries(saved)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
    },
  );
});

test.each(
  [false, true].flatMap((grouped) =>
    ["collision", "suffixed", "merge"].map((scenario) => ({ grouped, scenario })),
  ),
)("Bitbucket team outcome $scenario (grouped=$grouped)", async ({ grouped, scenario }) => {
  const edition = EDITIONS[2]!;
  const group = grouped ? await sharedExecutorFixture(edition) : undefined;
  const h = group ?? harness(edition, scenario, ["team"]);
  approve(h, edition, "team", NAME.team, scenario === "merge" ? "map" : "create");
  h.source.targetTeamExists = async () => false;
  h.source.createSshClient = () => h.ssh;
  let teamOwner = "";
  if (scenario === "suffixed")
    teamOwner = await addTeamManifest(
      group?.path ?? join(scratch, h.record.id + ".tar.gz"),
      edition,
      NAME.team,
      edition.repository,
      false,
    );
  const second = edition.team.replace(/#.*$/, "#PROF02");
  const original = h.ssh.mappingRecords;
  let imported = false;
  let mapped = false;
  h.ssh.map = async () => {
    mapped = true;
    return EMPTY;
  };
  let unlocked = false;
  h.ssh.import = async () => {
    imported = true;
    return EMPTY;
  };
  h.ssh.unlock = async () => {
    unlocked = true;
    return EMPTY;
  };
  h.ssh.mappingRecords = async (...args) => {
    const rows = await original(...args);
    if (imported)
      rows.stdout =
        "model_name,source_url,target_url,state\n" +
        (scenario === "merge"
          ? [edition.team, second]
              .map((source) => `team,${source},${TARGET.team},merged\n`)
              .join("")
          : `team,${edition.team},${TARGET.team}-1,imported\n`);
    else {
      if (grouped) rows.stdout += `team,${edition.team},,exported\n`;
      if (scenario !== "suffixed") rows.stdout += `team,${second},,exported\n`;
    }
    if (mapped && !imported) {
      if (scenario === "suffixed")
        rows.stdout =
          rows.stdout.replace(/^organization,.*\n/gm, "") +
          `organization,${teamOwner},https://ghes.example/target,map\n`;
      rows.stdout = rows.stdout
        .replaceAll(
          /(team,[^,]+),,exported/g,
          `$1,${scenario === "merge" ? TARGET.team : TARGET.team.replace("/target/", "/exported-source/")},${scenario === "merge" ? "merge" : "import"}`,
        )
        .replace("recommended_action", "state");
    }
    return rows;
  };
  const result = await h.run().finally(() => group?.finish());
  expect(unlocked).toBe(scenario === "merge");
  expect(imported).toBe(scenario !== "collision");
  if (scenario === "merge") expect(result.state).toBe("succeeded");
  if (!imported) expect(result.failureReason).toContain("Multiple archived teams");
  if (scenario === "suffixed") {
    expect(result.state).toBe("reconciliation_required");
    expect(getGhesImportJobByMigrationId(grouped ? "first" : h.record.id)).toMatchObject({
      phase: "auditing",
      ghesImportId: GUID,
    });
  }
});

test.each([false, true])("rejected map row stops before import (grouped=%s)", async (grouped) => {
  const edition = EDITIONS[0]!;
  const group = grouped ? await sharedExecutorFixture(edition) : undefined;
  const h = group ?? harness(edition, "rejected-row", ["user"]);
  approve(h, edition, "user", "existing");
  h.conflicts.push(HEADER + conflictRow(edition, "user"));
  h.ssh.map = async (guid, mapping) => {
    const number = mapping.split("\n").findIndex((row) => row.startsWith("user,")) + 1;
    const client = new GhesSshClient(
      { remoteDirectory: "/remote" } as never,
      byteConnection(() => ({
        stdout: [utf8("No records processed.")],
        stderr: [utf8(`row ${number}: couldn't map private-appliance-output`)],
        exit: grouped ? 1 : 0,
      })) as never,
    );
    await client.connect();
    try {
      return await client.map(guid, mapping);
    } finally {
      client.disconnect();
    }
  };
  const result = await h.run().finally(() => group?.finish());
  expect(result.state).toBe("reconciliation_required");
  expect(result.failureReason).toContain("jsmith");
  expect(result.failureReason).not.toContain("private-appliance-output");
  expect(h.calls.some((call) => call.startsWith("ssh.import"))).toBe(false);
  expect(getGhesImportJobByMigrationId(grouped ? "first" : h.record.id)?.ghesImportId).toBe(GUID);
});

test("requested target URL with import action cannot confirm an existing user", async () => {
  const edition = EDITIONS[0]!;
  const h = harness(edition, "audit-action", ["user"]);
  approve(h, edition, "user", "existing");
  h.source.createSshClient = () => h.ssh;
  const records = h.ssh.mappingRecords;
  h.ssh.mappingRecords = async (...args) => {
    const result = await records(...args);
    return {
      ...result,
      stdout: result.stdout.replace(
        edition.user + ",,exported",
        edition.user + ",https://ghes.example/existing,import",
      ),
    };
  };
  const result = await h.run();
  expect(result.state).toBe("reconciliation_required");
  expect(result.failureReason).toContain("jsmith");
  expect(h.calls.some((call) => call.startsWith("ssh.import"))).toBe(false);
});

test.each(
  [EDITIONS[0]!, EDITIONS[2]!].flatMap((edition) =>
    [true, false].flatMap((grouped) =>
      [
        "matching readback",
        "absent suspended",
        "lookup failed",
        "wrong pending owner",
        "wrong pending slug",
        "wrong mapped org",
        "wrong source org",
        "wrong org state",
        "duplicate org row",
        "missing org row",
        "missing archived owner",
        "duplicate archived owner",
        "duplicate archived team",
        "wrong-archive-slug",
        "member",
        "access",
        "unknown",
      ]
        .concat(
          edition.provider === "gitlab" && grouped
            ? ["GitLab group URL", "wrong GitLab group URL"]
            : [],
        )
        .map((scenario) => ({
          edition: scenario.includes("GitLab group URL")
            ? {
                ...edition,
                team: `${new URL(edition.apiUrl).origin}/groups/group/teams/${NAME.team}`,
              }
            : edition,
          grouped,
          scenario,
        })),
    ),
  ),
)(
  "$edition.name team create $scenario (grouped=$grouped)",
  async ({ edition, grouped, scenario }) => {
    const group = grouped ? await sharedExecutorFixture(edition) : undefined;
    const h = group ?? harness(edition, "create", ["team", "user"]);
    approve(h, edition, "user", "mapped-member");
    if (scenario.includes("GitLab group URL")) {
      saveApprovedMapping({
        targetApiUrl: h.record.targetApiUrl,
        targetOrg: h.record.targetOrg,
        sourceKind: sourceKind(edition, "team"),
        sourceIdentity: mappingKey(edition.apiUrl, `group/teams/${NAME.team}`),
        targetLogin: NAME.team,
        decision: "create",
      });
    } else approve(h, edition, "team", NAME.team, "create");
    const repo = grouped
      ? new URL(edition.apiUrl).origin +
        (edition.provider === "gitlab" ? "/group/second" : "/projects/group/repos/second")
      : edition.repository;
    const owner = await addTeamManifest(
      group?.path ?? join(scratch, "create.tar.gz"),
      edition,
      scenario === "wrong-archive-slug" ? "other" : NAME.team,
      repo,
      true,
      scenario,
    );
    const original = h.ssh.mappingRecords;
    let mapped = false,
      imported = false,
      unlocked = false,
      read = false;
    h.source.createSshClient = () => h.ssh;
    h.source.targetTeamExists = async () => false;
    const sourceUnlocks: string[] = [];
    h.source.sourceWasLocked = async () => false;
    h.source.unlockSource = async (migration) => {
      sourceUnlocks.push(migration.id);
    };
    h.ssh.map = async (_, csv) => {
      expect(csv).not.toMatch(/^team,/m);
      mapped = true;
      return EMPTY;
    };
    h.ssh.mappingRecords = async (...args) => {
      expect(args[0]).toBe(GUID);
      const rows = await original(...args);
      const prefix =
        rows.stdout
          .split("\n")
          .filter((row) => row && !/^(organization|team|user),/.test(row))
          .join("\n")
          .replace("recommended_action", "state") + "\n";
      const orgRow = `organization,${mapped && scenario === "wrong source org" ? owner + "-other" : owner},https://ghes.example/${scenario === "wrong mapped org" ? "other" : "target"},${scenario === "wrong org state" ? "import" : "map"}\n`;
      let url = TARGET.team;
      if (!imported && scenario !== "wrong pending owner")
        url = url.replace(
          "/target/",
          scenario === "GitLab group URL" ? "/group/" : "/exported-source/",
        );
      if (scenario === "wrong pending slug") url += "-1";
      return {
        stdout:
          prefix +
          (scenario === "missing org row"
            ? ""
            : orgRow.repeat(scenario === "duplicate org row" ? 2 : 1)) +
          `user,${edition.user},${mapped ? "https://ghes.example/mapped-member,map" : ",exported"}\nteam,${edition.team},${mapped ? url : ""},${imported ? "imported" : mapped ? "import" : "exported"}\n`,
        stderr: "",
      };
    };
    h.ssh.import = async () => {
      imported = true;
      return EMPTY;
    };
    h.ssh.unlock = async () => {
      unlocked = true;
      return EMPTY;
    };
    using lookup = spyOn(github, "createSingleClient").mockReturnValue({
      users: {
        getByUsername: async ({ username }: { username: string }) => {
          expect(imported).toBe(true);
          if (scenario === "lookup failed") throw new Error("read failed");
          return {
            data: {
              login: username,
              type: "User",
              suspended_at: scenario === "absent suspended" ? "2026-01-01" : null,
            },
          };
        },
      },
    } as unknown as ReturnType<typeof github.createSingleClient>);
    h.source.readCreatedTeam = async (_, org, slug) => {
      expect(imported).toBe(true);
      read = true;
      if (scenario === "unknown") throw new Error("unavailable");
      return {
        org,
        slug,
        name: "Target Team",
        members: ["member", "absent suspended", "lookup failed"].includes(scenario)
          ? []
          : ["member/mapped-member"],
        repositories: [
          `target/${grouped ? "second" : "project"}/${scenario === "access" ? "admin" : "push"}`,
        ],
      };
    };
    const result = await h
      .run()
      .then((result) => {
        group?.settle(result);
        return result;
      })
      .finally(() => group?.finish());
    if (group && imported && !unlocked)
      expect(isGhesSlotHeld()).toBe(scenario === "unknown" || scenario === "lookup failed");
    expect(imported).toBe(
      [
        "matching readback",
        "GitLab group URL",
        "member",
        "access",
        "unknown",
        "absent suspended",
        "lookup failed",
      ].includes(scenario),
    );
    expect(read).toBe(imported);
    expect(unlocked).toBe(
      ["matching readback", "absent suspended", "GitLab group URL"].includes(scenario),
    );
    if (scenario === "absent suspended") {
      expect(lookup).toHaveBeenCalled();
      for (const id of grouped ? ["first", "second"] : [h.record.id])
        expect(getEvents(id).map(describeLogEvent)).toContain(
          "Team membership not confirmed for mapped-member in Target Team (left the company; GHES does not show suspended members).",
        );
    }
    if (!grouped && scenario === "duplicate archived owner") {
      expect(mapped).toBe(false);
      expect(result.failureReason).toContain("wasn't uploaded");
      expect(sourceUnlocks).toEqual([h.record.id]);
      return;
    }
    if (!grouped) expect(sourceUnlocks).toEqual(unlocked ? [h.record.id] : []);
    if (unlocked) expect(result.state).toBe("succeeded");
    else if (imported) expect(result.state).toBe("reconciliation_required");
    else expect(result.failureReason).toContain("Nothing was imported");
  },
);

test.each(["ghost", "jsmith"])(
  "applies the admitted policy as plain map to %s and honors a later manual override",
  async (target) => {
    const edition = EDITIONS[0]!;
    for (const override of [false, true]) {
      const h = harness(edition, `policy-${target}-${override}`, ["user"]);
      const options = JSON.stringify({
        policyPeople: [[mappingKey(edition.apiUrl, NAME.user), target]],
      });
      getDb().run("UPDATE migrations SET request_options=? WHERE id=?", [options, h.record.id]);
      if (override) approve(h, edition, "user", "operator-choice");
      const maps: string[] = [];
      h.ssh.map = async (_guid, csv) => {
        maps.push(csv);
        return EMPTY;
      };
      expect((await h.run()).state).toBe("succeeded");
      expect(maps.join("")).toContain(
        `user,${edition.user},https://ghes.example/${override ? "operator-choice" : target},map`,
      );
    }
  },
);

test.each([null, "today"])(
  "rechecks the admitted same-login suspension before mapping (%s)",
  async (suspended_at) => {
    const edition = EDITIONS[0]!;
    const h = harness(edition, "recheck-suspended", ["user"]);
    const options = JSON.stringify({
      policyPeople: [[mappingKey(edition.apiUrl, NAME.user), "JSmith"]],
    });
    getDb().run("UPDATE migrations SET request_options=? WHERE id=?", [options, h.record.id]);
    delete h.source.verifyTargetUser;
    using lookup = spyOn(github, "createSingleClient").mockReturnValue({
      users: {
        getByUsername: async () => ({ data: { type: "User", login: "jsmith", suspended_at } }),
      },
    } as unknown as ReturnType<typeof github.createSingleClient>);
    const result = await h.run();
    expect(lookup).toHaveBeenCalled();
    expect(result.state).toBe(suspended_at ? "succeeded" : "reconciliation_required");
    if (!suspended_at) {
      expect(result.failureReason).toContain("no longer confirms the suspended account");
      expect(h.calls.some((call) => call.startsWith("ssh.import@"))).toBe(false);
    }
  },
);

function delegatePerson(edition: Edition) {
  getDb().run(
    "UPDATE migrations SET owner_user_id='operator',request_options=json_set(request_options,'$.assignedPeople',json(?))",
    [JSON.stringify([[mappingKey(edition.apiUrl, NAME.user), "delegate"]])],
  );
}
for (const edition of [EDITIONS[0]!, EDITIONS[2]!]) {
  test(`${edition.name} delegated person imports only while no team is reported`, async () => {
    const h = harness(edition, "safe", ["user"]);
    delegatePerson(edition);
    expect((await h.run()).state).toBe("succeeded");
    expect(h.calls).toContainEqual(expect.stringContaining("source.verify delegate"));
    expect(listIdentityMappings(h.record.targetApiUrl, h.record.targetOrg)).toEqual([]);
  });
  test(`${edition.name} delegated person stops when a later conflict reveals a team`, async () => {
    const h = harness(edition, "late", ["user"]);
    delegatePerson(edition);
    approve(h, edition, "team", NAME.team);
    h.conflicts.push(HEADER + conflictRow(edition, "team"));
    expect((await h.run()).failureReason).toContain("administrator");
    expect(h.calls.filter((c) => c.startsWith("ssh.map@"))).toHaveLength(1);
    expect(h.calls.some((c) => c.startsWith("ssh.import"))).toBe(false);
  });
  test.each(["create", "map"] as const)(
    edition.name + " delegated person stops before upload on archived team %s",
    async (decision) => {
      const h = harness(edition, "drift", ["user", "team"]);
      delegatePerson(edition);
      approve(h, edition, "team", NAME.team, decision);
      await addTeamManifest(join(scratch, "drift.tar.gz"), edition, NAME.team);
      const stopped = await h.run();
      expect(stopped.failureReason).toContain("administrator");
      expect(h.calls).toEqual([]);
      expect(getGhesImportJobByMigrationId("drift")?.phase).toBe("archive_review");
    },
  );
  test(edition.name + " delegated person stops on a prepared team before mapping", async () => {
    const h = harness(edition, "prepared", ["user", "team"]);
    delegatePerson(edition);
    approve(h, edition, "team", NAME.team);
    const result = await h.run();
    expect(result.failureReason).toContain("administrator");
    expect(h.calls.some((c) => c.startsWith("ssh.map@") || c.startsWith("ssh.import"))).toBe(false);
    expect(getGhesImportJobByMigrationId("prepared")?.ghesImportId).toBe(GUID);
    updateMigrationState("prepared", "running");
    const recovered = await resumeExporterGhesMigration(
      getMigration("prepared")!,
      insertEvent,
      undefined,
      h.source,
    );
    expect(recovered.failureReason).toContain("administrator");
    expect(h.calls.some((c) => c.startsWith("ssh.map@") || c.startsWith("ssh.import"))).toBe(false);
    approve(h, edition, "user", "approved-user");
    updateMigrationState("prepared", "pending");
    expect((await h.run()).state).toBe("succeeded");
    expect(h.calls.filter((c) => c.startsWith("ssh.prepare"))).toHaveLength(1);
  });
  test(edition.name + " delegated person stops when shared archive contains a team", async () => {
    const h = await sharedExecutorFixture(edition);
    try {
      delegatePerson(edition);
      approve(h, edition, "team", NAME.team);
      await h.archive(["first", "second"], {
        url: edition.team,
        members: [{ user: edition.user }],
      });
      const result = await h.run();
      expect(result.failureReason).toContain("administrator");
      expect(savedReviewStatus(getMigration("first")!)).toBe("awaiting_decisions");
      approve(h, edition, "user", "approved-user");
      expect(savedReviewStatus(getMigration("first")!)).toBe("ready");
      expect(h.calls).toEqual([]);
    } finally {
      h.finish();
    }
  });
}

test("a local mapping reader cannot hide a prepared Bitbucket team from a delegated mapping", async () => {
  const edition = EDITIONS[2]!;
  const h = harness(edition, "prepared-local", ["user", "team"]);
  delegatePerson(edition);
  approve(h, edition, "team", NAME.team);
  h.source.localMappingRecords = async () =>
    HEADER + `repository,${edition.repository},,rename\nuser,${edition.user},,exported\n`;
  expect((await h.run()).failureReason).toContain("administrator");
  expect(h.calls.some((c) => c.startsWith("ssh.map@") || c.startsWith("ssh.import"))).toBe(false);
});

function observedRoles(id: string, level: number, name = NAME.user) {
  const m = getMigration(id)!;
  const evidence = {
    runId: "profile-" + id,
    sourceApiUrl: m.sourceApiUrl,
    path: m.sourceOrg + "/" + m.sourceRepo,
    roles: {
      kind: "at-least",
      records: [{ sourceIdentity: mappingKey(m.sourceApiUrl, name), level }],
    },
  };
  getDb().run("UPDATE migrations SET gitlab_roles=? WHERE id=?", [JSON.stringify(evidence), id]);
}

function permissionReader(read: (repo: string, login: string) => unknown) {
  return spyOn(github, "createSingleClient").mockReturnValue({
    repos: {
      getCollaboratorPermissionLevel: async ({
        repo,
        username,
        owner,
        request,
      }: {
        repo: string;
        username: string;
        owner: string;
        request: RequestInit;
      }) => {
        if (owner !== "target" || request.redirect !== "error") throw new Error("wrong request");
        return { status: 200, data: read(repo, username) };
      },
    },
  } as unknown as ReturnType<typeof github.createSingleClient>);
}

for (const grouped of [false, true]) {
  test.each(["write", "admin", "triage", "custom", "unavailable", "wrong user", "inconsistent"])(
    "GitLab minimum role before unlock: %s (grouped=" + grouped + ")",
    async (scenario) => {
      const edition = EDITIONS[0]!;
      const shared = grouped ? await sharedExecutorFixture() : undefined;
      const h = shared ?? harness(edition, "single", ["user"]);
      const id = grouped ? "first" : "single";
      approve(h, edition, "user", "Approved");
      if (grouped) observedRoles("first", 20);
      observedRoles(grouped ? "second" : id, 30);
      getDb().run(
        "UPDATE migrations SET request_options=json_set(request_options,'$.policyPeople',json(?))",
        [JSON.stringify([[mappingKey(edition.apiUrl, NAME.user), "ghost"]])],
      );
      const calls: string[] = [];
      h.ssh.unlock = async () => {
        calls.push("unlock");
        return EMPTY;
      };
      using _read = permissionReader((repo, login) => {
        calls.push(repo + "/" + login + "@" + getGhesImportJobByMigrationId(id)?.phase);
        if (repo !== "first" && scenario === "unavailable")
          throw new Error("private provider detail");
        const role =
          repo === "first"
            ? "triage"
            : scenario === "wrong user" || scenario === "inconsistent"
              ? "write"
              : scenario;
        return {
          user: { login: repo !== "first" && scenario === "wrong user" ? "other" : "approved" },
          role_name: role,
          permission:
            role === "triage" || scenario === "inconsistent"
              ? "read"
              : role === "admin"
                ? "admin"
                : "write",
        };
      });
      try {
        const result = await h.run();
        const success = ["write", "admin"].includes(scenario);
        expect(result.state).toBe(success ? "succeeded" : "reconciliation_required");
        const repo = grouped ? "second" : "project";
        expect(calls).toEqual([
          ...(grouped ? ["first/Approved@auditing"] : []),
          repo + "/Approved@auditing",
          ...(success ? ["unlock"] : []),
        ]);
        if (!success) {
          expect(result.failureReason).toContain("target/" + repo);
          expect(result.failureReason).toContain("Approved");
          expect(result.failureReason).toContain("Write");
          expect(result.failureReason).not.toContain("private provider detail");
          expect(getGhesImportJobByMigrationId(id)).toMatchObject({
            phase: "auditing",
            ghesImportId: GUID,
            failureReason: result.failureReason,
          });
        }
      } finally {
        shared?.finish();
      }
    },
  );
}

test.each([
  "ghost",
  "suspended",
  "minimal",
  "missing",
  "unavailable",
  "crossed",
  "unknown",
  "unmapped",
])("GitLab role applicability: %s", async (scenario) => {
  const edition = EDITIONS[1]!;
  const h = harness(edition, "scope");
  observedRoles("scope", scenario === "minimal" ? 5 : scenario === "unknown" ? 25 : 30);
  if (["ghost", "suspended"].includes(scenario))
    getDb().run(
      "UPDATE migrations SET request_options=json_set(request_options,'$.policyPeople',json(?))",
      [
        JSON.stringify([
          [mappingKey(edition.apiUrl, NAME.user), scenario === "ghost" ? "ghost" : "former"],
        ]),
      ],
    );
  else if (!["minimal", "unmapped"].includes(scenario)) approve(h, edition, "user", "mapped");
  if (scenario === "missing") getDb().run("UPDATE migrations SET gitlab_roles=NULL");
  if (scenario === "unavailable")
    getDb().run("UPDATE migrations SET gitlab_roles=json_set(gitlab_roles,'$.roles',json(?))", [
      JSON.stringify({ kind: "unavailable", reason: "forbidden" }),
    ]);
  if (scenario === "crossed")
    getDb().run("UPDATE migrations SET gitlab_roles=json_set(gitlab_roles,'$.path','group/other')");
  using request = permissionReader(() => {
    throw new Error("Unexpected read");
  });
  const unlock = spyOn(h.ssh, "unlock");
  const result = await h.run();
  const exempt = ["ghost", "suspended", "minimal"].includes(scenario);
  expect(result.state).toBe(exempt ? "succeeded" : "reconciliation_required");
  expect(request).not.toHaveBeenCalled();
  expect(unlock).toHaveBeenCalledTimes(exempt ? 1 : 0);
  if (!exempt) expect(result.failureReason).toContain("access on target/project");
});

test.each(["auditing", "unlocking"])(
  "recovery from %s cannot substitute today's approvals",
  async (phase) => {
    const edition = EDITIONS[0]!;
    const h = harness(edition, "resume");
    observedRoles("resume", 30);
    approve(h, edition, "user", "before");
    using request = permissionReader(() => ({
      role_name: "read",
      permission: "read",
      user: { login: "before" },
    }));
    const unlock = spyOn(h.ssh, "unlock");
    expect((await h.run()).state).toBe("reconciliation_required");
    getDb().run("DELETE FROM migration_identity_mappings");
    approve(h, edition, "user", "after");
    getDb().run("UPDATE ghes_import_jobs SET phase=?", [phase]);
    const recovered = await resumeExporterGhesMigration(
      getMigration("resume")!,
      insertEvent,
      undefined,
      h.source,
    );
    expect(recovered.state).toBe("reconciliation_required");
    expect(recovered.failureReason).toContain("original user mapping");
    if (phase === "unlocking") expect(recovered.failureReason).toContain("unconfirmed unlock");
    expect(getGhesImportJobByMigrationId("resume")).toMatchObject({ phase, ghesImportId: GUID });
    expect(request).toHaveBeenCalledTimes(1);
    expect(unlock).not.toHaveBeenCalled();
    expect(h.calls.filter((c) => c.startsWith("ssh.import"))).toHaveLength(1);
  },
);

test("GitLab permission verification uses the configured GHES endpoint and a read-only request", async () => {
  const edition = EDITIONS[0]!;
  const h = harness(edition, "read");
  observedRoles("read", 40);
  approve(h, edition, "user", "mapped");
  const config = h.source.getConfig("ghes", edition.apiUrl);
  h.source.getConfig = () => ({ ...config, siteAdminToken: Bun.randomUUIDv7() });
  using send = spyOn(globalThis, "fetch").mockResolvedValue(
    Response.json({ user: { login: "mapped" }, permission: "write", role_name: "maintain" }),
  );
  const result = await h.run();
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0]?.[0]).toBe(
    "https://ghes.example/api/v3/repos/target/project/collaborators/mapped/permission",
  );
  expect(send.mock.calls[0]?.[1]).toMatchObject({ method: "GET", redirect: "error" });
  expect(result.state).toBe("succeeded");
});
