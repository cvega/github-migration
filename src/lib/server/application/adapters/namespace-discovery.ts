import { getSourceClients, isSourceAppConfigured } from "$lib/server/core/auth";
import { config } from "$lib/server/core/config";
import type { Hosting } from "$lib/server/core/config/hosting";
import { validateProfileCredentialScope } from "$lib/server/core/credential-scope";
import { organizationPage, siteOrganizationPage } from "$lib/server/core/github-organizations";
import { cloudWorkspacePage } from "$lib/server/source/bitbucket/cloud-inventory";
import { getBitbucketServerSourceClient } from "$lib/server/source/bitbucket/config";
import { getGitLabSourceClient, getGitLabSourceConfig } from "$lib/server/source/gitlab/config";
import { getSourceProviderAdapter, type SourceProvider } from "$lib/source-provider";

const limit = 50;

interface NamespacePage {
  host: string;
  entries: { key: string; name: string }[];
  next: number | null;
}

async function bitbucketProjectPage(
  cursor: number,
  signal: AbortSignal,
  hosting?: Hosting,
): Promise<NamespacePage> {
  if ((hosting ?? config.sources.bitbucket.edition()) === "cloud")
    return cloudWorkspacePage(cursor, limit, signal);
  const client = getBitbucketServerSourceClient(hosting);
  const data = await client.get<{
    values: { key: string; name: string }[];
    isLastPage: boolean;
    nextPageStart?: number;
  }>("/projects", { start: cursor, limit }, { signal });
  const next = data.isLastPage ? null : data.nextPageStart;
  if (next !== null && (!Number.isSafeInteger(next) || next === undefined || next <= cursor))
    throw new Error("Invalid project cursor");
  return {
    host: new URL(client.apiUrl).host,
    entries: data.values.map(({ key, name }) => ({ key, name })),
    next,
  };
}

/** GitLab omits `x-next-page` on large listings, so a full page implies another may follow. */
function gitlabNextCursor(header: string | null, received: number, page: number): number | null {
  if (header === null) return received === limit ? page : null;
  return header === "" ? null : Number(header) - 1;
}

async function gitlabGroupPage(
  cursor: number,
  signal: AbortSignal,
  hosting?: Hosting,
): Promise<NamespacePage> {
  const client = getGitLabSourceClient(hosting);
  const page = cursor + 1;
  const { data, headers } = await client.get<{ full_path: string; name: string }[]>(
    "/groups",
    { page, per_page: limit },
    { signal },
  );
  const next = gitlabNextCursor(headers.get("x-next-page"), data.length, page);
  if (next !== null && (!Number.isSafeInteger(next) || next <= cursor))
    throw new Error("Invalid group cursor");
  return {
    host: new URL(client.apiUrl).host,
    entries: data.map((g) => ({ key: g.full_path, name: g.name })),
    next,
  };
}

async function githubOrganizationPage(
  cursor: number,
  signal: AbortSignal,
  hosting?: Hosting,
): Promise<NamespacePage> {
  const { rest, sourceApiUrl } = getSourceClients(undefined, hosting);
  return {
    host: new URL(sourceApiUrl).host,
    ...(await organizationPage(rest, isSourceAppConfigured(hosting), cursor, signal)),
  };
}

type PageReader = (
  provider: SourceProvider,
  cursor: number,
  signal: AbortSignal,
  hosting?: Hosting,
) => Promise<NamespacePage>;

interface EnterpriseWalk {
  hosting?: Hosting;
  provider: SourceProvider;
  enterprise: string;
  signal: AbortSignal;
  read: PageReader;
  add(key: string): void;
  skipped: Set<string>;
}

/** Page through every namespace the source credentials can see. */
async function walkVisibleNamespaces({ provider, signal, read, add, hosting }: EnterpriseWalk) {
  let cursor = 0;
  for (let page = 0; ; page++) {
    if (page >= 10000) throw new Error("Enterprise discovery page limit exceeded");
    const result = await read(provider, cursor, signal, hosting);
    for (const item of result.entries) add(item.key);
    if (result.next === null) break;
    if (!Number.isSafeInteger(result.next) || result.next <= cursor)
      throw new Error("Invalid namespace cursor");
    cursor = result.next;
  }
}

const GHES_SYSTEM_ORGS = new Set(["actions", "github"]);

