import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "csv-parse/sync";
import type { Migration } from "$lib/migrate/types";
import { config } from "$lib/server/core/config";
import { closeStore } from "$lib/server/core/db";
import type { BitbucketGhesTargetExecutionConfig } from "$lib/server/core/ghes-target";
import { mappingKey } from "$lib/source/mapping-key";
import { openTestStore, seedBitbucketGrantProfile } from "../../../../test-store.fixture";
import { saveApprovedMapping } from "../database/identity-mappings.fixture";
import { getGhesImportJobByMigrationId, insertGhesImportJob } from "../database/import-jobs";
import { insertMigration } from "../database/migrations";
import { BitbucketExporterWorker } from "../exporters/bitbucket";
import { reserveStaging } from "../exporters/staging";
import { GhesSshClient } from "../ghes/ssh";
import { targetCountDependencies } from "../target-counts";
import {
  __setBitbucketToGhesDependenciesForTests,
  resumeBitbucketToGhesMigration,
  runBitbucketToGhesMigration,
} from "./bitbucket-to-ghes";

let restore = () => {};

beforeEach(() => openTestStore());
afterEach(() => {
  restore();
  restore = () => {};
  closeStore();
});

function migration(): Migration {
  return {
    id: "bitbucket-ghes",
    batchId: null,
    githubMigrationId: null,
    sourceProvider: "bitbucket-server",
    sourceApiUrl: "https://bitbucket.example/rest/api/1.0",
    targetProfileId: "ghes",
    targetPlatform: "ghes",
    targetApiUrl: "https://ghes.example/api/v3",
    sourceOrg: "PLATFORM",
    sourceRepo: "service",
    targetOrg: "target",
    targetRepo: "service",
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

test("fails before export when the configured Bitbucket source changed", async () => {
  const record = migration();
  insertMigration(record);
  let workerCreated = false;
  restore = __setBitbucketToGhesDependenciesForTests({
    getConfig: () =>
      ({
        profile: {
          apiUrl: record.targetApiUrl,
          webUrl: "https://ghes.example",
        },
      }) as never,
    getSourceConfig: () =>
      ({
        apiUrl: record.sourceApiUrl,
        authAvailable: false,
      }) as never,
    createWorker: () => {
      workerCreated = true;
      throw new Error("worker should not be created");
    },
  });

  const result = await runBitbucketToGhesMigration({
    id: record.id,
    sourceProvider: "bitbucket-server",
    emit: () => {},
  });

  expect(result.state).toBe("failed");
  expect(result.failureReason).toContain("Configured Bitbucket source changed");
  expect(workerCreated).toBe(false);
});

// Synthetic Data Center archive and appliance replies. Exercise the actual exporter
// command builder, archive reader, SCP writer and ghe-migrator SSH client offline.
const exporterOutcomes = [
  "import",
  "audit",
  "public source",
  "missing decision",
  "archive replaced",
  "credential in WAL",
  "retained archive",
] as const;
test.each(exporterOutcomes)(
  "handles the Data Center archive and appliance outcome: %s",
  async (lost) => {
    const record = migration();
    record.targetRepo = "renamed-service";
    record.requestOptions = JSON.stringify({ targetRepoVisibility: "internal" });
    insertMigration(record);
    const dir = await mkdtemp(join(tmpdir(), "bbdc-ghes-"));
    const sourceOrg = "https://bitbucket.example/projects/PLATFORM";
    const sourceRepo = `${sourceOrg}/repos/service`;
    const sourceTeam = "https://bitbucket.example/admin/groups/view?name=maintainers#PLATFORM";
    saveApprovedMapping({
      targetApiUrl: record.targetApiUrl,
      targetOrg: record.targetOrg,
      sourceKind: "ghe-migrator:bitbucket-server:team",
      sourceIdentity: mappingKey(record.sourceApiUrl, "maintainers"),
      targetLogin: "service-owners",
    });
    if (lost === "archive replaced") {
      seedBitbucketGrantProfile(record.sourceApiUrl, record.sourceOrg, record.startedAt, {
        service: {
          kind: "exact",
          records: [
            { sourceIdentity: mappingKey(record.sourceApiUrl, "maintainers"), permission: "push" },
          ],
        },
      });
    }
    const archive = Bun.gzipSync(
      await new Bun.Archive({
        "organizations_1.json": JSON.stringify([{ url: sourceOrg }]),
        "repositories_1.json": JSON.stringify([
          { url: sourceRepo, owner: sourceOrg, private: lost !== "public source" },
        ]),
        "db.sql-wal":
          lost === "credential in WAL" ? "synthetic-bbdc-marker" : "synthetic-after-rotation",
        "teams_1.json": JSON.stringify(
          lost === "missing decision" || lost === "retained archive"
            ? [{ url: sourceTeam }, { url: sourceTeam.replace("maintainers", "other") }]
            : [{ url: sourceTeam, organization: sourceOrg, name: "maintainers", permissions: [] }],
        ),
      }).bytes(),
    );
    const settings: BitbucketGhesTargetExecutionConfig = {
      profile: {
        id: "ghes",
        platform: "ghes",
        apiUrl: record.targetApiUrl,
        webUrl: "https://ghes.example",
        displayName: "fixture",
        organizations: ["target"],
      },
      siteAdminUsername: "fixture",
      siteAdminToken: "fixture",
      sshHost: "ghes.example",
      sshPort: 122,
      sshUsername: "admin",
      sshPrivateKey: "",
      sshHostFingerprint: "",
      remoteDirectory: "/remote",
      bitbucketUsername: "fixture",
      bitbucketPassword: "synthetic-bbdc-marker",
      exporterRuntime: "docker",
      exporterImage: "fixture",
      exporterArchiveVolume: "archives",
      archiveDirectory: dir,
      sandbox: {
        cpus: 1,
        memory: "1g",
        pidsLimit: 32,
      },
    };
    const jobName = "gh-migrate-bbs-bitbucket-ghes";
    const file = `${jobName}.tar.gz`;
    const remote = `'/remote/${file}'`;
    const guid = "synthetic-guid-123";
    const checkpoint = () => getGhesImportJobByMigrationId(record.id);
    const trace: string[] = [];
    const mark = (operation: string) => trace.push(`${operation}@${checkpoint()?.phase}`);
    const worker = new BitbucketExporterWorker(settings);
    worker.dependencies.staging = (directory, id, request, owner) =>
      reserveStaging(directory, id, request, owner, archive.byteLength);
    worker.dependencies.resolveSourceHost = async () => "bitbucket.example:192.0.2.3";
    worker.dependencies.run = async (args, _signal, env) => {
      const operation = args[1]!;
      mark(operation);
      let stdout = "";
      if (operation === "create") {
        expect(checkpoint()?.exporterJobId).toBe(jobName);
        expect(args.slice(args.indexOf("--add-host"), args.indexOf("--add-host") + 2)).toEqual([
          "--add-host",
          "bitbucket.example:192.0.2.3",
        ]);
        expect(env?.TMPDIR).toMatch(/^\/workspace\/\.export-/);
        expect(
          await Bun.file(join(dir, env!.TMPDIR!.slice("/workspace/".length))).stat(),
        ).toHaveProperty("uid");
        expect(env?.BITBUCKET_SERVER_URL).toBe("https://bitbucket.example");
        expect(args.slice(args.indexOf("bbs-exporter"))).toEqual([
          "bbs-exporter",
          "--repository",
          "PLATFORM/service",
          "--except",
          "releases",
          "--out-file",
          `/workspace/${file}`,
          "--no-progress-bar",
          "--no-color",
        ]);
        stdout = "a".repeat(64);
      } else if (operation === "start") {
        await Bun.write(join(dir, file), archive);
      } else if (operation === "inspect") {
        stdout = JSON.stringify({
          id: "a".repeat(64),
          owner: record.id,
          Status: "exited",
          Running: false,
          ExitCode: 0,
        });
      }
      return { stdout, stderr: "", exitCode: 0 };
    };
    const chunks: Buffer[] = [];
    let header = "";
    let mapping = "";
    let dropped = false;
    const connection = Object.assign(new EventEmitter(), {
      connect() {
        queueMicrotask(() => connection.emit("ready"));
      },
      end() {},
      exec(command: string, callback: (error: null, channel: EventEmitter) => void) {
        if (command === `scp -t ${remote}`) {
          mark("scp");
          const channel = Object.assign(new EventEmitter(), {
            write(chunk: string | Buffer) {
              if (typeof chunk === "string") header = chunk;
              else chunks.push(chunk);
              if (typeof chunk === "string" || chunk.length === 1)
                channel.emit("data", Buffer.from([0]));
              return true;
            },
            end() {},
          });
          callback(null, channel);
          channel.once("newListener", () =>
            queueMicrotask(() => channel.emit("data", Buffer.from([0]))),
          );
          return;
        }
        const channel = Object.assign(new EventEmitter(), {
          stderr: new EventEmitter(),
          end(input?: string) {
            mark(command);
            if (command === "LC_ALL=C df -B1 --output=avail -- '/remote'")
              channel.emit("data", Buffer.from("Avail\n1000000\n"));
            if (input) mapping = input;
            if (
              !dropped &&
              command.startsWith(
                lost === "audit" ? "ghe-migrator audit -s " : `ghe-migrator ${lost} `,
              )
            ) {
              dropped = true;
              channel.emit("close");
              return;
            }
            if (command.startsWith("ghe-migrator audit -m organization,repository,user,team "))
              channel.emit("data", Buffer.from(mapping.replace("recommended_action", "state")));
            if (command.startsWith("ghe-migrator audit -m repository "))
              channel.emit(
                "data",
                Buffer.from(
                  `model_name,source_url,target_url,state\nrepository,${sourceRepo},https://ghes.example/target/renamed-service,renamed\n`,
                ),
              );
            if (command.startsWith("ghe-migrator prepare "))
              channel.emit("data", Buffer.from(`Migration GUID: ${guid}`));
            channel.emit("exit", 0);
            channel.emit("close");
          },
        });
        callback(null, channel);
      },
    });
    // Stub the final target read as well, even when the developer has a configured target.
    const profileId = spyOn(config.targets.ghes, "id").mockReturnValue("ghes");
    const api = spyOn(config.targets.ghes, "apiUrl").mockReturnValue(record.targetApiUrl);
    const auth = spyOn(config.targets.ghes, "configuredAdminToken").mockReturnValue("fixture");
    using targetRead = spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({ owner: { login: "target", type: "Organization" }, name: "renamed-service" }),
    );
    const counts = {
      commits: 5,
      branches: 2,
      tags: 1,
      pullRequests: 1,
      issues: 0,
      releases: 0,
    };
    const readCounts = spyOn(targetCountDependencies, "getRepoCounts").mockResolvedValue(counts);
    try {
      restore = __setBitbucketToGhesDependenciesForTests({
        getConfig: () => settings,
        getSourceConfig: () => ({
          apiUrl: record.sourceApiUrl,
          authAvailable: true,
        }),
        createWorker: () => worker,
        createSshClient: () => {
          const ssh = new GhesSshClient(settings, connection as never, 1000);
          if (lost === "archive replaced") {
            const upload = ssh.uploadArchive.bind(ssh);
            ssh.uploadArchive = async (path, signal, checksum, checked) => {
              await Bun.write(path, "different bytes");
              return upload(path, signal, checksum, checked);
            };
          }
          return ssh;
        },
      });
      const first = await runBitbucketToGhesMigration({
        id: record.id,
        sourceProvider: record.sourceProvider,
        emit: () => {},
      });
      if (lost === "credential in WAL") {
        expect(first.state).toBe("failed");
        expect(first.failureReason).toContain("source credential check");
        expect(first.failureReason).not.toContain("synthetic-bbdc-marker");
        expect(header).toBe("");
        return;
      }
      if (lost === "archive replaced") {
        expect(chunks).toEqual([]);
        expect(header).toContain(file);
        expect(first.state).toBe("reconciliation_required");
        expect(trace.some((command) => command.startsWith("ghe-migrator prepare"))).toBe(false);
        expect(checkpoint()?.ghesImportId).toBeNull();
        return;
      }
      if (lost === "retained archive") {
        expect(checkpoint()?.phase).toBe("archive_review");
        worker.definition.credential.token = "synthetic-after-rotation";
        const resumed = await resumeBitbucketToGhesMigration(record, () => {});
        expect(resumed.failureReason).toContain("source credential check");
        expect(header).toBe("");
        return;
      }
      if (lost === "missing decision") {
        expect(first.failureReason).toContain("1 team in this export has no decision: other.");
        expect(checkpoint()).toMatchObject({ phase: "archive_review", ghesImportId: null });
        expect(trace.some((command) => /^ghe-migrator (map|import) /.test(command))).toBe(false);
        return;
      }
      if (lost === "public source") {
        expect(first.state).toBe("failed");
        expect(first.failureReason).toBe(
          "PLATFORM/service is Public at the source, and GHES imports keep the source's visibility, so it would be readable on ghes.example before it could be made Internal. Choose Public, or make it private at the source, then restart.",
        );
        expect(trace).toEqual([
          "create@exporting",
          "start@exporting",
          "inspect@exporting",
          "inspect@archive_ready",
          "rm@archive_ready",
        ]);
        return;
      }
      expect(first.state).toBe("reconciliation_required");
      expect(checkpoint()).toMatchObject({
        phase: lost === "import" ? "importing" : "auditing",
        ghesImportId: guid,
        archiveSha256: new Bun.CryptoHasher("sha256").update(archive).digest("hex"),
      });
      const audit =
        "ghe-migrator audit -s failed_import,failed_map,failed_rename,failed_merge -g " +
        guid +
        "@auditing";
      expect(trace).toEqual([
        "create@exporting",
        "start@exporting",
        "inspect@exporting",
        "inspect@archive_ready",
        "rm@archive_ready",
        "LC_ALL=C df -B1 --output=avail -- '/remote'@archive_ready",
        "scp@transferring",
        `ghe-migrator prepare ${remote}@preparing`,
        `ghe-migrator map -i /dev/stdin -g ${guid}@mapping`,
        `ghe-migrator conflicts -g ${guid}@mapping`,
        `ghe-migrator audit -m organization,repository,user,team -g ${guid}@mapping`,
        `ghe-migrator import ${remote} -g ${guid} -u 'fixture' -p 'fixture'@importing`,
        ...(lost === "audit" ? [audit] : []),
      ]);
      expect(header).toBe(`C0644 ${archive.length} ${file}\n`);
      expect(Buffer.concat(chunks)).toEqual(Buffer.concat([archive, Buffer.from([0])]));
      expect(parse(mapping, { columns: true })).toEqual([
        {
          model_name: "organization",
          source_url: sourceOrg,
          target_url: "https://ghes.example/target",
          recommended_action: "map",
        },
        {
          model_name: "repository",
          source_url: sourceRepo,
          target_url: "https://ghes.example/target/renamed-service",
          recommended_action: "rename",
        },
        {
          model_name: "team",
          source_url: sourceTeam,
          target_url: "https://ghes.example/orgs/target/teams/service-owners",
          recommended_action: "merge",
        },
      ]);
      trace.length = 0;
      const resumed = await resumeBitbucketToGhesMigration(record, () => {});
      if (lost === "import") {
        expect(resumed.state).toBe("reconciliation_required");
        expect(checkpoint()?.phase).toBe("importing");
        expect(trace).toEqual([]);
        expect(readCounts).not.toHaveBeenCalled();
      } else {
        expect(trace).toEqual([audit, `ghe-migrator audit -m repository -g ${guid}@auditing`]);
        expect(resumed.state).toBe("reconciliation_required");
        expect(resumed.failureReason).toContain("original import checks are unavailable");
        expect(checkpoint()).toMatchObject({ phase: "auditing", ghesImportId: guid });
        expect(readCounts).not.toHaveBeenCalled();
        expect(String(targetRead.mock.calls[0]?.[0])).toBe(
          `${record.targetApiUrl}/repos/target/renamed-service`,
        );
      }
    } finally {
      readCounts.mockRestore();
      auth.mockRestore();
      api.mockRestore();
      profileId.mockRestore();
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test("keeps a live Bitbucket exporter checkpoint for review when the source or target changed", async () => {
  for (const [id, getConfig, authAvailable] of [
    [
      "target-removed",
      () => {
        throw new TypeError("GHES target profile 'ghes' is not configured");
      },
      true,
    ],
    ["source-unavailable", () => ({ profile: { apiUrl: migration().targetApiUrl } }), false],
  ] as const) {
    const record = { ...migration(), id };
    insertMigration(record);
    insertGhesImportJob({
      id: `${id}-job`,
      migrationId: id,
      phase: "exporting",
      exporterJobId: `gh-migrate-bbs-${id}`,
      archivePath: null,
      archiveSha256: null,
      ghesImportId: null,
      sourceWasArchived: true,
      failureReason: null,
      createdAt: record.startedAt,
      updatedAt: record.startedAt,
    });
    restore = __setBitbucketToGhesDependenciesForTests({
      getConfig: getConfig as never,
      getSourceConfig: () => ({ apiUrl: record.sourceApiUrl, authAvailable }),
      createWorker: () => {
        throw new Error("worker should not be created");
      },
    });
    expect((await resumeBitbucketToGhesMigration(record, () => {})).state).toBe(
      "reconciliation_required",
    );
    expect(getGhesImportJobByMigrationId(id)).toMatchObject({
      phase: "exporting",
      exporterJobId: `gh-migrate-bbs-${id}`,
    });
    restore();
  }
});
