/**
 * Invented provider responses for offline recorder tests. Every name, ID,
 * email, URL and token here is synthetic; the responses deliberately include
 * fields and values the recorder must drop or alias. The committed
 * `*.synthetic.json` fixtures are this input passed through the recorder.
 */
import type { CloudFixtureProvider } from "./policy";
import type { RecordingRequest, Transport } from "./recorder";

export const SYNTHETIC_GITLAB_TOKEN = "glpat-SYNTHETICxTOKENx0000000001";
export const SYNTHETIC_BITBUCKET_EMAIL = "recorder@example.invalid";
export const SYNTHETIC_BITBUCKET_TOKEN = "ATATTSYNTHETICxTOKENx0000000002";

/** Raw values that must never reach a sanitized fixture. */
export const SYNTHETIC_PRIVATE_VALUES = [
  SYNTHETIC_GITLAB_TOKEN,
  SYNTHETIC_BITBUCKET_EMAIL,
  SYNTHETIC_BITBUCKET_TOKEN,
  "acme-synthetic",
  "payments-api",
  "ledger-core",
  "release/2026-q4",
  "owner@example.invalid",
  "Internal payments service",
  "4100001",
  "4100002",
  "{6f1e8a52-0000-4000-9000-aaaaaaaaaaaa}",
  "opaque-cursor-value",
  "runner-token-synthetic",
];

interface SyntheticResponse {
  status: number;
  headers?: Record<string, string>;
  body?: unknown;
}

function json(body: unknown, headers: Record<string, string> = {}, status = 200) {
  return {
    status,
    body,
    headers: { "Content-Type": "application/json; charset=utf-8", ...headers },
  };
}

const GITLAB = "https://gitlab.com/api/v4";
const GROUP = "acme-synthetic%2Fplatform";
const PROJECT = "acme-synthetic%2Fplatform%2Fpayments-api";

function gitlabProject(id: number, name: string, branch: string) {
  return {
    id,
    name,
    path: name,
    path_with_namespace: `acme-synthetic/platform/${name}`,
    description: "Internal payments service",
    visibility: "private",
    archived: false,
    empty_repo: false,
    default_branch: branch,
    web_url: `https://gitlab.com/acme-synthetic/platform/${name}`,
    http_url_to_repo: `https://gitlab.com/acme-synthetic/platform/${name}.git`,
    import_url: `https://oauth2:${SYNTHETIC_GITLAB_TOKEN}@example.invalid/${name}.git`,
    runners_token: "runner-token-synthetic",
    created_at: "2026-01-02T03:04:05.000Z",
    owner: { id: 77, username: "owner", email: "owner@example.invalid" },
    namespace: { id: 99, full_path: "acme-synthetic/platform" },
    forks_count: 0,
    star_count: 3,
    lfs_enabled: true,
    statistics: { commit_count: 1234, repository_size: 98_765, storage_size: 120_000 },
  };
}

const GITLAB_RESPONSES: Record<string, SyntheticResponse> = {
  [`${GITLAB}/groups/${GROUP}/projects?include_subgroups=true&per_page=1`]: json(
    [gitlabProject(4_100_001, "payments-api", "main")],
    {
      Link: `<${GITLAB}/groups/${GROUP}/projects?include_subgroups=true&page=2&per_page=1>; rel="next", <${GITLAB}/groups/${GROUP}/projects?include_subgroups=true&page=1&per_page=1>; rel="first"`,
      "X-Next-Page": "2",
      "X-Page": "1",
      "X-Per-Page": "1",
      "X-Prev-Page": "",
      "X-Request-Id": "synthetic-request-id",
      "Set-Cookie": "_gitlab_session=synthetic",
    },
  ),
  [`${GITLAB}/groups/${GROUP}/projects?include_subgroups=true&page=2&per_page=1`]: json(
    [gitlabProject(4_100_002, "ledger-core", "release/2026-q4")],
    { "X-Next-Page": "", "X-Page": "2", "X-Per-Page": "1", "X-Prev-Page": "1" },
  ),
  [`${GITLAB}/projects/${PROJECT}`]: json(gitlabProject(4_100_001, "payments-api", "main")),
  [`${GITLAB}/projects/${PROJECT}/repository/branches?per_page=100`]: json(
    [
      {
        name: "main",
        default: true,
        protected: true,
        merged: false,
        commit: { id: "0123abcd", author_email: "owner@example.invalid", message: "secret" },
      },
      { name: "release/2026-q4", default: false, protected: false, merged: false },
    ],
    { "X-Page": "1", "X-Per-Page": "100", "X-Total": "2", "X-Total-Pages": "1" },
  ),
  [`${GITLAB}/projects/${PROJECT}/protected_branches?per_page=100`]: json(
    { message: `403 Forbidden for owner@example.invalid ${SYNTHETIC_GITLAB_TOKEN}` },
    {},
    403,
  ),
};

