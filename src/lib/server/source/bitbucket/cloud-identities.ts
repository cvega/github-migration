import { z } from "zod";
import { BITBUCKET_CLOUD_API_URL, BITBUCKET_CLOUD_REPO_SLUG } from "$lib/source/editions";
import { mappingKey } from "$lib/source/mapping-key";
import type { SourceNamespaceInventory } from "$lib/source/types";
import {
  type Identities,
  type Identity,
  type IdentityPage,
  identityPages,
  mergeIdentities,
} from "./identity-pages";

const account = z.object({
  uuid: z.string().regex(/^\{[a-f0-9-]{36}\}$/i),
  account_id: z.string().optional(),
  display_name: z.string().min(1),
  nickname: z.string().optional(),
});
const member = z.object({ user: account });
const pull = z.object({ author: account, participants: z.array(member) });
const page = z.object({ values: z.array(z.unknown()), next: z.url().optional() });

function person(u: z.infer<typeof account>): Identity {
  // Group observations by Bitbucket UUID and retain the account ID for mapping.
  return {
    sourceIdentity: mappingKey(BITBUCKET_CLOUD_API_URL, u.uuid.slice(1, -1)),
    displayName: u.display_name,
    accountId: u.account_id,
    nickname: u.nickname,
  };
}

export async function collectCloudIdentities(
  inventory: SourceNamespaceInventory,
  fetchPage: (url: URL, path: string) => Promise<unknown>,
  signal?: AbortSignal,
) {
  // Share a small allowance across members and PR activity to leave capacity for exports.
  const requestBudget = { remaining: 50 };
  const workspace = inventory.namespace;
  function read(endpoint: string, query: string, parse: (row: unknown) => Identity[]) {
    const first = new URL(`${BITBUCKET_CLOUD_API_URL + endpoint}?pagelen=100${query}`);
    async function get(url: URL): Promise<IdentityPage> {
      const data = page.parse(await fetchPage(url, first.pathname));
      const next = data.next;
      return { values: data.values, next: next ? () => get(new URL(next)) : undefined };
    }
    return identityPages(() => get(first), parse, signal, requestBudget);
  }
  const members = await read(`/workspaces/${workspace}/members`, "", (row) => [
    person(member.parse(row).user),
  ]);
  const result = new Map<string, { people: Identities; teams: Identities }>();
  for (const repo of inventory.projects) {
    const [owner, slug, extra] = repo.path.split("/");
    if (
      owner !== workspace ||
      !slug ||
      !BITBUCKET_CLOUD_REPO_SLUG.test(slug) ||
      extra !== undefined
    )
      throw new Error("Repository outside Bitbucket Cloud workspace");
    const activity = await read(
      `/repositories/${repo.path}/pullrequests`,
      "&state=OPEN&state=MERGED&state=DECLINED&state=SUPERSEDED&sort=-created_on&fields=%2Bvalues.participants",
      (row) => {
        const pr = pull.parse(row);
        return [person(pr.author), ...pr.participants.map((p) => person(p.user))];
      },
    );
    result.set(repo.sourceId, {
      people: mergeIdentities(members, activity),
      teams: { kind: "unavailable", reason: "unsupported" },
    });
  }
  return result;
}
