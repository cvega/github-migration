import type { SourceProvider } from "./types";
import { parseSourceApiUrl } from "./url";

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

function edition(
  id: EditionId,
  hosting: SourceEdition["hosting"],
  matchesHost: (host: string) => boolean,
  provider: SourceProvider,
  suffix: string,
  authMethods: SourceEdition["authMethods"],
  support: SourceEdition["support"] = { status: "supported" },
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
    edition("gitlab-com", "cloud", gitlabCom, "gitlab", "/api/v4", ["pat"]),
    edition("gitlab-self-managed", "self-hosted", (host) => !gitlabCom(host), "gitlab", "/api/v4", [
      "pat",
    ]),
  ],
  "bitbucket-server": [
    edition("bitbucket-cloud", "cloud", bitbucketCloud, "bitbucket-server", "/2.0", ["basic"], {
      status: "unsupported",
      reason: "Bitbucket Cloud sources are not supported",
    }),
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