async function walkGitHubSite(input: EnterpriseWalk) {
  const { rest, sourceApiUrl } = getSourceClients(undefined, input.hosting);
  const walk: EnterpriseWalk = {
    ...input,
    add(key) {
      const login = key.toLowerCase();
      if (GHES_SYSTEM_ORGS.has(login)) input.skipped.add(login);
      else input.add(key);
    },
  };
  if (isSourceAppConfigured(walk.hosting)) return walkVisibleNamespaces(walk);
  const user = await rest.users.getAuthenticated({ request: { signal: walk.signal } });
  if (!user.data.site_admin) return walkVisibleNamespaces(walk);
  await walkVisibleNamespaces({
    ...walk,
    async read(_, cursor, signal) {
      const { organizations, next } = await siteOrganizationPage(rest, cursor, signal);
      return {
        host: new URL(sourceApiUrl).host,
        entries: organizations.map((login) => ({ key: login, name: login })),
        next,
      };
    },
  });
}

type EnterprisePage = {
  enterprise: {
    organizations: {
      nodes: { login: string }[];
      pageInfo: { hasNextPage: boolean; endCursor: string | null };
    };
  } | null;
};

class EnterpriseNotFound extends Error {}

// User memberships and App installation repositories are not an enterprise inventory.
async function walkGitHubEnterprise({ enterprise, signal, add, hosting }: EnterpriseWalk) {
  const { gql } = getSourceClients(undefined, hosting);
  const seen = new Set<string>();
  let after: string | null = null;
  do {
    const data: EnterprisePage = await gql<EnterprisePage>(
      `query($slug:String!, $after:String){ enterprise(slug:$slug){ organizations(first:100,after:$after){ nodes{login} pageInfo{hasNextPage endCursor} } } }`,
      { slug: enterprise, after, request: { signal } },
    ).catch((error: unknown) => {
      if (
        error instanceof Error &&
        "data" in error &&
        error.data &&
        typeof error.data === "object" &&
        "enterprise" in error.data &&
        error.data.enterprise === null
      )
        throw new EnterpriseNotFound(enterprise);
      throw error;
    });
    if (!data.enterprise) throw new EnterpriseNotFound(enterprise);
    const { nodes, pageInfo } = data.enterprise.organizations;
    for (const org of nodes) add(org.login);
    if (!pageInfo.hasNextPage) break;
    after = pageInfo.endCursor;
    if (!after || seen.has(after) || seen.size >= 10000)
      throw new Error("Invalid enterprise pagination");
    seen.add(after);
  } while (after);
}

/** A cloud-hosted GitLab has no instance to enumerate, so its profiles name an enterprise group. */
function gitlabSourceIsCloud(hosting?: Hosting): boolean {
  return getSourceProviderAdapter("gitlab").isCloudSourceUrl(getGitLabSourceConfig(hosting).apiUrl);
}

/** A named group stands for the whole enterprise; otherwise every visible group. */
async function walkGitLabEnterprise(walk: EnterpriseWalk) {
  if (!walk.enterprise) {
    if (gitlabSourceIsCloud(walk.hosting))
      throw new Error("GitLab.com requires an enterprise group");
    return walkVisibleNamespaces(walk);
  }
  const group = await getGitLabSourceClient(walk.hosting).get<{ full_path: string }>(
    `/groups/${encodeURIComponent(walk.enterprise)}`,
    {},
    { signal: walk.signal },
  );
  walk.add(group.data.full_path);
}

const GITHUB_ENTERPRISE_SLUG = /^[a-z0-9][a-z0-9-]{0,99}$/i;

interface NamespaceDiscovery {
  /** Setting that limits which namespaces the server credentials may profile. */
  scopeVariable(hosting?: Hosting): string;
  readPage(cursor: number, signal: AbortSignal, hosting?: Hosting): Promise<NamespacePage>;
  walkEnterprise(walk: EnterpriseWalk): Promise<void>;
  /** A parent namespace's profile already covers its descendants. */
  profilesIncludeDescendants: boolean;
  /** Why an enterprise selector cannot be used, or null when it can. */
  enterpriseError(enterprise: unknown, hosting?: Hosting): string | null;
}

