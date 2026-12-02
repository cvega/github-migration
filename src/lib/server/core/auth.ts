/**
 * Authentication provider — supports both PAT and GitHub App auth for
 * source AND target independently.
 *
 * Source GitHub App env vars (GHES or GHEC source):
 *   GITHUB_SOURCE_APP_ID              — GitHub App ID on the source instance
 *   GITHUB_SOURCE_APP_PRIVATE_KEY     — PEM private key (literal or base64-encoded)
 *   GITHUB_SOURCE_APP_INSTALLATION_ID — Installation ID for the source org
 *
 * Target GitHub App env vars (GHEC target):
 *   GHEC_TARGET_APP_ID              — GitHub App ID on GHEC
 *   GHEC_TARGET_APP_PRIVATE_KEY     — PEM private key (literal or base64-encoded)
 *   GHEC_TARGET_APP_INSTALLATION_ID — Installation ID for the target org
 *
 * When a GitHub App is configured for a side, the PEM is used to
 * auto-generate and auto-refresh installation tokens. Users don't
 * need to provide PATs for that side.
 *
 * PAT fields remain available as overrides — if a PAT is provided in the
 * request it takes precedence over the GitHub App token.
 */

import type { AppAuth, AuthInput } from "$lib/migrate/types";
import type { Hosting } from "$lib/server/core/config/hosting";
import { matchSourceEdition } from "$lib/source/editions";
import { config, decodeBase64Pem } from "./config";
import { missingSourceConnection } from "./config-issue";
import {
  createProfileClient,
  createSingleClient,
  type GitHubClient,
  type GitHubGraphQL,
  getRateLimit,
  normalizeGitHubApiUrl,
  type RateLimitInfo,
} from "./github";
import { sourceFetch } from "./source-ca";

type DisplayAuthMode = "pat" | "github-app";

interface SideAuthConfig {
  mode: DisplayAuthMode;
  appId?: string;
  installationId?: string;
  /** Whether an env-level PAT is configured for this side. */
  hasEnvPat?: boolean;
  /** Static rate limit ceiling for this auth mode. */
  rateLimit: number;
  /** Live rate limit info – populated if credentials are available. */
  rateLimitLive?: RateLimitInfo;
}

export interface AuthConfig {
  source: SideAuthConfig;
  target: SideAuthConfig;
}

interface AppCredentials {
  appId: string;
  privateKey: string;
  installationId: string;
}

// ── Config detection ────────────────────────────────────────────────────────

function appCredentials(side: "source" | "target", hosting?: Hosting): AppCredentials | null {
  const { appId, privateKey, installationId } = config.auth[side].app(hosting);
  if (!appId || !privateKey || !installationId) return null;
  return { appId, privateKey: decodeBase64Pem(privateKey), installationId };
}

const getSourceAppConfig = (hosting?: Hosting) => appCredentials("source", hosting);
const getTargetAppConfig = () => appCredentials("target");

function sideConfig(app: AppCredentials | null, envPat?: string): SideAuthConfig {
  if (app) {
    return {
      mode: "github-app",
      appId: app.appId,
      installationId: app.installationId,
      hasEnvPat: !!envPat,
      rateLimit: 15_000,
    };
  }
  return { mode: "pat", hasEnvPat: !!envPat, rateLimit: 5_000 };
}

/** Returns auth configuration for both sides (no secrets exposed). */
export function getAuthConfig(): AuthConfig {
  return {
    source: sideConfig(getSourceAppConfig(), config.auth.source.pat()),
    target: sideConfig(getTargetAppConfig(), config.auth.target.pat()),
  };
}

/** Whether a GitHub App is configured for the source. */
export function isSourceAppConfigured(hosting?: Hosting): boolean {
  return getSourceAppConfig(hosting) !== null;
}

/** Whether a GitHub App is configured for the target. */
export function isTargetAppConfigured(): boolean {
  return getTargetAppConfig() !== null;
}

/** Whether any env-level auth (App or PAT) is available for the source. */
export function isSourceAuthAvailable(hosting?: Hosting): boolean {
  return getSourceAppConfig(hosting) !== null || !!config.auth.source.pat(hosting);
}

/** Whether any env-level auth (App or PAT) is available for the target. */
export function isTargetAuthAvailable(): boolean {
  return getTargetAppConfig() !== null || !!config.auth.target.pat();
}

/**
 * Whether the UI may let a user override the server's env-configured
 * credentials with their own PAT or GitHub App. Defaults to allowed; set
 * `GITHUB_ALLOW_CREDENTIAL_OVERRIDE=false` (or `0`/`no`/`off`) to lock migrations
 * to the server's configured credentials. Only affects sides that actually
 * have env credentials — a side with none always requires user-supplied auth.
 */
export function isCredentialOverrideAllowed(): boolean {
  return config.auth.credentialOverrideAllowed();
}

