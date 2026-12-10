import { z } from "zod";
import { CollectionEvidence } from "$lib/server/core/http/collection-evidence";
import { type ApiQuery, assertSafeApiPath } from "$lib/server/core/http/path";
import { mappingKey } from "$lib/source/mapping-key";
import { collectPersonStates } from "$lib/source/person-state";
import type { NumericObservation, SourceNamespaceInventory } from "$lib/source/types";
import {
  BitbucketServerApiError,
  type BitbucketServerClient,
  encodeBitbucketSegment,
} from "./client";
import type { Identity } from "./identity-pages";

const name = z.string().min(1);
const user = z.object({
  name,
  slug: name,
  displayName: name,
  active: z.unknown().optional(),
  emailAddress: z.string().nullish(),
});
type AddPerson = (account: z.infer<typeof user>) => void;
const participant = z.object({ user });
const member = participant.extend({ permission: name });
const pull = z.object({
  id: z.number().int().positive(),
  state: name,
  author: participant.nullish(),
  reviewers: z.array(z.object({ status: name, user: z.unknown() })),
});
const groupPermission = z.object({ group: z.object({ name }), permission: z.unknown().optional() });
const restriction = z.object({ groups: z.array(name) });
const activity = z.looseObject({
  action: name,
  user: z.unknown().optional(),
  comment: z.unknown().optional(),
});
const comment = z.object({ author: user.nullish(), comments: z.array(z.unknown()) });
const commitId = z.string().regex(/^[0-9a-f]+$/i);
const branch = z.object({ latestCommit: commitId });
const commit = z.object({
  id: commitId,
  properties: z.record(z.string(), z.unknown()).nullish(),
  parents: z.array(z.object({ id: commitId })),
});
const diff = z.object({ truncated: z.boolean().optional(), diffs: z.array(z.unknown()) });
const diffPath = z.object({ toString: name });
const filePath = z.object({ source: diffPath.nullish(), destination: diffPath.nullish() });
const truncated = z.object({ truncated: z.boolean().optional() });
const fileDiff = truncated.extend({
  binary: z.boolean().optional(),
  lineComments: z.array(z.unknown()).nullish(),
  fileComments: z.array(z.unknown()).nullish(),
  hunks: z.array(truncated.extend({ segments: z.array(truncated).optional() })).optional(),
});
const activityActors = new Set(["APPROVED", "UNAPPROVED", "DECLINED", "MERGED", "REOPENED"]);
const accessPermissions = new Set(["PROJECT_READ", "PROJECT_WRITE", "PROJECT_ADMIN"]);

function unavailable(error: unknown): Extract<NumericObservation, { kind: "unavailable" }> {
  if (error instanceof z.ZodError) return { kind: "unavailable", reason: "malformed" };
  if (!(error instanceof BitbucketServerApiError)) throw error;
  if (error.status === 401 || error.status === 403)
    return { kind: "unavailable", reason: "forbidden" };
  if (error.status === 404) return { kind: "unavailable", reason: "not-found-or-hidden" };
  return { kind: "unavailable", reason: error.status === 200 ? "malformed" : "transient-failure" };
}

function apiReader(client: BitbucketServerClient, signal?: AbortSignal) {
  const pages = (path: string, query: ApiQuery = {}) =>
    client.paginatePages(path, query, { signal });
  return {
    list: (
      evidence: CollectionEvidence,
      path: string,
      visit: (row: unknown) => void | Promise<void>,
      query?: ApiQuery,
    ) => evidence.visitPages(pages(path, query), signal, visit),
    async find<T>(path: string, query: ApiQuery, schema: z.ZodType<T>, match: (row: T) => boolean) {
      for await (const rows of pages(path, query)) {
        const record = rows.map((row) => schema.parse(row)).find(match);
        if (record) return record;
      }
    },
    restrictions: (path: string) => client.paginateBranchRestrictions(path, { signal }),
    getDiff: async (path: string, since: string | undefined, evidence: CollectionEvidence) => {
      const response = diff.parse(
        await client.get(path, { since, withComments: true }, { signal }),
      );
      if (response.truncated)
        evidence.recordUnavailable({ kind: "unavailable", reason: "not-reported" });
      return response.diffs;
    },
    async hasCommits(path: string) {
      try {
        for await (const rows of pages(`${path}/commits`, { limit: 1 })) {
          if (rows.length) return true;
        }
      } catch (error) {
        if (!(error instanceof BitbucketServerApiError) || error.status !== 404) throw error;
      }
      return false;
    },
    signal,
  };
}
type Reader = ReturnType<typeof apiReader>;