const BITBUCKET = "https://api.bitbucket.org/2.0";

function bitbucketRepository(slug: string, uuid: string, branch: string) {
  return {
    type: "repository",
    uuid,
    slug,
    name: slug,
    full_name: `acme-synthetic/${slug}`,
    description: "Internal payments service",
    scm: "git",
    is_private: true,
    size: 98_765,
    has_issues: false,
    has_wiki: false,
    fork_policy: "no_public_forks",
    mainbranch: { type: "branch", name: branch },
    owner: { display_name: "Owner", uuid: "{11111111-0000-4000-9000-bbbbbbbbbbbb}" },
    links: { html: { href: `https://bitbucket.org/acme-synthetic/${slug}` } },
    created_on: "2026-01-02T03:04:05.000000+00:00",
  };
}

const BITBUCKET_RESPONSES: Record<string, SyntheticResponse> = {
  [`${BITBUCKET}/repositories/acme-synthetic?pagelen=1`]: json({
    pagelen: 1,
    size: 2,
    page: 1,
    next: `${BITBUCKET}/repositories/acme-synthetic?pagelen=1&page=2`,
    values: [bitbucketRepository("payments-api", "{6f1e8a52-0000-4000-9000-aaaaaaaaaaaa}", "main")],
  }),
  [`${BITBUCKET}/repositories/acme-synthetic?pagelen=1&page=2`]: json({
    pagelen: 1,
    size: 2,
    page: 2,
    previous: `${BITBUCKET}/repositories/acme-synthetic?pagelen=1&page=1`,
    values: [
      bitbucketRepository(
        "ledger-core",
        "{6f1e8a52-0000-4000-9000-cccccccccccc}",
        "release/2026-q4",
      ),
    ],
  }),
  [`${BITBUCKET}/repositories/acme-synthetic/payments-api`]: json(
    bitbucketRepository("payments-api", "{6f1e8a52-0000-4000-9000-aaaaaaaaaaaa}", "main"),
  ),
  [`${BITBUCKET}/repositories/acme-synthetic/payments-api/refs/branches?pagelen=1`]: json({
    pagelen: 1,
    next: `${BITBUCKET}/repositories/acme-synthetic/payments-api/refs/branches?pagelen=1&after=opaque-cursor-value`,
    values: [
      {
        type: "branch",
        name: "main",
        target: { hash: "0123abcd", author: { raw: "Owner <owner@example.invalid>" } },
      },
    ],
  }),
};

/** Fake transport answering only the synthetic responses above; it never touches the network. */
export function syntheticTransport(
  provider: CloudFixtureProvider,
  seen: Request[] = [],
): Transport {
  const responses = provider === "gitlab-com" ? GITLAB_RESPONSES : BITBUCKET_RESPONSES;
  return async (request) => {
    seen.push(request);
    const response = responses[request.url];
    if (!response) return new Response(null, { status: 404 });
    return new Response(response.body === undefined ? null : JSON.stringify(response.body), {
      status: response.status,
      headers: response.headers,
    });
  };
}

export const SYNTHETIC_REQUESTS: Record<CloudFixtureProvider, RecordingRequest[]> = {
  "gitlab-com": [
    {
      endpoint: "group-projects",
      params: { group: "acme-synthetic/platform" },
      query: { include_subgroups: "true", per_page: "1" },
    },
    { endpoint: "project", params: { project: "acme-synthetic/platform/payments-api" } },
    {
      endpoint: "project-branches",
      params: { project: "acme-synthetic/platform/payments-api" },
      query: { per_page: "100" },
    },
    {
      endpoint: "project-protected-branches",
      params: { project: "acme-synthetic/platform/payments-api" },
      query: { per_page: "100" },
    },
  ],
  "bitbucket-cloud": [
    {
      endpoint: "workspace-repositories",
      params: { workspace: "acme-synthetic" },
      query: { pagelen: "1" },
    },
    { endpoint: "repository", params: { workspace: "acme-synthetic", repository: "payments-api" } },
    {
      endpoint: "repository-branches",
      params: { workspace: "acme-synthetic", repository: "payments-api" },
      query: { pagelen: "1" },
    },
  ],
};

export const SYNTHETIC_AUTHORIZATION: Record<CloudFixtureProvider, string> = {
  "gitlab-com": `Bearer ${SYNTHETIC_GITLAB_TOKEN}`,
  "bitbucket-cloud": `Basic ${Buffer.from(
    `${SYNTHETIC_BITBUCKET_EMAIL}:${SYNTHETIC_BITBUCKET_TOKEN}`,
  ).toString("base64")}`,
};
