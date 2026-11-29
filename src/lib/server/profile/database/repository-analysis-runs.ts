import type { Database } from "bun:sqlite";
import { z } from "zod";
import type {
  RepositoryAnalysisDetail,
  RepositoryAnalysisJob,
  RepositoryAnalysisJobState,
  RepositoryAnalysisRun,
  RepositoryAnalysisState,
} from "$lib/profile/repository-analysis";
import {
  findingsFromGitSizerMetrics,
  normalizeGitSizerMetrics,
  requiresRepositoryAnalysis,
} from "$lib/profile/repository-analysis";
import { getDb, queryAll, queryOne, storedNumber } from "$lib/server/core/db";
import { findSourceProviderAdapter } from "$lib/source-provider";
import type { RepoSignals } from "../types";
import { PLANNING_COLUMNS, planningRepo, planningRow } from "./repos";
import { parsePersistedRepoSignals } from "./results";

const GIB = 1024 ** 3;
const POLICY_VERSION = 1;

// States mirror the CHECK constraints on the analysis run and job tables.
const ANALYSIS_RUN_STATES = [
  "queued",
  "running",
  "finalizing",
  "completed",
  "failed",
  "cancelled",
] as const satisfies readonly RepositoryAnalysisState[];
const ANALYSIS_JOB_STATES = [
  "queued",
  "running",
  "succeeded",
  "failed",
  "cancelled",
] as const satisfies readonly RepositoryAnalysisJobState[];

const analysisRunRow = z
  .object({
    id: z.string(),
    profile_run_id: z.string(),
    state: z.enum(ANALYSIS_RUN_STATES),
    policy_version: storedNumber,
    selected_repo_count: storedNumber,
    completed_repo_count: storedNumber,
    failed_repo_count: storedNumber,
    unknown_size_repo_count: storedNumber,
    estimated_clone_bytes: storedNumber,
    estimated_peak_workspace_bytes: storedNumber,
    started_at: z.string(),
    completed_at: z.string().nullable(),
    failure_reason: z.string().nullable(),
  })
  .describe("repository analysis run");

type AnalysisRunRow = z.output<typeof analysisRunRow>;

// Result columns come from a LEFT JOIN, so they are null for a job without a result.
const analysisJobRow = z
  .object({
    id: z.string(),
    analysis_run_id: z.string(),
    profile_repo_id: storedNumber,
    name_with_owner: z.string(),
    state: z.enum(ANALYSIS_JOB_STATES),
    priority: storedNumber,
    priority_reasons: z.string(),
    estimated_workspace_bytes: storedNumber.nullable(),
    attempt: storedNumber,
    failure_reason: z.string().nullable(),
    captured_at: z.string().nullable(),
    mirror_size_bytes: storedNumber.nullable(),
    lfs_pointer_count: storedNumber.nullable(),
    lfs_declared_bytes: storedNumber.nullable(),
    metrics: z.string().nullable(),
  })
  .describe("repository analysis job");

type AnalysisJobRow = z.output<typeof analysisJobRow>;

const analysisCandidateRow = z
  .object({
    id: storedNumber,
    nameWithOwner: z.string(),
    signals: z.string(),
    blockers: storedNumber,
    warnings: storedNumber,
  })
  .describe("repository analysis candidate");

const analysisProfileRow = z
  .object({ state: z.string(), source_provider: z.string() })
  .describe("repository analysis profile");

export interface RepositoryAnalysisRunDeps {
  newId(): string;
  nowMs(): number;
}

const DEFAULT_DEPS: RepositoryAnalysisRunDeps = {
  newId: () => Bun.randomUUIDv7(),
  nowMs: () => Date.now(),
};

function rowToRun(row: AnalysisRunRow): RepositoryAnalysisRun {
  return {
    id: row.id,
    profileRunId: row.profile_run_id,
    state: row.state,
    policyVersion: row.policy_version,
    selectedRepoCount: row.selected_repo_count,
    completedRepoCount: row.completed_repo_count,
    failedRepoCount: row.failed_repo_count,
    unknownSizeRepoCount: row.unknown_size_repo_count,
    estimatedCloneBytes: row.estimated_clone_bytes,
    estimatedPeakWorkspaceBytes: row.estimated_peak_workspace_bytes,
    startedAt: row.started_at,
    completedAt: row.completed_at,
    failureReason: row.failure_reason,
  };
}

