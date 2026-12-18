import { createReadStream } from "node:fs";
import { lstat } from "node:fs/promises";
import { basename } from "node:path";
import { Client, type ClientChannel, type ConnectConfig } from "ssh2";
import { config } from "$lib/server/core/config";
import type { GhesTargetConnectionConfig } from "$lib/server/core/ghes-target";
import { verifySshHostKey } from "$lib/server/core/ssh-host-key";

import type { CheckedArchive } from "../exporters/archive-credential";
import { archiveChunkSize } from "../exporters/archive-stream";

export interface GhesCommandResult {
  stdout: string;
  stderr: string;
}

type MapCancellationGrace = () => AbortSignal | undefined;

const MAX_COMMAND_OUTPUT = 64 * 1024 * 1024;
const GUID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9-]{7,127}$/;

function quote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

function requireGuid(value: string): string {
  if (!GUID_PATTERN.test(value)) throw new TypeError("Invalid ghe-migrator GUID");
  return value;
}

/** A completed map can reject individual CSV rows even when its exit status is zero. */
export class RejectedGhesMapRows extends Error {
  constructor(
    readonly rowNumbers: number[],
    readonly exitCode = 0,
  ) {
    super("GHES rejected mapping rows");
  }
}

/** Only emitted after a connected close with a definite nonzero status. */
export class GhesCommandFailed extends Error {
  constructor(readonly exitCode: number) {
    super(`GHES command exited ${exitCode}`);
  }
}

export class GhesMigratorBusyError extends Error {
  constructor() {
    super("ghe-migrator is already running on GHES; retry after it finishes");
  }
}

/** ghe-migrator output whose stdout carries the exact source URL keys of users and teams. */
export type GhesExactOutput = "conflicts" | "mapping records";

/**
 * A completed ghe-migrator read whose stdout is not valid UTF-8. Replacing the
 * bytes would change the exact keys mappings are matched and saved by, so the
 * output is refused. The message names the command only, never its bytes.
 */
export class GhesOutputEncodingError extends Error {
  constructor(readonly output: GhesExactOutput) {
    super(`ghe-migrator ${output} output is not valid UTF-8`);
  }
}

// Both keep a leading BOM, as Buffer#toString did; the CSV parser handles it.
const replacingUtf8 = new TextDecoder("utf-8", { ignoreBOM: true });
const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/**
 * Decodes a whole stream once, so a character split across SSH data chunks
 * stays intact. Exact output refuses invalid bytes; other output (logs, GUIDs,
 * errors) replaces them, so an import's result never depends on its log text.
 */
function decodeOutput(chunks: readonly Buffer[], exact?: GhesExactOutput): string {
  const bytes = Buffer.concat(chunks);
  if (!exact) return replacingUtf8.decode(bytes);
  try {
    return strictUtf8.decode(bytes);
  } catch {
    throw new GhesOutputEncodingError(exact);
  }
}

// GHES 3.22.5 prints both lines before dispatch when its native flock fails.
const PREPARE_GUARD =
  "unable to lock /tmp/migrator-lockfile\n\nghe-migrator already running, please wait for it to complete before continuing\n";

function checkBusy(command: string, exit: number | null, stdout: string, stderr: string) {
  if (exit === null || !command.startsWith("ghe-migrator ")) return;
  const output = `${stdout}\n${stderr}`;
  const busy = /ghe-migrator already running\b/i.test(output);
  if (command.startsWith("ghe-migrator prepare ")) {
    if (exit === 0 && stdout === PREPARE_GUARD && stderr === "") throw new GhesMigratorBusyError();
    // A partial guard alongside a GUID cannot confirm success either.
    if (busy || output.includes("unable to lock /tmp/migrator-lockfile"))
      throw new Error("Ambiguous ghe-migrator prepare output");
  } else if (busy) throw new GhesMigratorBusyError();
}

