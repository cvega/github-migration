import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, rm, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { childProcessEnvironment, config } from "$lib/server/core/config";
import type { ExporterSandboxPolicy } from "$lib/server/core/exporter-sandbox";
import { scanExporterArchive } from "./archive-credential";
import { exporterHostOverride } from "./source-host";
import { exportReservation, releaseStaging, reserveStaging } from "./staging";
import type {
  ExporterArchiveRequest,
  ExporterJobStatus,
  ExporterSourceProvider,
  ExporterWorker,
} from "./worker";
import { ExporterOwnershipError, exporterFailures } from "./worker";

export interface DockerExporterConfig {
  exporterRuntime: string;
  exporterImage: string;
  exporterArchiveVolume: string;
  archiveDirectory: string;
  sandbox: ExporterSandboxPolicy;
}
interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}
export interface DockerExporterDependencies {
  staging(
    directory: string,
    jobId: string,
    request: ExporterArchiveRequest,
    owner: { uid: number; gid: number },
  ): Promise<string>;
  releaseStaging: typeof releaseStaging;
  resolveSourceHost(url: string): Promise<string | null>;
  run(
    args: string[],
    signal?: AbortSignal,
    environment?: Record<string, string>,
  ): Promise<CommandResult>;
  scanArchive: typeof scanExporterArchive;
  stat(path: string): Promise<{ isFile(): boolean; isSymbolicLink(): boolean }>;
  statDirectory(path: string): Promise<{ isDirectory(): boolean; uid: number; gid: number }>;
  remove(path: string): Promise<void>;
}
export interface DockerExporterDefinition {
  provider: ExporterSourceProvider;
  jobPrefix: string;
  displayName: string;
  credential: { user: string; token: string };
  validate?(request: ExporterArchiveRequest): void;
  command(
    request: ExporterArchiveRequest,
    output: string,
  ): { environment: string[]; arguments: string[] };
}

// Both stock entrypoints are "bundle exec". Assemble the trust file inside their sandbox.
const WITH_SOURCE_CA = [
  "export SSL_CERT_FILE=/tmp/exporter-ca.pem GIT_SSL_CAINFO=/tmp/exporter-ca.pem",
  'cat /etc/ssl/certs/ca-certificates.crt > "$SSL_CERT_FILE"',
  'echo >> "$SSL_CERT_FILE"',
  'cat /source-ca.pem >> "$SSL_CERT_FILE"',
  'exec bundle exec "$@"',
].join("\n");

const OWNER_LABEL = "com.github-migration.migration-id";
const CONTAINER_ID = /^[a-f0-9]{64}$/;
const INSPECT_FORMAT = `{"id":{{json .Id}},"owner":{{json (index .Config.Labels "${OWNER_LABEL}")}},"Status":{{json .State.Status}},"Running":{{json .State.Running}},"ExitCode":{{json .State.ExitCode}}}`;

function noSuchContainer(result: CommandResult, id: string): boolean {
  return [
    `Error: No such object: ${id}`,
    `Error: No such container: ${id}`,
    `Error response from daemon: No such container: ${id}`,
  ].includes(result.stderr.trim());
}

interface ContainerState {
  id?: unknown;
  owner?: unknown;
  Status?: unknown;
  Running?: unknown;
  ExitCode?: unknown;
}

const MAX_OUTPUT = 64 * 1024;
async function bounded(stream: ReadableStream<Uint8Array> | null): Promise<string> {
  if (!stream) return "";
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let result = "";
  let bytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes <= MAX_OUTPUT) result += decoder.decode(value, { stream: true });
  }
  return result + decoder.decode();
}
async function run(
  args: string[],
  signal?: AbortSignal,
  environment?: Record<string, string>,
): Promise<CommandResult> {
  signal?.throwIfAborted();
  const child = Bun.spawn(args, {
    stdout: "pipe",
    stderr: "pipe",
    env: childProcessEnvironment(environment),
  });
  const abort = () => child.kill();
  signal?.addEventListener("abort", abort, { once: true });
  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      bounded(child.stdout),
      bounded(child.stderr),
      child.exited,
    ]);
    signal?.throwIfAborted();
    return { stdout, stderr, exitCode };
  } finally {
    signal?.removeEventListener("abort", abort);
  }
}
export async function hashArchive(path: string, signal?: AbortSignal): Promise<string> {
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(path, { signal })) digest.update(chunk);
  return digest.digest("hex");
}
function defaults(): DockerExporterDependencies {
  return {
    resolveSourceHost: exporterHostOverride,
    staging: (directory, jobId, request, owner) => {
      const { size, manifest } = exportReservation(request);
      return reserveStaging(directory, jobId, request, owner, size, undefined, manifest);
    },
    releaseStaging,
    run,
    scanArchive: scanExporterArchive,
    stat: lstat,
    statDirectory: stat,
    remove: (path) => rm(path, { force: true }),
  };
}
function failure(name: string, action: string, result: CommandResult): Error {
  return new Error(`${name} container ${action} failed: exit code ${result.exitCode}`);
}

