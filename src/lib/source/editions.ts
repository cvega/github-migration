import type { SourceProvider } from "./types";
import { parseSourceApiUrl } from "./url";

export const BITBUCKET_CLOUD_API_URL = "https://api.bitbucket.org/2.0";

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

/**
 * What an edition's API can report about one source user for a GHES name
 * preflight. A field an edition cannot report is missing evidence for every
 * one of its users, so none of them is ever proposed a map.
 */
interface IdentityEvidenceFields {
  /** The edition's name in evidence text, such as `No email in Bitbucket Cloud`. */
  name: string;
  email: boolean;
  /** Whether the account is active, deactivated or blocked. */
  active: boolean;
  /** Whether the account is a bot or service account. */
  bot: boolean;
}

/**
 * The evidence each edition with a GHES route declares. Bitbucket Cloud never
 * returns another account's email. GitLab reports an email only when it is
 * public or the token may read it, so a user can still have none.
 */
const IDENTITY_EVIDENCE: Partial<Record<EditionId, IdentityEvidenceFields>> = {
  "gitlab-com": { name: "GitLab.com", email: true, active: true, bot: true },
  "gitlab-self-managed": { name: "GitLab self-managed", email: true, active: true, bot: true },
  "bitbucket-dc": { name: "Bitbucket Data Center", email: true, active: true, bot: true },
  "bitbucket-cloud": { name: "Bitbucket Cloud", email: false, active: true, bot: true },
};

export interface SourceEdition {
  id: EditionId;
  hosting: "cloud" | "self-hosted";
  support: { status: "supported" } | { status: "unsupported" | "paused"; reason: string };
  authMethods: readonly ("pat" | "github-app" | "basic" | "bearer-token")[];
  minimumVersion: string | null;
  /** Null for an edition with no GHES route, which has no name preflight. */
  identityEvidence: IdentityEvidenceFields | null;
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
    identityEvidence: IDENTITY_EVIDENCE[id] ?? null,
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
  const edition = SOURCE_EDITIONS[provider].find((candidate) => candidate.matchesApiUrl(url));
  if (!edition) throw new TypeError("Source API URL is invalid");
  return edition.normalizeApiUrl(raw, options);
}
