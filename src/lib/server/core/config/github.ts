import { ConfigIssueError } from "../config-issue";
import { catalogDefault, type SettingReader } from "./read";

type Side = "GITHUB_SOURCE" | "GHEC_TARGET";

const OVERRIDE_DISABLED = new Set(["false", "0", "no", "off"]);

/**
 * Server-owned GitHub credentials. Values are returned as configured; the
 * consumers decide whether a blank value counts as configured, because that
 * differs between migration execution and repository analysis.
 */
export function authSettings(read: SettingReader) {
  const side = (prefix: Side) => ({
    pat: (): string | undefined => read.raw(`${prefix}_TOKEN`),
    app: () => ({
      appId: read.raw(`${prefix}_APP_ID`),
      privateKey: read.raw(`${prefix}_APP_PRIVATE_KEY`),
      installationId: read.raw(`${prefix}_APP_INSTALLATION_ID`),
    }),
  });
  return {
    source: side("GITHUB_SOURCE"),
    target: side("GHEC_TARGET"),
    /** Allowed unless explicitly disabled with false, 0, no or off (any case). */
    credentialOverrideAllowed(): boolean {
      const value = read.raw("GITHUB_ALLOW_CREDENTIAL_OVERRIDE")?.trim().toLowerCase();
      return value === undefined || !OVERRIDE_DISABLED.has(value);
    },
  };
}

export function githubSourceSettings(read: SettingReader) {
  return {
    defaultApiUrl: catalogDefault("GITHUB_SOURCE_URL"),
    apiUrl: (): string | undefined => read.raw("GITHUB_SOURCE_URL"),
    apiUrlOrDefault: (): string =>
      read.trimmed("GITHUB_SOURCE_URL") || catalogDefault("GITHUB_SOURCE_URL"),
    organizations: (): string[] => read.uniqueTokens("GITHUB_SOURCE_ORGS"),
    /** Entries are validated by the caller; an invalid entry grants nothing. */
    allowedApiUrls: (): string[] => read.commaEntries("GITHUB_SOURCE_ALLOWED_URLS"),
    insecureTlsApiUrls: (): string[] =>
      read.commaEntries("GITHUB_SOURCE_INSECURE_TLS_URLS").map((entry) => entry.trim()),
  };
}

export function ghecTargetSettings(read: SettingReader) {
  return {
    apiUrl(): string {
      const value = read.trimmed("GHEC_TARGET_URL") || catalogDefault("GHEC_TARGET_URL");
      if (
        !/^https:\/\/api\.(?:github\.com|[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.ghe\.com)\/?$/i.test(
          value,
        )
      ) {
        throw new ConfigIssueError("GHEC_TARGET_URL", "ghec-api-url");
      }
      return new URL(value).origin;
    },
    organizations: (): string[] => read.uniqueTokens("GHEC_TARGET_ORGS"),
  };
}
