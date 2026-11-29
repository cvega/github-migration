import { z } from "zod";
import descriptor from "$lib/source/gitlab-metrics/container-registry.metric";
import type {
  GitLabProjectMetrics,
  ProfileNumericObservation,
  SourceProjectInventory,
} from "$lib/source/types";
import { type GitLabClient, GitLabPaginationError } from "../client";
import { collectProjectEntries, metric } from "./counts";
import { defineGitLabCollector, type GitLabMetricOptions } from "./types";

const REPOSITORY_SCOPE =
  "visible project container registry repositories; images require separate transfer";
const TAG_SCOPE = "reported tags in visible project container registry repositories";
const repositorySchema = z.object({ id: z.int().positive(), tags_count: z.unknown().optional() });
const tagCountSchema = z.int().nonnegative();

function observeTags(
  observation: ProfileNumericObservation,
  evidence: { tags: number; tagReports: number; missingTags: boolean; malformedTags: boolean },
): ProfileNumericObservation {
  if (observation.kind === "unavailable" && observation.reason === "malformed") {
    return { ...observation, scope: TAG_SCOPE };
  } else if (evidence.malformedTags) {
    return { kind: "unavailable", reason: "malformed", scope: TAG_SCOPE };
  } else if (observation.kind === "exact" && !evidence.missingTags) {
    return { kind: "exact", value: evidence.tags, basis: "reported", scope: TAG_SCOPE };
  } else if (evidence.tagReports > 0) {
    return {
      kind: "at-least",
      value: evidence.tags,
      reason: observation.kind === "at-least" ? observation.reason : "pagination-uncertain",
      scope: evidence.missingTags ? `${TAG_SCOPE}; some repositories omit tags_count` : TAG_SCOPE,
    };
  } else {
    return {
      kind: "unavailable",
      reason:
        observation.kind === "unavailable"
          ? observation.reason
          : observation.kind === "at-least" && observation.reason === "request-budget"
            ? "request-budget"
            : "not-reported",
      scope: TAG_SCOPE,
    };
  }
}

export async function collectGitLabContainerRegistryMetric(
  client: GitLabClient,
  project: Pick<SourceProjectInventory, "sourceId">,
  options: GitLabMetricOptions = {},
): Promise<GitLabProjectMetrics["containerRegistry"]> {
  const nowMs = options.nowMs ?? Date.now();
  const ids = new Set<number>();
  const evidence = { tags: 0, tagReports: 0, missingTags: false, malformedTags: false };
  function result(
    observation: ProfileNumericObservation,
  ): GitLabProjectMetrics["containerRegistry"] {
    return {
      ...metric("project-container-registry", observation, nowMs),
      tags: observeTags(observation, evidence),
    };
  }

  const observation = await collectProjectEntries(
    client,
    project.sourceId,
    "registry/repositories",
    { tags_count: "true" },
    REPOSITORY_SCOPE,
    options,
    (entry) => {
      const repository = repositorySchema.safeParse(entry);
      if (!repository.success || ids.has(repository.data.id)) {
        throw new GitLabPaginationError("GitLab registry repository evidence was malformed");
      }
      ids.add(repository.data.id);
      if (repository.data.tags_count == null) {
        evidence.missingTags = true;
        return;
      }
      const count = tagCountSchema.safeParse(repository.data.tags_count);
      if (!count.success || !Number.isSafeInteger(evidence.tags + count.data)) {
        evidence.malformedTags = true;
        return;
      }
      evidence.tagReports++;
      evidence.tags += count.data;
    },
  );
  return result(observation);
}

export default defineGitLabCollector(descriptor, collectGitLabContainerRegistryMetric);