/** Parses NAME=value entries; the value may itself contain "=". */
function parseCommandEnvironment(entries: string[]): Record<string, string> {
  return Object.fromEntries(
    entries.map((entry) => {
      const separator = entry.indexOf("=");
      if (separator < 1) throw new TypeError("Exporter environment entry must use NAME=value");
      return [entry.slice(0, separator), entry.slice(separator + 1)];
    }),
  );
}

export class DockerExporterWorker implements ExporterWorker {
  constructor(
    readonly config: DockerExporterConfig,
    readonly definition: DockerExporterDefinition,
    readonly dependencies: DockerExporterDependencies = defaults(),
  ) {}
  scanArchive(path: string, signal?: AbortSignal) {
    const { user, token } = this.definition.credential;
    return this.dependencies.scanArchive(path, user, token, signal);
  }
  private async runCommand(
    args: string[],
    signal?: AbortSignal,
    environment?: Record<string, string>,
  ) {
    try {
      const result = await this.dependencies.run(args, signal, environment);
      const { token } = this.definition.credential;
      if (!token) return result;
      return {
        exitCode: result.exitCode,
        stdout: result.stdout.replaceAll(token, "[redacted]"),
        stderr: result.stderr.replaceAll(token, "[redacted]"),
      };
    } catch {
      signal?.throwIfAborted();
      throw new Error("Exporter runtime command failed");
    }
  }
  resolveSourceHost(url: string) {
    return this.dependencies.resolveSourceHost(url);
  }
  identify(request: ExporterArchiveRequest): string {
    const normalized = request.migrationId
      .toLowerCase()
      .replace(/[^a-z0-9_.-]/g, "-")
      .slice(0, 50);
    if (!normalized) throw new TypeError("Migration ID cannot form an exporter container name");
    return `${this.definition.jobPrefix}-${normalized}`;
  }
  async submit(request: ExporterArchiveRequest, signal?: AbortSignal): Promise<{ jobId: string }> {
    return (await this.prepare(request))(signal);
  }

