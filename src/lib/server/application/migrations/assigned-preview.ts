import { z } from "zod";
import { MAX_PROFILE_PLAN_REPOS } from "$lib/profile/migration-plan";
import { checkMigrationAdmission } from "$lib/server/application/migration-policy";
import { operationResult } from "$lib/server/application/operation-result";
import {
  ownBatchSelection,
  resolveAssignedRepositories,
} from "$lib/server/application/self-service/jobs";
import { isKnownFailure } from "$lib/server/core/known-failure";
import type { targetAdministrationError } from "$lib/server/core/target-organizations";
import { requireMigrationTargetProfile } from "$lib/server/core/targets";
import { MAX_BYTES, planGhesImports } from "$lib/server/migrate/ghes/import-plan";
import { profiledExportBytes } from "$lib/server/profile/database/inventories";
import { profileDecisions } from "./profile-decisions";

const previewSelection = z.strictObject({
  projects: z
    .array(ownBatchSelection.omit({ groupRepositories: true }))
    .min(1)
    .max(MAX_PROFILE_PLAN_REPOS),
  groupRepositories: z.boolean().optional(),
});
type Projects = z.infer<typeof previewSelection>["projects"];

function assignedScope(userId: string, projects: Projects) {
  const requests = resolveAssignedRepositories(userId, projects);
  const { sourceProvider, sourceApiUrl, targetProfileId, targetOrg } = requests[0]!;
  const items = requests.map(({ sourceRepo, targetRepo }) => ({ sourceRepo, targetRepo }));
  const body = { sourceProvider, sourceApiUrl, targetProfileId, targetOrg, items };
  if (!checkMigrationAdmission(body).admitted) throw new Error("Selection unavailable");
  const target = requireMigrationTargetProfile(targetProfileId);
  return {
    body,
    targetPlatform: target.platform,
    runs: new Map(requests.map((r) => [r.sourceRepo, r.profileRunId])),
    // Include the configured destination and each completed snapshot in the recheck.
    binding: JSON.stringify([requests, target.platform, target.apiUrl]),
  };
}

function assignedDecisions(policy: Awaited<ReturnType<typeof profileDecisions>>) {
  if (!policy) return;
  const { complete, message, lookupUnavailable, left, manual } = policy.decisions;
  return {
    complete,
    message,
    coverage: policy.coverage,
    lookupUnavailable,
    manual,
    left: left && { mode: left.mode, heading: left.heading },
  };
}

export async function assignedPreview(
  userId: string,
  input: Record<string, unknown>,
  checkTarget: typeof targetAdministrationError,
) {
  const denied = () =>
    operationResult(
      { error: "Operator preview is unavailable for this selection." },
      { status: 403 },
    );
  const parsed = previewSelection.safeParse(input);
  if (!parsed.success) return denied();
  const { projects, groupRepositories } = parsed.data;
  try {
    const { body, targetPlatform, runs, binding } = assignedScope(userId, projects);
    const stillAssigned = () => assignedScope(userId, projects).binding === binding;
    if ((await checkTarget(body)) || !stillAssigned()) return denied();
    const decisions = assignedDecisions(await profileDecisions(body, runs));
    if (!stillAssigned()) return denied();
    const plan =
      groupRepositories !== false && !decisions?.message
        ? planGhesImports({ ...body, targetPlatform }, (provider, api, path) => {
            const runId = runs.get(path);
            return runId ? profiledExportBytes(provider, api, path, runId) : null;
          })
        : null;
    return operationResult({
      repositoryCount: body.items.length,
      decisions,
      imports:
        plan?.imports.map((entry) => ({ ...entry, oversized: entry.sizeBytes > MAX_BYTES })) ?? [],
    });
  } catch (error) {
    if (isKnownFailure(error) && error.code === "export-preflight")
      return operationResult(
        { error: "A selected repository has no profiled export size." },
        { status: 400 },
      );
    return denied();
  }
}
