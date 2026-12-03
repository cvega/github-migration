import type { RestartMigrationRequest } from "./types";

type Visibility = "" | "private" | "public" | "internal";

interface MigrationFormState {
  useSavedOptions: boolean;
  skipReleases: boolean;
  migrationMode: "dry-run" | "production";
  directPassthrough: boolean;
  noSslVerify: boolean;
  targetRepoVisibility: Visibility;
}

function clearedInputs(): MigrationFormState {
  return {
    useSavedOptions: false,
    skipReleases: false,
    migrationMode: "dry-run",
    directPassthrough: false,
    noSslVerify: false,
    targetRepoVisibility: "",
  };
}

function buildMigrationPayload(state: MigrationFormState): RestartMigrationRequest {
  if (state.useSavedOptions) return {};
  const production = state.migrationMode === "production";
  return {
    skipReleases: state.skipReleases,
    lockSource: production,
    archiveSource: production,
    directPassthrough: state.directPassthrough,
    noSslVerify: state.noSslVerify,
    targetRepoVisibility: state.targetRepoVisibility || undefined,
  };
}

export function createMigrationForm() {
  const state = $state(clearedInputs());

  /** Clear all inputs back to defaults (used when (re)opening a modal), reusing saved options. */
  function reset() {
    Object.assign(state, clearedInputs(), { useSavedOptions: true });
  }

  return { state, reset, buildPayload: () => buildMigrationPayload(state) };
}
