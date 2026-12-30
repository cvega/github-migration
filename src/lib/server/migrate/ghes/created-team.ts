import { z } from "zod";
import type { GhesTargetConnectionConfig } from "$lib/server/core/ghes-target";
import { createSingleClient } from "$lib/server/core/github";
import { parseLinkRelations } from "$lib/server/core/http/link-header";
import type { ApprovedIdentities } from "./mapping";

const levels = ["admin", "maintain", "push", "triage", "pull"] as const;
const exported = z.object({
  name: z.string(),
  members: z.array(z.object({ user: z.string(), role: z.enum(["member", "maintainer"]) })),
  permissions: z.array(
    z.object({
      repository: z.string(),
      access: z
        .enum([...levels, "read", "write"])
        .transform((access) => (access === "read" ? "pull" : access === "write" ? "push" : access)),
    }),
  ),
});

interface TeamReadback {
  name: string;
  slug: string;
  org: string;
  members: string[];
  repositories: string[];
}

// Octokit's paginate helper turns a 409 into an empty final page. An unlock needs
// a successful read of every page, including when the export has no members.
async function teamPages<T>(
  get: (page: number) => Promise<{ data: T[]; headers: { link?: string }; status: number }>,
) {
  const rows: T[] = [];
  for (let page = 1; ; page++) {
    const response = await get(page);
    const links = parseLinkRelations(response.headers.link ?? "");
    if (response.status !== 200 || !Array.isArray(response.data) || !links)
      throw new Error("Incomplete GHES team readback");
    rows.push(...response.data);
    if (!links.some((link) => link.relations.includes("next"))) return rows;
  }
}

export async function readCreatedTeam(
  config: GhesTargetConnectionConfig,
  org: string,
  slug: string,
  signal?: AbortSignal,
  request?: Parameters<typeof createSingleClient>[2],
): Promise<TeamReadback> {
  const api = createSingleClient({ token: config.siteAdminToken }, config.profile.apiUrl, request);
  const params = { org, team_slug: slug, per_page: 100, request: { signal, retries: 0 } };
  const { data: team } = await api.teams.getByName(params);
  const members: string[] = [];
  for (const role of ["member", "maintainer"] as const) {
    const users = await teamPages((page) => api.teams.listMembersInOrg({ ...params, role, page }));
    for (const user of users) members.push(`${role}/${user.login.toLowerCase()}`);
  }
  const repos = await teamPages((page) => api.teams.listReposInOrg({ ...params, page }));
  return {
    name: team.name,
    slug: team.slug,
    org: team.organization.login,
    members,
    repositories: repos.map((repo) => {
      const permissions = repo.permissions;
      if (!permissions || !levels.every((level) => typeof permissions[level] === "boolean"))
        throw new Error("Incomplete team repository permission");
      const level = levels.find((level) => permissions[level]);
      return `${repo.full_name.toLowerCase()}/${level}`;
    }),
  };
}

export async function isActiveOrganizationOwner(
  config: GhesTargetConnectionConfig,
  org: string,
  username: string,
  signal?: AbortSignal,
  request?: Parameters<typeof createSingleClient>[2],
) {
  const api = createSingleClient({ token: config.siteAdminToken }, config.profile.apiUrl, request);
  const { data } = await api.orgs.getMembershipForUser({
    org,
    username,
    request: { signal, retries: 0 },
  });
  return (
    data.state === "active" &&
    data.role === "admin" &&
    data.organization.login.toLowerCase() === org.toLowerCase() &&
    data.user?.login.toLowerCase() === username.toLowerCase()
  );
}

function sameSet(expected: string[], actual: string[]) {
  const values = new Set(expected);
  return values.size === actual.length && actual.every((value) => values.delete(value));
}

export async function matchesExportedTeam(
  raw: unknown,
  org: string,
  slug: string,
  users: ApprovedIdentities,
  destinations: readonly { model_name: string; source_url: string; target_url: string }[],
  actual: TeamReadback,
  isSuspended: (login: string) => Promise<boolean>,
  skipped: (login: string) => void,
  isOrganizationOwner?: (login: string) => Promise<boolean>,
) {
  const team = exported.parse(raw);
  if (actual.slug !== slug || actual.org.toLowerCase() !== org.toLowerCase()) return false;
  const repositories = team.permissions.map(({ repository, access }) => {
    const row = destinations.find(
      (r) => r.model_name === "repository" && r.source_url === repository,
    );
    if (!row) throw new Error("Missing exported repository mapping");
    return `${new URL(row.target_url).pathname.slice(1).toLowerCase()}/${access}`;
  });
  if (!sameSet(repositories, actual.repositories)) return false;
  const confirmed = new Set<string>();
  const visible = new Set(actual.members);
  for (const { user, role } of team.members) {
    const binding = users.get(user);
    if (!binding) throw new Error("Missing exported member mapping");
    const login = binding.target.toLowerCase();
    const membership = `${role}/${login}`;
    if (visible.has(membership)) confirmed.add(membership);
    else if (role === "member" && visible.has(`maintainer/${login}`)) {
      // GHES represents organization owners as team maintainers. Verify that
      // the mapped account already has this authority through the organization.
      if (!(await isOrganizationOwner?.(binding.target))) return false;
      confirmed.add(`maintainer/${login}`);
    } else if (role === "maintainer" && visible.has(`member/${login}`)) return false;
    else if (login === "ghost" || (await isSuspended(binding.target))) skipped(binding.target);
    else return false;
  }
  return sameSet([...confirmed], actual.members);
}
