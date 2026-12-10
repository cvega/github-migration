import { expect, test } from "bun:test";
import { BitbucketExporterWorker } from "./bitbucket";
import { type DockerExporterDependencies, DockerExporterWorker } from "./docker";
import { GitLabExporterWorker } from "./gitlab";
import { exporterHostOverride } from "./source-host";
import { type ExporterArchiveRequest, ExporterOwnershipError } from "./worker";

// Characterization of DockerExporterWorker.submit: the exact sandboxed create
// command, the order of filesystem and container writes, and cleanup on every
// failed submission. These pin current behavior before the submit refactor.

const CONTAINER = "b".repeat(64);
const request: ExporterArchiveRequest = {
  migrationId: "Migration 7",
  sourceProvider: "gitlab" as const,
  sourceApiUrl: "https://gitlab.example/api/v4",
  sourceOrg: "platform",
  sourceRepo: "service",
  lockSource: false,
};

function harness(
  options: {
    environment?: string[];
    directory?: boolean;
    resolveSourceHost?: DockerExporterDependencies["resolveSourceHost"];
    create?: { exitCode: number; stdout: string; stderr?: string };
    start?: { exitCode: number; stdout?: string; stderr?: string };
    validate?: () => void;
  } = {},
) {
  const operations: string[] = [];
  const calls: Array<{ args: string[]; environment?: Record<string, string> }> = [];
  const dependencies: DockerExporterDependencies = {
    staging: async () => "fixture-stage",
    releaseStaging: async (_directory, owner) => {
      operations.push(`release:${owner}`);
    },
    resolveSourceHost: options.resolveSourceHost ?? (async () => null),
    run: async (args, _signal, environment) => {
      calls.push({ args, environment });
      operations.push(args[1]!);
      if (args[1] === "create")
        return { stderr: "", ...(options.create ?? { exitCode: 0, stdout: `${CONTAINER}\n` }) };
      if (args[1] === "start")
        return { stdout: "", stderr: "", ...(options.start ?? { exitCode: 0 }) };
      if (args[1] === "inspect") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            id: CONTAINER,
            owner: request.migrationId,
            Status: "created",
            Running: false,
            ExitCode: 0,
          }),
          stderr: "",
        };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    scanArchive: async () => ({ sha256: "0".repeat(64), verify: () => true }),
    stat: async () => ({ isFile: () => true, isSymbolicLink: () => false }),
    statDirectory: async (path) => {
      operations.push(`stat:${path}`);
      return { isDirectory: () => options.directory ?? true, uid: 7, gid: 8 };
    },
    remove: async (path) => {
      operations.push(`remove:${path}`);
    },
  };
  const worker = new DockerExporterWorker(
    {
      exporterRuntime: "podman",
      exporterImage: "example/exporter:2",
      exporterArchiveVolume: "archives-volume",
      archiveDirectory: "/srv/archives",
      sandbox: {
        cpus: 1.5,
        memory: "1g",
        pidsLimit: 64,
      },
    },
    {
      provider: "gitlab",
      jobPrefix: "gh-migrate-gl",
      credential: { user: "synthetic-user", token: "synthetic-marker" },
      displayName: "GitLab",
      validate: options.validate,
      command: (_request, output) => ({
        environment: options.environment ?? ["SOURCE_TOKEN=inert=value", "EMPTY="],
        arguments: ["export", "--output", output],
      }),
    },
    dependencies,
  );
  return { worker, operations, calls };
}

test("submit creates the sandboxed container, clears a stale archive, then starts it", async () => {
  const { worker, operations, calls } = harness();
  await expect(worker.submit(request)).resolves.toEqual({ jobId: "gh-migrate-gl-migration-7" });
  expect(operations).toEqual([
    "stat:/srv/archives",
    "create",
    "remove:/srv/archives/gh-migrate-gl-migration-7.tar.gz",
    "start",
  ]);
  expect(calls[0]).toEqual({
    args: [
      "podman",
      "create",
      "--name",
      "gh-migrate-gl-migration-7",
      "--label",
      "com.github-migration.migration-id=Migration 7",
      "--read-only",
      "--log-driver=none",
      "--user",
      "7:8",
      "--tmpfs",
      "/tmp:rw,noexec,nosuid,nodev,size=16m",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--pids-limit",
      "64",
      "--memory",
      "1g",
      "--cpus",
      "1.5",
      "--mount",
      "type=volume,source=archives-volume,target=/workspace",
      "-e",
      "SOURCE_TOKEN",
      "-e",
      "EMPTY",
      "-e",
      "TMPDIR",
      "example/exporter:2",
      "export",
      "--output",
      "/workspace/gh-migrate-gl-migration-7.tar.gz",
    ],
    environment: { SOURCE_TOKEN: "inert=value", EMPTY: "", TMPDIR: "/workspace/fixture-stage" },
  });
  expect(calls[1]?.args).toEqual(["podman", "start", CONTAINER]);
});

