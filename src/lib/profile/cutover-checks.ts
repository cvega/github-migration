import { GITLAB_PROTECTION_RULE_METRIC_KEYS } from "$lib/source/gitlab-metrics";
import type { NumericObservation } from "$lib/source/types";
import type { ProfileInventorySummary } from "./types";

interface CutoverCheckRow {
  id: string;
  tone: "check" | "review";
  title: string;
  detail: string;
}

interface CutoverChecks {
  attention: CutoverCheckRow[];
  clear: string[];
}

function countLabel(observation: Exclude<NumericObservation, { kind: "unavailable" }>): string {
  const count = observation.value.toLocaleString("en-US");
  return observation.kind === "at-least" ? `At least ${count}` : count;
}

function isZero(observation: NumericObservation | undefined): boolean {
  return observation?.kind === "exact" && observation.value === 0;
}

function review(
  result: CutoverChecks,
  observation: NumericObservation | undefined,
  id: string,
  title: string,
  detail: string,
  clearLabel?: string,
): void {
  if (isZero(observation) && clearLabel) result.clear.push(clearLabel);
  if (!observation || observation.kind === "unavailable" || observation.value === 0) return;
  const titleWithCount = `${countLabel(observation)} ${title}`;
  result.attention.push({ id, tone: "review", title: titleWithCount, detail });
}

function addPolicyChecks(result: CutoverChecks, summary: ProfileInventorySummary): void {
  const pullDetail =
    "Mirror settings don't migrate. Find mirrored projects in GitLab and set them up again on GitHub.";
  if (summary.pullMirrorProjects?.kind === "unavailable") {
    result.attention.push({
      id: "pull-mirrors",
      tone: "check",
      title: "Pull mirrors weren't checked",
      detail: pullDetail,
    });
  } else {
    const title = "projects use pull mirrors";
    review(result, summary.pullMirrorProjects, "pull-mirrors", title, pullDetail, "pull mirrors");
  }

  const approvals = summary.approvalPolicy?.requiresApprovals;
  if (approvals === false) result.clear.push("required approvals");
  if (approvals === true || approvals === null) {
    result.attention.push({
      id: "approval-rules",
      tone: approvals ? "review" : "check",
      title: approvals ? "Required approvals found" : "Approval rules weren't checked",
      detail:
        "Imported reviews don't enforce approvals. Recreate required approvals as GitHub rulesets.",
    });
  }

  const protections = GITLAB_PROTECTION_RULE_METRIC_KEYS.map((key) => summary.metrics?.[key]);
  const value = protections.reduce(
    (total, observation) =>
      total + (observation && observation.kind !== "unavailable" ? observation.value : 0),
    0,
  );
  const kind = protections.every((entry) => entry?.kind === "exact") ? "exact" : "at-least";
  const title = "branch protection rules to recreate";
  const detail = "Protection settings don't migrate. Recreate them as rulesets after import.";
  review(result, { kind, value }, "branch-protections", title, detail, "branch protection rules");
}

function addDependencyChecks(result: CutoverChecks, summary: ProfileInventorySummary): void {
  const metrics = summary.metrics;
  const images = "Transfer container images separately before cutover.";
  const registry = "container repositories";
  review(
    result,
    metrics?.containerRegistry,
    "container-registry",
    registry,
    images,
    "container images",
  );

  const pushKeys = summary.deployKeyAccess?.pushCapable;
  const pushDetail =
    pushKeys && pushKeys.kind !== "unavailable" && pushKeys.value > 0
      ? `Replace automation access before cutover, including ${countLabel(pushKeys).toLowerCase()} push-capable deploy keys.`
      : "Check which deploy keys can push and replace automation access before cutover.";
  review(result, metrics?.deployKeys, "deploy-keys", "deploy keys", pushDetail, "deploy keys");

  const projectHooks = "Recreate project webhooks on the destination after import.";
  const groupHooks = "Recreate the inherited group webhook integrations after import.";
  const inherited = "inherited group webhook dependencies";
  review(result, metrics?.projectWebhooks, "project-webhooks", "project webhooks", projectHooks);
  review(result, metrics?.groupWebhooks, "group-webhooks", inherited, groupHooks);
  if (isZero(metrics?.projectWebhooks) && isZero(metrics?.groupWebhooks)) {
    result.clear.push("webhooks");
  }
  const mirrors = "Set up required push mirrors again after import.";
  review(result, metrics?.mirrors, "push-mirrors", "enabled push mirrors", mirrors, "push mirrors");
}

