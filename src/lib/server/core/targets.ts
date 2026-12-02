import type { AuthInput, MigrationOptions } from "$lib/migrate/types";
import { DEFAULT_TARGET_PROFILE_ID, type MigrationTargetProfile } from "$lib/migration-target";
import { isTargetAppConfigured, resolveTargetAuth } from "./auth";
import { config } from "./config";
import {
  createSingleClient,
  type GitHubClient,
  isGhecSource,
  normalizeGitHubApiUrl,
  sourceBaseUrl,
} from "./github";

const TARGET_PROFILE_ID = /^[a-z0-9](?:[a-z0-9-]{0,62})$/;

function ghecProfile(): MigrationTargetProfile {
  const apiUrl = config.targets.ghec.apiUrl();
  return {
    id: DEFAULT_TARGET_PROFILE_ID,
    platform: "ghec",
    displayName: "GitHub Enterprise Cloud",
    apiUrl,
    webUrl: sourceBaseUrl(apiUrl),
    organizations: config.targets.ghec.organizations(),
  };
}

function ghesProfile(): MigrationTargetProfile | null {
  const settings = config.targets.ghes;
  const id = settings.id();
  if (!TARGET_PROFILE_ID.test(id) || id === DEFAULT_TARGET_PROFILE_ID) return null;

  try {
    const apiUrl = normalizeGitHubApiUrl(settings.apiUrl() ?? "");
    if (isGhecSource(apiUrl)) return null;
    return {
      id,
      platform: "ghes",
      displayName: settings.name() || new URL(sourceBaseUrl(apiUrl)).hostname,
      apiUrl,
      webUrl: sourceBaseUrl(apiUrl),
      organizations: settings.organizations(),
    };
  } catch {
    return null;
  }
}

/** Return non-secret target metadata suitable for server-rendered UI state. */
export function getMigrationTargetProfiles(): MigrationTargetProfile[] {
  const ghes = ghesProfile();
  return ghes ? [ghecProfile(), ghes] : [ghecProfile()];
}

export function getMigrationTargetProfile(id?: string): MigrationTargetProfile | null {
  const profileId = id?.trim() || DEFAULT_TARGET_PROFILE_ID;
  return getMigrationTargetProfiles().find((profile) => profile.id === profileId) ?? null;
}

export function requireMigrationTargetProfile(id?: string): MigrationTargetProfile {
  const profile = getMigrationTargetProfile(id);
  if (!profile) throw new TypeError(`Migration target profile '${id}' is not configured`);
  return profile;
}

export function migrationTargetCredentialError(target: MigrationTargetProfile): string | null {
  const cloudToken = config.auth.target.pat()?.trim();
  if (
    target.platform === "ghec" &&
    !isTargetAppConfigured() &&
    cloudToken &&
    cloudToken === config.targets.ghes.configuredAdminToken()
  ) {
    return "GHEC_TARGET_TOKEN matches the GHES administrator token. Configure a separate GHEC credential for the cloud target.";
  }
  return null;
}

export function migrationTargetAuth(
  target: MigrationTargetProfile,
  overrides?: MigrationOptions,
): AuthInput {
  const credentialError = migrationTargetCredentialError(target);
  if (credentialError) throw new Error(credentialError);
  if (target.platform === "ghec")
    return resolveTargetAuth(overrides?.targetToken, overrides?.targetApp);
  const token = config.targets.ghes.configuredAdminToken();
  if (!token) throw new Error("GHES_TARGET_TOKEN is required for GHES target operations");
  return { token };
}

export function getMigrationTargetClient(target: MigrationTargetProfile): GitHubClient {
  return createSingleClient(migrationTargetAuth(target), target.apiUrl);
}