/** Pre-configured defaults that pre-fill (and optionally lock) the new-migration form. */
export interface FormDefaults {
  /** Default source API URL (GITHUB_SOURCE_URL), or "" when unset. */
  sourceApiUrl: string;
  /** Pre-configured source orgs (GITHUB_SOURCE_ORGS, comma/space separated). */
  sourceOrgs: string[];
  /** Pre-configured target orgs (GHEC_TARGET_ORGS, comma/space separated). */
  targetOrgs: string[];
}

export interface GitHubSourceConfig {
  apiUrl: string;
  authAvailable: boolean;
}

/** Read the env-provided form defaults (source URL + pre-configured orgs). */
export function getFormDefaults(): FormDefaults {
  let sourceApiUrl = "";
  try {
    sourceApiUrl = normalizeGitHubApiUrl(config.sources.github.apiUrl() ?? "");
  } catch {
    // Invalid or absent configuration is not offered as a form default.
  }
  return {
    sourceApiUrl,
    sourceOrgs: config.sources.github.organizations(),
    targetOrgs: config.targets.ghec.organizations(),
  };
}

export function getGitHubSourceConfig(hosting?: Hosting): GitHubSourceConfig {
  try {
    return {
      apiUrl: normalizeGitHubApiUrl(config.sources.github.apiUrlOrDefault(hosting)),
      authAvailable: isSourceAuthAvailable(hosting),
    };
  } catch {
    return { apiUrl: "", authAvailable: false };
  }
}

// ── Auth input resolution (for auto-refreshing Octokit clients) ─────────

/**
 * Resolve auth input for one side. Priority: request PAT → request App →
 * env App → env PAT → error. Returns credentials (not a resolved token) so
 * that `createClients` can set up auto-refreshing auth. Shared by the source
 * and target resolvers, which differ only in env source and error label.
 */
function resolveAuth(
  requestToken: string | undefined,
  requestApp: AppAuth | undefined,
  getEnvApp: () => AppCredentials | null,
  envPat: string | undefined,
  side: "source" | "target",
): AuthInput {
  if (requestToken) return { token: requestToken };
  if (requestApp) {
    return {
      appId: requestApp.appId,
      privateKey: decodeBase64Pem(requestApp.privateKey),
      installationId: Number(requestApp.installationId),
    };
  }
  const envApp = getEnvApp();
  if (envApp) {
    return {
      appId: envApp.appId,
      privateKey: envApp.privateKey,
      installationId: Number(envApp.installationId),
    };
  }
  if (envPat) return { token: envPat };
  throw new Error(`No ${side} token provided and no ${side} GitHub App configured`);
}

/**
 * Resolve source auth input.
 * Priority: request PAT → request App → env App → env PAT → error.
 */
export function resolveSourceAuth(
  requestToken?: string,
  requestApp?: AppAuth,
  sourceApiUrl?: string,
): AuthInput {
  const hosting = sourceApiUrl ? matchSourceEdition("github", sourceApiUrl)?.hosting : undefined;
  if (sourceApiUrl && !requestToken && !requestApp) {
    const connection = getGitHubSourceConfig(hosting);
    if (!hosting || connection.apiUrl !== sourceApiUrl || !connection.authAvailable)
      throw missingSourceConnection("github", hosting ?? "self-hosted", "migration");
  }
  return resolveAuth(
    requestToken,
    requestApp,
    () => getSourceAppConfig(hosting),
    config.auth.source.pat(hosting),
    "source",
  );
}

/**
 * Build both a GraphQL and a REST client for the source instance from
 * env-configured credentials, plus the resolved source API URL. The Profiler
 * uses the GraphQL client to crawl repositories and the REST client for
 * endpoints GraphQL doesn't expose (e.g. rulesets). Throws when no source auth
 * is configured (callers map that to a 400).
 */
export function getSourceClients(
  signal?: AbortSignal,
  hosting?: Hosting,
): {
  gql: GitHubGraphQL;
  rest: GitHubClient;
  sourceApiUrl: string;
  getApiCalls: () => number;
} {
  const sourceAuth = resolveAuth(
    undefined,
    undefined,
    () => getSourceAppConfig(hosting),
    config.auth.source.pat(hosting),
    "source",
  );
  const sourceApiUrl = normalizeGitHubApiUrl(config.sources.github.apiUrlOrDefault(hosting));
  const transport = sourceFetch(sourceApiUrl);
  let apiCalls = 0;
  // Each retry and pagination page reaches fetch, even when request hooks run only once.
  const fetch = async (url: RequestInfo | URL, init?: RequestInit) => {
    init?.signal?.throwIfAborted();
    apiCalls += 1;
    return transport(url, init);
  };
  const client = signal
    ? createProfileClient(sourceAuth, sourceApiUrl, signal, { fetch })
    : rateLimitDependencies.createSingleClient(sourceAuth, sourceApiUrl, { fetch });
  return {
    gql: client.graphql,
    rest: client,
    sourceApiUrl,
    getApiCalls: () => apiCalls,
  };
}

