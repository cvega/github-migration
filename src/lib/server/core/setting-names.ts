/**
 * Every environment variable that configuration issues and known failures may
 * name in text shown to an operator. The set is closed on purpose: matching a
 * naming pattern would let a credential-shaped string pass as a "setting", so a
 * name that is not listed here is rejected and never echoed.
 *
 * Add a name here when code starts reporting problems with that variable.
 */
export const SETTING_NAMES = [
  "ANALYSIS_HEALTH_PORT",
  "ARCHIVE_DIR",
  "BBS_EXPORTER_IMAGE",
  "BITBUCKET_SERVER_MAX_ARCHIVE_BYTES",
  "BITBUCKET_SERVER_PASSWORD",
  "BITBUCKET_SERVER_SHARED_HOME",
  "BITBUCKET_SERVER_SSH_HOST_KEY_SHA256",
  "BITBUCKET_SERVER_SSH_PORT",
  "BITBUCKET_SERVER_SSH_PRIVATE_KEY",
  "BITBUCKET_SERVER_SSH_USERNAME",
  "BITBUCKET_SERVER_URL",
  "BITBUCKET_SERVER_USERNAME",
  "EXPORTER_ARCHIVE_VOLUME",
  "EXPORTER_CPUS",
  "EXPORTER_MEMORY",
  "EXPORTER_NETWORK",
  "EXPORTER_PIDS_LIMIT",
  "EXPORTER_RUNTIME",
  "EXPORTER_TMPFS_SIZE",
  "GHES_TARGET_ADMIN_PAT",
  "GHES_TARGET_ADMIN_USERNAME",
  "GHES_TARGET_REMOTE_DIR",
  "GHES_TARGET_SSH_HOST_KEY_SHA256",
  "GHES_TARGET_SSH_PORT",
  "GHES_TARGET_SSH_PRIVATE_KEY",
  "GITLAB_SOURCE_ARCHIVE_DOWNLOAD_TIMEOUT_MS",
  "GITLAB_SOURCE_MAX_ARCHIVE_BYTES",
  "GITLAB_SOURCE_PAT",
  "GITLAB_SOURCE_PROFILE_REQUEST_BUDGET",
  "GITLAB_SOURCE_USERNAME",
  "GL_EXPORTER_IMAGE",
] as const;

export type SettingName = (typeof SETTING_NAMES)[number];

const SUPPORTED: ReadonlySet<string> = new Set(SETTING_NAMES);

export function isSettingName(value: unknown): value is SettingName {
  return typeof value === "string" && SUPPORTED.has(value);
}
