import { fail } from "@sveltejs/kit";
import {
  getTargetMannequinClient,
  inviteMappedMannequin,
  isMannequinTargetAuthAvailable,
  mannequinTargetCredentialError,
} from "$lib/server/application/mannequins";
import { recordOperatorAuditEvent } from "$lib/server/core/auth/audit";
import { getMigrationTargetProfile } from "$lib/server/core/targets";
import {
  approvePendingIdentityMapping,
  findIdentityMappingByRef,
  type IdentityMapping,
} from "$lib/server/migrate/database/identity-mappings";
import { sourceIdentityAuditId } from "$lib/server/migrate/source-identity";
import { approverName } from "./approver";

const LOGIN_PATTERN = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,38})$/;
const NODE_ID_PATTERN = /^[a-zA-Z0-9_=-]{1,200}$/;
const STALE_APPROVAL = "The mapping changed or was removed. Reload before approving.";

function statusOf(error: unknown): number | null {
  return error instanceof Error && "status" in error
    ? Number((error as Error & { status: unknown }).status)
    : null;
}

type InvitationTarget = NonNullable<ReturnType<typeof getMigrationTargetProfile>>;

/** Reject input and target credentials that cannot send an invitation, before any request. */
function invitationInputFailure(
  target: InvitationTarget,
  mannequinId: string,
  targetLogin: string,
) {
  if (!NODE_ID_PATTERN.test(mannequinId)) {
    return fail(400, { mannequinId, error: "The mannequin identifier is invalid." });
  }
  if (!LOGIN_PATTERN.test(targetLogin)) {
    return fail(400, { mannequinId, error: "Enter a valid GitHub username." });
  }
  if (!isMannequinTargetAuthAvailable(target)) {
    return fail(503, { mannequinId, error: "Target authentication is not configured." });
  }
  const credentialError = mannequinTargetCredentialError(target);
  return credentialError ? fail(503, { mannequinId, error: credentialError }) : null;
}

/**
 * Explain an invitation that was not sent. Only a 404 proves the user is not a member;
 * any other status leaves the outcome for the operator to verify in GitHub.
 */
function unsentInvitationFailure(
  status: number | undefined,
  organization: string,
  mannequinId: string,
  targetLogin: string,
) {
  const message =
    status === 404
      ? `@${targetLogin} is not a visible member of ${organization}. The mapping was saved.`
      : status === 401 || status === 403
        ? "The target credential cannot create this invitation. The mapping was saved."
        : "The invitation outcome is uncertain. Verify it in GitHub before retrying.";
  return fail(status === 404 ? 400 : 502, { mannequinId, error: message });
}

export async function inviteIdentity(locals: App.Locals, formData: FormData) {
  const organization = String(formData.get("organization") ?? "").trim();
  // The mannequin ID is the stored key and the login is compared, so neither is trimmed.
  const mannequinId = String(formData.get("mannequinId") ?? "");
  const targetLogin = String(formData.get("targetLogin") ?? "");
  const targetId = String(formData.get("target") ?? "").trim();
  const target = targetId ? getMigrationTargetProfile(targetId) : null;
  if (!target?.organizations.includes(organization)) {
    return fail(400, { mannequinId, error: "Choose a configured target organization." });
  }
  const inputFailure = invitationInputFailure(target, mannequinId, targetLogin);
  if (inputFailure) return inputFailure;

  const invitation = await inviteMappedMannequin(
    getTargetMannequinClient(target),
    target,
    organization,
    mannequinId,
    targetLogin,
    locals,
  );
  if (invitation.outcome === "invitation already sent or uncertain") {
    return fail(409, {
      mannequinId,
      error: "An invitation is already sent or its outcome is uncertain; verify it in GitHub.",
    });
  }
  if (invitation.outcome !== "invitation sent") {
    return unsentInvitationFailure(invitation.status, organization, mannequinId, targetLogin);
  }
  return { mannequinId, success: `Invitation sent to @${invitation.targetLogin}.` };
}

/** The GHES user a login names, or why it could not be verified. Only a 404 proves it is absent. */
async function verifiedGhesUser(
  target: InvitationTarget,
  username: string,
): Promise<{ login: string } | { failure: 400 | 502; error: string }> {
  try {
    const { data } = await getTargetMannequinClient(target).users.getByUsername({ username });
    return { login: data.login };
  } catch (error) {
    return statusOf(error) === 404
      ? { failure: 400, error: `@${username} was not found on the GHES target.` }
      : { failure: 502, error: "Could not verify the GHES target user. Try again." };
  }
}

/** The undecided row a form's opaque ref names, or why it cannot be approved. */
function pendingIdentity(
  targetApiUrl: string,
  organization: string,
  sourceKind: string,
  sourceRef: string,
): { mapping: IdentityMapping } | { failure: 400 | 409; error: string } {
  const mapping = findIdentityMappingByRef(targetApiUrl, organization, sourceKind, sourceRef);
  if (!mapping) return { failure: 400, error: "The source identity was not found." };
  // Approval decides only an undecided row; changing a saved decision is an explicit edit.
  if (mapping.status !== "unmapped" || mapping.targetLogin !== null)
    return { failure: 409, error: STALE_APPROVAL };
  return { mapping };
}

export async function approveMapping(locals: App.Locals, formData: FormData) {
  const targetId = String(formData.get("target") ?? "").trim();
  const organization = String(formData.get("organization") ?? "").trim();
  const sourceKind = String(formData.get("sourceKind") ?? "").trim();
  // Forms post the row's opaque ref; the exact source key never leaves the server.
  // Neither is trimmed: the ref must match exactly and a padded login is refused.
  const sourceRef = String(formData.get("sourceRef") ?? "");
  const targetLogin = String(formData.get("targetLogin") ?? "");
  const target = targetId ? getMigrationTargetProfile(targetId) : null;
  if (
    target?.platform !== "ghes" ||
    !target.organizations.includes(organization) ||
    !["ghe-migrator:bitbucket-server", "ghe-migrator:gitlab"].includes(sourceKind)
  ) {
    return fail(400, { sourceRef, error: "Choose a configured GHES target and source." });
  }
  if (!LOGIN_PATTERN.test(targetLogin)) {
    return fail(400, { sourceRef, error: "Enter a valid GitHub username." });
  }
  if (!isMannequinTargetAuthAvailable(target)) {
    return fail(503, { sourceRef, error: "GHES authentication is not configured." });
  }
  const pending = pendingIdentity(target.apiUrl, organization, sourceKind, sourceRef);
  if ("failure" in pending) return fail(pending.failure, { sourceRef, error: pending.error });
  const { mapping } = pending;
  const user = await verifiedGhesUser(target, targetLogin);
  if ("failure" in user) return fail(user.failure, { sourceRef, error: user.error });
  const approved = approvePendingIdentityMapping({
    targetApiUrl: target.apiUrl,
    targetOrg: organization,
    sourceKind,
    sourceIdentity: mapping.sourceIdentity,
    targetLogin: user.login,
    approvedBy: approverName(locals),
  });
  // A decision recorded during the lookup wins; nothing is written or audited for this approval.
  if (!approved) return fail(409, { sourceRef, error: STALE_APPROVAL });
  recordOperatorAuditEvent(locals, {
    action: "migration.identity_mapping_approved",
    resourceType: "migration_identity",
    resourceId: sourceIdentityAuditId(sourceKind, mapping.sourceIdentity),
    metadata: { targetProfileId: target.id, organization, sourceKind, targetLogin: user.login },
  });
  return {
    sourceRef,
    success: `Mapped to @${user.login}. Restart the migration to apply it.`,
  };
}
