import type { Visibility } from "$lib/repository-visibility";
import type { RestartMigrationRequest } from "./types";

interface MigrationFormState {
  useSavedOptions: boolean;
  skipReleases: boolean;
  migrationMode: "unlocked" | "production";
  directPassthrough: boolean;
  noSslVerify: boolean;
  targetRepoVisibility: Visibility | undefined;
}

function clearedInputs(): MigrationFormState {
  return {
    useSavedOptions: false,
    skipReleases: false,
    migrationMode: "unlocked",
    directPassthrough: false,
    noSslVerify: false,
    targetRepoVisibility: undefined,
  };
}

function buildMigrationPayload(state: MigrationFormState): RestartMigrationRequest {
  if (state.useSavedOptions) return { targetRepoVisibility: state.targetRepoVisibility };
  const production = state.migrationMode === "production";
  return {
    skipReleases: state.skipReleases,
    lockSource: production,
    archiveSource: production,
    directPassthrough: state.directPassthrough,
    noSslVerify: state.noSslVerify,
    targetRepoVisibility: state.targetRepoVisibility,
  };
}

export function createMigrationForm() {
  const state = $state(clearedInputs());

  /** Clear all inputs back to defaults (used when (re)opening a modal), reusing saved options. */
  function reset(targetRepoVisibility?: Visibility) {
    Object.assign(state, clearedInputs(), { useSavedOptions: true, targetRepoVisibility });
  }

  return { state, reset, buildPayload: () => buildMigrationPayload(state) };
}
