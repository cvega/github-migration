import { createHash } from "node:crypto";
import { mkdir, rm, statfs, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { getCACertificates } from "node:tls";
import { childProcessEnvironment } from "$lib/server/core/config";
import { sourceBaseUrl } from "$lib/source-provider";
import type {
  ClaimedRepositoryAnalysisJob,
  RepositoryAnalysisResultInput,
} from "../database/repository-analysis-jobs";
import type { ReportAnalyzerProgress } from "./health";

const GIB = 1024 ** 3;
const MAX_OUTPUT_BYTES = 512 * 1024;
const DEFAULT_TIMEOUT_MS = 6 * 60 * 60_000;
const WORKSPACE_PROGRESS_LIMIT_MS = 15 * 60_000;
const COMMAND_PROGRESS_GRACE_MS = 60_000;

/** A locally constructed diagnostic safe to persist in a job and show on its profile. */
export class RepositoryAnalysisError extends Error {}

interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface RepositoryAnalyzerDependencies {
  run(
    command: string[],
    options: { cwd?: string; environment?: Record<string, string>; timeoutMs: number },
  ): Promise<CommandResult>;
  mkdir(path: string): Promise<void>;
  remove(path: string): Promise<void>;
  workspaceCapacity(path: string): Promise<{ capacityBytes: number; freeBytes: number }>;
  getSourceToken(sourceApiUrl: string, nameWithOwner: string): Promise<string>;
}

export interface RepositoryAnalyzerOptions {
  workspaceRoot: string;
  sourceCa?: readonly string[];
  timeoutMs?: number;
  operationalCeilingBytes?: number;
  onProgress?: ReportAnalyzerProgress;
}

async function bounded(stream: ReadableStream<Uint8Array> | null): Promise<string> {
  if (!stream) return "";
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let output = "";
  let bytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes <= MAX_OUTPUT_BYTES) output += decoder.decode(value, { stream: true });
  }
  if (bytes > MAX_OUTPUT_BYTES)
    throw new RepositoryAnalysisError("Analyzer command output exceeded 512 KiB");
  return output + decoder.decode();
}

export async function runAnalyzerCommand(
  command: string[],
  options: { cwd?: string; environment?: Record<string, string>; timeoutMs: number },
): Promise<CommandResult> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs);
  const child = Bun.spawn(command, {
    cwd: options.cwd,
    env: childProcessEnvironment(options.environment),
    stdout: "pipe",
    stderr: "pipe",
    signal: controller.signal,
  });
  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      bounded(child.stdout),
      bounded(child.stderr),
      child.exited,
    ]);
    return { stdout, stderr, exitCode };
  } finally {
    clearTimeout(timeout);
  }
}

const DEFAULT_DEPS: Omit<RepositoryAnalyzerDependencies, "getSourceToken"> = {
  run: runAnalyzerCommand,
  mkdir: async (path) => {
    await mkdir(path, { recursive: true });
  },
  remove: (path) => rm(path, { recursive: true, force: true }),
  workspaceCapacity: async (path) => {
    const stats = await statfs(path);
    return { capacityBytes: stats.blocks * stats.bsize, freeBytes: stats.bavail * stats.bsize };
  },
};

async function successful(
  dependencies: RepositoryAnalyzerDependencies,
  label: string,
  command: string[],
  options: { cwd?: string; environment?: Record<string, string>; timeoutMs: number },
): Promise<string> {
  const result = await dependencies.run(command, options);
  if (result.exitCode !== 0)
    throw new RepositoryAnalysisError(`${label} failed (exit code ${result.exitCode})`);
  return result.stdout.trim();
}

type LfsPointer = RepositoryAnalysisResultInput["lfsPointers"][number];

function invalidLfsInventory(): RepositoryAnalysisError {
  return new RepositoryAnalysisError("Git LFS returned an invalid pointer inventory");
}

