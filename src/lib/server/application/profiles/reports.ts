import { parseJsonBody } from "$lib/server/application/request-body";
import { ownBatchSelection, submitOwnBatch } from "$lib/server/application/self-service/jobs";
import {
  getOwnProfileDetail,
  getScopedProfileStatus,
  resolveOwnProfile,
} from "$lib/server/application/self-service/profiles";
import { targetAdministrationError } from "$lib/server/core/target-organizations";
import {
  getBitbucketActivityPage,
  getBitbucketLfsReportRows,
} from "$lib/server/profile/database/inventories";
import { getProfileRun } from "$lib/server/profile/database/runs";
import { profileSelectionError } from "$lib/server/profile/selection";
import {
  getProfileDetail,
  getProfileRepoPage,
  getProfileStatus,
} from "$lib/server/profile/service";
import { getSourceProviderAdapter } from "$lib/source-provider";
import { profileDecisions } from "../migrations/profile-decisions";
import { operationResult } from "../operation-result";
import { currentRun } from "../self-service/inventory";
import { parseProfileDetailOptions } from "./query";

type ProfileDetailOptions = ReturnType<typeof parseProfileDetailOptions>;
type OwnProfile = NonNullable<ReturnType<typeof resolveOwnProfile>>;

function bitbucketProfileNotFound() {
  return operationResult({ error: "Bitbucket profile not found" }, { status: 404 });
}

/** The LFS tracking download. `namespace` limits an operator to its granted repositories. */
function readLfsReport(id: string, namespace: string | undefined) {
  const run = getProfileRun(id);
  if (!run || !getSourceProviderAdapter(run.sourceProvider).profileFeatures.lfsTrackingReport)
    return bitbucketProfileNotFound();
  return operationResult(
    {
      profileId: run.id,
      project: run.org,
      scope:
        "Tracking rules in the default branch's root .gitattributes; not LFS object counts or bytes.",
      repositories: getBitbucketLfsReportRows(run.id, namespace),
    },
    {
      headers: {
        "Content-Disposition": `attachment; filename="lfs-tracking-${encodeURIComponent(run.id)}.json"`,
      },
    },
  );
}

/** One page of review activity. `namespace` limits an operator to its granted repositories. */
function readActivityReport(id: string, page: ProfileDetailOptions["page"], namespace?: string) {
  const run = getProfileRun(id);
  if (!run || !getSourceProviderAdapter(run.sourceProvider).profileFeatures.activityReport)
    return bitbucketProfileNotFound();
  return operationResult(getBitbucketActivityPage(id, page, namespace));
}

/** An operator's view of its own run, always scoped to the run's granted namespace. */
function readOwnProfileView(
  id: string,
  own: OwnProfile,
  view: string | null,
  options: ProfileDetailOptions,
) {
  if (view === "repos")
    return operationResult(getProfileRepoPage(id, { ...options, namespace: own.run.org }));
  return operationResult(
    view === "status" ? getScopedProfileStatus(own.run) : getOwnProfileDetail(own.run, options),
  );
}

/** An unscoped view for a user who is not an operator. */
function readProfileView(id: string, view: string | null, options: ProfileDetailOptions) {
  const result =
    view === "status"
      ? getProfileStatus(id)
      : view === "repos"
        ? getProfileRepoPage(id, options)
        : getProfileDetail(id, options);
  return result
    ? operationResult(result)
    : operationResult({ error: "Profile run not found" }, { status: 404 });
}

/**
 * Read one profile view. An operator sees only runs its grants cover, scoped to the
 * granted namespace, and gets the same 404 for a run it cannot see as for a missing one.
 */
export function readProfileReport(id: string, url: URL, locals: App.Locals) {
  if (locals?.authEnabled && !locals.user)
    return operationResult({ error: "Authentication required" }, { status: 401 });
  const operator = locals?.user?.role === "operator" ? locals.user : null;
  const own = operator && resolveOwnProfile(operator.id, id);
  if (operator && !own) return operationResult({ error: "Profile run not found" }, { status: 404 });
  const options = parseProfileDetailOptions(url.searchParams);
  const view = url.searchParams.get("view");
  if (view === "lfs") return readLfsReport(id, own?.run.org);
  if (view === "activity") return readActivityReport(id, options.page, own?.run.org);
  return own ? readOwnProfileView(id, own, view, options) : readProfileView(id, view, options);
}

export async function submitProfileSelection(id: string, request: Request, locals: App.Locals) {
  if (locals?.user?.role !== "operator")
    return operationResult({ error: "Operator required" }, { status: 403 });
  const body = await parseJsonBody(request);
  if ("error" in body) return operationResult({ error: body.error }, { status: body.status });
  const own = resolveOwnProfile(locals.user.id, id);
  if (!own) return operationResult({ error: "Profile run not found" }, { status: 404 });
  const { grantId } = body.data;
  if (typeof grantId !== "string" || !grantId)
    return operationResult(
      { error: "Choose a destination for this source. Refresh the report if needed." },
      { status: 400 },
    );
  const selection = ownBatchSelection.safeParse(body.data);
  if (!selection.success)
    return operationResult({ error: "Invalid repository selection" }, { status: 400 });
  const grant = own.grants.find((g) => g.id === grantId);
  if (!grant?.canMigrate)
    return operationResult({ error: "Migration not permitted" }, { status: 403 });
  const selectionError = profileSelectionError(
    own.run,
    selection.data.repos.map((name) => `${own.run.org}/${name}`),
  );
  if (selectionError) return operationResult({ error: selectionError }, { status: 400 });
  const targetError = await targetAdministrationError(grant);
  if (targetError) return operationResult({ error: targetError }, { status: 403 });
  try {
    const stillGranted = () =>
      resolveOwnProfile(locals.user!.id, id)?.grants.some((g) => g.id === grantId && g.canMigrate);
    if (!stillGranted())
      return operationResult({ error: "Migration not permitted" }, { status: 403 });
    const policy = await profileDecisions({
      ...grant,
      profileRunId: id,
      repos: selection.data.repos.map((name) => `${grant.namespace}/${name}`),
    });
    if (!stillGranted())
      return operationResult({ error: "Migration not permitted" }, { status: 403 });
    const rejection = profileRejection(policy, grant, id);
    if (rejection) return rejection;
    const batch = submitOwnBatch(
      locals.user.id,
      selection.data,
      policy?.policyPeople,
      policy?.roleSnapshot,
    );
    return operationResult({ id: batch.batchId }, { status: 201 });
  } catch {
    return operationResult(
      { error: "Unable to submit this selection to the assigned destination" },
      { status: 400 },
    );
  }
}

function profileRejection(
  policy: Awaited<ReturnType<typeof profileDecisions>>,
  grant: OwnProfile["grants"][number],
  id: string,
) {
  // Operator submission resolves the current run again when constructing queue entries.
  if (policy?.decisions.shareAccess && currentRun(grant)?.id !== id)
    return operationResult(
      { error: "Open the latest profile and review this selection again." },
      { status: 409 },
    );
  if (policy?.decisions.message) {
    if (policy.decisions.shareAccess && policy.decisions.shareAccess !== "limited")
      return operationResult({ error: policy.decisions.message }, { status: 409 });
    const action =
      policy.decisions.left?.mode === "unset"
        ? "Ask an administrator to choose the People who left setting for this target."
        : policy.decisions.left?.mode === "suspended"
          ? "Ask an administrator to create the missing suspended accounts, then try again."
          : "Ask an administrator to review the mappings for this selection, then try again.";
    return operationResult({ error: `${policy.decisions.message}. ${action}` }, { status: 409 });
  }
}
