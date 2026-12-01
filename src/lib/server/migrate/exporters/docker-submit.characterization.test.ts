import { expect, test } from "bun:test";
import { type DockerExporterDependencies, DockerExporterWorker } from "./docker";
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
    hash: async () => "0".repeat(64),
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
        network: "exporter-net",
        pidsLimit: 64,
        tmpfsSize: "32m",
      },
    },
    {
      provider: "gitlab",
      jobPrefix: "gh-migrate-gl",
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
      "--user",
      "7:8",
      "--tmpfs",
      "/tmp:rw,noexec,nosuid,nodev,size=32m",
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
      "--network",
      "exporter-net",
      "--mount",
      "type=volume,source=archives-volume,target=/workspace",
      "-e",
      "SOURCE_TOKEN",
      "-e",
      "EMPTY",
      "example/exporter:2",
      "export",
      "--output",
      "/workspace/gh-migrate-gl-migration-7.tar.gz",
    ],
    environment: { SOURCE_TOKEN: "inert=value", EMPTY: "" },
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
    create: { exitCode: 125, stdout: "", stderr: "image missing\n" },
    error: "GitLab container create failed: image missing",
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
    start: { exitCode: 1, stdout: "start output" },
    error: "GitLab container start failed: start output",
    writes: ["create", "remove:/srv/archives/gh-migrate-gl-migration-7.tar.gz", "start"],
  },
])("submit cleans up the owned container after $name", async ({ create, start, error, writes }) => {
  const { worker, operations } = harness({ create, start });
  await expect(worker.submit(request)).rejects.toThrow(error);
  expect(operations).toEqual(["stat:/srv/archives", ...writes, "inspect", "rm"]);
});

test.each([
  ["localhost", "127.0.0.1", [], "localhost:host-gateway"],
  ["127.0.0.1", "127.0.0.1", [], "127.0.0.1:host-gateway"],
  ["git.local", "192.0.2.4", [], "git.local:192.0.2.4"],
  ["git.example", "192.0.2.4", ["192.0.2.4"], null],
] as const)("launches %s on the configured network", async (host, address, dns, override) => {
  const { worker, calls } = harness({
    resolveSourceHost: (url) =>
      exporterHostOverride(
        url,
        async (name) => {
          expect(name).toBe(host);
          return address;
        },
        async () => {
          if (!dns.length) throw new Error("no DNS record");
          return [...dns];
        },
      ),
  });
  await worker.submit({ ...request, sourceApiUrl: `http://${host}:8080/api/v4` });
  const args = calls[0]!.args;
  expect(args[args.indexOf("--network") + 1]).toBe("exporter-net");
  if (override)
    expect(args.slice(args.indexOf("--add-host"), args.indexOf("--add-host") + 2)).toEqual([
      "--add-host",
      override,
    ]);
  else expect(args).not.toContain("--add-host");
});

test("unresolved source stops before container creation", async () => {
  const { worker, calls } = harness({
    resolveSourceHost: (url) =>
      exporterHostOverride(url, async () => {
        throw new Error("ENOTFOUND");
      }),
  });
  await expect(worker.submit(request)).rejects.toThrow(
    "Can't resolve gitlab.example from the dashboard; check the source URL",
  );
  expect(calls).toEqual([]);
});
