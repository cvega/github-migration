import type { SourceProvider } from "./types";
import { parseSourceApiUrl, validateProviderSourceHost } from "./url";

export const BITBUCKET_CLOUD_API_URL = "https://api.bitbucket.org/2.0";

export const BITBUCKET_CLOUD_WORKSPACE_SLUG = /^[a-z0-9][a-z0-9_-]*$/;
export const BITBUCKET_CLOUD_REPO_SLUG = /^[a-z0-9][a-z0-9._-]{0,254}$/;

type EditionId =
  | "github-com"
  | "ghe-com"
  | "ghes"
  | "gitlab-com"
  | "gitlab-self-managed"
  | "bitbucket-dc"
  | "bitbucket-cloud";
type NormalizeOptions = { allowInsecureHttp?: boolean };

export interface SourceEdition {
  id: EditionId;
  hosting: "cloud" | "self-hosted";
  support: { status: "supported" } | { status: "unsupported" | "paused"; reason: string };
  authMethods: readonly ("pat" | "github-app" | "basic" | "bearer-token")[];
  minimumVersion: string | null;
  matchesApiUrl(url: URL): boolean;
  normalizeApiUrl(raw: string, options?: NormalizeOptions): string;
}

const githubCom = (host: string) => host === "github.com" || host === "api.github.com";
const gheCom = (host: string) => host === "ghe.com" || host.endsWith(".ghe.com");
const gitlabCom = (host: string) => host === "gitlab.com";
const bitbucketCloud = (host: string) =>
  host === "bitbucket.org" || host.endsWith(".bitbucket.org");

const URL_LABELS: Record<SourceProvider, string> = {
  github: "GitHub API URL",
  gitlab: "GitLab URL",
  "bitbucket-server": "Bitbucket Server URL",
};

/**
 * A hosted edition is served from one HTTPS origin with the API at a fixed path, so
 * credentials are never sent over cleartext or to a look-alike port or path prefix.
 */
function normalizeFixedOrigin(url: URL, origin: string, suffix: string, label: string): string {
  const path = url.pathname.replace(/\/+$/, "");
  const canonical = new URL(origin);
  const host = url.hostname.replace(/\.$/, "");
  if (
    url.protocol !== "https:" ||
    url.port !== "" ||
    host !== canonical.hostname ||
    (path !== "" && path !== suffix)
  ) {
    throw new TypeError(`${label} for this edition must be ${origin}`);
  }
  return `${origin}${suffix}`;
}

function edition(
  id: EditionId,
  hosting: SourceEdition["hosting"],
  matchesHost: (host: string) => boolean,
  provider: SourceProvider,
  suffix: string,
  authMethods: SourceEdition["authMethods"],
  support: SourceEdition["support"] = { status: "supported" },
  fixedOrigin?: string,
): SourceEdition {
  const label = URL_LABELS[provider];
  const matchesApiUrl = (url: URL) => matchesHost(url.hostname.replace(/\.$/, ""));
  return {
    id,
    hosting,
    support,
    authMethods,
    minimumVersion: null,
    matchesApiUrl,
    normalizeApiUrl(raw, options = {}) {
      const url = parseSourceApiUrl(raw, {
        label,
        requireHttps: provider === "github" || options.allowInsecureHttp !== true,
        insecureHttpMessage:
          provider === "github"
            ? undefined
            : `${label} must use HTTPS unless insecure HTTP is explicitly enabled`,
      });
      if (!matchesApiUrl(url)) throw new TypeError("Source API URL does not match this edition");
      if (support.status !== "supported") throw new TypeError(support.reason);
      if (fixedOrigin !== undefined) return normalizeFixedOrigin(url, fixedOrigin, suffix, label);
      const base = url.toString().replace(/\/+$/, "");
      return base.endsWith(suffix) ? base : base + suffix;
    },
  };
}

export const SOURCE_EDITIONS: Record<SourceProvider, readonly SourceEdition[]> = {
  github: [
    edition("github-com", "cloud", githubCom, "github", "", ["pat", "github-app"]),
    edition("ghe-com", "cloud", gheCom, "github", "", ["pat", "github-app"]),
    edition(
      "ghes",
      "self-hosted",
      (host) => !githubCom(host) && !gheCom(host),
      "github",
      "/api/v3",
      ["pat", "github-app"],
    ),
  ],
  gitlab: [
    edition(
      "gitlab-com",
      "cloud",
      gitlabCom,
      "gitlab",
      "/api/v4",
      ["pat"],
      undefined,
      "https://gitlab.com",
    ),
    edition("gitlab-self-managed", "self-hosted", (host) => !gitlabCom(host), "gitlab", "/api/v4", [
      "pat",
    ]),
  ],
  "bitbucket-server": [
    edition(
      "bitbucket-cloud",
      "cloud",
      bitbucketCloud,
      "bitbucket-server",
      "/2.0",
      ["basic"],
      undefined,
      "https://api.bitbucket.org",
    ),
    edition(
      "bitbucket-dc",
      "self-hosted",
      (host) => !bitbucketCloud(host),
      "bitbucket-server",
      "/rest/api/1.0",
      ["basic"],
    ),
  ],
};

export function matchSourceEdition(provider: SourceProvider, raw: string): SourceEdition | null {
  try {
    const url = parseSourceApiUrl(raw);
    return SOURCE_EDITIONS[provider].find((candidate) => candidate.matchesApiUrl(url)) ?? null;
  } catch {
    return null;
  }
}

export function normalizeEditionApiUrl(
  provider: SourceProvider,
  raw: string,
  options?: NormalizeOptions,
): string {
  const url = parseSourceApiUrl(raw, {
    label: URL_LABELS[provider],
  });
  validateProviderSourceHost(url, provider);
  const edition = SOURCE_EDITIONS[provider].find((candidate) => candidate.matchesApiUrl(url));
  if (!edition) throw new TypeError("Source API URL is invalid");
  return edition.normalizeApiUrl(raw, options);
}

export const SOURCE_EDITION_LABELS: Record<SourceEdition["id"], string> = {
  "github-com": "GitHub.com",
  "ghe-com": "GHE.com",
  ghes: "GitHub Enterprise Server",
  "gitlab-com": "GitLab.com",
  "gitlab-self-managed": "GitLab Self-Managed",
  "bitbucket-cloud": "Bitbucket Cloud",
  "bitbucket-dc": "Bitbucket Data Center",
};

export function sourceEditionLabel(provider: SourceProvider, apiUrl: string) {
  const edition = matchSourceEdition(provider, apiUrl);
  const fallback = {
    github: "github-com",
    gitlab: "gitlab-self-managed",
    "bitbucket-server": "bitbucket-dc",
  } as const;
  const id = edition?.id ?? fallback[provider];
  return {
    id,
    label: SOURCE_EDITION_LABELS[id],
    host: edition ? (URL.parse(apiUrl)?.host ?? "") : "",
    hosting: edition?.hosting ?? (provider === "github" ? "cloud" : "self-hosted"),
  };
}

export interface ProfileSourceConnection {
  provider: SourceProvider;
  apiUrl: string;
  suggestions: readonly string[];
}