/** Returns the `files` array of `git lfs ls-files --json`; Git LFS reports `null` when there are none. */
function lfsInventoryFiles(raw: string): unknown[] {
  const parsed: unknown = JSON.parse(raw || "[]");
  if (!parsed || typeof parsed !== "object" || !("files" in parsed)) {
    throw invalidLfsInventory();
  }
  const files = parsed.files;
  if (files === null) return [];
  if (!Array.isArray(files)) throw invalidLfsInventory();
  return files;
}

function parseLfsPointer(item: unknown): LfsPointer {
  if (!item || typeof item !== "object") throw invalidLfsInventory();
  const candidate = item as Record<string, unknown>;
  const hash = typeof candidate.oid === "string" ? candidate.oid : null;
  const oidType = typeof candidate.oid_type === "string" ? candidate.oid_type : null;
  const oid = hash && oidType ? `${oidType}:${hash}` : null;
  const path = typeof candidate.name === "string" ? candidate.name : null;
  const size = typeof candidate.size === "number" ? candidate.size : null;
  if (!oid || !path || size === null || !Number.isSafeInteger(size) || size < 0) {
    throw invalidLfsInventory();
  }
  return { oid, declaredSizeBytes: size, representativePath: path };
}

/** Keeps the first path seen for each object, since several paths can share one LFS object. */
function normalizeLfsPointers(raw: string): RepositoryAnalysisResultInput["lfsPointers"] {
  const pointers = new Map<string, LfsPointer>();
  for (const item of lfsInventoryFiles(raw)) {
    const pointer = parseLfsPointer(item);
    if (!pointers.has(pointer.oid)) pointers.set(pointer.oid, pointer);
  }
  return [...pointers.values()];
}

/** Rejects a job whose estimated workspace would cut into the reserved free space. */
async function assertWorkspaceCapacity(
  job: ClaimedRepositoryAnalysisJob,
  options: RepositoryAnalyzerOptions,
  dependencies: RepositoryAnalyzerDependencies,
): Promise<void> {
  const capacity = await dependencies.workspaceCapacity(options.workspaceRoot);
  const reserveBytes = Math.max(5 * GIB, Math.ceil(capacity.capacityBytes * 0.1));
  const usableBytes = Math.max(
    0,
    Math.min(
      capacity.freeBytes - reserveBytes,
      options.operationalCeilingBytes ?? Number.MAX_SAFE_INTEGER,
    ),
  );
  if (job.estimatedWorkspaceBytes !== null && job.estimatedWorkspaceBytes > usableBytes) {
    throw new RepositoryAnalysisError(
      `insufficient_workspace: requires ${job.estimatedWorkspaceBytes} bytes; ${usableBytes} bytes available above reserve`,
    );
  }
}

/** The token travels in a per-command Git config header so it never lands in the mirror's config. */
async function cloneMirror(
  job: ClaimedRepositoryAnalysisJob,
  mirror: string,
  timeoutMs: number,
  options: RepositoryAnalyzerOptions,
  dependencies: RepositoryAnalyzerDependencies,
): Promise<void> {
  const token = await dependencies.getSourceToken(job.sourceApiUrl, job.nameWithOwner);
  const cloneUrl = `${sourceBaseUrl(job.sourceApiUrl)}/${job.nameWithOwner}.git`;
  const authorization = Buffer.from(`x-access-token:${token}`).toString("base64");
  const gitEnvironment: Record<string, string> = {
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `http.${cloneUrl}.extraHeader`,
    GIT_CONFIG_VALUE_0: `Authorization: Basic ${authorization}`,
  };
  if (options.sourceCa && cloneUrl.startsWith("https://")) {
    // The attempt workspace owns this file, including cleanup after failed clones.
    const bundle = resolve(dirname(mirror), "clone-ca.pem");
    const roots = new Set([...getCACertificates("system"), ...options.sourceCa]);
    await writeFile(bundle, [...roots].join("\n"), { mode: 0o600, flag: "wx" });
    gitEnvironment.GIT_CONFIG_COUNT = "2";
    gitEnvironment.GIT_CONFIG_KEY_1 = `http.${cloneUrl}.sslCAInfo`;
    gitEnvironment.GIT_CONFIG_VALUE_1 = bundle;
  }
  options.onProgress?.("cloning repository", timeoutMs + COMMAND_PROGRESS_GRACE_MS);
  const result = await dependencies.run(["git", "clone", "--mirror", cloneUrl, mirror], {
    environment: gitEnvironment,
    timeoutMs,
  });
  if (result.exitCode === 0) return;
  if (/server certificate verification failed|SSL certificate problem/i.test(result.stderr)) {
    throw new RepositoryAnalysisError(
      "Git mirror clone failed certificate verification; check SOURCE_CA_BUNDLE",
    );
  }
  throw new RepositoryAnalysisError(`Git mirror clone failed (exit code ${result.exitCode})`);
}