  async prepare(request: ExporterArchiveRequest) {
    if (request.sourceProvider !== this.definition.provider)
      throw new TypeError(`${this.definition.displayName} source mismatch`);
    // One checkpoint records unlock responsibility for just one repository.
    if (request.additionalRepositories && request.lockSource)
      throw new TypeError("Shared exports cannot lock source repositories");
    this.definition.validate?.(request);
    const jobId = this.identify(request);
    const archiveName = `${jobId}.tar.gz`;
    const command = this.definition.command(request, `/workspace/${archiveName}`);
    const environment = parseCommandEnvironment(command.environment);
    const archiveDirectory = await this.dependencies.statDirectory(this.config.archiveDirectory);
    if (!archiveDirectory.isDirectory())
      throw new TypeError("Exporter archive path is not a directory");
    const override =
      request.sourceHostOverride === undefined
        ? await this.resolveSourceHost(request.sourceApiUrl)
        : request.sourceHostOverride;
    const staging = await this.dependencies.staging(
      this.config.archiveDirectory,
      jobId,
      request,
      archiveDirectory,
    );
    environment.TMPDIR = `/workspace/${staging}`;
    if (request.additionalRepositories)
      command.arguments.push("--manifest", `${environment.TMPDIR}/repositories.csv`);
    return async (signal?: AbortSignal) => {
      try {
        const createArgs = this.createArguments(
          override,
          request,
          jobId,
          archiveDirectory,
          environment,
          command,
        );
        await this.createAndStart(createArgs, archiveName, environment, signal);
      } catch (error) {
        // Remove only a container this migration owns; a failed create may leave none.
        await this.cleanup(jobId, request.migrationId);
        throw error;
      }
      return { jobId };
    };
  }
  /**
   * The sandboxed create command. Secrets travel in the child environment and
   * are named, never valued, on the command line.
   */
  private createArguments(
    override: string | null,
    request: ExporterArchiveRequest,
    jobId: string,
    archiveDirectory: { uid: number; gid: number },
    environment: Record<string, string>,
    command: { arguments: string[] },
  ): string[] {
    const sandbox = this.config.sandbox;
    const bundle = config.sources.caBundle();
    return [
      this.config.exporterRuntime,
      "create",
      "--name",
      jobId,
      "--label",
      `${OWNER_LABEL}=${request.migrationId}`,
      "--read-only",
      "--log-driver=none",
      "--user",
      `${archiveDirectory.uid}:${archiveDirectory.gid}`,
      "--tmpfs",
      "/tmp:rw,noexec,nosuid,nodev,size=16m",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--pids-limit",
      String(sandbox.pidsLimit),
      "--memory",
      sandbox.memory,
      "--cpus",
      String(sandbox.cpus),
      ...(override ? ["--add-host", override] : []),
      "--mount",
      `type=volume,source=${this.config.exporterArchiveVolume},target=/workspace`,
      ...Object.keys(environment).flatMap((name) => ["-e", name]),
      ...(bundle
        ? ["--mount", `type=bind,source=${bundle.path},target=/source-ca.pem,readonly`]
        : []),
      this.config.exporterImage,
      ...(bundle ? ["sh", "-ec", WITH_SOURCE_CA, "source-ca"] : []),
      ...command.arguments,
    ];
  }
  /** Creates the container, clears a stale archive of the same name, then starts it. */
  private async createAndStart(
    createArgs: string[],
    archiveName: string,
    environment: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<void> {
    const created = await this.runCommand(createArgs, signal, environment);
    if (created.exitCode !== 0) throw failure(this.definition.displayName, "create", created);
    const id = created.stdout.trim();
    if (!CONTAINER_ID.test(id)) throw new ExporterOwnershipError();
    await this.dependencies.remove(resolve(this.config.archiveDirectory, archiveName));
    const started = await this.runCommand([this.config.exporterRuntime, "start", id], signal);
    if (started.exitCode !== 0) throw failure(this.definition.displayName, "start", started);
  }

  private async ownedContainer(jobId: string, migrationId: string, signal?: AbortSignal) {
    let result: CommandResult;
    try {
      result = await this.runCommand(
        [
          this.config.exporterRuntime,
          "inspect",
          "--type=container",
          "--format",
          INSPECT_FORMAT,
          jobId,
        ],
        signal,
      );
    } catch {
      signal?.throwIfAborted();
      throw new ExporterOwnershipError();
    }
    if (result.exitCode !== 0) {
      if (noSuchContainer(result, jobId)) return null;
      throw new ExporterOwnershipError();
    }
    let state: ContainerState | null;
    try {
      state = JSON.parse(result.stdout);
    } catch {
      throw new ExporterOwnershipError();
    }
    if (
      !state ||
      state.owner !== migrationId ||
      typeof state.id !== "string" ||
      !CONTAINER_ID.test(state.id)
    )
      throw new ExporterOwnershipError();
    return { ...state, id: state.id };
  }

  async inspect(
    jobId: string,
    migrationId: string,
    signal?: AbortSignal,
    beginArchiveScan?: () => AbortSignal | undefined,
  ): Promise<ExporterJobStatus> {
    const state = await this.ownedContainer(jobId, migrationId, signal);
    if (!state) return { jobId, state: "failed", failureReason: exporterFailures.stopped };
    if (state.Status === "created")
      return { jobId, state: "failed", failureReason: exporterFailures.unstarted };
    if (state.Running === true) return { jobId, state: "running" };
    if (state.Status !== "exited" || !Number.isInteger(state.ExitCode))
      return { jobId, state: "failed", failureReason: exporterFailures.stopped };
    if (state.ExitCode !== 0) {
      return { jobId, state: "failed", failureReason: exporterFailures.exit };
    }
    const scanSignal = beginArchiveScan ? beginArchiveScan() : signal;
    const path = resolve(this.config.archiveDirectory, `${jobId}.tar.gz`);
    const archive = await this.dependencies.stat(path);
    if (!archive.isFile() || archive.isSymbolicLink())
      return { jobId, state: "failed", failureReason: exporterFailures.archive };
    return {
      jobId,
      state: "succeeded",
      archive: { path, sha256: (await this.scanArchive(path, scanSignal)).sha256 },
    };
  }
  async cancel(jobId: string, migrationId: string, signal?: AbortSignal): Promise<void> {
    const container = await this.ownedContainer(jobId, migrationId, signal);
    if (!container) return;
    const result = await this.runCommand(
      [this.config.exporterRuntime, "stop", "--time", "30", container.id],
      signal,
    );
    if (result.exitCode !== 0) throw failure(this.definition.displayName, "stop", result);
  }
  async cleanup(jobId: string, migrationId: string): Promise<void> {
    const signal = AbortSignal.timeout(45_000);
    const container = await this.ownedContainer(jobId, migrationId, signal);
    if (!container)
      return this.dependencies.releaseStaging(this.config.archiveDirectory, migrationId);
    const result = await this.runCommand(
      [this.config.exporterRuntime, "rm", "--force", container.id],
      signal,
    );
    if (result.exitCode !== 0 && !noSuchContainer(result, container.id))
      throw failure(this.definition.displayName, "cleanup", result);
    await this.dependencies.releaseStaging(this.config.archiveDirectory, migrationId);
  }
}