function rowToJob(row: AnalysisJobRow): RepositoryAnalysisJob {
  const gitSizerMetrics = normalizeGitSizerMetrics(JSON.parse(row.metrics ?? "{}"));
  return {
    id: row.id,
    analysisRunId: row.analysis_run_id,
    profileRepoId: row.profile_repo_id,
    nameWithOwner: row.name_with_owner,
    state: row.state,
    priority: row.priority,
    priorityReasons: JSON.parse(row.priority_reasons) as string[],
    estimatedWorkspaceBytes: row.estimated_workspace_bytes,
    attempt: row.attempt,
    failureReason: row.failure_reason,
    result:
      row.captured_at === null || row.mirror_size_bytes === null
        ? null
        : {
            capturedAt: row.captured_at,
            mirrorSizeBytes: row.mirror_size_bytes,
            lfsPointerCount: row.lfs_pointer_count ?? 0,
            lfsDeclaredBytes: row.lfs_declared_bytes ?? 0,
            gitSizerMetrics,
            gitSizerFindings: findingsFromGitSizerMetrics(gitSizerMetrics),
          },
  };
}

function workspaceEstimate(signals: RepoSignals): number | null {
  return signals.diskUsageKb === null ? null : signals.diskUsageKb * 1024 * 2 + GIB;
}

function priorityFor(signals: RepoSignals): { score: number; reasons: string[] } {
  const reasons: string[] = [];
  let score = 0;
  if (signals.diskUsageKb === null) {
    score += 400;
    reasons.push("Unknown API size");
  }
  if (signals.usesLfs) {
    score += 300;
    reasons.push("LFS configuration detected");
  }
  if ((signals.diskUsageKb ?? 0) >= 5 * 1024 ** 2) {
    score += 200;
    reasons.push("API size at least 5 GiB");
  } else if ((signals.diskUsageKb ?? 0) >= 1024 ** 2) {
    score += 100;
    reasons.push("API size at least 1 GiB");
  }
  if (signals.branchesCount >= 5_000) {
    score += 100;
    reasons.push("At least 5,000 branches");
  }
  if (reasons.length === 0) reasons.push("Required non-empty repository analysis");
  return { score, reasons };
}

const RUN_COLUMNS = `id, profile_run_id, state, policy_version, selected_repo_count,
  completed_repo_count, failed_repo_count, unknown_size_repo_count, estimated_clone_bytes,
  estimated_peak_workspace_bytes, started_at, completed_at, failure_reason`;

function getSelectedRepositoryAnalysisRun(
  profileRunId: string,
  requestedId?: string,
): RepositoryAnalysisRun | null {
  const database = getDb();
  const row = requestedId
    ? queryOne(
        database.prepare(
          `SELECT ${RUN_COLUMNS} FROM profile_repository_analysis_runs
           WHERE profile_run_id = ? AND id = ?`,
        ),
        analysisRunRow,
        profileRunId,
        requestedId,
      )
    : queryOne(
        database.prepare(
          `SELECT ${RUN_COLUMNS} FROM profile_repository_analysis_runs
           WHERE profile_run_id = ?
           ORDER BY CASE WHEN state IN ('queued', 'running', 'finalizing') THEN 0 ELSE 1 END,
                    started_at DESC LIMIT 1`,
        ),
        analysisRunRow,
        profileRunId,
      );
  return row ? rowToRun(row) : null;
}