/** An empty mirror has no refs, so git-sizer and Git LFS are skipped rather than run on nothing. */
async function inspectMirror(
  mirror: string,
  timeoutMs: number,
  options: RepositoryAnalyzerOptions,
  dependencies: RepositoryAnalyzerDependencies,
): Promise<RepositoryAnalysisResultInput> {
  const commandOptions = { cwd: mirror, timeoutMs };
  const run = (label: string, command: string[]) =>
    successful(dependencies, label, command, commandOptions);
  options.onProgress?.("inspecting repository", timeoutMs + COMMAND_PROGRESS_GRACE_MS);
  const refs = await run("Git ref fingerprint", [
    "git",
    "for-each-ref",
    "--format=%(refname) %(objectname)",
  ]);
  // Use the cloned mirror's refs because the profile may predate new commits.
  const [rawSizer, rawLfs, du, gitVersion, gitLfsVersion, gitSizerVersion] = await Promise.all([
    refs ? run("git-sizer", ["git-sizer", "--json", "--json-version=2"]) : null,
    refs ? run("Git LFS inventory", ["git", "lfs", "ls-files", "--all", "--json"]) : null,
    run("Mirror size", ["du", "-sk", "."]),
    run("Git version", ["git", "--version"]),
    run("Git LFS version", ["git", "lfs", "version"]),
    run("git-sizer version", ["git-sizer", "--version"]),
  ]);
  const mirrorKilobytes = Number.parseInt(du.split(/\s+/)[0] ?? "", 10);
  if (!Number.isSafeInteger(mirrorKilobytes) || mirrorKilobytes < 0) {
    throw new RepositoryAnalysisError("Unable to determine mirror workspace size");
  }
  return {
    sourceRefFingerprint: `sha256:${createHash("sha256").update(refs).digest("hex")}`,
    mirrorSizeBytes: mirrorKilobytes * 1024,
    gitVersion,
    gitLfsVersion,
    gitSizerVersion,
    metrics: rawSizer === null ? {} : (JSON.parse(rawSizer) as unknown),
    rawArtifact: rawSizer ?? undefined,
    lfsPointers: rawLfs === null ? [] : normalizeLfsPointers(rawLfs),
  };
}

export async function analyzeRepository(
  job: ClaimedRepositoryAnalysisJob,
  options: RepositoryAnalyzerOptions,
  overrides: Partial<RepositoryAnalyzerDependencies> &
    Pick<RepositoryAnalyzerDependencies, "getSourceToken">,
): Promise<RepositoryAnalysisResultInput> {
  const dependencies: RepositoryAnalyzerDependencies = { ...DEFAULT_DEPS, ...overrides };
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  options.onProgress?.("preparing workspace and source access", WORKSPACE_PROGRESS_LIMIT_MS);
  await dependencies.mkdir(options.workspaceRoot);
  const workspace = join(
    options.workspaceRoot,
    job.analysisRunId,
    String(job.profileRepoId),
    String(job.attempt),
  );
  const mirror = join(workspace, "mirror.git");
  await assertWorkspaceCapacity(job, options, dependencies);

  await dependencies.remove(workspace);
  await dependencies.mkdir(workspace);
  try {
    await cloneMirror(job, mirror, timeoutMs, options, dependencies);
    return await inspectMirror(mirror, timeoutMs, options, dependencies);
  } finally {
    options.onProgress?.("cleaning workspace", WORKSPACE_PROGRESS_LIMIT_MS);
    await dependencies.remove(workspace);
  }
}
