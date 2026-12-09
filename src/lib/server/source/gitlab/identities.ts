import { z } from "zod";
import { CollectionEvidence } from "$lib/server/core/http/collection-evidence";
import type { ApiQuery } from "$lib/server/core/http/path";
import { mappingKey } from "$lib/source/mapping-key";
import type { NumericObservation } from "$lib/source/types";
import { GitLabApiError, type GitLabClient, GitLabRequestBudgetError } from "./client";

type Options = { apiCallCeiling: number; signal?: AbortSignal };
type Unavailable = Extract<NumericObservation, { kind: "unavailable" }>;

const segment = z
  .string()
  .regex(/^[\w.-]+$/)
  .refine((part) => part !== "." && part !== "..");
const user = z.object({
  username: segment,
  name: z.string().nullish(),
  email: z.string().nullish(),
});
type Account = z.infer<typeof user>;
type AddPerson = (account: Account) => void;

const project = z.object({
  namespace: z.object({
    kind: z.enum(["group", "user"]),
    full_path: z
      .string()
      .refine((path) => path.split("/").every((part) => segment.safeParse(part).success)),
  }),
  owner: user.nullish(),
  issues_enabled: z.boolean().optional(),
  merge_requests_enabled: z.boolean().optional(),
});
const projectMember = user.extend({ access_level: z.number().int() });
const groupMember = projectMember.extend({
  membership_state: z.string().optional(),
  state: z.string().optional(),
});
const issue = z.object({
  iid: z.number().int().positive(),
  author: user.nullable(),
  assignee: user.nullish(),
  assignees: z.array(user).optional(),
});
const mrActors = z.object({
  reviewers: z.array(user).optional(),
  merge_user: user.nullish(),
  merged_by: user.nullish(),
});
const note = z.object({ author: user.nullable() });
const approvals = z.object({ approved_by: z.array(z.object({ user })) });
const authenticatedUser = user.extend({ is_admin: z.boolean().optional() });

// gl-exporter v1.7.17 ProjectExporter::PERMISSION_MAP.
const permissionLabels = new Map([
  [5, "Read"],
  [10, "Read"],
  [15, "Read"],
  [20, "Triage"],
  [30, "Write"],
  [40, "Maintain"],
  [50, "Admin"],
]);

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

function person(base: string, account: z.infer<typeof user>, allowEmail: boolean) {
  return {
    sourceIdentity: mappingKey(base, account.username),
    login: account.username,
    displayName: account.name || account.username,
    ...(allowEmail && account.email ? { email: account.email } : {}),
    ...(/^(project|group)_\d+_bot_/.test(account.username) ? { bot: true } : {}),
  };
}

function collectList(
  client: GitLabClient,
  options: Options,
  evidence: CollectionEvidence,
  path: string,
  visit: (row: unknown) => void | Promise<void>,
  query: ApiQuery = {},
) {
  return evidence.visitPages(client.paginatePages(path, query, options), options.signal, visit);
}

async function collectWorkItems(
  client: GitLabClient,
  path: string,
  kind: "issues" | "merge_requests",
  options: Options,
  evidence: CollectionEvidence,
  addPerson: AddPerson,
) {
  await collectList(
    client,
    options,
    evidence,
    `${path}/${kind}`,
    async (entry) => {
      const row = issue.parse(entry);
      for (const account of [row.author, row.assignee, ...(row.assignees ?? [])]) {
        if (account) addPerson(account);
      }
      const item = `${path}/${kind}/${row.iid}`;
      if (kind === "merge_requests") {
        await evidence.inspect(options.signal, async () => {
          const { reviewers, merge_user, merged_by } = mrActors.parse(entry);
          for (const reviewer of reviewers ?? []) addPerson(reviewer);
          const merger = merge_user ?? merged_by;
          if (merger) addPerson(merger);
        });
      }
      await collectList(client, options, evidence, `${item}/notes`, (entry) => {
        const { author } = note.parse(entry);
        if (author) addPerson(author);
      });
      if (kind === "merge_requests") {
        await evidence.inspect(options.signal, async () => {
          const { data } = await client.get(`${item}/approvals`, {}, options);
          for (const approval of approvals.parse(data).approved_by) addPerson(approval.user);
        });
      }
    },
    { scope: "all", state: "all", order_by: "created_at", sort: "desc" },
  );
}

