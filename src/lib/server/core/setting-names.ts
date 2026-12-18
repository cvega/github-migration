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
  "BITBUCKET_EXPORTER_IMAGE",
  "BITBUCKET_SOURCE_MAX_ARCHIVE_BYTES",
  "BITBUCKET_SOURCE_SHARED_HOME",
  "BITBUCKET_SOURCE_SSH_HOST_KEY_SHA256",
  "BITBUCKET_SOURCE_SSH_PORT",
  "BITBUCKET_SOURCE_SSH_PRIVATE_KEY",
  "BITBUCKET_SOURCE_SSH_USERNAME",
  "BITBUCKET_SOURCE_TOKEN",
  "BITBUCKET_SOURCE_URL",
  "BITBUCKET_SOURCE_USERNAME",
  "EXPORTER_ARCHIVE_VOLUME",
  "EXPORTER_CPUS",
  "EXPORTER_MEMORY",
  "EXPORTER_PIDS_LIMIT",
  "EXPORTER_RUNTIME",
  "GHEC_TARGET_URL",
  "GHES_RUNNER_PAIR_ID",
  "GHES_RUNNER_SOCKET",
  "GHES_TARGET_REMOTE_DIR",
  "GHES_TARGET_SSH_HOST_KEY_SHA256",
  "GHES_TARGET_SSH_PORT",
  "GHES_TARGET_SSH_PRIVATE_KEY",
  "GHES_TARGET_TOKEN",
  "GHES_TARGET_USERNAME",
  "GITLAB_CLOUD_SOURCE_ARCHIVE_DOWNLOAD_TIMEOUT_MS",
  "GITLAB_CLOUD_SOURCE_MAX_ARCHIVE_BYTES",
  "GITLAB_CLOUD_SOURCE_PROFILE_REQUEST_BUDGET",
  "GITLAB_CLOUD_SOURCE_TOKEN",
  "GITLAB_CLOUD_SOURCE_USERNAME",
  "GITLAB_EXPORTER_IMAGE",
  "GITLAB_SOURCE_ARCHIVE_DOWNLOAD_TIMEOUT_MS",
  "GITLAB_SOURCE_MAX_ARCHIVE_BYTES",
  "GITLAB_SOURCE_PROFILE_REQUEST_BUDGET",
  "GITLAB_SOURCE_TOKEN",
  "GITLAB_SOURCE_USERNAME",
  "SOURCE_CA_BUNDLE",
] as const;

export type SettingName = (typeof SETTING_NAMES)[number];

const SUPPORTED: ReadonlySet<string> = new Set(SETTING_NAMES);

export function isSettingName(value: unknown): value is SettingName {
  return typeof value === "string" && SUPPORTED.has(value);
}