/** The result of a closed channel, or the error its exit status and output name. */
function channelResult(
  command: string,
  exitCode: number | null,
  stdoutChunks: readonly Buffer[],
  stderrChunks: readonly Buffer[],
  exact?: GhesExactOutput,
): GhesCommandResult {
  const stdout = decodeOutput(stdoutChunks);
  const stderr = decodeOutput(stderrChunks);
  checkBusy(command, exitCode, stdout, stderr);
  if (exitCode !== null && command.startsWith("ghe-migrator map ")) {
    const rejected = stderr.split("\n").filter((line) => /couldn't map/i.test(line));
    if (rejected.length)
      throw new RejectedGhesMapRows(
        rejected.map((line) => Number(/\brow (\d+):/i.exec(line)?.[1])),
        exitCode,
      );
  }
  if (exitCode !== null && exitCode !== 0 && !exact && command.startsWith("ghe-migrator ")) {
    if (command.startsWith("ghe-migrator prepare ") && /Migration GUID:/i.test(stdout))
      throw new Error("Ambiguous ghe-migrator prepare output");
    throw new GhesCommandFailed(exitCode);
  }
  if (exitCode !== 0)
    throw new Error(stderr.trim() || stdout.trim() || `GHES command exited ${exitCode}`);
  // Only a completed read is checked, so an encoding error is a known outcome.
  return { stdout: exact ? decodeOutput(stdoutChunks, exact) : stdout, stderr };
}

function collectChannel(
  channel: ClientChannel,
  connected: () => boolean,
  command: string,
  input?: string,
  exact?: GhesExactOutput,
): Promise<GhesCommandResult> {
  return new Promise((resolve, reject) => {
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let bytes = 0;
    let exitCode: number | null = null;
    const append = (chunks: Buffer[], chunk: Buffer): void => {
      bytes += chunk.byteLength;
      if (bytes > MAX_COMMAND_OUTPUT) {
        reject(new Error(`GHES command output exceeded ${MAX_COMMAND_OUTPUT} bytes`));
        channel.close();
        return;
      }
      chunks.push(chunk);
    };
    channel.on("data", (chunk: Buffer) => append(stdout, chunk));
    channel.stderr.on("data", (chunk: Buffer) => append(stderr, chunk));
    channel.on("exit", (code: number | null) => {
      exitCode = code;
    });
    channel.on("error", reject);
    channel.stderr.on("error", reject);
    channel.on("close", () => {
      try {
        // ssh2 also closes channels when cleaning up a lost connection.
        if (!connected()) throw new Error("GHES SSH connection lost before command close");
        if (!Number.isSafeInteger(exitCode)) throw new Error("Missing GHES SSH exit status");
        resolve(channelResult(command, exitCode, stdout, stderr, exact));
      } catch (error) {
        reject(error);
      }
    });
    channel.end(input);
  });
}

function acknowledgements(channel: ClientChannel): { next(): Promise<void>; dispose(): void } {
  let buffered = Buffer.alloc(0);
  let pending: { resolve(): void; reject(error: Error): void } | null = null;
  let closedError: Error | null = null;
  const process = () => {
    if (!pending || buffered.length === 0) return;
    const code = buffered[0];
    if (code === 0) {
      buffered = buffered.subarray(1);
      const current = pending;
      pending = null;
      current.resolve();
      return;
    }
    if (code !== 1 && code !== 2) {
      const current = pending;
      pending = null;
      current.reject(new Error(`SCP returned unexpected acknowledgement ${code}`));
      return;
    }
    const newline = buffered.indexOf(0x0a, 1);
    if (newline === -1) return;
    const message = buffered.subarray(1, newline).toString("utf8").trim();
    buffered = buffered.subarray(newline + 1);
    const current = pending;
    pending = null;
    current.reject(new Error(message || "SCP transfer failed"));
  };
  const onData = (chunk: Buffer) => {
    buffered = Buffer.concat([buffered, chunk]);
    process();
  };
  const onError = (error: Error) => {
    closedError = error;
    const current = pending;
    pending = null;
    current?.reject(error);
  };
  const onClose = () => onError(new Error("SCP channel closed before acknowledgement"));
  channel.on("data", onData);
  channel.on("error", onError);
  channel.on("close", onClose);
  return {
    next: () =>
      new Promise<void>((resolve, reject) => {
        if (closedError) return reject(closedError);
        if (pending) return reject(new Error("SCP acknowledgement already pending"));
        pending = { resolve, reject };
        process();
      }),
    dispose: () => {
      channel.off("data", onData);
      channel.off("error", onError);
      channel.off("close", onClose);
    },
  };
}

async function write(channel: ClientChannel, chunk: Buffer | string): Promise<void> {
  if (channel.write(chunk)) return;
  await new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      channel.off("drain", onDrain);
      channel.off("error", onError);
      channel.off("close", onClose);
    };
    const onDrain = () => {
      cleanup();
      resolve();
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const onClose = () => onError(new Error("SCP channel closed during transfer"));
    channel.once("close", onClose);
    channel.once("drain", onDrain);
    channel.once("error", onError);
  });
}

// Bound at module scope: the constructor parameter named `config` shadows the import.
const configuredCommandDeadlineMs = config.timeouts.ghesSshCommandMs;