const NAMESPACE_DISCOVERY: Record<SourceProvider, NamespaceDiscovery> = {
  github: {
    scopeVariable: (hosting) =>
      hosting === "cloud" ? "GITHUB_CLOUD_SOURCE_ORGS" : "GITHUB_SOURCE_ORGS",
    readPage: githubOrganizationPage,
    walkEnterprise: (walk) => (walk.enterprise ? walkGitHubEnterprise(walk) : walkGitHubSite(walk)),
    profilesIncludeDescendants: false,
    enterpriseError: (enterprise, hosting) => {
      if (
        (enterprise === "" || enterprise === undefined) &&
        !getSourceProviderAdapter("github").isCloudSourceUrl(
          config.sources.github.apiUrlOrDefault(hosting),
        )
      )
        return null;
      return typeof enterprise === "string" && GITHUB_ENTERPRISE_SLUG.test(enterprise)
        ? null
        : "Enter the GitHub enterprise slug.";
    },
  },
  gitlab: {
    scopeVariable: (hosting) =>
      hosting === "cloud" ? "GITLAB_CLOUD_SOURCE_GROUPS" : "GITLAB_SOURCE_GROUPS",
    readPage: gitlabGroupPage,
    walkEnterprise: walkGitLabEnterprise,
    profilesIncludeDescendants: true,
    enterpriseError: (enterprise, hosting) => {
      const absent = enterprise === undefined || enterprise === "";
      if (absent)
        return gitlabSourceIsCloud(hosting) ? "Enter the GitLab.com enterprise group." : null;
      return typeof enterprise === "string" &&
        getSourceProviderAdapter("gitlab").isValidNamespace(enterprise)
        ? null
        : "Enter a valid GitLab group path.";
    },
  },
  "bitbucket-server": {
    scopeVariable(hosting) {
      return (hosting ?? config.sources.bitbucket.edition()) === "cloud"
        ? "BITBUCKET_CLOUD_SOURCE_WORKSPACE"
        : "BITBUCKET_SOURCE_PROJECTS";
    },
    readPage: bitbucketProjectPage,
    walkEnterprise: walkVisibleNamespaces,
    profilesIncludeDescendants: false,
    enterpriseError: () => null,
  },
};

function readPage(
  provider: SourceProvider,
  cursor: number,
  signal: AbortSignal,
  hosting?: Hosting,
) {
  return NAMESPACE_DISCOVERY[provider].readPage(cursor, signal, hosting);
}

/** Why an enterprise-wide profile request cannot start, or null when discovery may run. */
export function enterpriseSelectionError(
  provider: SourceProvider,
  enterprise: unknown,
  hosting?: Hosting,
) {
  return NAMESPACE_DISCOVERY[provider].enterpriseError(enterprise, hosting);
}

export async function discoverNamespacePage(
  provider: SourceProvider,
  cursor: number,
  signal: AbortSignal,
  hosting?: Hosting,
) {
  const page = await readPage(provider, cursor, signal, hosting);
  const entries = page.entries.filter(
    (item) => !validateProfileCredentialScope(provider, item.key, hosting),
  );
  return { ...page, entries, observedAt: new Date().toISOString() };
}

export interface EnterpriseDiscovery {
  keys: string[];
  /** Distinct namespaces the source returned before the credential scope was applied. */
  found: number;
  outOfScope: number;
  scopeVariable: string;
  systemNotice?: string;
}

/** Drop namespaces whose ancestor is also queued, since its profile covers them. */
function withoutCoveredDescendants(keys: Set<string>): string[] {
  return [...keys].filter((path) => {
    let parent = path;
    while (parent.includes("/")) {
      parent = parent.slice(0, parent.lastIndexOf("/"));
      if (keys.has(parent)) return false;
    }
    return true;
  });
}

export async function enterpriseNamespaces(
  provider: SourceProvider,
  signal: AbortSignal,
  enterprise: string,
  read: PageReader = readPage,
  hosting?: Hosting,
): Promise<EnterpriseDiscovery> {
  const discovery = NAMESPACE_DISCOVERY[provider];
  const keys = new Set<string>();
  const found = new Set<string>();
  function add(key: string) {
    found.add(key);
    // Out-of-scope entries are only counted; admission rules apply to what may be queued.
    if (validateProfileCredentialScope(provider, key, hosting)) return;
    if (!getSourceProviderAdapter(provider).isValidNamespace(key))
      throw new Error("Invalid namespace in discovery");
    keys.add(key);
  }
  const skipped = new Set<string>();
  await discovery.walkEnterprise({ provider, enterprise, signal, read, add, hosting, skipped });
  return {
    keys: discovery.profilesIncludeDescendants ? withoutCoveredDescendants(keys) : [...keys],
    ...(skipped.size && {
      systemNotice: `Skipped GitHub Enterprise Server system organizations: ${[...skipped].sort().join(", ")}`,
    }),
    found: found.size,
    outOfScope: found.size - keys.size,
    scopeVariable: discovery.scopeVariable(hosting),
  };
}

