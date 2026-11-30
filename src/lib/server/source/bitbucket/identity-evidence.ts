/**
 * The users and groups one Bitbucket Data Center repository brings to a GHES
 * import, for the name preflight. Users are those with a repository or project
 * permission and those who took part in a pull request; each record already
 * carries its email, active flag and account type. Groups are those granted a
 * repository or project permission. A permission list the credential may not
 * read leaves the result incomplete, never empty.
 */
import { z } from "zod";
import {
  reportedEmail,
  type SourceGroup,
  type SourceIdentities,
  type SourceIdentityCollector,
  type SourceUser,
} from "$lib/source/identity-evidence";
import {
  BitbucketServerApiError,
  type BitbucketServerClient,
  encodeBitbucketSegment,
} from "./client";

/** Pull requests read for participants; a longer history leaves the result incomplete. */
export const BITBUCKET_IDENTITY_PULL_REQUEST_LIMIT = 1_000;
const PAGE_SIZE = 100;

const account = z.object({
  slug: z.string().min(1),
  emailAddress: z.string().optional(),
  active: z.boolean().optional(),
  type: z.string().optional(),
});
const participant = z.object({ user: account });
const pullRequest = z.object({
  author: participant,
  reviewers: z.array(participant).optional(),
  participants: z.array(participant).optional(),
});
const grantedGroup = z.object({ group: z.object({ name: z.string().min(1) }) });

/** Bitbucket marks a service account `SERVICE` and a person `NORMAL`; anything else is not reported. */
const ACCOUNT_TYPES: Record<string, boolean> = { NORMAL: false, SERVICE: true };

function parsed<T>(schema: z.ZodType<T>, raw: unknown): T {
  const result = schema.safeParse(raw);
  if (!result.success)
    throw new BitbucketServerApiError(200, "Bitbucket identity evidence is malformed");
  return result.data;
}

function sourceUser(webRoot: string, raw: z.infer<typeof account>): SourceUser {
  return {
    key: `${webRoot}/users/${encodeURIComponent(raw.slug)}`,
    login: raw.slug,
    sourceId: raw.slug,
    email: reportedEmail(raw.emailAddress),
    state:
      raw.active === undefined
        ? null
        : raw.active
          ? { active: true }
          : { active: false, word: "deactivated" },
    bot: raw.type === undefined ? null : (ACCOUNT_TYPES[raw.type] ?? null),
  };
}

/** One user seen twice: a field one record reports is never replaced by a record that omits it. */
function withReported(known: SourceUser | undefined, next: SourceUser): SourceUser {
  if (!known) return next;
  return {
    ...known,
    email: known.email ?? next.email,
    state: known.state ?? next.state,
    bot: known.bot ?? next.bot,
  };
}

/** The users and groups granted on one repository or project, and whether both lists were readable. */
interface Grants {
  users: z.infer<typeof account>[];
  groups: string[];
  complete: boolean;
}

/** Permission lists need administrator access; without it the listing is incomplete, not empty. */
async function readPermissionList<T>(
  client: BitbucketServerClient,
  path: string,
  schema: z.ZodType<T>,
  signal?: AbortSignal,
): Promise<T[] | null> {
  try {
    const values: T[] = [];
    for await (const page of client.paginatePages<unknown>(path, { limit: PAGE_SIZE }, { signal }))
      for (const raw of page) values.push(parsed(schema, raw));
    return values;
  } catch (error) {
    if (error instanceof BitbucketServerApiError && [401, 403].includes(error.status)) return null;
    throw error;
  }
}

async function readGrants(
  client: BitbucketServerClient,
  scope: string,
  signal?: AbortSignal,
): Promise<Grants> {
  const users = await readPermissionList(client, `${scope}/permissions/users`, participant, signal);
  const groups = await readPermissionList(
    client,
    `${scope}/permissions/groups`,
    grantedGroup,
    signal,
  );
  return {
    users: (users ?? []).map(({ user }) => user),
    groups: (groups ?? []).map(({ group }) => group.name),
    complete: users !== null && groups !== null,
  };
}

/** Everyone who authored, reviewed or took part in a pull request, up to the history limit. */
async function readPullRequestParticipants(
  client: BitbucketServerClient,
  repositoryPath: string,
  signal?: AbortSignal,
): Promise<{ users: z.infer<typeof account>[]; complete: boolean }> {
  const users: z.infer<typeof account>[] = [];
  let read = 0;
  const pages = client.paginatePages<unknown>(
    `${repositoryPath}/pull-requests`,
    { state: "ALL", limit: PAGE_SIZE },
    { signal },
  );
  for await (const page of pages) {
    for (const raw of page) {
      const { author, reviewers = [], participants = [] } = parsed(pullRequest, raw);
      users.push(...[author, ...reviewers, ...participants].map(({ user }) => user));
    }
    read += page.length;
    if (read >= BITBUCKET_IDENTITY_PULL_REQUEST_LIMIT) return { users, complete: false };
  }
  return { users, complete: true };
}

function repositoryPaths(repository: string) {
  const [projectKey, slug, extra] = repository.split("/");
  if (!projectKey || !slug || extra !== undefined)
    throw new TypeError("Bitbucket repository path must be '<project-key>/<repository-slug>'");
  const project = `/projects/${encodeBitbucketSegment(projectKey, "project key")}`;
  return {
    projectKey,
    project,
    repository: `${project}/repos/${encodeBitbucketSegment(slug, "repository slug")}`,
  };
}

function groupKey(webRoot: string, projectKey: string, name: string): string {
  return `${webRoot}/admin/groups/view?name=${encodeURIComponent(name)}#${encodeURIComponent(projectKey)}`;
}

export function bitbucketIdentityCollector(client: BitbucketServerClient): SourceIdentityCollector {
  const webRoot = client.apiUrl.replace(/\/rest\/api\/1\.0$/, "");
  // A project's grants are the same for each of its repositories, so they are read once.
  const projectGrants = new Map<string, Promise<Grants>>();
  const grantsOfProject = (path: string, signal?: AbortSignal) => {
    const cached = projectGrants.get(path) ?? readGrants(client, path, signal);
    projectGrants.set(path, cached);
    return cached;
  };
  return {
    async list(repository, signal): Promise<SourceIdentities> {
      const paths = repositoryPaths(repository);
      const grants = [
        await readGrants(client, paths.repository, signal),
        await grantsOfProject(paths.project, signal),
      ];
      const pulls = await readPullRequestParticipants(client, paths.repository, signal);
      const users = new Map<string, SourceUser>();
      for (const raw of [...grants.flatMap((grant) => grant.users), ...pulls.users]) {
        const user = sourceUser(webRoot, raw);
        users.set(user.key, withReported(users.get(user.key), user));
      }
      const groups = new Map<string, SourceGroup>();
      for (const name of grants.flatMap((grant) => grant.groups)) {
        const key = groupKey(webRoot, paths.projectKey, name);
        groups.set(key, { key, name });
      }
      return {
        users: [...users.values()],
        groups: [...groups.values()],
        complete: pulls.complete && grants.every((grant) => grant.complete),
      };
    },
    // Every Bitbucket user record already carries all three fields.
    complete: async (user) => user,
  };
}