export class ChangedArchiveUpload extends Error {}

export class GhesSshClient {
  readonly #config: GhesTargetConnectionConfig;
  readonly #client: Client;
  #connected = false;
  #signal?: AbortSignal;
  readonly #deadlineMs: number;

  constructor(
    config: GhesTargetConnectionConfig,
    client: Client = new Client(),
    deadlineMs = configuredCommandDeadlineMs(),
    private readonly mapGraceMs = 10_000,
  ) {
    this.#config = config;
    this.#client = client;
    this.#deadlineMs =
      Number.isInteger(deadlineMs) && deadlineMs > 0 && deadlineMs <= 2147483647
        ? deadlineMs
        : 6 * 60 * 60 * 1000;
  }

  async connect(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    this.#signal = signal;
    const options: ConnectConfig = {
      host: this.#config.sshHost,
      port: this.#config.sshPort,
      username: this.#config.sshUsername,
      privateKey: this.#config.sshPrivateKey,
      hostVerifier: (key: Buffer) => verifySshHostKey(key, this.#config.sshHostFingerprint),
      keepaliveInterval: 15000,
      keepaliveCountMax: 3,
      readyTimeout: 30_000,
    };
    await new Promise<void>((resolve, reject) => {
      const abort = () => {
        this.#client.end();
        reject(signal?.reason);
      };
      signal?.addEventListener("abort", abort, { once: true });
      this.#client
        .once("ready", () => {
          signal?.removeEventListener("abort", abort);
          this.#connected = true;
          resolve();
        })
        .once("end", () => {
          this.#connected = false;
        })
        .once("close", () => {
          this.#connected = false;
          signal?.removeEventListener("abort", abort);
          reject(new Error("GHES SSH connection closed before ready"));
        })
        .once("error", (error) => {
          this.#connected = false;
          signal?.removeEventListener("abort", abort);
          reject(error);
        })
        .connect(options);
    });
  }

  disconnect(): void {
    this.#connected = false;
    this.#client.end();
  }

  remoteArchivePath(localPath: string): string {
    const name = basename(localPath);
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*\.tar\.gz$/.test(name)) {
      throw new TypeError("Invalid GHES archive filename");
    }
    return `${this.#config.remoteDirectory}/${name}`;
  }

