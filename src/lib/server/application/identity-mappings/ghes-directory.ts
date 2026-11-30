/**
 * What a GHES target already holds, for the name preflight: every user from
 * the site-admin SSH export and the team slugs of one organization. Both are
 * reads with the appliance's own server credentials; nothing on GHES changes.
 */
import { getGhesTargetConnectionConfig } from "$lib/server/core/ghes-target";
import { createSingleClient } from "$lib/server/core/github";
import { GhesSshClient } from "$lib/server/migrate/ghes/ssh";
import { type GhesUser, parseGhesUserExport } from "$lib/server/migrate/ghes/user-export";

export interface GhesDirectory {
  users: GhesUser[];
  /** Slugs of the teams that exist in the organization. */
  teams: string[];
}

/** The HTTP transport of the GHES REST client, replaced by an in-process fake in tests. */
type GitHubFetch = NonNullable<Parameters<typeof createSingleClient>[2]>["fetch"];

/** One export or listing is small; a slow appliance fails the check instead of holding the page. */
const READ_DEADLINE_MS = 60_000;

async function readUsers(profileId: string, signal: AbortSignal): Promise<GhesUser[]> {
  const ssh = new GhesSshClient(
    getGhesTargetConnectionConfig(profileId),
    undefined,
    READ_DEADLINE_MS,
  );
  try {
    await ssh.connect(signal);
    return parseGhesUserExport((await ssh.userExport()).stdout);
  } finally {
    ssh.disconnect();
  }
}

async function readTeamSlugs(
  profileId: string,
  organization: string,
  signal: AbortSignal,
  transport?: GitHubFetch,
): Promise<string[]> {
  const config = getGhesTargetConnectionConfig(profileId);
  const client = createSingleClient(
    { token: config.siteAdminToken },
    config.profile.apiUrl,
    transport && { fetch: transport },
  );
  const teams = await client.paginate(client.teams.list, {
    org: organization,
    per_page: 100,
    request: { signal },
  });
  return teams.map((team) => team.slug);
}

export async function readGhesDirectory(
  profileId: string,
  organization: string,
  signal: AbortSignal,
  transport?: GitHubFetch,
): Promise<GhesDirectory> {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(READ_DEADLINE_MS)]);
  const users = await readUsers(profileId, deadline);
  const teams = await readTeamSlugs(profileId, organization, deadline, transport);
  return { users, teams };
}
