import { releaseStaging, reserveStaging } from "$lib/server/migrate/exporters/staging";
import { afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { scanExporterArchive } from "$lib/server/migrate/exporters/archive-credential";
import { lstat, mkdtempDisposable, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { ConnectConfig } from "ssh2";
import type { Migration } from "$lib/migrate/types";
import { validateAuthAvailable } from "$lib/server/application/migration-policy";
import { closeStore, getDb, initStore } from "$lib/server/core/db";
import { requireMigrationTargetProfile } from "$lib/server/core/targets";
import { insertEvent } from "$lib/server/migrate/database/events";
import { saveApprovedMapping } from "$lib/server/migrate/database/identity-mappings.fixture";
import { mappingKey } from "$lib/source/mapping-key";
import { emptyGitLabRoles } from "$lib/server/migrate/database/saved-destination.fixture";
import { getMigration, insertMigration } from "$lib/server/migrate/database/migrations";
import { migrateStore } from "$lib/server/migrate/database/schema";
import { __setGitLabToGhesDependenciesForTests } from "$lib/server/migrate/executors/gitlab-to-ghes";
import { createRunningMigration } from "$lib/server/migrate/executors/native-to-ghec";
import { getRegisteredMigrationExecutor } from "$lib/server/migrate/executors/registry";
import type { DockerExporterDependencies } from "$lib/server/migrate/exporters/docker";
import { GitLabExporterWorker } from "$lib/server/migrate/exporters/gitlab";
import { GhesSshClient } from "$lib/server/migrate/ghes/ssh";
import { restart } from "$lib/server/migrate/manager";
import { targetCountDependencies } from "$lib/server/migrate/target-counts";
import { activeMigrationRuns } from "$lib/server/migrate/runs/active";
import { createMigrationRunFinisher } from "$lib/server/migrate/runs/finish";
import { recoverMigrationRuns } from "$lib/server/migrate/runs/recovery";
import { MigrationRetired } from "$lib/server/migrate/runs/retirement";
import { requestForMigration, serializeRequestOptions } from "$lib/server/migrate/validate";
import { GitLabClient } from "$lib/server/source/gitlab/client";
import { collectGitLabApprovalRuleMetric } from "$lib/server/source/gitlab/metrics/approval-rules.collector";
import {
  archivedRefs,
  type GhesTier,
  ghesArchive,
  ghesTiers,
  projectPath,
  projectResponse,
  projectWebUrl,
} from "./ghes-migration.fixture";
import { makeFixtureBundle } from "./self-managed-migration.fixture";

// Synthetic GHES fixture set v1: hand-authored GitLab, gl-exporter and ghe-migrator
// exchanges, no recorded provider responses, and no request leaves the process. The
// executor, exporter worker, SSH client, recovery policy and SQLite store are real; only
// the GitLab fetch, the container runtime CLI and the SSH transport are synthetic. These
// tests describe the dashboard's side of the route. They are not provider verification.

const sourceToken = "synthetic-gitlab-auth";
const adminToken = "synthetic-ghes-admin-auth";
const sshKey = "-----BEGIN PRIVATE KEY-----\nsynthetic-ssh-key\n-----END PRIVATE KEY-----";
const hostKey = Buffer.from("synthetic-ghes-host-key");
const hostFingerprint = createHash("sha256").update(hostKey).digest("base64").replace(/=+$/, "");
const ghesWeb = "https://ghes.example.invalid";
const targetOrg = "fixture-target";
const targetRepo = "imported-widget";
const ENV_KEYS = [
  "GITLAB_SOURCE_URL",
  "GITLAB_CLOUD_SOURCE_TOKEN",
  "GITLAB_CLOUD_SOURCE_USERNAME",
  "GITLAB_CLOUD_SOURCE_GROUPS",
  "GITHUB_CLOUD_SOURCE_TOKEN",
  "GITHUB_CLOUD_SOURCE_ORGS",
  "GITLAB_SOURCE_TOKEN",
  "GITLAB_SOURCE_USERNAME",
  "GITLAB_SOURCE_GROUPS",
  "GITLAB_EXPORTER_IMAGE",
  "EXPORTER_RUNTIME",
  "EXPORTER_ARCHIVE_VOLUME",
  "ARCHIVE_DIR",
  "GHES_TARGET_ID",
  "GHES_TARGET_URL",
  "GHES_TARGET_USERNAME",
  "GHES_TARGET_TOKEN",
  "GHES_TARGET_SSH_HOST",
  "GHES_TARGET_SSH_PRIVATE_KEY",
  "GHES_TARGET_SSH_HOST_KEY_SHA256",
] as const;
const saved = new Map<string, string | undefined>();
let bundle: Buffer;

beforeAll(async () => {
  bundle = await makeFixtureBundle();
});
beforeEach(() => {
  for (const key of ENV_KEYS) saved.set(key, process.env[key]);
  initStore(":memory:", [migrateStore]);
});
afterEach(() => {
  closeStore();
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  saved.clear();
});

function configure(tier: GhesTier, archiveDirectory: string): void {
  const prefix = tier.hosting === "cloud" ? "GITLAB_CLOUD_SOURCE" : "GITLAB_SOURCE";
  if (tier.hosting !== "cloud") process.env.GITLAB_SOURCE_URL = tier.origin;
  Object.assign(process.env, {
    [`${prefix}_TOKEN`]: sourceToken,
    [`${prefix}_USERNAME`]: "migration-user",
    [`${prefix}_GROUPS`]: tier.namespace.split("/")[0],
    GITLAB_EXPORTER_IMAGE: "gh-migrate/gl-exporter:synthetic",
    EXPORTER_RUNTIME: "docker",
    EXPORTER_ARCHIVE_VOLUME: "gh-migrate-archives",
    ARCHIVE_DIR: archiveDirectory,
    GHES_TARGET_ID: "ghes",
    GHES_TARGET_URL: ghesWeb,
    GHES_TARGET_USERNAME: "site-admin",
    GHES_TARGET_TOKEN: adminToken,
    GHES_TARGET_SSH_PRIVATE_KEY: sshKey,
    GHES_TARGET_SSH_HOST_KEY_SHA256: `SHA256:${hostFingerprint}`,
  });
  delete process.env.GHES_TARGET_SSH_HOST;
}

type Boundary = [
  operation: string,
  step: string | null,
  phase: string | null,
  exporterJobId: string | null,
  guid: string | null,
];
type CommandResult = { stdout: string } | "lost" | "retire";

interface Behavior {
  /** Response for one appliance command; undefined uses the default ghe-migrator reply. */
  appliance?: (operation: string, attempt: number) => CommandResult | undefined;
  /** Throws instead of answering the source unlock request. */
  unlockLost?: boolean;
  /** Omits the documented `archived` attribute from the project response. */
  omitArchived?: boolean;
}

const CSV_HEADER = "model_name,source_url,target_url,recommended_action";

/** A synthetic appliance: an ssh2-shaped connection whose commands answer like ghe-migrator. */
class SyntheticAppliance extends EventEmitter {
  readonly connections: { host?: string; port?: number; username?: string; pinned: boolean }[] =
    [];
  readonly commands: string[] = [];
  readonly maps: string[] = [];
  readonly uploads: { path: string; bytes: Uint8Array }[] = [];
  readonly #attempts = new Map<string, number>();
  #mapped = false;

  constructor(
    readonly guid: string,
    readonly tier: GhesTier,
    readonly record: (operation: string) => void,
    readonly behavior: Behavior,
    readonly retire: () => void,
  ) {
    super();
  }

  connect(options: ConnectConfig): this {
    const verify = options.hostVerifier as (key: Buffer) => boolean;
    const pinned = verify(hostKey);
    this.connections.push({
      host: options.host,
      port: options.port,
      username: options.username,
      pinned,
    });
    queueMicrotask(() =>
      pinned ? this.emit("ready") : this.emit("error", new Error("Unpinned host")),
    );
    return this;
  }

  end(): void {}
  destroy(): void {}

  exec(command: string, callback: (error: null, channel: EventEmitter) => void): void {
    this.commands.push(command);
    if (command.startsWith("scp -t ")) return callback(null, this.#scp(command));
    const operation = this.#operation(command);
    this.record(operation);
    const attempt = (this.#attempts.get(operation) ?? 0) + 1;
    this.#attempts.set(operation, attempt);
    const channel = Object.assign(new EventEmitter(), {
      stderr: new EventEmitter(),
      close() {},
      end: (input?: string) => {
        if (operation === "ghe-migrator map") {
          this.maps.push(input ?? "");
          this.#mapped = true;
        }
        const result = this.behavior.appliance?.(operation, attempt) ?? this.#reply(operation);
        queueMicrotask(() => {
          if (result === "retire") return this.retire();
          if (result === "lost") return channel.emit("error", new Error("Synthetic channel reset"));
          if (result.stdout) channel.emit("data", Buffer.from(result.stdout));
          channel.emit("exit", 0);
          channel.emit("close");
        });
      },
    });
    callback(null, channel);
  }

  count(operation: string): number {
    return this.#attempts.get(operation) ?? 0;
  }

  #operation(command: string): string {
    if (command.startsWith("LC_ALL=C df ")) return "check capacity";
    const verb = /^ghe-migrator (\w+)/.exec(command)?.[1];
    if (command.startsWith("rm -f -- ")) return "remove archive";
    if (command.includes("audit -m repository -g")) return "repository audit";
    if (verb === "audit") return command.includes(" -s ") ? "audit failures" : "audit records";
    if (!verb) throw new Error(`Unexpected synthetic appliance command: ${command}`);
    if (verb !== "prepare" && !command.includes(` -g ${this.guid}`))
      throw new Error(`Command does not name the prepared GUID: ${command}`);
    return `ghe-migrator ${verb}`;
  }

  #reply(operation: string): { stdout: string } {
    if (operation === "check capacity") return { stdout: "Avail\n1000000\n" };
    const group = `${this.tier.origin}/${this.tier.namespace}`;
    const project = projectWebUrl(this.tier);
    switch (operation) {
      case "ghe-migrator prepare":
        return { stdout: `Migration GUID: ${this.guid}\n` };
      case "ghe-migrator conflicts":
        return {
          stdout: this.#mapped
            ? `${CSV_HEADER}\n`
            : `${CSV_HEADER}\norganization,${group},${ghesWeb}/subgroup,import\nrepository,${project},${ghesWeb}/subgroup/${this.tier.project},import\n`,
        };
      case "audit records":
        if (this.#mapped) return { stdout: this.maps[0]!.replace("recommended_action", "state") };
        return {
          stdout: `model_name,source_url,target_url,state\norganization,${group},,exported\nrepository,${project},,exported\nuser,${this.tier.origin}/fixture-author,,exported\n`,
        };
      case "repository audit":
        return {stdout: `model_name,source_url,target_url,state\nrepository,${project},${ghesWeb}/${targetOrg}/${targetRepo},renamed\n`};
      case "audit failures":
        return { stdout: "model_name,source_url,target_url,state\n" };
      default:
        return { stdout: "" };
    }
  }

  /** The scp sink protocol: acknowledge the header, the content and the terminating byte. */
  #scp(command: string): EventEmitter {
    this.record("scp upload");
    const path = /^scp -t '(.+)'$/.exec(command)?.[1] ?? "";
    const chunks: Buffer[] = [];
    let size = -1;
    let received = 0;
    const channel = Object.assign(new EventEmitter(), {
      stderr: new EventEmitter(),
      close() {},
      end() {},
      write: (chunk: string | Buffer) => {
        if (typeof chunk === "string") {
          size = Number(/^C0644 (\d+) /.exec(chunk)?.[1]);
          queueMicrotask(() => channel.emit("data", Buffer.from([0])));
          return true;
        }
        received += chunk.byteLength;
        chunks.push(chunk);
        if (received === size + 1) {
          this.uploads.push({ path, bytes: new Uint8Array(Buffer.concat(chunks).subarray(0, size)) });
          queueMicrotask(() => channel.emit("data", Buffer.from([0])));
        }
        return true;
      },
    });
    let acknowledged = false;
    channel.on("newListener", (event) => {
      if (event !== "data" || acknowledged) return;
      acknowledged = true;
      queueMicrotask(() => channel.emit("data", Buffer.from([0])));
    });
    return channel;
  }
}

/** A container runtime CLI double that runs one synthetic gl-exporter per container. */
function containerRuntime(
  archiveDirectory: string,
  archive: Uint8Array,
  record: (operation: string) => void,
) {
  const creates: { args: string[]; environment: Record<string, string> }[] = [];
  const containers = new Map<string, { id: string; owner: string; inspections: number }>();
  const run: DockerExporterDependencies["run"] = async (args, _signal, environment = {}) => {
    const [, verb, ...rest] = args;
    const ok = (stdout = "") => ({ exitCode: 0, stdout, stderr: "" });
    const name = rest.at(-1) ?? "";
    const container =
      containers.get(name) ?? [...containers.values()].find(({ id }) => id === name);
    switch (verb) {
      case "create": {
        record("exporter create");
        creates.push({ args, environment });
        const jobName = rest[rest.indexOf("--name") + 1] ?? "";
        const owner = rest[rest.indexOf("--label") + 1]?.split("=")[1] ?? "";
        const id = createHash("sha256").update(jobName).digest("hex");
        containers.set(jobName, { id, owner, inspections: 0 });
        return ok(`${id}\n`);
      }
      case "start": {
        record("exporter start");
        const [jobName] = [...containers.entries()].find(([, entry]) => entry.id === name) ?? [];
        await Bun.write(join(archiveDirectory, `${jobName}.tar.gz`), archive);
        return ok();
      }
      case "inspect": {
        record("exporter inspect");
        if (!container) return { exitCode: 1, stdout: "", stderr: `Error: No such object: ${name}` };
        container.inspections += 1;
        const running = container.inspections < 2;
        return ok(
          JSON.stringify({
            id: container.id,
            owner: container.owner,
            Status: running ? "running" : "exited",
            Running: running,
            ExitCode: 0,
          }),
        );
      }
      case "rm":
        record("exporter remove");
        for (const [key, entry] of containers) if (entry.id === name) containers.delete(key);
        return ok();
      default:
        throw new Error(`Unexpected container runtime command: ${verb}`);
    }
  };
  const dependencies: DockerExporterDependencies = {
    staging: (directory, id, request, owner) => reserveStaging(directory, id, request, owner, archive.byteLength),
    releaseStaging,
    resolveSourceHost: async () => null,
    run,
    scanArchive: scanExporterArchive,
    stat: lstat,
    statDirectory: stat,
    remove: (path) => rm(path, { force: true }),
  };
  return { creates, dependencies };
}

interface Exchange {
  method: string;
  url: URL;
  token: string | null;
  redirect: RequestRedirect | undefined;
}

async function setup(
  tier: GhesTier,
  directory: string,
  behavior: Behavior = {},
  signal?: AbortController,
) {
  configure(tier, directory);
  if (tier.hosting === "self-hosted") {
    process.env.GITLAB_CLOUD_SOURCE_TOKEN = "other-connection";
    process.env.GITLAB_CLOUD_SOURCE_USERNAME = "other-user";
  }
  const plan = {
    id: `ghes-${tier.project}-${tier.hosting}`,
    sourceProvider: "gitlab",
    sourceRepo: projectPath(tier),
    targetOrg,
    targetRepo,
    targetProfileId: "ghes",
  } as const;
  const encoded = encodeURIComponent(projectPath(tier));
  const boundaries: Boundary[] = [];
  const record = (operation: string) => {
    const migration = getDb()
      .query<{ pipeline_step: string | null }, [string]>(
        "SELECT pipeline_step FROM migrations WHERE id = ?",
      )
      .get(plan.id);
    const job = getDb()
      .query<
        { phase: string; exporter_job_id: string | null; ghes_import_id: string | null },
        [string]
      >("SELECT phase, exporter_job_id, ghes_import_id FROM ghes_import_jobs WHERE migration_id = ?")
      .get(plan.id);
    boundaries.push([
      operation,
      migration?.pipeline_step ?? null,
      job?.phase ?? null,
      job?.exporter_job_id ?? null,
      job?.ghes_import_id ?? null,
    ]);
  };
  const exchanges: Exchange[] = [];
  let unlocks = 0;
  const source = new GitLabClient({
    baseUrl: tier.origin,
    token: sourceToken,
    maxRetries: 0,
    fetch: async (input, init) => {
      const url = new URL(input.toString());
      const method = init?.method ?? "GET";
      const token = new Headers(init?.headers).get("PRIVATE-TOKEN");
      exchanges.push({ method, url, token, redirect: init?.redirect });
      if (url.origin !== tier.origin || token !== sourceToken)
        throw new Error("Unexpected synthetic GitLab origin or authentication");
      if (method === "GET" && url.pathname === `/api/v4/projects/${encoded}`) {
        record("source lock state");
        const body = projectResponse(tier, false);
        if (behavior.omitArchived) delete body.archived;
        return Response.json(body);
      }
      if (method === "POST" && url.pathname === `/api/v4/projects/${encoded}/unarchive`) {
        record("source unlock");
        unlocks += 1;
        if (behavior.unlockLost && unlocks === 1) throw new Error("Synthetic response lost");
        return Response.json(projectResponse(tier, false), { status: 201 });
      }
      if (method === "GET" && url.pathname === "/api/v4/projects/42/approval_rules") {
        const rules = tier.approvalRules;
        if (!rules || rules.status === 404) return new Response(null, { status: 404 });
        return Response.json(rules.rules, { headers: { "X-Total": "1", "X-Next-Page": "" } });
      }
      throw new Error(`Unexpected synthetic GitLab request: ${method} ${url.pathname}`);
    },
  });
  const archive = await ghesArchive(tier, bundle);
  const runtime = containerRuntime(directory, archive, record);
  const appliance = new SyntheticAppliance(
    `synthetic-guid-${tier.project}`,
    tier,
    record,
    behavior,
    () => signal?.abort(new MigrationRetired()),
  );
  const workerConfigs: unknown[] = [];
  const providerNetwork = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(async (input: RequestInfo | URL) => {
      if (String(input) === `${ghesWeb}/api/v3/users/fixture-author`) return Response.json({ login: "fixture-author", type: "User" });
      if (String(input) !== `${ghesWeb}/api/v3/repos/${targetOrg}/${targetRepo}`) throw new Error("Unexpected network request");
      return Response.json({ owner: { login: targetOrg, type: "Organization" }, name: targetRepo });
    }, { preconnect: fetch.preconnect }),
  );
  // Destination counts cannot be read offline; the lookup records what it was asked for.
  const countLookups = spyOn(targetCountDependencies, "getRepoCounts").mockRejectedValue(
    new Error("No recorded target counts"),
  );
  const restore = __setGitLabToGhesDependenciesForTests({
    getSourceClient: (apiUrl) => {
      expect(apiUrl).toBe(source.apiUrl);
      return source;
    },
    createWorker: (config) => {
      workerConfigs.push(config);
      return new GitLabExporterWorker(config, runtime.dependencies);
    },
    createSshClient: (config) => new GhesSshClient(config, appliance as never),
    wait: async () => {},
  });
  const row = createRunningMigration({
    request: plan,
    sourceProvider: plan.sourceProvider,
    sourceApiUrl: source.apiUrl,
    targetProfile: requireMigrationTargetProfile("ghes"),
  });
  row.requestOptions = serializeRequestOptions(requestForMigration(row, plan));
  row.authMode = "env-pat";
  insertMigration(row, true, emptyGitLabRoles(row));
  saveApprovedMapping({
    targetApiUrl: row.targetApiUrl, targetOrg: row.targetOrg, sourceKind: "ghe-migrator:gitlab",
    sourceIdentity: mappingKey(row.sourceApiUrl, "fixture-author"), targetLogin: "fixture-author",
  });
  const executor = getRegisteredMigrationExecutor(row);
  return {
    plan,
    row,
    source,
    archive,
    boundaries,
    exchanges,
    appliance,
    creates: runtime.creates,
    workerConfigs,
    providerNetwork,
    countLookups,
    run: () => executor.run({ ...plan, emit: insertEvent, signal: signal?.signal }),
    resume: (migration: Migration) => executor.resume(migration, insertEvent),
    settle(result: Migration) {
      const claim = activeMigrationRuns.claim(result.id);
      if (!claim) throw new Error("Migration could not be claimed for settlement");
      createMigrationRunFinisher(() => {}).settleResult(result.id, claim.token, result);
      return getMigration(result.id);
    },
    /** Runs startup recovery with the real scope and executor checks; returns what it resumed. */
    recover() {
      const resumed: Migration[] = [];
      recoverMigrationRuns({
        launchRecoveredPipeline: (migration) => {
          resumed.push(migration);
          return true;
        },
        drainQueue: () => {},
      });
      return resumed;
    },
    [Symbol.dispose]() {
      restore();
      countLookups.mockRestore();
      providerNetwork.mockRestore();
    },
  };
}

/** Everything persisted for a migration that the dashboard could later show or log. */
function expectNoSecrets(id: string) {
  const text = JSON.stringify([
    getDb().query("SELECT * FROM migrations WHERE id = ?").all(id),
    getDb().query("SELECT * FROM events WHERE migration_id = ?").all(id),
    getDb().query("SELECT * FROM ghes_import_jobs WHERE migration_id = ?").all(id),
  ]);
  for (const secret of [sourceToken, adminToken, "synthetic-ssh-key"])
    expect(text).not.toContain(secret);
}

const exporterJob = (id: string) => `gh-migrate-gl-${id}`;

function expectedBoundaries(id: string, guid: string): Boundary[] {
  const job = exporterJob(id);
  return [
    ["source lock state", "source_export", null, null, null],
    ["exporter create", "source_export", "exporting", job, null],
    ["exporter start", "source_export", "exporting", job, null],
    ["exporter inspect", "source_export", "exporting", job, null],
    ["exporter inspect", "source_export", "exporting", job, null],
    ["exporter inspect", "source_export", "archive_ready", job, null],
    ["exporter remove", "source_export", "archive_ready", job, null],
    ["check capacity", "source_export", "archive_ready", job, null],
    ["scp upload", "source_export", "transferring", job, null],
    ["ghe-migrator prepare", "source_export", "preparing", job, null],
    ["audit records", "source_export", "preparing", job, guid],
    ["ghe-migrator map", "source_export", "mapping", job, guid],
    ["ghe-migrator conflicts", "source_export", "mapping", job, guid],
    ["audit records", "source_export", "mapping", job, guid],
    ["ghe-migrator import", "source_export", "importing", job, guid],
    ["audit failures", "source_export", "auditing", job, guid],
  ];
}

for (const tier of ghesTiers) {
  describe(`synthetic ${tier.name} to GHES`, () => {
    test("admits the exact configured route and keeps request credentials out", async () => {
      await using directory = await mkdtempDisposable(join(tmpdir(), "gitlab-ghes-"));
      configure(tier, directory.path);
      const request = {
        sourceProvider: "gitlab",
        targetProfileId: "ghes",
        sourceRepo: projectPath(tier),
      };
      expect(validateAuthAvailable(request)).toBeNull();
      expect(validateAuthAvailable({ ...request, sourceRepo: "outside/widget" })).toContain(
        "is not configured for server credentials",
      );
      const other = tier.hosting === "cloud" ? "https://gitlab.example.invalid" : "https://gitlab.com";
      expect(validateAuthAvailable({ ...request, sourceApiUrl: other })).toContain(
        tier.hosting === "cloud" ? "GITLAB_SOURCE_*" : "GITLAB_CLOUD_SOURCE_*",
      );
    });

    test("checkpoints before each write, imports into the admitted destination, then resumes audit on the same GUID", async () => {
      await using directory = await mkdtempDisposable(join(tmpdir(), "gitlab-ghes-"));
      const controller = new AbortController();
      using migration = await setup(
        tier,
        directory.path,
        { appliance: (operation, attempt) => (operation === "audit failures" && attempt === 1 ? "retire" : undefined) },
        controller,
      );
      const { id } = migration.row;
      const guid = migration.appliance.guid;
      expect(migration.row).toMatchObject({
        sourceApiUrl: `${tier.origin}/api/v4`,
        targetPlatform: "ghes",
        targetProfileId: "ghes",
        targetApiUrl: `${ghesWeb}/api/v3`,
      });

      // The server stops during audit: nothing is settled and every checkpoint stays.
      const interrupted = await migration.run();
      expect(interrupted.state).toBe("reconciliation_required");
      expect(getMigration(id)?.state).toBe("running");
      expect(migration.boundaries).toEqual(expectedBoundaries(id, guid));

      const [recovered, ...others] = migration.recover();
      expect(others).toEqual([]);
      if (!recovered) throw new Error("The audited import was not recoverable");
      expect(recovered).toMatchObject({
        id,
        sourceApiUrl: `${tier.origin}/api/v4`,
        targetApiUrl: `${ghesWeb}/api/v3`,
        targetOrg,
        targetRepo,
      });
      const result = await migration.resume(recovered);
      expect(migration.settle(result)).toMatchObject({ state: "succeeded", targetCounts: null });

      const job = exporterJob(id);
      expect(migration.boundaries.slice(expectedBoundaries(id, guid).length)).toEqual([
        ["audit failures", "source_export", "auditing", job, guid],
        ["repository audit", "source_export", "auditing", job, guid],
        ["ghe-migrator unlock", "source_export", "unlocking", job, guid],
        ["remove archive", "source_export", "succeeded", job, guid],
        ["source unlock", "source_export", "succeeded", job, guid],
      ]);
      // One export, prepare and import; recovery continued the same GUID only.
      expect(migration.creates).toHaveLength(1);
      for (const operation of ["ghe-migrator prepare", "ghe-migrator import", "ghe-migrator unlock"])
        expect(migration.appliance.count(operation)).toBe(1);
      expect(migration.appliance.count("audit failures")).toBe(2);

      // The exporter is scoped to the admitted project and receives credentials only by environment.
      const [create] = migration.creates;
      if (!create) throw new Error("Exporter was not created");
      const image = create.args.indexOf("gh-migrate/gl-exporter:synthetic");
      expect(create.args.slice(image + 1)).toEqual([
        "gl_exporter",
        "--namespace",
        tier.namespace,
        "--project",
        tier.project,
        "--out-file",
        `/workspace/${job}.tar.gz`,
        "--lock-projects=true",
      ]);
      expect(create.args).toEqual(
        expect.arrayContaining(["--read-only", "--cap-drop", "ALL"]),
      );
      expect(create.args.join(" ")).not.toContain(sourceToken);
      expect(create.environment).toEqual({
        GITLAB_API_ENDPOINT: `${tier.origin}/api/v4`,
        GITLAB_USERNAME: "migration-user",
        GITLAB_API_PRIVATE_TOKEN: sourceToken,
        TMPDIR: expect.stringMatching(/^\/workspace\/\.export-/),
      });

      // GitLab saw only the lock-state read and the final unlock, at its own origin.
      expect(migration.exchanges.map(({ method, url }) => `${method} ${url.pathname}`)).toEqual([
        `GET /api/v4/projects/${encodeURIComponent(projectPath(tier))}`,
        `POST /api/v4/projects/${encodeURIComponent(projectPath(tier))}/unarchive`,
      ]);
      expect(migration.exchanges.every(({ redirect }) => redirect === "manual")).toBe(true);

      // Every appliance session is pinned to the configured GHES host, and the map targets it.
      expect(migration.appliance.connections).toEqual([
        { host: "ghes.example.invalid", port: 122, username: "admin", pinned: true },
        { host: "ghes.example.invalid", port: 122, username: "admin", pinned: true },
      ]);
      expect(migration.appliance.maps).toEqual([
        `${CSV_HEADER}\norganization,${tier.origin}/${tier.namespace},${ghesWeb}/${targetOrg},map\nrepository,${projectWebUrl(tier)},${ghesWeb}/${targetOrg}/${targetRepo},rename\nuser,${tier.origin}/fixture-author,${ghesWeb}/fixture-author,map\n`,
      ]);
      expect(
        migration.appliance.commands.filter((command) => command.startsWith("ghe-migrator import")),
      ).toEqual([
        `ghe-migrator import '/home/admin/${job}.tar.gz' -g ${guid} -u 'site-admin' -p '${adminToken}'`,
      ]);

      // The archive the appliance received is byte-for-byte the exporter's archive.
      expect(migration.appliance.uploads).toEqual([
        { path: `/home/admin/${job}.tar.gz`, bytes: migration.archive },
      ]);
      const uploaded = migration.appliance.uploads[0]?.bytes ?? new Uint8Array();
      expect(await archivedRefs(uploaded, tier)).toEqual([
        "refs/heads/main:Follow-up fixture commit",
        "refs/heads/review:Initial fixture commit",
        "refs/tags/v1.0:Follow-up fixture commit",
      ]);
      const files = await new Bun.Archive(uploaded).files();
      expect(await files.get("repositories_000001.json")?.json()).toEqual([
        expect.objectContaining({ url: projectWebUrl(tier), name: tier.project }),
      ]);
      for (const [path, manifest] of Object.entries(tier.archiveExtra))
        expect(await files.get(path)?.json()).toEqual(manifest);
      expect(await readdir(directory.path)).toEqual([]);

      // Counts were read for the admitted destination only and, being unobservable, stay unknown.
      expect(migration.countLookups.mock.calls.map((call) => call.slice(2))).toEqual([
        [targetOrg, targetRepo],
      ]);
      expect(migration.providerNetwork).toHaveBeenCalledTimes(2);
      expectNoSecrets(id);
    });

    for (const operation of ["ghe-migrator prepare", "ghe-migrator import"] as const) {
      test(`requires reconciliation without resubmitting after a lost ${basename(operation)} acknowledgement`, async () => {
        await using directory = await mkdtempDisposable(join(tmpdir(), "gitlab-ghes-"));
        using migration = await setup(tier, directory.path, {
          appliance: (current) => (current === operation ? "lost" : undefined),
        });
        const result = await migration.run();
        const stored = migration.settle(result);
        expect(stored).toMatchObject({ state: "reconciliation_required" });
        expect(migration.recover()).toEqual([]);
        if (!stored) throw new Error("Missing settled migration");
        const commands = migration.appliance.commands.length;
        expect((await migration.resume(stored)).state).toBe("reconciliation_required");
        expect(() => restart(stored.id, {})).toThrow("reconciliation_required");
        // No second prepare or import, and no unlock of either side of an unknown outcome.
        expect(migration.appliance.commands).toHaveLength(commands);
        expect(migration.appliance.count(operation)).toBe(1);
        expect(migration.appliance.count("ghe-migrator unlock")).toBe(0);
        expect(migration.exchanges.filter(({ method }) => method === "POST")).toEqual([]);
        expect(
          getDb()
            .query("SELECT phase, ghes_import_id FROM ghes_import_jobs WHERE migration_id = ?")
            .get(stored.id),
        ).toEqual(
          operation === "ghe-migrator prepare"
            ? { phase: "preparing", ghes_import_id: null }
            : { phase: "importing", ghes_import_id: migration.appliance.guid },
        );
        expectNoSecrets(stored.id);
      });
    }

    test("fails before any write when the project response omits its archive state", async () => {
      await using directory = await mkdtempDisposable(join(tmpdir(), "gitlab-ghes-"));
      using migration = await setup(tier, directory.path, { omitArchived: true });
      const result = await migration.run();
      expect(result.state).toBe("failed");
      expect(migration.creates).toEqual([]);
      expect(migration.appliance.connections).toEqual([]);
      expect(migration.exchanges).toHaveLength(1);
    });
  });
}

const [hosted] = ghesTiers;
const premium = ghesTiers.find(({ name }) => name === "self-managed EE Premium");
const ultimate = ghesTiers.find(({ name }) => name === "self-managed EE Ultimate");

test("GitLab refuses a later public repository before connecting and releases its source lock", async () => {
  if (!hosted) throw new Error("Missing GitLab.com fixture");
  await using directory = await mkdtempDisposable(join(tmpdir(), "gitlab-ghes-"));
  using migration = await setup({
    ...hosted,
    archiveExtra: { "repositories_000002.json": [{ private: true }, { private: false }] },
  }, directory.path);
  const result = await migration.run();
  expect(result.state).toBe("failed");
  expect(result.failureReason).toContain("is Public at the source");
  expect(migration.appliance.connections).toEqual([]);
  expect(migration.appliance.commands).toEqual([]);
  expect(migration.appliance.uploads).toEqual([]);
  expect(migration.exchanges.filter(({ method }) => method === "POST")).toHaveLength(1);
});

test("synthetic GitLab.com source unlock with a lost response resumes only the unlock", async () => {
  if (!hosted) throw new Error("Missing hosted tier");
  await using directory = await mkdtempDisposable(join(tmpdir(), "gitlab-ghes-"));
  using migration = await setup(hosted, directory.path, { unlockLost: true });
  const stored = migration.settle(await migration.run());
  expect(stored).toMatchObject({
    state: "reconciliation_required",
    failureReason: expect.stringContaining("GitLab source unlock requires reconciliation"),
  });
  if (!stored) throw new Error("Missing settled migration");
  // GitLab documents unarchive as idempotent; only it is repeated, never the GHES import.
  expect((await migration.resume(stored)).state).toBe("succeeded");
  expect(migration.appliance.count("ghe-migrator import")).toBe(1);
  expect(migration.exchanges.filter(({ method }) => method === "POST")).toHaveLength(2);
  expectNoSecrets(stored.id);
});

test.each([
  ["EE Premium", premium, null],
  ["EE Ultimate", ultimate, true],
] as const)("synthetic %s paid-tier approval metadata is visible to the profile", async (_name, tier, branches) => {
  if (!tier) throw new Error("Missing tier");
  await using directory = await mkdtempDisposable(join(tmpdir(), "gitlab-ghes-"));
  using migration = await setup(tier, directory.path);
  const evidence = await collectGitLabApprovalRuleMetric(migration.source, { sourceId: "42" });
  expect(evidence).toMatchObject({
    observation: { kind: "exact", value: 1 },
    requiresApprovals: true,
    hasRequiredProtectedBranchRules: branches,
  });
  // The profile keeps no Ultimate scan-policy detail; the archive carries it to GHES as is.
  expect(JSON.stringify(evidence)).not.toContain("scan_finding");
});

test("synthetic EE Ultimate metadata GHES reports as not imported stops before unlock on the same GUID", async () => {
  if (!ultimate) throw new Error("Missing Ultimate tier");
  await using directory = await mkdtempDisposable(join(tmpdir(), "gitlab-ghes-"));
  const failed = `model_name,source_url,target_url,state\nsecurity_policy_approval_rule,${projectWebUrl(ultimate)}/-/security/policies/1,,failed_import\n`;
  using migration = await setup(ultimate, directory.path, {
    appliance: (operation) => (operation === "audit failures" ? { stdout: failed } : undefined),
  });
  const guid = migration.appliance.guid;
  const stored = migration.settle(await migration.run());
  expect(stored).toMatchObject({
    state: "reconciliation_required",
    failureReason: `GHES import ${guid} reached auditing; check audit and unlock for that GUID before continuing.`,
  });
  if (!stored) throw new Error("Missing settled migration");
  expect((await migration.resume(stored)).state).toBe("reconciliation_required");
  // The import is never repeated or unlocked, and the source stays locked for review.
  expect(migration.appliance.count("ghe-migrator prepare")).toBe(1);
  expect(migration.appliance.count("ghe-migrator import")).toBe(1);
  expect(migration.appliance.count("audit failures")).toBe(2);
  expect(migration.appliance.count("ghe-migrator unlock")).toBe(0);
  expect(migration.exchanges.filter(({ method }) => method === "POST")).toEqual([]);
  expect(
    getDb().query("SELECT phase, ghes_import_id FROM ghes_import_jobs WHERE migration_id = ?").get(stored.id),
  ).toEqual({ phase: "auditing", ghes_import_id: guid });
});

test("the same GitLab sources keep the GHEC project export route for the built-in target", async () => {
  const { runGitLabToGhecMigration } = await import("$lib/server/migrate/executors/gitlab-to-ghec");
  for (const tier of ghesTiers) {
    const row = { sourceProvider: "gitlab", sourceApiUrl: `${tier.origin}/api/v4` } as const;
    expect(getRegisteredMigrationExecutor({ ...row, targetPlatform: "ghec" }).run).toBe(
      runGitLabToGhecMigration,
    );
  }
});