async function collectTeams(
  client: GitLabClient,
  options: Options,
  projectPath: string,
  people: CollectionEvidence,
  addPerson: AddPerson,
) {
  const teams = new Map<string, { sourceIdentity: string; displayName: string }>();
  const evidence = new CollectionEvidence(unavailable);
  const details = await evidence.inspect(options.signal, async () =>
    project.parse((await client.get(projectPath, {}, options)).data),
  );
  if (details?.namespace.kind === "user") {
    addPerson(details.owner ?? user.parse({ username: details.namespace.full_path }));
  }
  if (details?.namespace.kind === "group") {
    const groupPath = details.namespace.full_path;
    const groupName = groupPath.replaceAll("/", "-");
    await collectList(
      client,
      options,
      evidence,
      `/groups/${encodeURIComponent(groupPath)}/members/all`,
      (entry) => {
        const member = groupMember.parse(entry);
        if (member.membership_state !== "active" && member.state !== "active") return;
        addPerson(member);
        const permission = permissionLabels.get(member.access_level);
        if (!permission) return;
        const displayName = `${groupName} ${permission} Access`;
        // TeamBuilder uses the flattened group and Ruby form encoding for the team URL.
        const slug = new URLSearchParams({ name: displayName }).toString().slice("name=".length);
        const sourceIdentity = mappingKey(client.apiUrl, `${groupName}/teams/${slug}`);
        teams.set(sourceIdentity, { sourceIdentity, displayName });
      },
    );
  }
  const observed = evidence.observation(teams);
  if (observed.kind === "unavailable") people.recordUnavailable(observed);
  if (observed.kind === "at-least") people.markIncomplete();
  return { details, teams: observed };
}

async function projectIdentities(
  client: GitLabClient,
  id: string,
  account: z.infer<typeof authenticatedUser> | Unavailable,
  options: Options,
) {
  const path = `/projects/${encodeURIComponent(id)}`;
  const people = new Map<string, ReturnType<typeof person>>();
  const evidence = new CollectionEvidence(unavailable);
  const allowEmail = "is_admin" in account && account.is_admin === true;
  function addPerson(user: Account) {
    const record = person(client.apiUrl, user, allowEmail);
    const previous = people.get(record.sourceIdentity);
    people.set(record.sourceIdentity, {
      ...previous,
      ...record,
      displayName: user.name || previous?.displayName || record.displayName,
    });
  }
  await collectList(client, options, evidence, `${path}/members`, (entry) => {
    const member = projectMember.parse(entry);
    if (permissionLabels.has(member.access_level)) addPerson(member);
  });
  const { details, teams } = await collectTeams(client, options, path, evidence, addPerson);
  if (details?.issues_enabled !== false) {
    await collectWorkItems(client, path, "issues", options, evidence, addPerson);
  }
  if (details?.merge_requests_enabled !== false) {
    await collectWorkItems(client, path, "merge_requests", options, evidence, addPerson);
  }
  if ("username" in account) addPerson(account);
  else evidence.recordUnavailable(account);

  // Commit comment authors are part of the export and are outside this traversal.
  evidence.markIncomplete();
  return { people: evidence.observation(people), teams };
}

async function configuredAccount(client: GitLabClient, options: Options) {
  try {
    return authenticatedUser.parse((await client.get("/user", {}, options)).data);
  } catch (error) {
    options.signal?.throwIfAborted();
    return unavailable(error);
  }
}

export async function collectGitLabIdentities(
  client: GitLabClient,
  inventory: { projects: readonly { sourceId: string }[] },
  options: Options,
) {
  const result = new Map<string, Awaited<ReturnType<typeof projectIdentities>>>();
  if (inventory.projects.length === 0) return result;
  const account = await configuredAccount(client, options);
  for (const project of inventory.projects) {
    options.signal?.throwIfAborted();
    result.set(
      project.sourceId,
      await projectIdentities(client, project.sourceId, account, options),
    );
  }
  return result;
}
