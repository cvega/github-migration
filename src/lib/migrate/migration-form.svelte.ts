/**
 * Shared rune-based state for the migration credential + options form.
 *
 * Used by the new-migration form and both restart modals (single + batch),
 * which all collect the same target authentication and run options and
 * serialise them into the same request payload shape.
 */
import type { AppAuth, AuthFieldMode, RestartMigrationRequest } from "$lib/migrate/types";

/** Which configured target auth methods are available. */
export interface EnvAuthFlags {
  targetEnvApp: boolean;
  targetEnvPat: boolean;
}

/** Server credential settings from the layout data, which decide the env auth flags. */
export interface CredentialSettings {
  targetAuth?: { mode?: string; hasEnvPat?: boolean } | null;
}

/** Which env-provided auth methods the server's credential settings offer. */
export function envAuthFlags(settings: CredentialSettings): EnvAuthFlags {
  return {
    targetEnvApp: settings.targetAuth?.mode === "github-app",
    targetEnvPat: !!settings.targetAuth?.hasEnvPat,
  };
}

type Visibility = "" | "private" | "public" | "internal";

function defaultAuthMode(envApp: boolean, envPat: boolean): AuthFieldMode {
  if (envApp) return "env-app";
  if (envPat) return "env-pat";
  return "pat";
}

interface MigrationFormState {
  targetAuthMode: AuthFieldMode;
  targetToken: string;
  targetAppId: string;
  targetAppKey: string;
  targetAppInstallationId: string;
  useSavedOptions: boolean;
  skipReleases: boolean;
  migrationMode: "dry-run" | "production";
  directPassthrough: boolean;
  noSslVerify: boolean;
  targetRepoVisibility: Visibility;
}

/** Inputs a reopened modal clears; auth modes follow the environment instead. */
function clearedInputs(): Omit<MigrationFormState, "targetAuthMode"> {
  return {
    targetToken: "",
    targetAppId: "",
    targetAppKey: "",
    targetAppInstallationId: "",
    useSavedOptions: false,
    skipReleases: false,
    migrationMode: "dry-run",
    directPassthrough: false,
    noSslVerify: false,
    targetRepoVisibility: "",
  };
}

function requestApp(state: MigrationFormState): AppAuth | undefined {
  if (state.targetAuthMode !== "app") return undefined;
  return {
    appId: state.targetAppId,
    privateKey: state.targetAppKey,
    installationId: state.targetAppInstallationId,
  };
}

function requestToken(state: MigrationFormState): string | undefined {
  return state.targetAuthMode === "pat" ? state.targetToken || undefined : undefined;
}

/** Serialise the auth + options into a request payload; saved options send credentials only. */
function buildMigrationPayload(state: MigrationFormState): RestartMigrationRequest {
  const credentials = {
    targetToken: requestToken(state),
    targetApp: requestApp(state),
  };
  if (state.useSavedOptions) return credentials;
  const production = state.migrationMode === "production";
  return {
    ...credentials,
    skipReleases: state.skipReleases,
    lockSource: production,
    archiveSource: production,
    directPassthrough: state.directPassthrough,
    noSslVerify: state.noSslVerify,
    targetRepoVisibility: state.targetRepoVisibility || undefined,
  };
}

export function createMigrationForm(getEnv: () => EnvAuthFlags) {
  const state = $state<MigrationFormState>({
    targetAuthMode: "pat",
    ...clearedInputs(),
  });

  /** Select the available target authentication method. */
  function initAuthModes() {
    const env = getEnv();
    state.targetAuthMode = defaultAuthMode(env.targetEnvApp, env.targetEnvPat);
  }

  /** Clear all inputs back to defaults (used when (re)opening a modal), reusing saved options. */
  function reset() {
    Object.assign(state, clearedInputs(), { useSavedOptions: true });
    initAuthModes();
  }

  return { state, initAuthModes, reset, buildPayload: () => buildMigrationPayload(state) };
}
