/**
 * Shared rune-based state for the migration credential + options form.
 *
 * Used by the new-migration form and both restart modals (single + batch),
 * which all collect the same source/target authentication and run options and
 * serialise them into the same request payload shape.
 */
import type { AppAuth, AuthFieldMode, RestartMigrationRequest } from "$lib/migrate/types";

/** Which env-provided auth methods are available, per side. */
export interface EnvAuthFlags {
  sourceEnvApp: boolean;
  sourceEnvPat: boolean;
  targetEnvApp: boolean;
  targetEnvPat: boolean;
}

/** Server credential settings from the layout data, which decide the env auth flags. */
export interface CredentialSettings {
  sourceAuth?: { mode?: string; hasEnvPat?: boolean } | null;
  targetAuth?: { mode?: string; hasEnvPat?: boolean } | null;
  allowCredentialOverride?: boolean;
}

/** Which env-provided auth methods the server's credential settings offer. */
export function envAuthFlags(settings: CredentialSettings): EnvAuthFlags {
  return {
    sourceEnvApp: settings.sourceAuth?.mode === "github-app",
    sourceEnvPat: !!settings.sourceAuth?.hasEnvPat,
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
  sourceAuthMode: AuthFieldMode;
  targetAuthMode: AuthFieldMode;
  sourceToken: string;
  targetToken: string;
  sourceAppId: string;
  sourceAppKey: string;
  sourceAppInstallationId: string;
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
function clearedInputs(): Omit<MigrationFormState, "sourceAuthMode" | "targetAuthMode"> {
  return {
    sourceToken: "",
    targetToken: "",
    sourceAppId: "",
    sourceAppKey: "",
    sourceAppInstallationId: "",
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

function requestApp(state: MigrationFormState, side: "source" | "target"): AppAuth | undefined {
  if (state[`${side}AuthMode`] !== "app") return undefined;
  return {
    appId: state[`${side}AppId`],
    privateKey: state[`${side}AppKey`],
    installationId: state[`${side}AppInstallationId`],
  };
}

function requestToken(state: MigrationFormState, side: "source" | "target"): string | undefined {
  return state[`${side}AuthMode`] === "pat" ? state[`${side}Token`] || undefined : undefined;
}

/** Serialise the auth + options into a request payload; saved options send credentials only. */
function buildMigrationPayload(state: MigrationFormState): RestartMigrationRequest {
  const credentials = {
    sourceToken: requestToken(state, "source"),
    targetToken: requestToken(state, "target"),
    sourceApp: requestApp(state, "source"),
    targetApp: requestApp(state, "target"),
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
    sourceAuthMode: "pat",
    targetAuthMode: "pat",
    ...clearedInputs(),
  });

  /** Set source/target auth modes from the currently available env auth. */
  function initAuthModes() {
    const env = getEnv();
    state.sourceAuthMode = defaultAuthMode(env.sourceEnvApp, env.sourceEnvPat);
    state.targetAuthMode = defaultAuthMode(env.targetEnvApp, env.targetEnvPat);
  }

  /** Clear all inputs back to defaults (used when (re)opening a modal), reusing saved options. */
  function reset() {
    Object.assign(state, clearedInputs(), { useSavedOptions: true });
    initAuthModes();
  }

  return { state, initAuthModes, reset, buildPayload: () => buildMigrationPayload(state) };
}
