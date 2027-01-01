import { error, fail } from "@sveltejs/kit";
import { getTargetPlatformPresentation, supportsMigrationTarget } from "$lib/migration-target";
import {
  assignProfileDestinations,
  GrantPolicyError,
  listAdminGrants,
  mappingChoices,
  mappingSources,
  revokeGrant,
} from "$lib/server/application/self-service/grants";
import { targetConnections } from "$lib/server/application/self-service/target-catalog";
import { recordAuditEvent } from "$lib/server/core/auth/audit";
import { requireAdmin } from "$lib/server/core/auth/authorization";
import { readSamlSetup } from "$lib/server/core/auth/saml-setup";
import { revokeUserSessions } from "$lib/server/core/auth/sessions";
import {
  findUserById,
  resetUserPassword,
  setUserActive,
  setUserRole,
} from "$lib/server/core/auth/users";
import type { Actions, PageServerLoad } from "./$types";

export const load = (({ locals, params, url }) => {
  const currentUser = requireAdmin(locals);
  const user = findUserById(params.id);
  if (!user) error(404, "User not found");
  const profiles = user.isActive && user.role === "operator" ? mappingSources() : [];
  const grants = listAdminGrants(user.id);
  const selectedKey = url.searchParams.get("source");
  const selected =
    selectedKey !== null
      ? profiles.find((p) => p.key === selectedKey)
      : (profiles.find((p) =>
          grants.some(
            (g) =>
              p.sourceProvider === g.sourceProvider &&
              p.sourceApiUrl === g.sourceApiUrl &&
              p.namespace === g.namespace,
          ),
        ) ?? profiles[0]);
  const saml = readSamlSetup(user.username);
  return {
    currentUser,
    saml: {
      available: !!saml.serviceProvider,
      activeRevision: saml.active?.revision ?? null,
      activeIssuer: (saml.active ?? saml.disabled)?.issuer ?? null,
      disabled: !saml.active && !!saml.disabled,
      draftRevision: saml.draft?.revision ?? null,
      draftIssuer: saml.draft?.issuer ?? null,
      account: saml.account,
    },
    user,
    grants,
    profiles,
    selectedSource: selectedKey ?? selected?.key ?? null,
    compatibleTargets: selected
      ? targetConnections()
          .filter((target) =>
            supportsMigrationTarget(
              selected.sourceProvider,
              target.platform,
              selected.sourceApiUrl,
            ),
          )
          .map((target) => ({
            id: target.id,
            name: getTargetPlatformPresentation(target.platform).displayName,
            empty: target.entries.length === 0,
          }))
      : [],
    ...mappingChoices(selected),
  };
}) satisfies PageServerLoad;

function failure(cause: unknown) {
  return fail(400, { error: cause instanceof Error ? cause.message : "User update failed." });
}

export const actions: Actions = {
  assign: async ({ locals, params, request }) => {
    const actor = requireAdmin(locals);
    const data = await request.formData();
    const source = data.get("source");
    const destinations = data.getAll("route");
    const permission = data.get("permission");
    if (permission !== "view" && permission !== "migrate")
      return fail(400, { error: "Choose a permission." });
    if (
      typeof source !== "string" ||
      !destinations.every((key): key is string => typeof key === "string")
    )
      return fail(400, { error: "Choose a source and its destinations." });
    try {
      assignProfileDestinations(
        actor.id,
        params.id,
        source,
        destinations,
        permission === "migrate",
      );
      return {
        success: `Assigned ${destinations.length} ${destinations.length === 1 ? "destination" : "destinations"}.`,
      };
    } catch (cause) {
      if (cause instanceof GrantPolicyError) return failure(cause);
      throw cause;
    }
  },
  removeAssignment: async ({ locals, params, request }) => {
    const actor = requireAdmin(locals);
    const id = (await request.formData()).get("grantId");
    if (typeof id !== "string") return fail(400, { error: "Choose an assignment." });
    try {
      revokeGrant(actor.id, id, params.id);
      return { success: "Profile access removed." };
    } catch (cause) {
      if (cause instanceof GrantPolicyError) return failure(cause);
      throw cause;
    }
  },
  role: async ({ getClientAddress, locals, params, request }) => {
    const actor = requireAdmin(locals);
    const role = (await request.formData()).get("role")?.toString();
    if (role !== "admin" && role !== "operator") return fail(400, { error: "Invalid role." });
    try {
      setUserRole(actor.id, params.id, role);
      recordAuditEvent({
        actorUserId: actor.id,
        action: "auth.user.role_changed",
        targetUserId: params.id,
        ipAddress: getClientAddress(),
        metadata: { role },
      });
      return { success: "Role updated. The user has been signed out." };
    } catch (cause) {
      return failure(cause);
    }
  },
  status: async ({ getClientAddress, locals, params, request }) => {
    const actor = requireAdmin(locals);
    const isActive = (await request.formData()).get("isActive") === "true";
    try {
      setUserActive(actor.id, params.id, isActive);
      recordAuditEvent({
        actorUserId: actor.id,
        action: isActive ? "auth.user.enabled" : "auth.user.disabled",
        targetUserId: params.id,
        ipAddress: getClientAddress(),
      });
      return { success: isActive ? "User enabled." : "User disabled and signed out." };
    } catch (cause) {
      return failure(cause);
    }
  },
  reset: async ({ getClientAddress, locals, params }) => {
    const actor = requireAdmin(locals);
    try {
      if (actor.id === params.id)
        throw new Error("Use Change password to update your own password.");
      const temporaryPassword = await resetUserPassword(params.id);
      recordAuditEvent({
        actorUserId: actor.id,
        action: "auth.password.reset",
        targetUserId: params.id,
        ipAddress: getClientAddress(),
      });
      return { success: "Password reset. The user has been signed out.", temporaryPassword };
    } catch (cause) {
      return failure(cause);
    }
  },
  revoke: async ({ getClientAddress, locals, params }) => {
    const actor = requireAdmin(locals);
    try {
      if (actor.id === params.id) throw new Error("Use Sign out to end your own session.");
      if (!findUserById(params.id)) throw new Error("User not found.");
      revokeUserSessions(params.id);
      recordAuditEvent({
        actorUserId: actor.id,
        action: "auth.sessions.revoked",
        targetUserId: params.id,
        ipAddress: getClientAddress(),
      });
      return { success: "Sessions revoked." };
    } catch (cause) {
      return failure(cause);
    }
  },
};