/**
 * Resolve target auth input.
 * Priority: request PAT → request App → env App → env PAT → error.
 */
export function resolveTargetAuth(requestToken?: string, requestApp?: AppAuth): AuthInput {
  return resolveAuth(
    requestToken,
    requestApp,
    getTargetAppConfig,
    config.auth.target.pat(),
    "target",
  );
}

/**
 * Fetch live rate limits for both sides using env-configured credentials.
 * Returns partial results: a side is null when it has no env credentials or its
 * request fails. Successful and failed side results are cached together for 30
 * seconds; this is a display cache, not a last-known-good availability signal.
 * Uses the GET /rate_limit endpoint which does NOT count against quota.
 */

let _rateLimitCache: {
  data: { source: RateLimitInfo | null; target: RateLimitInfo | null };
  expiresAt: number;
} | null = null;
const RATE_LIMIT_CACHE_TTL_MS = 30_000;

const defaultRateLimitDependencies = {
  createSingleClient,
  getRateLimit,
  now: () => Date.now(),
};
let rateLimitDependencies = { ...defaultRateLimitDependencies };

/** Override rate-limit I/O and isolate cache state in tests. */
export function __setRateLimitDependenciesForTests(
  overrides: Partial<typeof defaultRateLimitDependencies>,
): () => void {
  const previousDependencies = rateLimitDependencies;
  const previousCache = _rateLimitCache;
  rateLimitDependencies = { ...defaultRateLimitDependencies, ...overrides };
  _rateLimitCache = null;
  return () => {
    rateLimitDependencies = previousDependencies;
    _rateLimitCache = previousCache;
  };
}

/** Return the last rate-limit result without performing network I/O. */
export function getCachedLiveRateLimits(): {
  source: RateLimitInfo | null;
  target: RateLimitInfo | null;
} {
  return _rateLimitCache?.data ?? { source: null, target: null };
}

type LiveRateLimits = { source: RateLimitInfo | null; target: RateLimitInfo | null };

/** Env credentials for one side, or null when that side has none configured. */
function envAuthOrNull(resolve: () => AuthInput): AuthInput | null {
  try {
    return resolve();
  } catch {
    return null;
  }
}

/** Request one side's rate limit; a failed request leaves that side unrecorded. */
function requestRateLimit(
  auth: AuthInput,
  baseUrl: string,
  record: (rate: RateLimitInfo) => void,
  request?: { fetch: ReturnType<typeof sourceFetch> },
): Promise<void> {
  return rateLimitDependencies
    .getRateLimit(rateLimitDependencies.createSingleClient(auth, baseUrl, request))
    .then(record)
    .catch(() => {});
}

/**
 * Request both sides concurrently. A client that cannot be built stops the
 * remaining requests; whatever was recorded is still returned, never thrown.
 */
async function requestLiveRateLimits(
  sourceAuth: AuthInput | null,
  targetAuth: AuthInput | null,
): Promise<LiveRateLimits> {
  const results: LiveRateLimits = { source: null, target: null };
  try {
    const fetches: Promise<void>[] = [];
    if (sourceAuth) {
      const sourceBaseUrl = config.sources.github.apiUrlOrDefault();
      fetches.push(
        requestRateLimit(
          sourceAuth,
          sourceBaseUrl,
          (rate) => {
            results.source = rate;
          },
          { fetch: sourceFetch(sourceBaseUrl) },
        ),
      );
    }
    if (targetAuth) {
      fetches.push(
        requestRateLimit(targetAuth, config.targets.ghec.apiUrl(), (rate) => {
          results.target = rate;
        }),
      );
    }
    await Promise.all(fetches);
  } catch {
    // Non-fatal — return whatever we have
  }
  return results;
}

export async function fetchLiveRateLimits(): Promise<LiveRateLimits> {
  // Return cached result if fresh.
  if (_rateLimitCache && rateLimitDependencies.now() < _rateLimitCache.expiresAt) {
    return _rateLimitCache.data;
  }
  const sourceAuth = envAuthOrNull(() => resolveSourceAuth());
  const targetAuth = envAuthOrNull(() => resolveTargetAuth());
  // Missing credentials are not cached, so a side configured later is checked at once.
  if (!sourceAuth && !targetAuth) return { source: null, target: null };

  const results = await requestLiveRateLimits(sourceAuth, targetAuth);
  _rateLimitCache = {
    data: results,
    expiresAt: rateLimitDependencies.now() + RATE_LIMIT_CACHE_TTL_MS,
  };
  return results;
}