  async availableUploadBytes(): Promise<number> {
    const { stdout } = await this.#exec(
      `LC_ALL=C df -B1 --output=avail -- ${quote(this.#config.remoteDirectory)}`,
    );
    const match = /^Avail\s*\n[ \t]*(\d+)$/.exec(stdout.trim());
    const bytes = Number(match?.[1]);
    if (!Number.isSafeInteger(bytes)) throw new Error("Invalid GHES free space measurement");
    return bytes;
  }

  async uploadArchive(
    localPath: string,
    signal?: AbortSignal,
    expectedSha?: string,
    checked?: CheckedArchive,
  ) {
    return this.#bounded(
      () => this.#uploadArchive(localPath, signal, expectedSha, checked),
      signal,
    );
  }

  async #uploadArchive(
    localPath: string,
    signal?: AbortSignal,
    expectedSha?: string,
    checked?: CheckedArchive,
  ) {
    signal?.throwIfAborted();
    const remotePath = this.remoteArchivePath(localPath);
    const archive = await lstat(localPath);
    if (!archive.isFile() || archive.isSymbolicLink() || !Number.isSafeInteger(archive.size)) {
      throw new Error("GHES migration archive is not a regular file with a supported size");
    }
    const channel = await this.#openChannel(`scp -t ${quote(remotePath)}`);
    const acknowledger = acknowledgements(channel);

    try {
      await acknowledger.next();
      await write(channel, `C0644 ${archive.size} ${basename(remotePath)}\n`);
      await acknowledger.next();
      expectedSha ??= checked?.sha256;
      const digest = expectedSha ? new Bun.CryptoHasher("sha256") : undefined;
      let index = 0;
      for await (const chunk of createReadStream(localPath, { highWaterMark: archiveChunkSize })) {
        if (checked && !checked.verify(index++, chunk))
          throw new ChangedArchiveUpload("The checked archive changed during transfer");
        digest?.update(chunk);
        signal?.throwIfAborted();
        await write(channel, chunk as Buffer);
      }
      if (digest && digest.digest("hex") !== expectedSha)
        throw new ChangedArchiveUpload("The planned archive changed during transfer");
      await write(channel, Buffer.from([0]));
      await acknowledger.next();
      channel.end();
      return remotePath;
    } finally {
      acknowledger.dispose();
    }
  }

  async matchesArchive(remotePath: string, sha256: string): Promise<boolean> {
    const result = await this.#exec(`sha256sum < ${quote(remotePath)}`);
    return !result.stderr && result.stdout === `${sha256}  -\n`;
  }

  async prepare(remotePath: string): Promise<string> {
    const result = await this.#exec(`ghe-migrator prepare ${quote(remotePath)}`);
    const match = result.stdout.match(/Migration GUID:\s*([A-Za-z0-9][A-Za-z0-9-]{7,127})/i);
    if (!match?.[1]) throw new Error("ghe-migrator prepare did not return a Migration GUID");
    return requireGuid(match[1]);
  }

  conflicts(guid: string): Promise<GhesCommandResult> {
    return this.#exec(`ghe-migrator conflicts -g ${requireGuid(guid)}`, undefined, "conflicts");
  }
  mappingRecords(guid: string, includeIdentities = false): Promise<GhesCommandResult> {
    const models = includeIdentities
      ? "organization,repository,user,team"
      : "organization,repository";
    return this.#exec(
      `ghe-migrator audit -m ${models} -g ${requireGuid(guid)}`,
      undefined,
      "mapping records",
    );
  }
  map(guid: string, csv: string, grace?: MapCancellationGrace): Promise<GhesCommandResult> {
    return this.#exec(
      `ghe-migrator map -i /dev/stdin -g ${requireGuid(guid)}`,
      csv,
      undefined,
      grace,
    );
  }
  import(remotePath: string, guid: string): Promise<GhesCommandResult> {
    return this.#exec(
      `ghe-migrator import ${quote(remotePath)} -g ${requireGuid(guid)} -u ${quote(this.#config.siteAdminUsername)} -p ${quote(this.#config.siteAdminToken)}`,
    );
  }
  repositoryAudit(guid: string): Promise<GhesCommandResult> {
    return this.#exec(
      `ghe-migrator audit -m repository -g ${requireGuid(guid)}`,
      undefined,
      "mapping records",
    );
  }
  auditFailures(guid: string): Promise<GhesCommandResult> {
    return this.#exec(
      `ghe-migrator audit -s failed_import,failed_map,failed_rename,failed_merge -g ${requireGuid(guid)}`,
    );
  }
  unlock(guid: string): Promise<GhesCommandResult> {
    return this.#exec(`ghe-migrator unlock -g ${requireGuid(guid)}`);
  }
  removeArchive(remotePath: string): Promise<GhesCommandResult> {
    return this.#exec(`rm -f -- ${quote(remotePath)}`);
  }

  async #exec(
    command: string,
    input?: string,
    exact?: GhesExactOutput,
    grace?: MapCancellationGrace,
  ): Promise<GhesCommandResult> {
    let submitted = false;
    return this.#bounded(
      async () => {
        const channel = await this.#openChannel(command);
        this.#signal?.throwIfAborted();
        const response = collectChannel(channel, () => this.#connected, command, input, exact);
        submitted = true;
        return response;
      },
      this.#signal,
      () => (submitted ? grace?.() : undefined),
    );
  }

  async #bounded<T>(
    operation: () => Promise<T>,
    signal = this.#signal,
    grace?: MapCancellationGrace,
  ): Promise<T> {
    signal?.throwIfAborted();
    const interrupted = Promise.withResolvers<never>();
    const interrupt = () => {
      interrupted.reject(new Error("GHES SSH command interrupted"));
      this.#connected = false;
      this.#client.destroy();
    };
    const deadline = setTimeout(interrupt, this.#deadlineMs);
    let retirement: AbortSignal | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const abort = () => {
      retirement = grace?.();
      if (!retirement || retirement.aborted) return interrupt();
      // Only drain the submitted map. Neither its original deadline nor shutdown
      // can be deferred, and the aborted run signal still fences the next command.
      retirement.addEventListener("abort", interrupt, { once: true });
      timer = setTimeout(interrupt, this.mapGraceMs);
    };
    signal?.addEventListener("abort", abort, { once: true });
    try {
      return await Promise.race([operation(), interrupted.promise]);
    } finally {
      clearTimeout(deadline);
      clearTimeout(timer);
      retirement?.removeEventListener("abort", interrupt);
      signal?.removeEventListener("abort", abort);
    }
  }

  async #openChannel(command: string): Promise<ClientChannel> {
    if (!this.#connected) throw new Error("GHES SSH client is not connected");
    return new Promise((resolve, reject) => {
      this.#client.exec(command, (error, stream) => (error ? reject(error) : resolve(stream)));
    });
  }
}
