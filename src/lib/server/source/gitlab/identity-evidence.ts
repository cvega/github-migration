/**
 * The users and groups one GitLab project brings to a GHES import, for the
 * name preflight. Nothing here is stored by the profile: profile membership
 * stays count-only. Users are the project's effective members; the bot flag
 * and an email come from each user's own record, read only for a user whose
 * login already exists on GHES.
 */
import { z } from "zod";
import {
  reportedEmail,
  type SourceAccountState,
  type SourceGroup,
  type SourceIdentities,
  type SourceIdentityCollector,
  type SourceUser,
} from "$lib/source/identity-evidence";
import { encodeGitLabPath, GitLabApiError, type GitLabClient } from "./client";

/** Pages read from one member list; a longer list leaves the result incomplete. */
export const GITLAB_IDENTITY_PAGE_LIMIT = 20;
const PAGE_SIZE = 100;

const member = z.object({
  id: z.number().int().positive(),
  username: z.string().min(1),
  state: z.string().optional(),
  web_url: z.url(),
  email: z.string().nullish(),
});
const userRecord = z.object({
  bot: z.boolean().optional(),
  email: z.string().nullish(),
  public_email: z.string().nullish(),
});
const project = z.object({
  namespace: z.object({ kind: z.string(), full_path: z.string().min(1), web_url: z.url() }),
  shared_with_groups: z.array(z.object({ group_full_path: z.string().min(1) })).optional(),
});

/** GitLab's own word for an account that cannot sign in; any other state is not reported. */
const INACTIVE_WORDS: Record<string, string> = {
  blocked: "blocked",
  ldap_blocked: "blocked",
  blocked_pending_approval: "blocked",
  banned: "banned",
  deactivated: "deactivated",
};

function accountState(state: string | undefined): SourceAccountState | null {
  if (state === "active") return { active: true };
  const word = state === undefined ? undefined : INACTIVE_WORDS[state];
  return word ? { active: false, word } : null;
}

function sourceUser(raw: unknown): SourceUser {
  const parsed = member.safeParse(raw);
  if (!parsed.success)
    throw new GitLabApiError(200, "GitLab member identity evidence is malformed");
  const { id, username, state, web_url, email } = parsed.data;
  return {
    key: web_url,
    login: username,
    sourceId: String(id),
    email: reportedEmail(email),
    state: accountState(state),
    // The member list does not say whether an account is a bot; the user record does.
    bot: null,
  };
}

async function listMembers(
  client: GitLabClient,
  projectPath: string,
  signal?: AbortSignal,
): Promise<{ users: SourceUser[]; complete: boolean }> {
  const users = new Map<string, SourceUser>();
  let pages = 0;
  const path = `/projects/${encodeGitLabPath(projectPath)}/members/all`;
  for await (const page of client.paginatePages<unknown>(
    path,
    { per_page: PAGE_SIZE },
    { signal },
  )) {
    if (pages >= GITLAB_IDENTITY_PAGE_LIMIT) return { users: [...users.values()], complete: false };
    pages += 1;
    for (const raw of page) {
      const user = sourceUser(raw);
      users.set(user.key, user);
    }
  }
  return { users: [...users.values()], complete: true };
}

function groupName(fullPath: string): string {
  return fullPath.split("/").at(-1) ?? fullPath;
}

/** The project's own group and the groups it is shared with; a user namespace is no group. */
async function listGroups(
  client: GitLabClient,
  projectPath: string,
  signal?: AbortSignal,
): Promise<SourceGroup[]> {
  const { data } = await client.get<unknown>(
    `/projects/${encodeGitLabPath(projectPath)}`,
    {},
    { signal },
  );
  const parsed = project.safeParse(data);
  if (!parsed.success) throw new GitLabApiError(200, "GitLab project group evidence is malformed");
  const { namespace, shared_with_groups: shared = [] } = parsed.data;
  const webRoot = client.apiUrl.replace(/\/api\/v4$/, "");
  const groups = new Map<string, SourceGroup>();
  if (namespace.kind === "group")
    groups.set(namespace.web_url, {
      key: namespace.web_url,
      name: groupName(namespace.full_path),
    });
  for (const { group_full_path: fullPath } of shared) {
    const key = `${webRoot}/groups/${fullPath}`;
    groups.set(key, { key, name: groupName(fullPath) });
  }
  return [...groups.values()];
}

async function completeUser(
  client: GitLabClient,
  user: SourceUser,
  signal?: AbortSignal,
): Promise<SourceUser> {
  const { data } = await client.get<unknown>(
    `/users/${encodeURIComponent(user.sourceId)}`,
    {},
    { signal },
  );
  const parsed = userRecord.safeParse(data);
  if (!parsed.success) throw new GitLabApiError(200, "GitLab user evidence is malformed");
  const { bot, email, public_email: publicEmail } = parsed.data;
  // A blank value is no email, so it never stands in for one another field reports.
  const reported = reportedEmail(user.email) ?? reportedEmail(email) ?? reportedEmail(publicEmail);
  return { ...user, bot: bot ?? null, email: reported };
}

export function gitLabIdentityCollector(client: GitLabClient): SourceIdentityCollector {
  return {
    async list(repository, signal): Promise<SourceIdentities> {
      const members = await listMembers(client, repository, signal);
      const groups = await listGroups(client, repository, signal);
      return { ...members, groups };
    },
    complete: (user, signal) => completeUser(client, user, signal),
  };
}
