import { z } from "zod";
import type { Migration } from "$lib/migrate/types";
import { getDb } from "$lib/server/core/db";
import type { GhesTargetConnectionConfig } from "$lib/server/core/ghes-target";
import { requestSignal } from "$lib/server/core/http/options";
import { buildApiUrl } from "$lib/server/core/http/path";
import { getMigrationExecutor } from "$lib/source-provider";
import { activeMigrationRuns, type Claims } from "../runs/active";
import type { GhesImportJob } from "./job";
import { type ApprovedIdentities, type archiveDestinationRows, targetUrl } from "./mapping";

const grant = z.object({
  sourceApiUrl: z.string(),
  sourceRepository: z.string(),
  sourceTeam: z.string(),
  migrationId: z.string(),
  decision: z.enum(["map", "create"]),
  targetApiUrl: z.string(),
  targetOrg: z.string(),
  targetRepo: z.string(),
  targetTeam: z.string(),
  permission: z.enum(["pull", "push", "admin"]),
});
export const verifiedGrant = grant.extend({ sourcePath: z.string() });
type Grant = z.infer<typeof grant>;
const plan = z.object({ archiveSha256: z.string(), grants: z.array(grant).nonempty() });

export function recordedGrants(
  job: GhesImportJob,
  guid: string,
  members: Migration[],
  teams: ApprovedIdentities,
  destinations: ReturnType<typeof archiveDestinationRows>,
  webUrl: string,
) {
  const leader = members[0]!;
  if (
    getMigrationExecutor(leader.sourceProvider, leader.targetPlatform, leader.sourceApiUrl) !==
    "bitbucket-server-ghes"
  )
    return [];
  const row = getDb()
    .query(
      `SELECT missing_team_grants FROM ghes_import_jobs WHERE id=? AND migration_id=? AND archive_sha256 IS ? AND ghes_import_id=? AND phase IN ('auditing','unlocking')`,
    )
    .get(job.id, leader.id, job.archiveSha256, guid);
  const raw = z
    .object({ missing_team_grants: z.string().nullable() })
    .parse(row).missing_team_grants;
  if (raw === null) return [];
  const saved = plan.parse(JSON.parse(raw));
  if (saved.archiveSha256 !== job.archiveSha256) throw new Error("Changed grant checkpoint");
  return saved.grants.map((g) => {
    const member = members.find((m) => m.id === g.migrationId);
    const team = teams.get(g.sourceTeam);
    const expected = destinations.find(
      (row) => row.model_name === "repository" && row.source_url === g.sourceRepository,
    );
    if (
      !member ||
      member.sourceApiUrl !== g.sourceApiUrl ||
      member.targetApiUrl !== g.targetApiUrl ||
      g.targetApiUrl !== leader.targetApiUrl ||
      member.targetOrg !== g.targetOrg ||
      g.targetOrg !== leader.targetOrg ||
      member.targetRepo !== g.targetRepo ||
      team?.target !== g.targetTeam ||
      team.decision !== g.decision ||
      expected?.target_url !== targetUrl(webUrl, g.targetOrg, g.targetRepo)
    )
      throw new Error("Changed grant scope");
    return { ...g, sourcePath: `${member.sourceOrg}/${member.sourceRepo}` };
  });
}

export type GrantFetch = (url: string, options: RequestInit) => Promise<Response>;
const levels = ["admin", "maintain", "push", "triage", "pull"] as const;
const readback = z.object({
  full_name: z.string(),
  role_name: z.string(),
  permissions: z.record(z.enum(levels), z.boolean()),
});

async function applyGrant(
  config: GhesTargetConnectionConfig,
  g: Grant,
  send: GrantFetch,
  signal?: AbortSignal,
) {
  const parts = ["orgs", g.targetOrg, "teams", g.targetTeam, "repos", g.targetOrg, g.targetRepo];
  const path = "/" + parts.map(encodeURIComponent).join("/");
  const url = buildApiUrl(config.profile.apiUrl.replace(/\/$/, ""), path, {}, "GHES").href;
  const headers = {
    authorization: `Bearer ${config.siteAdminToken}`,
    accept: "application/vnd.github.v3.repository+json",
    "content-type": "application/json",
  };
  const options = { signal: requestSignal(signal, 30_000), headers, redirect: "error" as const };
  const put = await send(url, {
    ...options,
    method: "PUT",
    body: JSON.stringify({ permission: g.permission }),
  });
  if (put.status !== 204) return false;
  signal?.throwIfAborted();
  const response = await send(url, { ...options, method: "GET" });
  if (response.status !== 200) return false;
  const repo = readback.parse(await response.json());
  const role = { pull: "read", push: "write", admin: "admin" }[g.permission];
  return (
    repo.role_name === role &&
    repo.full_name.toLowerCase() === `${g.targetOrg}/${g.targetRepo}`.toLowerCase() &&
    levels.find((level) => repo.permissions[level]) === g.permission
  );
}

// Record every outstanding grant before its PUT. A crash or lost response keeps that grant
// and the unattempted suffix for administrator review, even if GHES accepted the write.
export async function restoreTeamGrants(
  job: GhesImportJob,
  guid: string,
  grants: ReturnType<typeof recordedGrants>,
  config: GhesTargetConnectionConfig,
  claims?: Claims,
  signal?: AbortSignal,
  send: GrantFetch = fetch,
) {
  if (!grants.length) return;
  const host = new URL(config.profile.webUrl).host;
  const assertClaim = () => {
    if (claims?.some((c) => !activeMigrationRuns.owns(c.id, c.token)))
      throw new Error("Shared import claim changed");
  };
  for (const [index, entry] of grants.entries()) {
    assertClaim();
    const pending = grants
      .slice(index)
      .map((g) => `${g.targetTeam} on ${g.sourcePath} (${g.permission})`);
    const reason = `${pending.length} team grants from the source weren't applied on ${host}: ${pending.join(", ")}. Add them on GHES, then mark this resolved.`;
    const changed = getDb()
      .query(
        `UPDATE ghes_import_jobs SET phase='restoring_grants', failure_reason=? WHERE id=? AND phase=? AND ghes_import_id=? AND archive_sha256=?`,
      )
      .run(reason, job.id, index === 0 ? "unlocking" : "restoring_grants", guid, job.archiveSha256);
    if (!changed.changes) throw new Error("Changed grant checkpoint");
    signal?.throwIfAborted();
    if (!(await applyGrant(config, entry, send, signal))) throw new Error("Unconfirmed grant");
    assertClaim();
    signal?.throwIfAborted();
  }
}