export function getRepositoryAnalysisDetail(
  profileRunId: string,
  requestedId?: string,
): RepositoryAnalysisDetail | null {
  const run = getSelectedRepositoryAnalysisRun(profileRunId, requestedId);
  if (!run) return null;
  const rows = queryAll(
    getDb().prepare(
      `SELECT jobs.id, jobs.analysis_run_id, jobs.profile_repo_id, jobs.name_with_owner,
              jobs.state, jobs.priority, jobs.priority_reasons, jobs.estimated_workspace_bytes,
              jobs.attempt, jobs.failure_reason, results.captured_at, results.mirror_size_bytes,
              results.metrics,
              COALESCE(lfs.pointer_count, 0) AS lfs_pointer_count,
              COALESCE(lfs.declared_bytes, 0) AS lfs_declared_bytes
       FROM profile_repository_analysis_jobs jobs
       LEFT JOIN profile_repository_analysis_results results
         ON results.analysis_job_id = jobs.id AND results.attempt = jobs.attempt
       LEFT JOIN (
         SELECT analysis_result_id, COUNT(*) AS pointer_count,
                COALESCE(SUM(declared_size_bytes), 0) AS declared_bytes
         FROM profile_repository_analysis_lfs_pointers
         GROUP BY analysis_result_id
       ) lfs ON lfs.analysis_result_id = results.id
       WHERE jobs.analysis_run_id = ?
       ORDER BY jobs.priority DESC, jobs.estimated_workspace_bytes ASC, jobs.name_with_owner ASC`,
    ),
    analysisJobRow,
    run.id,
  );
  return { run, jobs: rows.map(rowToJob) };
}

export function findRepositoriesAwaitingAnalysis(
  profileRunId: string,
  names: readonly string[],
): string[] {
  const uniqueNames = [...new Set(names)];
  if (uniqueNames.length === 0) return [];
  const placeholders = uniqueNames.map(() => "?").join(", ");
  const rows = queryAll(
    getDb().prepare(
      `SELECT ${PLANNING_COLUMNS}
       FROM profile_repos
       WHERE run_id = ? AND name_with_owner IN (${placeholders})`,
    ),
    planningRow,
    profileRunId,
    ...uniqueNames,
  );
  const jobStates = new Map(
    getRepositoryAnalysisDetail(profileRunId)?.jobs.map((job) => [job.nameWithOwner, job.state]) ??
      [],
  );
  return rows
    .map(planningRepo)
    .filter(
      (repo) =>
        requiresRepositoryAnalysis(repo) && jobStates.get(repo.nameWithOwner) !== "succeeded",
    )
    .map((repo) => repo.nameWithOwner);
}

function readAnalysisProfile(database: Database, profileRunId: string) {
  return queryOne(
    database.prepare("SELECT state, source_provider FROM profile_runs WHERE id = ?"),
    analysisProfileRow,
    profileRunId,
  );
}

function readAnalysisCandidates(database: Database, profileRunId: string) {
  return queryAll(
    database.prepare(
      "SELECT id, name_with_owner AS nameWithOwner, signals, blockers, warnings FROM profile_repos WHERE run_id = ?",
    ),
    analysisCandidateRow,
    profileRunId,
  );
}

type AnalysisCandidate = z.output<typeof analysisCandidateRow> & { parsedSignals: RepoSignals };

/** Only completed GitHub profiles carry the signals the Git analysis policy needs. */
function assertAnalysisEligibleProfile(database: Database, profileRunId: string): void {
  const profile = readAnalysisProfile(database, profileRunId);
  if (!profile) throw new Error("Profile run not found");
  if (!findSourceProviderAdapter(profile.source_provider)?.profileFeatures.repositoryAnalysis) {
    throw new Error("Repository analysis is available only for GitHub profiles");
  }
  if (profile.state !== "completed") {
    throw new Error("Repository analysis requires a completed profile");
  }
}

/** Starting again while a run is still active returns that run instead of queueing a duplicate. */
function activeRepositoryAnalysis(profileRunId: string): RepositoryAnalysisDetail | null {
  const active = getSelectedRepositoryAnalysisRun(profileRunId);
  if (!active || !["queued", "running", "finalizing"].includes(active.state)) return null;
  const detail = getRepositoryAnalysisDetail(profileRunId, active.id);
  if (!detail) throw new Error("Active repository analysis could not be read");
  return detail;
}

