import { catalogDefault, type SettingReader } from "./read";

type Side = "GH_SOURCE" | "GH_TARGET";

const OVERRIDE_DISABLED = new Set(["false", "0", "no", "off"]);

/**
 * Server-owned GitHub credentials. Values are returned as configured; the
 * consumers decide whether a blank value counts as configured, because that
 * differs between migration execution and repository analysis.
 */
export function authSettings(read: SettingReader) {
  const side = (prefix: Side) => ({
    pat: (): string | undefined => read.raw(`${prefix}_PAT`),
    app: () => ({
      appId: read.raw(`${prefix}_APP_ID`),
      privateKey: read.raw(`${prefix}_APP_PRIVATE_KEY`),
      installationId: read.raw(`${prefix}_APP_INSTALLATION_ID`),
    }),
  });
  return {
    source: side("GH_SOURCE"),
    target: side("GH_TARGET"),
    /** Allowed unless explicitly disabled with false, 0, no or off (any case). */
    credentialOverrideAllowed(): boolean {
      const value = read.raw("GH_ALLOW_CREDENTIAL_OVERRIDE")?.trim().toLowerCase();
      return value === undefined || !OVERRIDE_DISABLED.has(value);
    },
  };
}

export function githubSourceSettings(read: SettingReader) {
  return {
    defaultApiUrl: catalogDefault("GH_SOURCE_API_URL"),
    apiUrl: (): string | undefined => read.raw("GH_SOURCE_API_URL"),
    apiUrlOrDefault: (): string =>
      read.trimmed("GH_SOURCE_API_URL") || catalogDefault("GH_SOURCE_API_URL"),
    organizations: (): string[] => read.uniqueTokens("GH_SOURCE_ORG"),
    /** Entries are validated by the caller; an invalid entry grants nothing. */
    allowedApiUrls: (): string[] => read.commaEntries("GH_ALLOWED_SOURCE_API_URLS"),
    insecureTlsApiUrls: (): string[] =>
      read.commaEntries("GH_ALLOW_INSECURE_SOURCE_TLS").map((entry) => entry.trim()),
  };
}

export function ghecTargetSettings(read: SettingReader) {
  return {
    organizations: (): string[] => read.uniqueTokens("GH_TARGET_ORG"),
  };
}