export function describeEmptyDiscovery(provider: SourceProvider, result: EnterpriseDiscovery) {
  const noun = getSourceProviderAdapter(provider).presentation.discoveredNamespaces;
  if (result.systemNotice && !result.found) return `${result.systemNotice}. No profiles queued.`;
  const message =
    result.found > 0 && result.outOfScope === result.found
      ? `Discovery found ${result.found} ${noun}, but all are outside the configured scope (${result.scopeVariable}). No profiles queued.`
      : `Discovery found no ${noun} visible to the source credentials. No profiles queued.`;
  return [result.systemNotice, message].filter(Boolean).join(" ");
}

export function describeScopeNotice(provider: SourceProvider, result: EnterpriseDiscovery) {
  if (result.outOfScope === 0) return result.systemNotice;
  const noun = getSourceProviderAdapter(provider).presentation.discoveredNamespaces;
  return [
    result.systemNotice,
    `${result.outOfScope} of ${result.found} ${noun} found are outside the configured scope (${result.scopeVariable}).`,
  ]
    .filter(Boolean)
    .join(" ");
}

export type DiscoveryFailureReason =
  | "host_not_resolvable"
  | "tls_negotiation"
  | "tls_untrusted"
  | "connection_refused"
  | "timeout"
  | "http"
  | "unknown";

const tlsCode = /CERT|SELF_SIGNED|UNABLE_TO_VERIFY|UNABLE_TO_GET_ISSUER|HOSTNAME_MISMATCH/;

function networkReason(error: unknown): DiscoveryFailureReason | undefined {
  let current = error;
  for (let depth = 0; depth < 8 && typeof current === "object" && current !== null; depth++) {
    const fields = current as { code?: unknown; name?: unknown; cause?: unknown };
    const code = String(fields.code ?? "");
    const name = String(fields.name ?? "");
    if (code === "ENOTFOUND" || code === "EAI_AGAIN" || code === "DNSException")
      return "host_not_resolvable";
    if (tlsCode.test(code)) return "tls_untrusted";
    if (/^ERR_(TLS|SSL)_/.test(code)) return "tls_negotiation";
    if (code === "ECONNREFUSED" || code === "ConnectionRefused") return "connection_refused";
    if (name === "TimeoutError" || code === "ETIMEDOUT" || code === "UND_ERR_CONNECT_TIMEOUT")
      return "timeout";
    current = fields.cause;
  }
  return undefined;
}

/**
 * Classify a discovery failure into a safe reason. Only fixed text and the HTTP
 * status are returned; provider messages, URLs and response bodies are dropped.
 */
export function describeDiscoveryFailure(provider: SourceProvider, error: unknown) {
  if (error instanceof EnterpriseNotFound && GITHUB_ENTERPRISE_SLUG.test(error.message)) {
    const detail = `Enterprise ${error.message} wasn't found or this token can't read it.`;
    return {
      reason: "enterprise_not_found" as const,
      log: "enterprise_not_found",
      detail,
      message: `${detail} No profiles queued.`,
    };
  }
  // Octokit reports transport failures as HTTP 500, so inspect causes first.
  const network = networkReason(error);
  const raw =
    typeof error === "object" && error !== null && "status" in error ? error.status : undefined;
  const status =
    typeof raw === "number" && Number.isInteger(raw) && raw >= 100 && raw <= 599 ? raw : undefined;
  const reason: DiscoveryFailureReason = network ?? (status ? "http" : "unknown");
  const source = getSourceProviderAdapter(provider).displayName;
  const detail = {
    host_not_resolvable: `The ${source} host name could not be resolved from the dashboard. Check the source API URL and DNS.`,
    tls_negotiation: `The dashboard could not negotiate a TLS connection with the ${source} host. Check the TLS protocol settings.`,
    tls_untrusted: `The ${source} TLS certificate is not trusted by the dashboard. Check the certificate chain or trusted CA bundle.`,
    connection_refused: `The ${source} host refused the connection. Check the source API URL and port.`,
    timeout: `The ${source} source did not respond in time.`,
    http:
      status === 401
        ? "Source credentials were rejected."
        : status === 403
          ? "The source denied access to list namespaces."
          : `The ${source} source returned HTTP ${status}.`,
    unknown:
      "Enterprise discovery did not finish. Check the source, credentials and enterprise scope.",
  }[reason];
  return {
    reason,
    log: reason === "http" ? `http ${status}` : reason,
    detail,
    message: `${detail} No profiles queued.`,
  };
}
