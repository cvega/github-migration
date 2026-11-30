/**
 * Test fixture: the four source editions that reach GHES, each with its real
 * identity collector reading a canned, in-process copy of that edition's API.
 * A person is described once and served in each API's own shape, so one test
 * can ask the same question of every edition. Nothing reaches a provider.
 */
import { BitbucketServerClient } from "$lib/server/source/bitbucket/client";
import { bitbucketCloudIdentityCollector } from "$lib/server/source/bitbucket/cloud-identity-evidence";
import { bitbucketIdentityCollector } from "$lib/server/source/bitbucket/identity-evidence";
import { GitLabClient } from "$lib/server/source/gitlab/client";
import { gitLabIdentityCollector } from "$lib/server/source/gitlab/identity-evidence";
import { BITBUCKET_CLOUD_API_URL } from "$lib/source/editions";
import type { SourceIdentityCollector } from "$lib/source/identity-evidence";

/** One source account. A field left undefined is one the API does not return for it. */
export interface SourcePerson {
  login: string;
  email?: string;
  active?: boolean;
  bot?: boolean;
}

export interface EditionFixture {
  name: string;
  provider: "gitlab" | "bitbucket-server";
  sourceApiUrl: string;
  repository: string;
  /** Settings that make this edition the configured, launch-ready source for a GHES target. */
  env: Record<string, string>;
  /** The login GHES would import this person under, which for Cloud is the account UUID. */
  login(person: SourcePerson): string;
  userKey(person: SourcePerson): string;
  /** Null for an edition whose archive carries no groups. */
  groupKey(name: string): string | null;
  collector(
    people: SourcePerson[],
    groups?: string[],
  ): { collector: SourceIdentityCollector; requests: string[] };
}

/**
 * Emails with nothing to read: empty, spaces, line breaks, and characters that
 * print nothing. An API or an export that returns one has reported no email.
 */
export const BLANK_EMAILS = ["", " ", "\t", " \r\n ", "\u00a0", "\u3000", "\u200b", "\ufeff"];

type Routes = (url: URL) => unknown;

const json = (data: unknown) => Response.json(data);

/** A fetch that answers from `routes` and records each path, failing on anything unexpected. */
function served(routes: Routes) {
  const requests: string[] = [];
  const fetch = async (input: string | URL | Request): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    requests.push(url.pathname);
    const body = routes(url);
    if (body === undefined) throw new Error(`unexpected fixture request ${url.pathname}`);
    return json(body);
  };
  return { fetch, requests };
}

const GHES_ENV = {
  GHES_TARGET_API_URL: "https://ghes.example",
  GHES_TARGET_ORG: "target",
  GHES_TARGET_ADMIN_USERNAME: "site-admin",
  GHES_TARGET_ADMIN_PAT: "inert-admin",
  GHES_TARGET_SSH_PRIVATE_KEY: "-----BEGIN INERT PLACEHOLDER-----",
  GHES_TARGET_SSH_HOST_KEY_SHA256: "SHA256:inert",
  EXPORTER_ARCHIVE_VOLUME: "inert-archives",
  ARCHIVE_DIR: "/archives",
};

function gitlab(name: string, web: string): EditionFixture {
  const state = (person: SourcePerson) =>
    person.active === undefined ? {} : { state: person.active ? "active" : "blocked" };
  return {
    name,
    provider: "gitlab",
    sourceApiUrl: `${web}/api/v4`,
    repository: "group/project",
    env: {
      ...GHES_ENV,
      GITLAB_SOURCE_API_URL: web,
      GITLAB_SOURCE_PAT: "inert-gitlab",
      GITLAB_SOURCE_NAMESPACE: "group",
      GITLAB_SOURCE_USERNAME: "migration-user",
      GL_EXPORTER_IMAGE: "inert/gl-exporter",
    },
    login: (person) => person.login,
    userKey: (person) => `${web}/${person.login}`,
    groupKey: (group) => `${web}/groups/${group}`,
    collector(people, groups = []) {
      const { fetch, requests } = served((url) => {
        const path = url.pathname.replace("/api/v4", "");
        if (path === "/projects/group%2Fproject/members/all")
          return people.map((person, index) => ({
            id: index + 1,
            username: person.login,
            web_url: `${web}/${person.login}`,
            ...state(person),
          }));
        if (path === "/projects/group%2Fproject")
          return {
            namespace: { kind: "user", full_path: "owner", web_url: `${web}/owner` },
            shared_with_groups: groups.map((group) => ({ group_full_path: group })),
          };
        const person = people[Number(/^\/users\/(\d+)$/.exec(path)?.[1]) - 1];
        if (!person) return undefined;
        return {
          ...(person.bot === undefined ? {} : { bot: person.bot }),
          ...(person.email === undefined ? {} : { public_email: person.email }),
        };
      });
      const client = new GitLabClient({
        baseUrl: web,
        token: "inert-gitlab",
        fetch,
        maxRetries: 0,
      });
      return { collector: gitLabIdentityCollector(client), requests };
    },
  };
}

