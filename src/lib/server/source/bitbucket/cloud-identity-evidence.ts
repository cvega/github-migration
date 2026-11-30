/**
 * The users one Bitbucket Cloud repository brings to a GHES import, for the
 * name preflight: its pull-request authors, the only users the Cloud archive
 * holds, each keyed by the same account URL the archive writes. Cloud never
 * returns another account's email, a listing does not say whether an account
 * is active, and the archive carries no groups.
 */
import { z } from "zod";
import { config } from "$lib/server/core/config";
import { discardBody, readBoundedBody } from "$lib/server/core/http/body";
import { BITBUCKET_CLOUD_REPO_SLUG } from "$lib/source/editions";
import type {
  SourceAccountState,
  SourceIdentities,
  SourceIdentityCollector,
  SourceUser,
} from "$lib/source/identity-evidence";
import { BitbucketCloudDiscovery } from "./cloud-discovery";

/** Pull-request pages read for authors; a longer history leaves the result incomplete. */
export const CLOUD_IDENTITY_PAGE_LIMIT = 20;
const API = "https://api.bitbucket.org";
const UUID = /^\{[a-f0-9-]{36}\}$/i;

const author = z.object({ uuid: z.string().regex(UUID), type: z.string().optional() });
const page = z.object({
  values: z.array(z.object({ author })),
  next: z.url().optional(),
});
const account = z.object({ account_status: z.string().optional() });

type CloudFetch = (input: URL, init: RequestInit) => Promise<Response>;

/** A person is a `user` and an app or service account an `app_user`; other types are not reported. */
const ACCOUNT_TYPES: Record<string, boolean> = { user: false, app_user: true };

function accountState(status: string | undefined): SourceAccountState | null {
  if (status === "active") return { active: true };
  return status === "inactive" || status === "closed"
    ? { active: false, word: "deactivated" }
    : null;
}

function sourceUser({ uuid, type }: z.infer<typeof author>): SourceUser {
  const login = uuid.slice(1, -1);
  return {
    key: `https://bitbucket.org/${login}`,
    login,
    sourceId: uuid,
    email: null,
    state: null,
    bot: type === undefined ? null : (ACCOUNT_TYPES[type] ?? null),
  };
}

/**
 * A JSON reader for the configured workspace. Scope, edition and token expiry
 * are rechecked before each request, and a link off the expected path is
 * refused, so credentials never follow a link somewhere else.
 */
function workspaceReader(workspace: string, transport: CloudFetch, signal?: AbortSignal) {
  const settings = config.sources.bitbucket;
  const scoped = new BitbucketCloudDiscovery(settings.cloudCredentials());
  return async (link: string, path: string): Promise<unknown> => {
    if (settings.edition() !== "cloud") throw new Error("Bitbucket Cloud is not active");
    signal?.throwIfAborted();
    const headers = scoped.headers(workspace);
    const target = new URL(link);
    if (target.origin !== API || target.pathname !== path || target.username || target.hash)
      throw new Error("Invalid Bitbucket Cloud identity link");
    const timeout = AbortSignal.timeout(30_000);
    const response = await transport(target, {
      headers,
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!response.ok) {
      await discardBody(response);
      throw new Error("Bitbucket Cloud identity request failed");
    }
    const tooLarge = () => new Error("Bitbucket Cloud identity response too large");
    return JSON.parse(await readBoundedBody(response, 8 * 1024 ** 2, tooLarge));
  };
}

function repositoryPath(repository: string): { workspace: string; path: string } {
  const [workspace, slug, extra] = repository.split("/");
  if (!workspace || !slug || extra !== undefined || !BITBUCKET_CLOUD_REPO_SLUG.test(slug))
    throw new TypeError("Invalid Bitbucket Cloud repository");
  return { workspace, path: `/2.0/repositories/${workspace}/${slug}/pullrequests` };
}

async function listAuthors(
  repository: string,
  transport: CloudFetch,
  signal?: AbortSignal,
): Promise<SourceIdentities> {
  const { workspace, path } = repositoryPath(repository);
  const read = workspaceReader(workspace, transport, signal);
  const users = new Map<string, SourceUser>();
  const visited = new Set<string>();
  let next: string | undefined =
    `${API}${path}?state=OPEN&state=MERGED&state=DECLINED&state=SUPERSEDED`;
  while (next) {
    if (visited.has(next)) throw new Error("Invalid Bitbucket Cloud pagination");
    if (visited.size >= CLOUD_IDENTITY_PAGE_LIMIT)
      return { users: [...users.values()], groups: [], complete: false };
    visited.add(next);
    const result = page.parse(await read(next, path));
    for (const { author: found } of result.values) {
      const user = sourceUser(found);
      users.set(user.key, user);
    }
    next = result.next;
  }
  return { users: [...users.values()], groups: [], complete: true };
}

/** The account record says whether it is active; the listing does not. */
async function completeUser(
  user: SourceUser,
  transport: CloudFetch,
  signal?: AbortSignal,
): Promise<SourceUser> {
  const workspace = config.sources.bitbucket.cloudCredentials().workspace;
  const path = `/2.0/users/${encodeURIComponent(user.sourceId)}`;
  const record = account.parse(
    await workspaceReader(workspace, transport, signal)(API + path, path),
  );
  return { ...user, state: accountState(record.account_status) };
}

export function bitbucketCloudIdentityCollector(
  transport: CloudFetch = globalThis.fetch,
): SourceIdentityCollector {
  return {
    list: (repository, signal) => listAuthors(repository, transport, signal),
    complete: (user, signal) => completeUser(user, transport, signal),
  };
}