test.each([
  {
    name: "a source mismatch",
    error: "GitLab source mismatch",
    sourceProvider: "bitbucket-server",
  },
  { name: "an unnamed environment entry", error: "NAME=value", environment: ["=value"] },
  { name: "an environment entry without a separator", error: "NAME=value", environment: ["TOKEN"] },
  { name: "a non-directory archive path", error: "not a directory", directory: false },
  {
    name: "a definition validation failure",
    error: "invalid request",
    validate: () => {
      throw new TypeError("invalid request");
    },
  },
] as const)("submit refuses $name before creating a container", async (input) => {
  const { worker, operations } = harness({
    environment: "environment" in input ? Array.from(input.environment ?? []) : undefined,
    directory: "directory" in input ? input.directory : undefined,
    validate: "validate" in input ? input.validate : undefined,
  });
  await expect(
    worker.submit({
      ...request,
      sourceProvider: ("sourceProvider" in input && input.sourceProvider) || "gitlab",
    }),
  ).rejects.toThrow(input.error);
  expect(operations.filter((operation) => !operation.startsWith("stat:"))).toEqual([]);
});

test.each([
  {
    name: "a failed create",
    create: { exitCode: 125, stdout: "", stderr: "synthetic-marker\n" },
    error: "GitLab container create failed: exit code 125",
    writes: ["create"],
  },
  {
    name: "a create that reports no exit diagnostics",
    create: { exitCode: 3, stdout: "" },
    error: "GitLab container create failed: exit code 3",
    writes: ["create"],
  },
  {
    name: "an unrecognized container ID",
    create: { exitCode: 0, stdout: "not-a-container" },
    error: ExporterOwnershipError,
    writes: ["create"],
  },
  {
    name: "a failed start",
    start: { exitCode: 1, stdout: "synthetic-marker" },
    error: "GitLab container start failed: exit code 1",
    writes: ["create", "remove:/srv/archives/gh-migrate-gl-migration-7.tar.gz", "start"],
  },
])("submit cleans up the owned container after $name", async ({ create, start, error, writes }) => {
  const { worker, operations } = harness({ create, start });
  await expect(worker.submit(request)).rejects.toThrow(error);
  expect(operations).toEqual([
    "stat:/srv/archives",
    ...writes,
    "inspect",
    "rm",
    "release:Migration 7",
  ]);
});

for (const provider of ["gitlab", "bitbucket-server"] as const) {
  test.each([
    ["source.test", "127.0.0.1", [], "source.test:host-gateway"],
    ["source.internal", "192.0.2.4", [], "source.internal:192.0.2.4"],
    ["source.example", "192.0.2.4", ["192.0.2.4"], null],
    ["127.0.0.1", null, [], null],
    ["[::1]", null, [], null],
    ["localhost", null, [], null],
    ["missing.example", null, [], null],
  ] as const)(
    `${provider} resolves %s before container creation`,
    async (host, address, dns, override) => {
      const { worker, calls } = harness({
        resolveSourceHost: (url) =>
          exporterHostOverride(
            url,
            async () => {
              if (!address) throw new Error("ENOTFOUND");
              return address;
            },
            async () => [...dns],
          ),
      });
      const base = `https://${host}:8080/scm`;
      const gitlab = provider === "gitlab";
      const sourceApiUrl = base + (gitlab ? "/api/v4" : "/rest/api/1.0");
      const exporter = gitlab
        ? new GitLabExporterWorker(
            { ...worker.config, gitlabUsername: "", gitlabToken: "" },
            worker.dependencies,
          )
        : new BitbucketExporterWorker(
            { ...worker.config, bitbucketUsername: "", bitbucketPassword: "" },
            worker.dependencies,
          );
      const submission = exporter.submit({ ...request, sourceProvider: provider, sourceApiUrl });
      if (!address) {
        const message =
          host === "missing.example"
            ? "Can't resolve missing.example from the dashboard; check the source URL."
            : "Use a hostname for the source URL, such as bitbucket.test mapped to 127.0.0.1 in /etc/hosts; exporters can't reach a loopback address.";
        await expect(submission).rejects.toMatchObject({ message });
        expect(calls).toEqual([]);
        return;
      }
      await submission;
      const { args, environment } = calls[0]!;
      expect(args).not.toContain("--network");
      expect(environment?.[gitlab ? "GITLAB_API_ENDPOINT" : "BITBUCKET_SERVER_URL"]).toBe(
        gitlab ? sourceApiUrl : base,
      );
      if (override)
        expect(args.slice(args.indexOf("--add-host"), args.indexOf("--add-host") + 2)).toEqual([
          "--add-host",
          override,
        ]);
      else expect(args).not.toContain("--add-host");
    },
  );
}

test.each(["gitlab", "bitbucket-server"] as const)(
  "%s launches a manifest and rejects a shared source lock",
  async (provider) => {
    const { worker, calls } = harness();
    const exporter =
      provider === "gitlab"
        ? new GitLabExporterWorker(
            { ...worker.config, gitlabUsername: "", gitlabToken: "" },
            worker.dependencies,
          )
        : new BitbucketExporterWorker(
            { ...worker.config, bitbucketUsername: "", bitbucketPassword: "" },
            worker.dependencies,
          );
    const group = {
      ...request,
      sourceProvider: provider,
      sourceApiUrl:
        provider === "gitlab" ? request.sourceApiUrl : "https://bitbucket.example/rest/api/1.0",
      additionalRepositories: ["other/service"],
    };
    await expect(exporter.submit({ ...group, lockSource: true })).rejects.toThrow("cannot lock");
    expect(calls).toEqual([]);
    await exporter.submit(group);
    const args = calls[0]!.args;
    expect(args.slice(-2)).toEqual(["--manifest", "/workspace/fixture-stage/repositories.csv"]);
    expect(args).not.toContain("--repository");
    expect(args).not.toContain("--namespace");
    if (provider === "gitlab") expect(args).toContain("--lock-projects=false");
  },
);
