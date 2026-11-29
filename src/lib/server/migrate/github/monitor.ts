import type {
  Counts,
  FailureDetail,
  MigrationEvent,
  Phase,
  Progress,
  Snapshot,
} from "$lib/migrate/types";
import { doesRepoExist, type GitHubTargetClients, getRepoCounts } from "$lib/server/core/github";
import { pollWithRetry, sleep } from "$lib/server/core/polling";
import { readFailureLog } from "../failure-log";
import { migrationLogUrl } from "./log-url";
import { getRepositoryMigration } from "./migration-source";

const defaultDependencies = {
  doesRepoExist,
  fetch: (input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init),
  getRepoCounts,
  getRepositoryMigration,
  wait: sleep,
};
let dependencies = { ...defaultDependencies };

export function __setMonitorDependenciesForTests(
  overrides: Partial<typeof defaultDependencies>,
): () => void {
  dependencies = { ...defaultDependencies, ...overrides };
  return () => {
    dependencies = { ...defaultDependencies };
  };
}

export type MigrationEventEmitter = (event: MigrationEvent) => void;

export interface MonitorConfig {
  clients: GitHubTargetClients;
  targetApiUrl: string;
  migrationId: string;
  githubMigrationId: string;
  targetOrg: string;
  targetRepo: string;
  sourceCounts?: Counts | null;
  pollInterval?: number;
  signal?: AbortSignal;
  emit: MigrationEventEmitter;
}

export interface MonitorResult {
  phase: Phase;
  finalCounts: Counts | null;
}

function snapshotToCounts(snapshot: Snapshot): Counts {
  return {
    commits: snapshot.commits,
    branches: snapshot.branches,
    tags: snapshot.tags,
    issues: snapshot.issues,
    pullRequests: snapshot.pullRequests,
    releases: snapshot.releases,
  };
}

/** What the monitor has observed so far across polls of one import. */
interface MonitorProgress {
  startTime: number;
  sourceCounts: Counts | null;
  previous: Snapshot | null;
  lastPhase: Phase | null;
  terminalPhase: Phase;
  finalCounts: Counts | null;
}

const MAX_CONSECUTIVE_POLL_ERRORS = 10;

export async function monitorRepositoryMigration(config: MonitorConfig): Promise<MonitorResult> {
  const interval = config.pollInterval ?? 60_000;
  const progress: MonitorProgress = {
    startTime: Date.now(),
    sourceCounts: config.sourceCounts ?? null,
    previous: null,
    lastPhase: null,
    terminalPhase: "UNKNOWN",
    finalCounts: null,
  };
  try {
    await pollWithRetry({
      poll: () => pollMigrationOnce(config, progress),
      wait: () => dependencies.wait(interval, config.signal),
      shouldStop: () => config.signal?.aborted ?? false,
      maxConsecutiveErrors: MAX_CONSECUTIVE_POLL_ERRORS,
      onError: (_error, consecutiveErrors) => {
        console.warn(
          `Monitor poll error (${consecutiveErrors}/${MAX_CONSECUTIVE_POLL_ERRORS}) - will retry`,
        );
      },
    });
  } catch {
    throw new Error(
      `Monitor: ${MAX_CONSECUTIVE_POLL_ERRORS} consecutive poll failures; check the target migration ID`,
    );
  }
  return { phase: progress.terminalPhase, finalCounts: progress.finalCounts };
}

/** Takes one snapshot, emits its events and reports whether the import reached a terminal phase. */
async function pollMigrationOnce(
  config: MonitorConfig,
  progress: MonitorProgress,
): Promise<boolean> {
  const snapshot = await takeSnapshot(config, progress.startTime, progress.sourceCounts);
  const delta = computeProgress(snapshot, progress.previous);
  if (progress.lastPhase && snapshot.phase !== progress.lastPhase) {
    config.emit({
      migrationId: config.migrationId,
      eventType: "phase_change",
      phase: snapshot.phase,
      payload: { from: progress.lastPhase, to: snapshot.phase },
      createdAt: new Date().toISOString(),
    });
  }
  progress.lastPhase = snapshot.phase;
  if (snapshot.phase === "SUCCEEDED") {
    settleSucceeded(config, progress, snapshot, delta);
    return true;
  }
  if (snapshot.phase === "FAILED") {
    await settleFailed(config, progress, snapshot, delta);
    return true;
  }
  config.emit({
    migrationId: config.migrationId,
    eventType: "snapshot",
    phase: snapshot.phase,
    payload: { progress: delta, sourceCounts: progress.sourceCounts },
    createdAt: new Date().toISOString(),
  });
  progress.previous = snapshot;
  return false;
}

function settleSucceeded(
  config: MonitorConfig,
  progress: MonitorProgress,
  snapshot: Snapshot,
  delta: Progress,
): void {
  config.emit({
    migrationId: config.migrationId,
    eventType: "complete",
    phase: "SUCCEEDED",
    payload: {
      progress: delta,
      sourceCounts: progress.sourceCounts,
      elapsed: (Date.now() - progress.startTime) / 1_000,
    },
    createdAt: new Date().toISOString(),
  });
  progress.previous = snapshot;
  progress.terminalPhase = "SUCCEEDED";
  // Counts from a failed lookup are placeholders, never a measured result.
  progress.finalCounts = snapshot.countsAuthoritative ? snapshotToCounts(snapshot) : null;
}

