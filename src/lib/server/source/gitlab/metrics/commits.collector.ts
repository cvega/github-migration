import { z } from "zod";
import descriptor from "$lib/source/gitlab-metrics/commits.metric";
import type {
  ProfileNumericMetric,
  ProfileNumericObservation,
  SourceProjectInventory,
} from "$lib/source/types";
import { type GitLabClient, GitLabRequestBudgetError } from "../client";
import {
  budgetObservation,
  metric,
  unavailableObservation,
  warnPaginationUnavailable,
} from "./counts";
import { defineGitLabCollector, type GitLabMetricOptions } from "./types";

export const GITLAB_COMMITS_SCOPE = "commits reachable from the default-branch head SHA";

const branchSchema = z.object({ commit: z.object({ id: z.string().regex(/^\S+$/) }) });
const sequenceSchema = z.object({ count: z.int().nonnegative() });

export async function collectGitLabCommitMetric(
  client: GitLabClient,
  project: Pick<SourceProjectInventory, "sourceId" | "defaultBranch" | "providerDetails">,
  options: GitLabMetricOptions = {},
): Promise<ProfileNumericMetric> {
  const nowMs = options.nowMs ?? Date.now();
  const scope = GITLAB_COMMITS_SCOPE;
  const result = (observation: ProfileNumericObservation) =>
    metric("repository-commit-sequence", observation, nowMs);
  if (project.providerDetails?.provider === "gitlab" && project.providerDetails.emptyRepository) {
    return result({ kind: "exact", value: 0, basis: "enumerated", scope });
  }
  if (!project.defaultBranch) {
    return result({ kind: "unavailable", reason: "not-reported", scope });
  }
  const projectId = encodeURIComponent(project.sourceId);
  let headSha: string | null = null;
  try {
    const branch = await client.get<unknown>(
      `/projects/${projectId}/repository/branches/${encodeURIComponent(project.defaultBranch)}`,
      {},
      { signal: options.signal, apiCallCeiling: options.apiCallCeiling },
    );
    const parsed = branchSchema.safeParse(branch.data);
    if (!parsed.success) {
      return result({ kind: "unavailable", reason: "malformed", scope });
    }
    headSha = parsed.data.commit.id;
    const sequence = await client.get<unknown>(
      `/projects/${projectId}/repository/commits/${encodeURIComponent(headSha)}/sequence`,
      {},
      { signal: options.signal, apiCallCeiling: options.apiCallCeiling },
    );
    const count = sequenceSchema.safeParse(sequence.data);
    return result(
      !count.success
        ? { kind: "unavailable", reason: "malformed", scope }
        : {
            kind: "exact",
            value: count.data.count,
            basis: "reported",
            scope,
          },
    );
  } catch (error) {
    const observation =
      error instanceof GitLabRequestBudgetError
        ? // A valid default-branch head proves at least one commit even without its sequence.
          budgetObservation(GITLAB_COMMITS_SCOPE, headSha ? 1 : 0)
        : unavailableObservation(error, GITLAB_COMMITS_SCOPE);
    if (!observation) throw error;
    warnPaginationUnavailable("repository-commit-sequence", error);
    return result(observation);
  }
}

export default defineGitLabCollector(descriptor, collectGitLabCommitMetric);
