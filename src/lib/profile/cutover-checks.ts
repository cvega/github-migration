import { GITLAB_PROTECTION_RULE_METRIC_KEYS } from "$lib/source/gitlab-metrics";
import type { NumericObservation } from "$lib/source/types";
import type { ProfileInventorySummary } from "./types";

interface CutoverCheckRow {
  id: string;
  tone: "check" | "review";
  title: string;
  detail: string;
  href?: string;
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

export function deriveCutoverChecks(summary: ProfileInventorySummary): CutoverChecks {
  const result: CutoverChecks = { attention: [], clear: [] };
  addPolicyChecks(result, summary);
  const complete =
    summary.projectCount.kind === "exact" &&
    summary.projectCount.value === summary.projectsCaptured;
  const kind = complete ? "exact" : "at-least";
  const archived = { kind, value: summary.archivedProjects } as const;
  const archivedDetail = "Decide whether to migrate them. They arrive archived on GitHub.";
  review(
    result,
    archived,
    "archived-projects",
    "archived projects",
    archivedDetail,
    "archived projects",
  );
  const branchless = { kind, value: summary.projectsWithoutDefaultBranch } as const;
  const branch = "projects without a default branch";
  const branchDetail = "Confirm whether these projects need a default branch before migration.";
  review(result, branchless, "missing-default-branch", branch, branchDetail, branch);
  addDependencyChecks(result, summary);

  const unavailableStorage = Object.values(summary.storage).filter(
    (observation) => observation.kind === "unavailable" && observation.reason !== "unsupported",
  ).length;
  if (unavailableStorage > 0) {
    result.attention.push({
      id: "storage",
      tone: "check",
      title: `${unavailableStorage} unavailable storage metrics`,
      detail: "Verify missing storage sizes in GitLab before planning the transfer.",
    });
  }
  return result;
}