function addBitbucketChecks(
  result: CutoverChecks,
  summary: ProfileInventorySummary,
  complete: boolean,
): void {
  const tracking = summary.lfsTracking;
  const checked = complete && tracking?.checked === summary.projectsCaptured;
  if (tracking?.found) {
    const count = countLabel({ kind: checked ? "exact" : "at-least", value: tracking.found });
    const label = tracking.found === 1 ? "repository uses" : "repositories use";
    result.attention.push({
      id: "git-lfs",
      tone: "check",
      title: `${count} ${label} Git LFS`,
      detail: "LFS objects aren't part of the export. Push them to GitHub separately after import.",
    });
  } else if (checked) {
    result.clear.push("Git LFS tracking rules");
  }

  const forks = summary.metrics?.forks;
  const forkCount =
    !complete && forks?.kind === "exact" ? { ...forks, kind: "at-least" as const } : forks;
  review(
    result,
    forkCount,
    "forks",
    forkCount?.kind !== "unavailable" && forkCount?.value === 1 ? "fork" : "forks",
    "They arrive as standalone repositories. The link to their parent doesn't carry over.",
    "forks",
  );
}

function addStorageChecks(
  result: CutoverChecks,
  summary: ProfileInventorySummary,
  bitbucket: boolean,
  complete: boolean,
): void {
  const sizes = bitbucket
    ? [summary.storage.repositorySizeBytes, summary.storage.uploadsSizeBytes]
    : Object.values(summary.storage);
  const reported = sizes.filter(
    (size) => size.kind !== "unavailable" || size.reason !== "unsupported",
  );
  const unknown = reported.filter(
    (size) => size.kind === "unavailable" || (bitbucket && size.kind === "at-least"),
  );
  if (unknown.length && (!bitbucket || summary.projectsCaptured > 0)) {
    result.attention.push({
      id: "storage",
      tone: "check",
      title: bitbucket ? "Unknown sizes" : `${unknown.length} unavailable storage metrics`,
      detail: bitbucket
        ? "Verify missing repository or attachment sizes in Bitbucket before planning the transfer."
        : "Verify missing storage sizes in GitLab before planning the transfer.",
    });
  } else if (bitbucket && complete && reported.length && !unknown.length) {
    result.clear.push("unknown sizes");
  }
}

export function deriveCutoverChecks(
  summary: ProfileInventorySummary,
  bitbucket = false,
): CutoverChecks {
  const result: CutoverChecks = { attention: [], clear: [] };
  const complete =
    summary.projectCount.kind === "exact" &&
    summary.projectCount.value === summary.projectsCaptured;
  if (bitbucket) addBitbucketChecks(result, summary, complete);
  else addPolicyChecks(result, summary);
  const kind = complete ? "exact" : "at-least";
  const { archivedProjects, projectsWithoutDefaultBranch } = summary;
  const single = (count: number) => bitbucket && complete && count === 1;
  const item = bitbucket ? "repositories" : "projects";
  review(
    result,
    { kind, value: archivedProjects },
    "archived-projects",
    single(archivedProjects) ? "archived repository" : `archived ${item}`,
    single(archivedProjects)
      ? "Decide whether to migrate it. It arrives archived on GitHub."
      : "Decide whether to migrate them. They arrive archived on GitHub.",
    `archived ${item}`,
  );
  const branch = `${item} without a default branch`;
  review(
    result,
    { kind, value: projectsWithoutDefaultBranch },
    "missing-default-branch",
    single(projectsWithoutDefaultBranch) ? "repository without a default branch" : branch,
    bitbucket
      ? "Confirm whether a default branch is needed before migration."
      : "Confirm whether these projects need a default branch before migration.",
    branch,
  );
  if (!bitbucket) addDependencyChecks(result, summary);
  addStorageChecks(result, summary, bitbucket, complete);
  return result;
}
