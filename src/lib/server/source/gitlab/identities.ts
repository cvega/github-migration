import { z } from "zod";
import { teamSlug } from "$lib/migrate/ghes-decisions";
import { CollectionEvidence } from "$lib/server/core/http/collection-evidence";
import type { ApiQuery } from "$lib/server/core/http/path";
import { mappingKey } from "$lib/source/mapping-key";
import { collectPersonStates, type SourcePersonState } from "$lib/source/person-state";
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
  state: z.unknown().optional(),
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
  shared_with_groups: z.unknown().optional(),
  owner: user.nullish(),
  issues_enabled: z.boolean().optional(),
  merge_requests_enabled: z.boolean().optional(),
});
const access = z.int().nonnegative();
const projectMember = user.extend({ access_level: access });
const shares = z.array(z.object({ group_access_level: access }));
type Levels = Map<string, number>;

function recordLevel(levels: Levels, member: z.infer<typeof projectMember>) {
  levels.set(member.username, Math.max(levels.get(member.username) ?? 0, member.access_level));
}
const groupMember = projectMember.extend({
  membership_state: z.string().optional(),
});
const issue = z.object({
  iid: z.number().int().positive(),
  author: user.nullable(),
  assignee: user.nullish(),
});
const note = z.object({ author: user.nullable() });
const commit = z.object({ id: z.string().regex(/^[0-9a-f]+$/i) });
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

function sourceState(state: unknown): SourcePersonState {
  if (state === "blocked" || state === "deactivated") return "left";
  if (state === "active") return "active";
  return "unknown";
}

function person(base: string, account: z.infer<typeof user>, allowEmail: boolean) {
  return {
    sourceIdentity: mappingKey(base, account.username),
    login: account.username,
    sourceState: sourceState(account.state),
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
      if (row.author) addPerson(row.author);
      if (row.assignee) addPerson(row.assignee);
      await collectList(client, options, evidence, `${path}/${kind}/${row.iid}/notes`, (entry) => {
        const { author } = note.parse(entry);
        if (author) addPerson(author);
      });
    },
    { scope: "all", state: "all", order_by: "created_at", sort: "desc" },
  );
}

async function collectTeams(
  client: GitLabClient,
  options: Options,
  projectPath: string,
  levels: Levels,
  roles: Levels,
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
        recordLevel(levels, member);
        if (member.membership_state !== "active" && member.state !== "active") return;
        recordLevel(roles, member);
        addPerson(member);
        const permission = permissionLabels.get(member.access_level);
        if (!permission) return;
        const displayName = `${groupName} ${permission} Access`;
        // ModelUrlService uses ActiveSupport parameterize. GitLab paths here are ASCII.
        const slug = teamSlug(displayName);
        const sourceIdentity = mappingKey(client.apiUrl, `${groupName}/teams/${slug}`);
        teams.set(sourceIdentity, { sourceIdentity, displayName });
      },
    );
  }
  const observed = evidence.observation(teams);
  if (observed.kind === "unavailable") people.recordUnavailable(observed);
  if (observed.kind === "at-least") people.markIncomplete();
  return { details, teams: observed, groupFailure: evidence.failure };
}

function collectCommitComments(
  client: GitLabClient,
  path: string,
  options: Options,
  evidence: CollectionEvidence,
  add: AddPerson,
) {
  // gl-exporter lists commits without a ref, which selects the default branch.
  const commits = `${path}/repository/commits`;
  return collectList(client, options, evidence, commits, async (entry) => {
    const { id } = commit.parse(entry);
    await collectList(client, options, evidence, `${commits}/${id}/comments`, (entry) => {
      const { author } = note.parse(entry);
      if (author) add(author);
    });
  });
}

type Overlay = { sourceIdentity: string; baseline: number; effective: number };

