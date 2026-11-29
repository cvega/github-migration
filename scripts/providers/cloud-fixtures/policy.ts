/**
 * Allowlists for the cloud fixture recorder. Only the endpoints, query
 * parameters, response headers and response fields named here reach a fixture;
 * everything else is dropped before any durable write. Identifiers and names
 * are replaced with deterministic aliases. See README.md for the assumptions
 * these rules make about each provider's documented API.
 */

export type CloudFixtureProvider = "gitlab-com" | "bitbucket-cloud";

export type FieldRule =
  | { kind: "boolean" }
  | { kind: "count" }
  | { kind: "enum"; values: readonly string[] }
  /** Numeric or string identifier, replaced with a sequential number. */
  | { kind: "id"; namespace: string }
  /** Name or path, replaced with `<namespace>-<n>` unless listed in `public`. */
  | { kind: "alias"; namespace: string; public?: readonly string[] }
  /** Brace-wrapped UUID, replaced with a synthetic UUID. */
  | { kind: "uuid"; namespace: string }
  | { kind: "object"; fields: Readonly<Record<string, FieldRule>> }
  | { kind: "array"; items: FieldRule }
  /** Absolute pagination link, rewritten through the endpoint's path and query rules. */
  | { kind: "link" };

export type QueryRule =
  | { kind: "count"; max: number }
  | { kind: "boolean" }
  | { kind: "enum"; values: readonly string[] };

/**
 * A literal segment, or a parameter aliased by name (or by `ids` when numeric).
 * `pattern` must reject `.`/`..` segments and any value URL normalization could
 * turn into another endpoint.
 */
export type PathSegment =
  | string
  | { param: string; namespace: string; pattern: RegExp; ids?: string };

/** GitLab numeric ID or full path; no empty, dot-leading or percent-encoded segments. */
const GITLAB_PATH = /^(?:\d+|[A-Za-z0-9_][A-Za-z0-9_.+-]*(?:\/[A-Za-z0-9_][A-Za-z0-9_.+-]*)*)$/;
/** Bitbucket Cloud workspace or repository slug. */
const BITBUCKET_SLUG = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;

export interface EndpointSpec {
  key: string;
  path: readonly PathSegment[];
  query: Readonly<Record<string, QueryRule>>;
  /** Response headers kept after sanitization, lower case. */
  headers: readonly string[];
  response: FieldRule;
}

export interface ProviderPolicy {
  provider: CloudFixtureProvider;
  origin: string;
  endpoints: readonly EndpointSpec[];
}

const BRANCH: FieldRule = {
  kind: "alias",
  namespace: "branch",
  public: ["main", "master", "develop", "trunk"],
};

const GITLAB_PAGE_HEADERS = [
  "content-type",
  "link",
  "x-next-page",
  "x-page",
  "x-per-page",
  "x-prev-page",
  "x-total",
  "x-total-pages",
] as const;

const GITLAB_PAGE_QUERY = {
  page: { kind: "count", max: 10_000 },
  per_page: { kind: "count", max: 100 },
} as const satisfies Record<string, QueryRule>;

const GITLAB_PROJECT: FieldRule = {
  kind: "object",
  fields: {
    id: { kind: "id", namespace: "project" },
    path: { kind: "alias", namespace: "project-name" },
    path_with_namespace: { kind: "alias", namespace: "project-path" },
    visibility: { kind: "enum", values: ["private", "internal", "public"] },
    archived: { kind: "boolean" },
    empty_repo: { kind: "boolean" },
    default_branch: BRANCH,
    forks_count: { kind: "count" },
    star_count: { kind: "count" },
    lfs_enabled: { kind: "boolean" },
    statistics: {
      kind: "object",
      fields: {
        commit_count: { kind: "count" },
        storage_size: { kind: "count" },
        repository_size: { kind: "count" },
        wiki_size: { kind: "count" },
        lfs_objects_size: { kind: "count" },
        job_artifacts_size: { kind: "count" },
        packages_size: { kind: "count" },
        snippets_size: { kind: "count" },
        uploads_size: { kind: "count" },
        container_registry_size: { kind: "count" },
      },
    },
  },
};

const GITLAB_GROUP_PARAM = {
  param: "group",
  namespace: "group-path",
  pattern: GITLAB_PATH,
  ids: "group",
};
const GITLAB_PROJECT_PARAM = {
  param: "project",
  namespace: "project-path",
  pattern: GITLAB_PATH,
  ids: "project",
};

const ACCESS_LEVELS: FieldRule = {
  kind: "array",
  items: { kind: "object", fields: { access_level: { kind: "count" } } },
};