function collectCommentAuthors(entry: unknown, add: AddPerson, evidence: CollectionEvidence) {
  const pending = [entry];
  while (pending.length) {
    const parsed = comment.safeParse(pending.pop());
    if (!parsed.success) {
      evidence.recordUnavailable(unavailable(parsed.error));
      continue;
    }
    if (parsed.data.author) add(parsed.data.author);
    for (const reply of parsed.data.comments) pending.push(reply);
  }
}

function commitFilePath(base: string, entry: unknown): string | undefined {
  const { source, destination } = filePath.parse(entry);
  const path = (destination ?? source)?.toString;
  if (!path) return;
  try {
    const encoded = `${base}/${path.split("/").map(encodeURIComponent).join("/")}`;
    assertSafeApiPath(encoded, "Bitbucket Server API");
    return encoded;
  } catch (error) {
    if (!(error instanceof TypeError || error instanceof URIError)) throw error;
  }
}

async function collectCommitDiff(
  read: Reader,
  path: string,
  since: string | undefined,
  evidence: CollectionEvidence,
  add: AddPerson,
) {
  for (const entry of await read.getDiff(path, since, evidence)) {
    await evidence.inspect(read.signal, async () => {
      const file = commitFilePath(path, entry);
      if (!file) {
        evidence.recordUnavailable({ kind: "unavailable", reason: "malformed" });
        return;
      }
      const files = await read.getDiff(file, since, evidence);
      if (!files.length) evidence.recordUnavailable({ kind: "unavailable", reason: "malformed" });
      for (const entry of files) {
        await evidence.inspect(read.signal, async () => {
          const row = fileDiff.parse(entry);
          if (
            row.truncated ||
            row.hunks?.some((h) => h.truncated || h.segments?.some((s) => s.truncated))
          ) {
            evidence.recordUnavailable({ kind: "unavailable", reason: "not-reported" });
          }
          for (const comment of row.lineComments ?? [])
            collectCommentAuthors(comment, add, evidence);
          if (!row.binary) {
            for (const comment of row.fileComments ?? [])
              collectCommentAuthors(comment, add, evidence);
          }
        });
      }
    });
  }
}

function collectCommitComments(
  read: Reader,
  path: string,
  evidence: CollectionEvidence,
  add: AddPerson,
) {
  const tips = new Set<string>();
  const commits = new Set<string>();
  // bbs-exporter scans each branch tip and reads file and line threads from first-parent diffs.
  return read.list(evidence, `${path}/branches`, async (entry) => {
    const { latestCommit } = branch.parse(entry);
    if (tips.has(latestCommit)) return;
    tips.add(latestCommit);
    await read.list(
      evidence,
      `${path}/commits`,
      async (entry) => {
        const row = commit.parse(entry);
        if (!row.properties || !("commentCount" in row.properties) || commits.has(row.id)) return;
        commits.add(row.id);
        await collectCommitDiff(
          read,
          `${path}/commits/${row.id}/diff`,
          row.parents[0]?.id,
          evidence,
          add,
        );
      },
      { until: latestCommit },
    );
  });
}

function collectPullRequests(
  read: Reader,
  path: string,
  evidence: CollectionEvidence,
  add: AddPerson,
) {
  return read.list(
    evidence,
    `${path}/pull-requests`,
    async (entry) => {
      const pr = pull.parse(entry);
      const prPath = `${path}/pull-requests/${pr.id}`;
      // PullRequestExporter skips PRs without commits and only requests open, unapproved reviewers.
      if (!(await read.hasCommits(prPath))) return;
      if (pr.author) add(pr.author.user);
      for (const reviewer of pr.reviewers) {
        if (pr.state === "OPEN" && reviewer.status === "UNAPPROVED") add(user.parse(reviewer.user));
      }
      await read.list(evidence, `${prPath}/activities`, (entry) => {
        const row = activity.parse(entry);
        if (row.action === "COMMENTED") collectCommentAuthors(row.comment, add, evidence);
        const diffReview =
          row.action === "COMMENTED" && row.commentAnchor !== undefined && row.diff !== undefined;
        if (activityActors.has(row.action) || diffReview) {
          if (row.user != null) add(user.parse(row.user));
        }
      });
    },
    { state: "ALL", order: "NEWEST" },
  );
}