const bitbucketDataCenter: EditionFixture = {
  name: "Bitbucket Data Center",
  provider: "bitbucket-server",
  sourceApiUrl: "https://bitbucket.example/rest/api/1.0",
  repository: "PROF01/project",
  env: {
    ...GHES_ENV,
    BITBUCKET_SERVER_URL: "https://bitbucket.example",
    BITBUCKET_SERVER_USERNAME: "migration-user",
    BITBUCKET_SERVER_PASSWORD: "inert-bitbucket",
    BITBUCKET_SERVER_PROJECT_KEYS: "PROF01",
    BBS_EXPORTER_IMAGE: "inert/bbs-exporter",
  },
  login: (person) => person.login,
  userKey: (person) => `https://bitbucket.example/users/${person.login}`,
  groupKey: (group) => `https://bitbucket.example/admin/groups/view?name=${group}#PROF01`,
  collector(people, groups = []) {
    const page = (values: unknown[]) => ({ values, isLastPage: true, size: values.length });
    const user = (person: SourcePerson) => ({
      name: person.login,
      slug: person.login,
      ...(person.email === undefined ? {} : { emailAddress: person.email }),
      ...(person.active === undefined ? {} : { active: person.active }),
      ...(person.bot === undefined ? {} : { type: person.bot ? "SERVICE" : "NORMAL" }),
    });
    const { fetch, requests } = served((url) => {
      const path = url.pathname.replace("/rest/api/1.0/projects/PROF01", "");
      if (path === "/repos/project/permissions/users")
        return page(people.map((person) => ({ user: user(person), permission: "REPO_WRITE" })));
      if (path === "/permissions/groups")
        return page(groups.map((name) => ({ group: { name }, permission: "PROJECT_READ" })));
      if (["/permissions/users", "/repos/project/permissions/groups"].includes(path))
        return page([]);
      return path === "/repos/project/pull-requests" ? page([]) : undefined;
    });
    const client = new BitbucketServerClient({
      baseUrl: "https://bitbucket.example",
      username: "migration-user",
      password: "inert-bitbucket",
      fetch,
      sleep: async () => {},
    });
    return { collector: bitbucketIdentityCollector(client), requests };
  },
};

/** A stable account UUID per login, as Bitbucket Cloud names a person. */
function cloudUuid(login: string): string {
  const hex = Buffer.from(login).toString("hex").padEnd(12, "0").slice(0, 12);
  return `00000000-0000-4000-8000-${hex}`;
}

const bitbucketCloud: EditionFixture = {
  name: "Bitbucket Cloud",
  provider: "bitbucket-server",
  sourceApiUrl: BITBUCKET_CLOUD_API_URL,
  repository: "workspace/project",
  env: {
    ...GHES_ENV,
    BITBUCKET_SOURCE_EDITION: "cloud",
    BITBUCKET_CLOUD_WORKSPACE: "workspace",
    BITBUCKET_CLOUD_EMAIL: "fixture@example.invalid",
    BITBUCKET_CLOUD_API_TOKEN: "inert-cloud",
    BITBUCKET_CLOUD_TOKEN_EXPIRES_AT: "2099-01-01",
  },
  login: (person) => cloudUuid(person.login),
  userKey: (person) => `https://bitbucket.org/${cloudUuid(person.login)}`,
  groupKey: () => null,
  collector(people) {
    const { fetch, requests } = served((url) => {
      if (url.pathname === "/2.0/repositories/workspace/project/pullrequests")
        return {
          values: people.map((person) => ({
            author: {
              uuid: `{${cloudUuid(person.login)}}`,
              display_name: person.login,
              ...(person.bot === undefined ? {} : { type: person.bot ? "app_user" : "user" }),
            },
          })),
        };
      const person = people.find(
        (candidate) =>
          url.pathname === `/2.0/users/${encodeURIComponent(`{${cloudUuid(candidate.login)}}`)}`,
      );
      if (!person) return undefined;
      // Cloud returns no email for another account, whatever the fixture person has.
      return person.active === undefined
        ? {}
        : { account_status: person.active ? "active" : "inactive" };
    });
    return { collector: bitbucketCloudIdentityCollector(fetch), requests };
  },
};

export const EDITION_FIXTURES: EditionFixture[] = [
  gitlab("GitLab self-managed", "https://gitlab.example"),
  gitlab("GitLab.com", "https://gitlab.com"),
  bitbucketDataCenter,
  bitbucketCloud,
];

/** Every setting an edition fixture may set, for tests to save and restore. */
export const EDITION_ENV_KEYS = [
  ...new Set(EDITION_FIXTURES.flatMap((edition) => Object.keys(edition.env))),
];