// A share cap alone says nothing about which visible users gained access.
// Compare GitLab levels within this project only, independently of exporter output.
async function projectShares(
  client: GitLabClient,
  path: string,
  options: Options,
  raw: unknown,
  baseline: Levels,
  incomplete?: Unavailable,
) {
  const parsed = shares.safeParse(raw);
  if (!parsed.success) {
    const overlays: Unavailable =
      raw === undefined
        ? (incomplete ?? { kind: "unavailable", reason: "not-reported" })
        : { kind: "unavailable", reason: "malformed" };
    return { levels: null, overlays };
  }
  const levels = parsed.data.map((row) => row.group_access_level);
  // Missing baseline rows can make ordinary inherited access look like an overlay.
  if (incomplete) return { levels, overlays: incomplete };
  const evidence = new CollectionEvidence(unavailable);
  // Neither an empty share list nor is_admin proves visibility of all invited groups.
  // Even a complete traversal can only establish a lower bound.
  evidence.markIncomplete();
  const overlays = new Map<string, Overlay>();
  if (!levels.length) return { levels, overlays: evidence.observation(overlays) };
  await collectList(client, options, evidence, `${path}/members/all`, (entry) => {
    const member = projectMember.parse(entry);
    const previous = baseline.get(member.username) ?? 0;
    if (member.access_level <= previous) return;
    const sourceIdentity = mappingKey(client.apiUrl, member.username);
    overlays.set(sourceIdentity, {
      sourceIdentity,
      baseline: previous,
      effective: member.access_level,
    });
  });
  return { levels, overlays: evidence.observation(overlays) };
}

// Direct and active inherited grants are minima. Hidden shares can raise access even
// when the project reports no invited groups. Keep the share comparison independent.
function observedRoles(api: string, levels: Levels, failure?: Unavailable) {
  if (failure && !levels.size) return failure;
  return {
    kind: "at-least" as const,
    records: Array.from(levels, ([username, level]) => ({
      sourceIdentity: mappingKey(api, username),
      level,
    })),
  };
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
  const state = collectPersonStates();
  function addPerson(user: Account) {
    const record = person(client.apiUrl, user, allowEmail);
    const previous = people.get(record.sourceIdentity);
    people.set(record.sourceIdentity, {
      ...previous,
      ...record,
      sourceState: state(record.sourceIdentity, record.sourceState),
      displayName: user.name || previous?.displayName || record.displayName,
    });
  }
  const levels: Levels = new Map();
  await collectList(client, options, evidence, `${path}/members`, (entry) => {
    const member = projectMember.parse(entry);
    recordLevel(levels, member);
    if (permissionLabels.has(member.access_level)) addPerson(member);
  });
  const directFailure = evidence.failure;
  const roles = new Map(levels);
  const { details, teams, groupFailure } = await collectTeams(
    client,
    options,
    path,
    levels,
    roles,
    evidence,
    addPerson,
  );
  const gitLabRoles = observedRoles(client.apiUrl, roles, directFailure ?? groupFailure);
  const raw = details?.shared_with_groups;
  if (!Array.isArray(raw) || !raw.length) levels.clear();
  const readShares = () =>
    projectShares(client, path, options, raw, levels, groupFailure ?? directFailure);
  if (details?.issues_enabled !== false) {
    await collectWorkItems(client, path, "issues", options, evidence, addPerson);
  }
  if (details?.merge_requests_enabled !== false) {
    await collectWorkItems(client, path, "merge_requests", options, evidence, addPerson);
  }
  if ("username" in account) addPerson(account);
  else evidence.recordUnavailable(account);

  await collectCommitComments(client, path, options, evidence, addPerson);
  return { people: evidence.observation(people), teams, gitLabRoles, readShares };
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
  type Collected = Awaited<ReturnType<typeof projectIdentities>>;
  const pending = new Map<string, Collected>();
  const result = new Map<
    string,
    Omit<Collected, "readShares"> & {
      gitLabProjectShares: Awaited<ReturnType<typeof projectShares>>;
    }
  >();
  if (inventory.projects.length === 0) return result;
  const account = await configuredAccount(client, options);
  for (const project of inventory.projects) {
    options.signal?.throwIfAborted();
    pending.set(
      project.sourceId,
      await projectIdentities(client, project.sourceId, account, options),
    );
  }
  // Preserve the shared request budget for all existing identity reads first.
  for (const [id, { readShares, ...records }] of pending) {
    options.signal?.throwIfAborted();
    result.set(id, { ...records, gitLabProjectShares: await readShares() });
  }
  return result;
}
