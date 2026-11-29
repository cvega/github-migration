import { z } from "zod";
import descriptor from "$lib/source/gitlab-metrics/deploy-keys.metric";
import type {
  GitLabProjectMetrics,
  ProfileNumericObservation,
  SourceProjectInventory,
} from "$lib/source/types";
import { type GitLabClient, GitLabPaginationError } from "../client";
import { collectProjectEntries, metric } from "./counts";
import { defineGitLabCollector, type GitLabMetricOptions } from "./types";

const ENDPOINT = "project-deploy-keys";
const SCOPE = "deploy keys visible via the project endpoint";
const deployKeySchema = z.object({ can_push: z.boolean() });

export async function collectGitLabDeployKeyMetric(
  client: GitLabClient,
  project: Pick<SourceProjectInventory, "sourceId">,
  options: GitLabMetricOptions = {},
): Promise<GitLabProjectMetrics["deployKeys"]> {
  const nowMs = options.nowMs ?? Date.now();
  let readOnlyCount = 0;
  let pushCapableCount = 0;

  function result(observation: ProfileNumericObservation): GitLabProjectMetrics["deployKeys"] {
    return {
      ...metric(ENDPOINT, observation, nowMs),
      readOnlyCount: observation.kind === "unavailable" ? null : readOnlyCount,
      pushCapableCount: observation.kind === "unavailable" ? null : pushCapableCount,
    };
  }

  const observation = await collectProjectEntries(
    client,
    project.sourceId,
    "deploy_keys",
    {},
    SCOPE,
    options,
    (entry) => {
      const key = deployKeySchema.safeParse(entry);
      if (!key.success) throw new GitLabPaginationError("GitLab deploy key access was malformed");
      if (key.data.can_push) pushCapableCount += 1;
      else readOnlyCount += 1;
    },
  );
  if (observation.kind === "unavailable" && observation.reason === "malformed") {
    console.warn(`[gitlab] ${ENDPOINT} count unavailable: malformed provider response`);
  }
  return result(observation);
}

export default defineGitLabCollector(descriptor, collectGitLabDeployKeyMetric);
