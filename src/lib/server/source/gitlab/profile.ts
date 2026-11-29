import { GITLAB_PROFILE_METRIC_KEYS } from "$lib/source/gitlab-metrics";
import { parseGitLabProfileEnrichment } from "$lib/source/profile";
import type {
  GitLabProfileEnrichment,
  GitLabProjectMetrics,
  SourceNamespaceInventory,
} from "$lib/source/types";
import { enrichmentWorkers } from "../enrichment-workers";
import type { GitLabClient } from "./client";
import { DEFAULT_GITLAB_PROFILE_REQUEST_BUDGET } from "./config";
import { GITLAB_PROFILE_CONCURRENCY } from "./inventory";
import { GITLAB_METRIC_COLLECTORS_IN_ORDER } from "./metrics";
import type { GitLabMetricOptions } from "./metrics/types";
import { GitLabGroupHookCache } from "./webhooks";

/** Optional evidence (membership) may issue requests only until this share of the budget is spent; the rest is reserved for required metrics. */
export const GITLAB_OPTIONAL_BUDGET_SHARE = 0.25;

interface GitLabProjectProfile {
  sourceId: string;
  path: string;
  metrics: GitLabProjectMetrics;
}

interface GitLabEnrichmentOptions {
  signal?: AbortSignal;
  nowMs?: number;
  concurrency?: number;
  /** Requests this collection may issue, retries and pagination included. */
  requestBudget?: number;
  /**
   * Absolute limit on the client's call counter shared with earlier phases of
   * the same profile run. Takes precedence over `requestBudget`.
   */
  apiCallCeiling?: number;
}

function validatedEnrichmentLimits(options: GitLabEnrichmentOptions): {
  concurrency: number;
  requestBudget: number;
} {
  const concurrency = options.concurrency ?? GITLAB_PROFILE_CONCURRENCY;
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 16) {
    throw new TypeError("GitLab profile concurrency must be an integer between 1 and 16");
  }
  const requestBudget = options.requestBudget ?? DEFAULT_GITLAB_PROFILE_REQUEST_BUDGET;
  if (!Number.isSafeInteger(requestBudget) || requestBudget < 0) {
    throw new RangeError("GitLab profile request budget must be a non-negative integer");
  }
  if (
    options.apiCallCeiling !== undefined &&
    (!Number.isSafeInteger(options.apiCallCeiling) || options.apiCallCeiling < 0)
  ) {
    throw new RangeError("GitLab API call ceiling must be a non-negative integer");
  }
  return { concurrency, requestBudget };
}

function enrichmentMetricOptions(
  client: GitLabClient,
  inventory: SourceNamespaceInventory,
  options: GitLabEnrichmentOptions,
  requestBudget: number,
  signal: AbortSignal,
): GitLabMetricOptions {
  const startingCalls = client.getApiCalls();
  // The client counts every attempt synchronously before sending it, so this
  // one ceiling cannot be overshot by concurrent workers or retries.
  const apiCallCeiling = options.apiCallCeiling ?? startingCalls + requestBudget;
  return {
    signal,
    nowMs: options.nowMs,
    apiCallCeiling,
    optionalApiCallCeiling:
      startingCalls +
      Math.floor(Math.max(0, apiCallCeiling - startingCalls) * GITLAB_OPTIONAL_BUDGET_SHARE),
    namespace: inventory.namespace,
    shared: new Map(),
    groupHookCache: new GitLabGroupHookCache(),
  };
}

async function collectProjectProfile(
  client: GitLabClient,
  project: SourceNamespaceInventory["projects"][number],
  metricOptions: GitLabMetricOptions,
  workers: ReturnType<typeof enrichmentWorkers>,
): Promise<GitLabProjectProfile> {
  const collected = await workers.join(
    GITLAB_METRIC_COLLECTORS_IN_ORDER.map(({ collect }) => collect(client, project, metricOptions)),
  );
  return {
    sourceId: project.sourceId,
    path: project.path,
    metrics: Object.fromEntries(
      GITLAB_PROFILE_METRIC_KEYS.map((key, index) => [key, collected[index]]),
    ) as GitLabProjectMetrics,
  };
}

export async function collectGitLabProfileEnrichment(
  client: GitLabClient,
  inventory: SourceNamespaceInventory,
  options: GitLabEnrichmentOptions = {},
): Promise<GitLabProfileEnrichment> {
  if (inventory.provider !== "gitlab") {
    throw new TypeError("GitLab enrichment requires a GitLab inventory");
  }
  const { concurrency, requestBudget } = validatedEnrichmentLimits(options);
  const workers = enrichmentWorkers(options.signal);
  const metricOptions = enrichmentMetricOptions(
    client,
    inventory,
    options,
    requestBudget,
    workers.signal,
  );
  // Results keep inventory order even though workers finish projects out of order.
  const projects = new Array<GitLabProjectProfile>(inventory.projects.length);
  let nextProject = 0;
  const worker = async (): Promise<void> => {
    while (nextProject < inventory.projects.length) {
      workers.signal.throwIfAborted();
      const position = nextProject++;
      const project = inventory.projects[position];
      if (!project) return;
      projects[position] = await collectProjectProfile(client, project, metricOptions, workers);
    }
  };
  await workers.join(
    Array.from({ length: Math.min(concurrency, inventory.projects.length) }, () => worker()),
  );

  return parseGitLabProfileEnrichment({
    version: 2,
    provider: "gitlab",
    sourceApiUrl: inventory.sourceApiUrl,
    namespace: inventory.namespace,
    projects,
  });
}