const levels = ["pull", "push", "admin"] as const;
type GrantLevel = (typeof levels)[number];

function grantLevel(permission: unknown, scope: "PROJECT" | "REPO") {
  return levels[
    ["READ", "WRITE", "ADMIN"].findIndex((level) => permission === `${scope}_${level}`)
  ];
}

async function namedAccessGroups(
  read: Reader,
  project: string,
  repo: string,
  evidence: CollectionEvidence,
  apiUrl: string,
) {
  const accessGroups = new Map<string, string>();
  const grants = new Map<string, { sourceIdentity: string; permission: GrantLevel }>();
  const grantEvidence = new CollectionEvidence(unavailable);
  for (const [path, scope] of [
    [project, "PROJECT"],
    [repo, "REPO"],
  ] as const) {
    await read.list(evidence, `${path}/permissions/groups`, async (entry) => {
      const { group, permission } = groupPermission.parse(entry);
      const key = group.name.toLowerCase();
      let canonical = accessGroups.get(key);
      if (!canonical) {
        // The exporter skips deleted groups and uses the spelling returned by /admin/groups.
        const match = await read.find(
          "/admin/groups",
          { filter: group.name },
          z.object({ name }),
          (row) => row.name.toLowerCase() === key,
        );
        if (!match) return;
        canonical = match.name;
        accessGroups.set(key, canonical);
      }
      const level = grantLevel(permission, scope);
      if (!level) {
        grantEvidence.recordUnavailable({ kind: "unavailable", reason: "malformed" });
        return;
      }
      const previous = grants.get(key);
      if (!previous || levels.indexOf(level) > levels.indexOf(previous.permission))
        grants.set(key, { sourceIdentity: mappingKey(apiUrl, canonical), permission: level });
    });
  }
  const coverage = evidence.observation(grants);
  const observation = coverage.kind === "exact" ? grantEvidence.observation(grants) : coverage;
  const teamGrants =
    observation.kind === "unavailable"
      ? observation
      : observation.kind === "exact"
        ? ({ kind: "exact", records: observation.records } as const)
        : ({ kind: "at-least" } as const);
  return { accessGroups, teamGrants };
}

function generatedTeams(
  permissions: ReadonlyMap<string, string>,
  evidence: CollectionEvidence,
  accessGroups: Map<string, string>,
) {
  // A failed lookup could hide a collision with a generated name.
  if (evidence.observation(accessGroups).kind !== "exact") return [];
  return [...permissions.keys()].map((permission) => {
    const base = `${permission.toLowerCase()}_access`;
    let result = base;
    for (let suffix = 2; accessGroups.has(result); suffix++) result = `${base} (${suffix})`;
    return result;
  });
}

async function projectAccess(read: Reader, path: string, add: AddPerson) {
  const evidence = new CollectionEvidence(unavailable);
  const permissions = new Map<string, string>();
  await read.list(evidence, `${path}/permissions/users`, (row) => {
    const account = member.parse(row);
    add(account.user);
    if (accessPermissions.has(account.permission))
      permissions.set(account.permission, account.permission);
  });
  return { permissions, membership: evidence.observation(permissions) };
}

function personCollector(
  people: Map<string, Identity>,
  apiUrl: string,
  allowEmail: boolean,
): AddPerson {
  const state = collectPersonStates();
  return (person) => {
    const sourceIdentity = mappingKey(apiUrl, person.slug);
    const previous = people.get(sourceIdentity);
    people.set(sourceIdentity, {
      ...previous,
      sourceState: state(
        sourceIdentity,
        person.active === false ? "left" : person.active === true ? "active" : "unknown",
      ),
      sourceIdentity,
      displayName: person.displayName,
      login: person.slug,
      ...(allowEmail && person.emailAddress ? { email: person.emailAddress } : {}),
    });
  };
}

