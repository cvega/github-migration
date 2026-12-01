import { z } from "zod";
import type { ApiQuery } from "$lib/server/core/http/path";
import type { SourceNamespaceInventory } from "$lib/source/types";
import { type BitbucketServerClient, encodeBitbucketSegment } from "./client";
import {
  type Identities,
  type Identity,
  type IdentityPage,
  identityPages,
  mergeIdentities,
} from "./identity-pages";

const user = z.object({
  name: z.string().min(1),
  displayName: z.string().min(1),
  emailAddress: z.string().optional(),
});
const participant = z.object({ user });
const pull = z.object({
  author: participant,
  reviewers: z.array(participant),
  participants: z.array(participant),
});
const groupPermission = z.object({ group: z.object({ name: z.string().min(1) }) });
const page = z.object({
  values: z.array(z.unknown()),
  isLastPage: z.boolean(),
  nextPageStart: z.number().int().optional(),
});

function dcReader(client: BitbucketServerClient, signal?: AbortSignal) {
  return (path: string, parse: (row: unknown) => Identity[], query: ApiQuery = {}) => {
    async function get(start: number): Promise<IdentityPage> {
      const data = page.parse(await client.get(path, { ...query, start, limit: 100 }, { signal }));
      const cursor = data.nextPageStart;
      if (!data.isLastPage && (cursor === undefined || cursor <= start))
        throw new Error("Invalid Bitbucket page");
      return {
        values: data.values,
        next: !data.isLastPage && cursor !== undefined ? () => get(cursor) : undefined,
      };
    }
    return identityPages(() => get(0), parse, signal);
  };
}

export async function collectBitbucketIdentities(
  client: BitbucketServerClient,
  inventory: SourceNamespaceInventory,
  { signal }: { signal?: AbortSignal },
) {
  const project = inventory.namespace;
  const projectPath = `/projects/${encodeBitbucketSegment(project, "project key")}`;
  const base = client.apiUrl.replace(/\/rest\/api\/1\.0$/, "");
  const read = dcReader(client, signal);
  // This global permissions resource requires an administrator. Never expand the configured credentials.
  const admin = await client.get("/admin/permissions/users", { limit: 1 }, { signal }).then(
    () => true,
    () => false,
  );
  const person = (u: z.infer<typeof user>) => ({
    sourceIdentity: `${base}/users/${encodeURIComponent(u.name)}`,
    displayName: u.displayName,
    login: u.name,
    ...(admin && u.emailAddress ? { email: u.emailAddress } : {}),
  });
  const users = (path: string) =>
    read(`${path}/permissions/users`, (row) => [person(participant.parse(row).user)]);
  const teams = (path: string) =>
    read(`${path}/permissions/groups`, (row) => {
      const {
        group: { name },
      } = groupPermission.parse(row);
      return [
        {
          sourceIdentity: `${base}/admin/groups/view?name=${encodeURIComponent(name)}#${encodeURIComponent(project)}`,
          displayName: name,
        },
      ];
    });
  const projectUsers = await users(projectPath);
  const projectTeams = await teams(projectPath);
  const result = new Map<string, { people: Identities; teams: Identities }>();
  for (const repo of inventory.projects) {
    const [key, slug, extra] = repo.path.split("/");
    if (key !== project || !slug || extra !== undefined)
      throw new Error("Repository outside Bitbucket project");
    const path = `${projectPath}/repos/${encodeBitbucketSegment(slug, "repository slug")}`;
    const authors = await read(
      `${path}/pull-requests`,
      (row) => {
        const pr = pull.parse(row);
        return [pr.author, ...pr.reviewers, ...pr.participants].map((p) => person(p.user));
      },
      { state: "ALL", order: "NEWEST" },
    );
    result.set(repo.sourceId, {
      people: mergeIdentities(projectUsers, await users(path), authors),
      teams: mergeIdentities(projectTeams, await teams(path)),
    });
  }
  return result;
}
