import { gitlabHosting } from "./hosting";
import type { SettingReader } from "./read";

/** Startup history pruning; zero disables a limit and an unusable value keeps the default. */
export function retentionSettings(read: SettingReader) {
  return {
    migrationDays: (): number => read.lenientCount("MIGRATION_RETENTION_DAYS"),
    migrationRows: (): number => read.lenientCount("MIGRATION_RETENTION_ROWS"),
    profileDays: (): number => read.lenientCount("PROFILE_RETENTION_DAYS"),
    profileRuns: (): number => read.lenientCount("PROFILE_RETENTION_RUNS"),
  };
}

export function timeoutSettings(read: SettingReader) {
  return {
    /** GHES exporter wait, measured from job creation; an unusable value keeps six hours. */
    ghesExportMs: (): number => read.lenientTimeoutMs("GHES_TARGET_EXPORT_TIMEOUT_MS"),
    /** Per-command GHES SSH deadline; an unusable value keeps six hours. */
    ghesSshCommandMs: (): number => read.lenientTimeoutMs("GHES_TARGET_SSH_TIMEOUT_MS"),
    gitlabArchiveDownloadMs: (hosting = gitlabHosting(read)): number =>
      read.positiveInteger(
        hosting === "cloud"
          ? "GITLAB_CLOUD_SOURCE_ARCHIVE_DOWNLOAD_TIMEOUT_MS"
          : "GITLAB_SOURCE_ARCHIVE_DOWNLOAD_TIMEOUT_MS",
      ),
  };
}
