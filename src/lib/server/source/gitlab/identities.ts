import { z } from "zod";
import { mappingKey } from "$lib/source/mapping-key";
import type { NumericObservation } from "$lib/source/types";
import { GitLabApiError, type GitLabClient, GitLabRequestBudgetError } from "./client";
import { PageTraversal } from "./pagination";

type Options = { apiCallCeiling: number; signal?: AbortSignal };
type Unavailable = Extract<NumericObservation, { kind: "unavailable" }>;
type Coverage = "exact" | "at-least" | Unavailable;

const segment = z
  .string()
  .regex(/^[\w.-]+$/)
  .refine((part) => part !== "." && part !== "..");
const user = z.object({
  username: segment,
  name: z.string().nullish(),
  email: z.string().nullish(),
});
const group = z.object({
  full_path: z
    .string()
    .refine((path) => path.split("/").every((p) => segment.safeParse(p).success)),
  name: z.string(),
});
const mr = z.object({
  author: user.nullable(),
  reviewers: z.array(user),
  assignees: z.array(user),
  merge_user: user.nullish(),
  merged_by: user.nullish(),
});

function unavailable(error: unknown): Unavailable {
  if (error instanceof z.ZodError) return { kind: "unavailable", reason: "malformed" };
  if (!(error instanceof GitLabApiError)) throw error;
  if (error instanceof GitLabRequestBudgetError)
    return { kind: "unavailable", reason: "request-budget" };
  if (error.status === 401 || error.status === 403)
    return { kind: "unavailable", reason: "forbidden" };
  if (error.status === 404) return { kind: "unavailable", reason: "not-found-or-hidden" };
  return { kind: "unavailable", reason: error.status === 200 ? "malformed" : "transient-failure" };
}

// One page per list keeps work bounded per repository as well as across the run.
// GitLab pagination evidence decides whether that page covers the entire list.
async function collectPage(
  client: GitLabClient,
  path: string,
  query: Record<string, string | boolean>,
  options: Options,
  visit: (entry: unknown) => void,
): Promise<Coverage> {
  try {
    const { data, headers } = await client.get<unknown[]>(
      path,
      { ...query, page: 1, per_page: 100 },
      options,
    );
    const more = new PageTraversal(100, {}).accept(1, data, headers);
    for (const entry of data) visit(entry);
    return more ? "at-least" : "exact";
  } catch (error) {
    options.signal?.throwIfAborted();
    return unavailable(error);
  }
}

function observation<T>(entries: Map<string, T>, ...coverage: Coverage[]) {
  const failure = coverage.find((value): value is Unavailable => typeof value === "object");
  if (failure && entries.size === 0) return failure;
  const kind = coverage.every((value) => value === "exact")
    ? ("exact" as const)
    : ("at-least" as const);
  return { kind, records: [...entries.values()] };
}

function person(base: string, account: z.infer<typeof user>, allowEmail: boolean) {
  return {
    sourceIdentity: mappingKey(base, account.username),
    login: account.username,
    displayName: account.name || account.username,
    ...(allowEmail && account.email ? { email: account.email } : {}),
    ...(/^(project|group)_\d+_bot_/.test(account.username) ? { bot: true } : {}),
  };
}

async function projectIdentities(
  client: GitLabClient,
  id: string,
  allowEmail: boolean,
  options: Options,
) {
  const base = client.apiUrl;
  const path = `/projects/${encodeURIComponent(id)}`;
  const people = new Map<string, ReturnType<typeof person>>();
  const teams = new Map<string, { sourceIdentity: string; displayName: string }>();
  function addPerson(account: z.infer<typeof user>) {
    const record = person(base, account, allowEmail);
    people.set(record.sourceIdentity, { ...people.get(record.sourceIdentity), ...record });
  }
  const mergeRequests = await collectPage(
    client,
    `${path}/merge_requests`,
    { scope: "all", state: "all", order_by: "created_at", sort: "desc" },
    options,
    (entry) => {
      const row = mr.parse(entry);
      for (const account of [
        row.author,
        ...row.assignees,
        ...row.reviewers,
        row.merge_user ?? row.merged_by,
      ]) {
        if (account) addPerson(account);
      }
    },
  );
  const members = await collectPage(client, `${path}/members/all`, {}, options, (entry) =>
    addPerson(user.parse(entry)),
  );
  const groups = await collectPage(
    client,
    `${path}/groups`,
    { with_shared: true, shared_visible_only: true },
    options,
    (entry) => {
      const row = group.parse(entry);
      const sourceIdentity = mappingKey(base, row.full_path);
      teams.set(sourceIdentity, { sourceIdentity, displayName: row.name });
    },
  );
  return { people: observation(people, mergeRequests, members), teams: observation(teams, groups) };
}

async function configuredAdmin(client: GitLabClient, options: Options) {
  try {
    const { data } = await client.get<{ is_admin?: boolean }>("/user", {}, options);
    return data?.is_admin === true;
  } catch (error) {
    options.signal?.throwIfAborted();
    if (!(error instanceof GitLabApiError)) throw error;
    return false;
  }
}

export async function collectGitLabIdentities(
  client: GitLabClient,
  inventory: { projects: readonly { sourceId: string }[] },
  options: Options,
) {
  const result = new Map<string, Awaited<ReturnType<typeof projectIdentities>>>();
  const allowEmail = inventory.projects.length > 0 && (await configuredAdmin(client, options));
  for (const project of inventory.projects) {
    options.signal?.throwIfAborted();
    result.set(
      project.sourceId,
      await projectIdentities(client, project.sourceId, allowEmail, options),
    );
  }
  return result;
}