/** Empty repositories are analyzed only when their profile findings still require it. */
function selectAnalysisCandidates(database: Database, profileRunId: string): AnalysisCandidate[] {
  const selected = readAnalysisCandidates(database, profileRunId)
    .map((row) => ({ ...row, parsedSignals: parsePersistedRepoSignals(row.signals) }))
    .filter(
      ({ parsedSignals, ...repo }) =>
        !parsedSignals.isEmpty || requiresRepositoryAnalysis({ ...repo, isEmpty: true }),
    );
  if (selected.length === 0)
    throw new Error("Profile has no repositories eligible for Git analysis");
  return selected;
}

function insertAnalysisRun(
  database: Database,
  run: { id: string; profileRunId: string; startedAt: string },
  selected: AnalysisCandidate[],
): void {
  const estimates = selected.map(({ parsedSignals }) => workspaceEstimate(parsedSignals));
  const estimatedCloneBytes = selected.reduce(
    (total, { parsedSignals }) => total + (parsedSignals.diskUsageKb ?? 0) * 1024,
    0,
  );
  const estimatedPeakWorkspaceBytes = Math.max(0, ...estimates.map((value) => value ?? 0));
  database
    .prepare(
      `INSERT INTO profile_repository_analysis_runs
        (id, profile_run_id, state, policy_version, selected_repo_count,
         unknown_size_repo_count, estimated_clone_bytes, estimated_peak_workspace_bytes,
         started_at)
       VALUES (?, ?, 'queued', ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      run.id,
      run.profileRunId,
      POLICY_VERSION,
      selected.length,
      estimates.filter((value) => value === null).length,
      estimatedCloneBytes,
      estimatedPeakWorkspaceBytes,
      run.startedAt,
    );
}

function insertAnalysisJobs(
  database: Database,
  analysisRunId: string,
  selected: AnalysisCandidate[],
  deps: RepositoryAnalysisRunDeps,
): void {
  const insertJob = database.prepare(
    `INSERT INTO profile_repository_analysis_jobs
      (id, analysis_run_id, profile_repo_id, name_with_owner, priority,
       priority_reasons, estimated_workspace_bytes)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const row of selected) {
    const priority = priorityFor(row.parsedSignals);
    insertJob.run(
      deps.newId(),
      analysisRunId,
      row.id,
      row.nameWithOwner,
      priority.score,
      JSON.stringify(priority.reasons),
      workspaceEstimate(row.parsedSignals),
    );
  }
}

export function startRepositoryAnalysis(
  profileRunId: string,
  deps: RepositoryAnalysisRunDeps = DEFAULT_DEPS,
): RepositoryAnalysisDetail & { created: boolean } {
  const database = getDb();
  const analysisRunId = deps.newId();
  const startedAt = new Date(deps.nowMs()).toISOString();

  // The active-run check and the inserts share one transaction so a start never queues a second run.
  return database.transaction(() => {
    assertAnalysisEligibleProfile(database, profileRunId);
    const active = activeRepositoryAnalysis(profileRunId);
    if (active) return { ...active, created: false };

    const selected = selectAnalysisCandidates(database, profileRunId);
    insertAnalysisRun(database, { id: analysisRunId, profileRunId, startedAt }, selected);
    insertAnalysisJobs(database, analysisRunId, selected, deps);

    const detail = getRepositoryAnalysisDetail(profileRunId, analysisRunId);
    if (!detail) throw new Error("Repository analysis could not be read after creation");
    return { ...detail, created: true };
  })();
}

export function cancelRepositoryAnalysis(profileRunId: string, analysisRunId: string): void {
  const database = getDb();
  database.transaction(() => {
    const result = database
      .prepare(
        `UPDATE profile_repository_analysis_runs
         SET state = 'cancelled', completed_at = $completed_at
         WHERE id = $id AND profile_run_id = $profile_run_id
           AND state IN ('queued', 'running', 'finalizing')`,
      )
      .run({
        $id: analysisRunId,
        $profile_run_id: profileRunId,
        $completed_at: new Date().toISOString(),
      });
    if (result.changes === 0) throw new Error("Active repository analysis not found");
    database
      .prepare(
        `UPDATE profile_repository_analysis_jobs
         SET state = 'cancelled', completed_at = $completed_at
         WHERE analysis_run_id = $id AND state IN ('queued', 'running')`,
      )
      .run({ $id: analysisRunId, $completed_at: new Date().toISOString() });
  })();
}