async function repositoryIdentities(
  client: BitbucketServerClient,
  read: Reader,
  project: string,
  repo: string,
  account: { owner?: z.infer<typeof user>; allowEmail: boolean },
  peopleEvidence: CollectionEvidence,
) {
  const people = new Map<string, Identity>();
  const teams = new Map<string, Identity>();
  const teamEvidence = new CollectionEvidence(unavailable);
  const add = personCollector(people, client.apiUrl, account.allowEmail);
  const team = (displayName: string) => {
    const sourceIdentity = mappingKey(client.apiUrl, displayName);
    teams.set(sourceIdentity, { sourceIdentity, displayName });
  };

  if (account.owner) add(account.owner);
  const { permissions, membership } = await projectAccess(read, project, add);
  if (membership.kind === "unavailable") peopleEvidence.recordUnavailable(membership);
  await read.list(peopleEvidence, `${repo}/permissions/users`, (row) =>
    add(participant.parse(row).user),
  );
  const { accessGroups, teamGrants } = await namedAccessGroups(
    read,
    project,
    repo,
    teamEvidence,
    client.apiUrl,
  );
  const generated = generatedTeams(permissions, teamEvidence, accessGroups);
  if (membership.kind !== "exact") teamEvidence.markIncomplete();
  const groups = new Set(accessGroups.values());
  // The exporter serializes restriction groups and their members as archive records.
  await teamEvidence.visitPages(read.restrictions(repo), read.signal, (entry) => {
    const row = restriction.parse(entry);
    for (const name of row.groups) groups.add(name);
  });
  for (const group of groups) {
    team(group);
    await read.list(peopleEvidence, "/admin/groups/more-members", (row) => add(user.parse(row)), {
      context: group,
    });
  }
  for (const name of generated) team(name);
  const groupCoverage = teamEvidence.observation(new Map());
  if (groupCoverage.kind === "unavailable") peopleEvidence.recordUnavailable(groupCoverage);
  await collectPullRequests(read, repo, peopleEvidence, add);
  await collectCommitComments(read, repo, peopleEvidence, add);
  return {
    teamGrants,
    people: peopleEvidence.observation(people),
    teams: teamEvidence.observation(teams),
  };
}

export async function collectBitbucketIdentities(
  client: BitbucketServerClient,
  inventory: SourceNamespaceInventory,
  { signal }: { signal?: AbortSignal },
) {
  const result = new Map<string, Awaited<ReturnType<typeof repositoryIdentities>>>();
  if (!inventory.projects.length) return result;
  const project = inventory.namespace;
  const projectPath = `/projects/${encodeBitbucketSegment(project, "project key")}`;
  const read = apiReader(client, signal);
  const accountEvidence = new CollectionEvidence(unavailable);
  const owner = await accountEvidence.inspect(signal, async () =>
    read.find(
      "/admin/users",
      { filter: client.username },
      user,
      (row) => row.name === client.username,
    ),
  );
  if (!owner) accountEvidence.recordUnavailable({ kind: "unavailable", reason: "not-reported" });
  const observed = accountEvidence.observation(new Map());
  // Licensed users can read /admin/users. Preserve the separate admin check for email evidence.
  const allowEmail = await client.get("/admin/permissions/users", { limit: 1 }, { signal }).then(
    () => true,
    () => false,
  );
  for (const repo of inventory.projects) {
    const [key, slug, extra] = repo.path.split("/");
    if (key !== project || !slug || extra !== undefined)
      throw new Error("Repository outside Bitbucket project");
    const path = `${projectPath}/repos/${encodeBitbucketSegment(slug, "repository slug")}`;
    const evidence = new CollectionEvidence(unavailable);
    if (observed.kind === "unavailable") evidence.recordUnavailable(observed);
    result.set(
      repo.sourceId,
      await repositoryIdentities(client, read, projectPath, path, { owner, allowEmail }, evidence),
    );
  }
  return result;
}
