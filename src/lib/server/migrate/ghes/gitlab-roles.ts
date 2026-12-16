import { z } from "zod";
import type { Migration } from "$lib/migrate/types";
import { getDb, queryOne } from "$lib/server/core/db";
import type { GhesTargetConnectionConfig } from "$lib/server/core/ghes-target";
import { createSingleClient } from "$lib/server/core/github";
import { requestSignal } from "$lib/server/core/http/options";
import { gitLabPermissionLabels } from "$lib/source/gitlab-permissions";
import { mappingParts } from "$lib/source/mapping-key";
import { getMigrationExecutor } from "$lib/source-provider";
import type { ApprovedIdentities } from "./mapping";

const snapshot = z.strictObject({
  runId: z.string().min(1),
  sourceApiUrl: z.string(),
  path: z.string(),
  roles: z.strictObject({
    kind: z.literal("at-least"),
    records: z.array(z.strictObject({ sourceIdentity: z.string(), level: z.int().nonnegative() })),
  }),
});

function observedRoles(m: Migration) {
  const row = queryOne(
    getDb().query("SELECT gitlab_roles FROM migrations WHERE id=?"),
    z.object({ gitlab_roles: z.string() }),
    m.id,
  );
  if (!row) return;
  const saved = snapshot.parse(JSON.parse(row.gitlab_roles));
  if (saved.sourceApiUrl !== m.sourceApiUrl || saved.path !== `${m.sourceOrg}/${m.sourceRepo}`)
    return;
  return saved.roles.records;
}

const standardRole = z.enum(["read", "triage", "write", "maintain", "admin"]);
const ranks: readonly string[] = standardRole.options;
const result = z.object({
  role_name: standardRole,
  permission: z.string(),
  user: z.object({ login: z.string() }),
});

// GHES returns the highest role across all grants. The legacy permission field
// alone collapses triage into read and maintain into write.
async function effectiveRole(
  client: ReturnType<typeof createSingleClient>,
  m: Migration,
  username: string,
  signal?: AbortSignal,
) {
  try {
    const response = await client.repos.getCollaboratorPermissionLevel({
      owner: m.targetOrg,
      repo: m.targetRepo,
      username,
      request: { redirect: "error", retries: 0, signal: requestSignal(signal, 30000) },
    });
    if (response.status !== 200) return;
    const { role_name, permission, user } = result.parse(response.data);
    const base = role_name === "triage" ? "read" : role_name === "maintain" ? "write" : role_name;
    if (user.login.toLowerCase() === username.toLowerCase() && base === permission)
      return role_name;
  } catch {
    signal?.throwIfAborted();
  }
}

const unverifiedRoles = "the admitted project roles could not be verified";

function requiredRoles(m: Migration, users?: ApprovedIdentities) {
  const records = observedRoles(m);
  if (!records) return unverifiedRoles;
  const minima = new Map<string, { login: string; role: string; rank: number }>();
  for (const { sourceIdentity, level } of records) {
    if (mappingParts(sourceIdentity)?.api !== m.sourceApiUrl) return unverifiedRoles;
    if (level < 10) continue;
    // Only the decisions used during mapping can identify a collaborator.
    // A recovered GUID has no such bindings, even if approvals still exist today.
    const user = users?.get(sourceIdentity);
    if (user?.decision !== "map") return "the original user mapping is unavailable";
    if (user.requireSuspended || user.target.toLowerCase() === "ghost") continue;
    const role = gitLabPermissionLabels.get(level);
    if (!role || !/^[a-z0-9][a-z0-9-]{0,38}$/i.test(user.target)) return unverifiedRoles;
    const key = user.target.toLowerCase();
    const rank = ranks.indexOf(role.toLowerCase());
    if (rank < 0) return unverifiedRoles;
    const previous = minima.get(key);
    if (!previous || previous.rank < rank) minima.set(key, { login: user.target, role, rank });
  }
  return minima;
}

export async function unconfirmedGitLabRole(
  m: Migration,
  config: GhesTargetConnectionConfig,
  users?: ApprovedIdentities,
  signal?: AbortSignal,
) {
  if (getMigrationExecutor(m.sourceProvider, m.targetPlatform, m.sourceApiUrl) !== "gitlab-ghes")
    return;
  try {
    const minima = requiredRoles(m, users);
    if (typeof minima === "string") return minima;
    if (!minima.size) return;
    const client = createSingleClient({ token: config.siteAdminToken }, config.profile.apiUrl, {
      fetch,
    });
    for (const { login, role: minimum, rank } of minima.values()) {
      signal?.throwIfAborted();
      const actual = await effectiveRole(client, m, login, signal);
      if (!actual) return `GHES could not confirm at least ${minimum} access for @${login}`;
      if (ranks.indexOf(actual) < rank)
        return `@${login} needs at least ${minimum} access but GHES reported ${actual}`;
    }
  } catch {
    signal?.throwIfAborted();
    return unverifiedRoles;
  }
}