export const GITLAB_COM_POLICY: ProviderPolicy = {
  provider: "gitlab-com",
  origin: "https://gitlab.com",
  endpoints: [
    {
      key: "group-projects",
      path: ["api", "v4", "groups", GITLAB_GROUP_PARAM, "projects"],
      query: {
        ...GITLAB_PAGE_QUERY,
        include_subgroups: { kind: "boolean" },
        archived: { kind: "boolean" },
        statistics: { kind: "boolean" },
        order_by: { kind: "enum", values: ["id", "path"] },
        sort: { kind: "enum", values: ["asc", "desc"] },
      },
      headers: GITLAB_PAGE_HEADERS,
      response: { kind: "array", items: GITLAB_PROJECT },
    },
    {
      key: "project",
      path: ["api", "v4", "projects", GITLAB_PROJECT_PARAM],
      query: { statistics: { kind: "boolean" } },
      headers: ["content-type"],
      response: GITLAB_PROJECT,
    },
    {
      key: "project-branches",
      path: ["api", "v4", "projects", GITLAB_PROJECT_PARAM, "repository", "branches"],
      query: GITLAB_PAGE_QUERY,
      headers: GITLAB_PAGE_HEADERS,
      response: {
        kind: "array",
        items: {
          kind: "object",
          fields: {
            name: BRANCH,
            default: { kind: "boolean" },
            protected: { kind: "boolean" },
            merged: { kind: "boolean" },
          },
        },
      },
    },
    {
      key: "project-protected-branches",
      path: ["api", "v4", "projects", GITLAB_PROJECT_PARAM, "protected_branches"],
      query: GITLAB_PAGE_QUERY,
      headers: GITLAB_PAGE_HEADERS,
      response: {
        kind: "array",
        items: {
          kind: "object",
          fields: {
            id: { kind: "id", namespace: "protected-branch" },
            name: BRANCH,
            allow_force_push: { kind: "boolean" },
            code_owner_approval_required: { kind: "boolean" },
            push_access_levels: ACCESS_LEVELS,
            merge_access_levels: ACCESS_LEVELS,
          },
        },
      },
    },
  ],
};

const BITBUCKET_PAGE_QUERY = {
  page: { kind: "count", max: 10_000 },
  pagelen: { kind: "count", max: 100 },
} as const satisfies Record<string, QueryRule>;

const BITBUCKET_WORKSPACE_PARAM = {
  param: "workspace",
  namespace: "workspace",
  pattern: BITBUCKET_SLUG,
};
const BITBUCKET_REPOSITORY_PARAM = {
  param: "repository",
  namespace: "repository",
  pattern: BITBUCKET_SLUG,
};
const BITBUCKET_BRANCH: FieldRule = {
  kind: "object",
  fields: { type: { kind: "enum", values: ["branch", "named_branch"] }, name: BRANCH },
};

const BITBUCKET_REPOSITORY: FieldRule = {
  kind: "object",
  fields: {
    type: { kind: "enum", values: ["repository"] },
    uuid: { kind: "uuid", namespace: "repository" },
    slug: { kind: "alias", namespace: "repository" },
    full_name: { kind: "alias", namespace: "repository-full-name" },
    scm: { kind: "enum", values: ["git"] },
    is_private: { kind: "boolean" },
    size: { kind: "count" },
    has_issues: { kind: "boolean" },
    has_wiki: { kind: "boolean" },
    fork_policy: { kind: "enum", values: ["allow_forks", "no_public_forks", "no_forks"] },
    mainbranch: BITBUCKET_BRANCH,
  },
};

function bitbucketPage(items: FieldRule): FieldRule {
  return {
    kind: "object",
    fields: {
      page: { kind: "count" },
      pagelen: { kind: "count" },
      size: { kind: "count" },
      next: { kind: "link" },
      previous: { kind: "link" },
      values: { kind: "array", items },
    },
  };
}

export const BITBUCKET_CLOUD_POLICY: ProviderPolicy = {
  provider: "bitbucket-cloud",
  origin: "https://api.bitbucket.org",
  endpoints: [
    {
      key: "workspace-repositories",
      path: ["2.0", "repositories", BITBUCKET_WORKSPACE_PARAM],
      query: BITBUCKET_PAGE_QUERY,
      headers: ["content-type"],
      response: bitbucketPage(BITBUCKET_REPOSITORY),
    },
    {
      key: "repository",
      path: ["2.0", "repositories", BITBUCKET_WORKSPACE_PARAM, BITBUCKET_REPOSITORY_PARAM],
      query: {},
      headers: ["content-type"],
      response: BITBUCKET_REPOSITORY,
    },
    {
      key: "repository-branches",
      path: [
        "2.0",
        "repositories",
        BITBUCKET_WORKSPACE_PARAM,
        BITBUCKET_REPOSITORY_PARAM,
        "refs",
        "branches",
      ],
      query: BITBUCKET_PAGE_QUERY,
      headers: ["content-type"],
      response: bitbucketPage(BITBUCKET_BRANCH),
    },
  ],
};

export const CLOUD_FIXTURE_POLICIES: Readonly<Record<CloudFixtureProvider, ProviderPolicy>> = {
  "gitlab-com": GITLAB_COM_POLICY,
  "bitbucket-cloud": BITBUCKET_CLOUD_POLICY,
};