async function settleFailed(
  config: MonitorConfig,
  progress: MonitorProgress,
  snapshot: Snapshot,
  delta: Progress,
): Promise<void> {
  const detail = await fetchFailureDetail(config, snapshot, progress.startTime);
  config.emit({
    migrationId: config.migrationId,
    eventType: "failure",
    phase: "FAILED",
    payload: { progress: delta, detail },
    createdAt: new Date().toISOString(),
  });
  progress.previous = snapshot;
  progress.terminalPhase = "FAILED";
}

async function takeSnapshot(
  config: MonitorConfig,
  startTime: number,
  sourceCounts: Counts | null,
): Promise<Snapshot> {
  const migration = await dependencies.getRepositoryMigration(
    config.clients.targetGraphql,
    config.githubMigrationId,
  );
  const repoExists = await dependencies.doesRepoExist(
    config.clients.target,
    config.targetOrg,
    config.targetRepo,
  );
  let counts: Counts = {
    commits: 0,
    branches: 0,
    tags: 0,
    issues: 0,
    pullRequests: 0,
    releases: 0,
  };
  let countsAuthoritative = false;
  if (repoExists) {
    try {
      counts = await dependencies.getRepoCounts(
        config.clients.target,
        config.clients.targetGraphql,
        config.targetOrg,
        config.targetRepo,
      );
      countsAuthoritative = true;
    } catch {
      console.warn("Target repository counts unavailable; a later poll will retry.");
    }
  }
  return {
    timestamp: new Date().toISOString(),
    migrationState: migration.state,
    failureReason: migration.failureReason || "",
    migrationLogUrl: migrationLogUrl(migration.migrationLogUrl, config.targetApiUrl) ?? "",
    warningsCount: migration.warningsCount,
    repoExists,
    countsAuthoritative,
    repoSize: 0,
    ...counts,
    phase: detectPhase(migration.state, repoExists, counts, sourceCounts),
    elapsed: (Date.now() - startTime) / 1_000,
  };
}

function detectPhase(
  migrationState: string,
  repoExists: boolean,
  counts: Counts,
  sourceCounts: Counts | null,
): Phase {
  switch (migrationState) {
    case "QUEUED":
      return "QUEUED";
    case "PENDING_VALIDATION":
      return "PENDING_VALIDATION";
    case "FAILED":
    case "FAILED_VALIDATION":
      return "FAILED";
    case "SUCCEEDED":
      return "SUCCEEDED";
    case "IN_PROGRESS":
      if (!repoExists) return "EXPORTING";
      if (counts.issues > 0 || counts.pullRequests > 0) return "IMPORTING_METADATA";
      if (
        sourceCounts &&
        sourceCounts.commits > 0 &&
        counts.commits >= sourceCounts.commits &&
        counts.branches >= sourceCounts.branches
      ) {
        return "IMPORTING_METADATA";
      }
      return "IMPORTING_GIT";
    default:
      return "UNKNOWN";
  }
}

function computeProgress(current: Snapshot, previous: Snapshot | null): Progress {
  const progress: Progress = {
    current,
    previous,
    deltaCommits: 0,
    deltaBranches: 0,
    deltaTags: 0,
    deltaIssues: 0,
    deltaPRs: 0,
    deltaReleases: 0,
    deltaSize: 0,
    commitsPerMin: 0,
    issuesPerMin: 0,
  };
  if (previous) {
    progress.deltaCommits = current.commits - previous.commits;
    progress.deltaBranches = current.branches - previous.branches;
    progress.deltaTags = current.tags - previous.tags;
    progress.deltaIssues = current.issues - previous.issues;
    progress.deltaPRs = current.pullRequests - previous.pullRequests;
    progress.deltaReleases = current.releases - previous.releases;
    progress.deltaSize = current.repoSize - previous.repoSize;
    const elapsedMinutes =
      (new Date(current.timestamp).getTime() - new Date(previous.timestamp).getTime()) / 60_000;
    if (elapsedMinutes > 0 && progress.deltaCommits > 0) {
      progress.commitsPerMin = progress.deltaCommits / elapsedMinutes;
    }
    if (elapsedMinutes > 0 && progress.deltaIssues > 0) {
      progress.issuesPerMin = progress.deltaIssues / elapsedMinutes;
    }
  }
  return progress;
}

async function fetchFailureDetail(
  config: MonitorConfig,
  snapshot: Snapshot,
  startTime: number,
): Promise<FailureDetail> {
  const detail: FailureDetail = {
    migrationId: config.migrationId,
    state: snapshot.migrationState,
    failureReason: snapshot.failureReason,
    elapsed: (Date.now() - startTime) / 1_000,
    logUrl: snapshot.migrationLogUrl,
    logEntries: [],
  };
  if (!snapshot.migrationLogUrl) return detail;

  let message: string | undefined;
  try {
    const token = await config.clients.getTargetToken();
    const response = await dependencies.fetch(snapshot.migrationLogUrl, {
      headers: { Authorization: `Bearer ${token}` },
      redirect: "error",
      signal: config.signal,
    });
    const log = await readFailureLog(response, token);
    detail.logEntries = log.entries;
    if (log.truncated) message = "Migration log entries were omitted or shortened.";
  } catch {
    message = "Migration log could not be read.";
  }
  if (message) {
    config.emit({
      migrationId: config.migrationId,
      eventType: "step",
      phase: null,
      payload: { message },
      createdAt: new Date().toISOString(),
    });
  }
  return detail;
}
