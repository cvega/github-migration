/**
 * Every environment variable the application reads, grouped by configuration
 * section. This catalog is the configuration schema: readers in this directory
 * may only read cataloged names, and the documentation check compares
 * docs/configuration.md and .env.example against it.
 *
 * `default` is the value used when the setting is unset or blank. `example`
 * records the illustrative value .env.example shows when it is not the default.
 * `secret` marks credentials that must never be echoed, logged or persisted.
 *
 * This module has no imports so tooling outside the application can load it.
 */

export const CONFIG_SECTIONS = [
  "instance",
  "auth",
  "sources",
  "sources.github",
  "sources.gitlab",
  "sources.bitbucket",
  "sources.profile",
  "targets.ghec",
  "targets.ghes",
  "exporter",
  "archive",
  "retention",
  "timeouts",
  "analyzer",
] as const;

type ConfigSection = (typeof CONFIG_SECTIONS)[number];

interface CatalogEntry {
  readonly section: ConfigSection;
  readonly secret?: true;
  readonly default?: string | number;
  readonly example?: string;
}

const GIB = 1024 * 1024 * 1024;
const SIX_HOURS_MS = 6 * 60 * 60 * 1_000;

export const CONFIG_CATALOG = {
  SOURCE_CA_BUNDLE: { section: "sources" },
  DATA_DIR: { section: "instance" },
  GH_MIGRATE_USER: { section: "instance" },
  GH_MIGRATE_PASS: { section: "instance", secret: true },
  GH_MIGRATE_ALLOW_UNAUTHENTICATED: { section: "instance" },
  GH_MIGRATE_METRICS_TOKEN: { section: "instance", secret: true },

  GITHUB_CLOUD_SOURCE_URL: { section: "sources.github", default: "https://api.github.com" },
  GITHUB_CLOUD_SOURCE_TOKEN: { section: "auth", secret: true },
  GITHUB_CLOUD_SOURCE_APP_ID: { section: "auth" },
  GITHUB_CLOUD_SOURCE_APP_INSTALLATION_ID: { section: "auth" },
  GITHUB_CLOUD_SOURCE_APP_PRIVATE_KEY: { section: "auth", secret: true },
  GITHUB_CLOUD_SOURCE_ORGS: { section: "sources.github" },

  GITHUB_SOURCE_TOKEN: { section: "auth", secret: true },
  GITHUB_SOURCE_APP_ID: { section: "auth" },
  GITHUB_SOURCE_APP_PRIVATE_KEY: { section: "auth", secret: true },
  GITHUB_SOURCE_APP_INSTALLATION_ID: { section: "auth" },
  GHEC_TARGET_TOKEN: { section: "auth", secret: true },
  GHEC_TARGET_APP_ID: { section: "auth" },
  GHEC_TARGET_APP_PRIVATE_KEY: { section: "auth", secret: true },
  GHEC_TARGET_APP_INSTALLATION_ID: { section: "auth" },
  GITHUB_ALLOW_CREDENTIAL_OVERRIDE: { section: "auth", default: "true", example: "false" },

  GITHUB_SOURCE_URL: { section: "sources.github" },
  GITHUB_SOURCE_ORGS: { section: "sources.github" },
  GITHUB_SOURCE_ALLOWED_URLS: { section: "sources.github" },
  GITHUB_SOURCE_INSECURE_TLS_URLS: { section: "sources.github" },

  GITLAB_CLOUD_SOURCE_USERNAME: { section: "sources.gitlab" },
  GITLAB_CLOUD_SOURCE_TOKEN: { section: "sources.gitlab", secret: true },
  GITLAB_CLOUD_SOURCE_GROUPS: { section: "sources.gitlab" },
  GITLAB_CLOUD_SOURCE_MAX_ARCHIVE_BYTES: { section: "sources.gitlab", default: 40 * GIB },
  GITLAB_CLOUD_SOURCE_ARCHIVE_DOWNLOAD_TIMEOUT_MS: {
    section: "timeouts",
    default: 30 * 60 * 1_000,
  },
  GITLAB_CLOUD_SOURCE_PROFILE_REQUEST_BUDGET: { section: "sources.gitlab", default: 100_000 },

  GITLAB_SOURCE_URL: { section: "sources.gitlab" },
  GITLAB_SOURCE_TOKEN: { section: "sources.gitlab", secret: true },
  GITLAB_SOURCE_USERNAME: { section: "sources.gitlab" },
  GITLAB_SOURCE_GROUPS: { section: "sources.gitlab" },
  GITLAB_SOURCE_MAX_ARCHIVE_BYTES: { section: "sources.gitlab", default: 40 * GIB },
  GITLAB_SOURCE_PROFILE_REQUEST_BUDGET: { section: "sources.gitlab", default: 100_000 },

  BITBUCKET_CLOUD_SOURCE_USERNAME: { section: "sources.bitbucket" },
  BITBUCKET_CLOUD_SOURCE_TOKEN: { section: "sources.bitbucket", secret: true },
  BITBUCKET_CLOUD_SOURCE_WORKSPACE: { section: "sources.bitbucket" },
  BITBUCKET_CLOUD_SOURCE_TOKEN_EXPIRES_AT: { section: "sources.bitbucket" },

  BITBUCKET_SOURCE_URL: { section: "sources.bitbucket" },
  BITBUCKET_SOURCE_USERNAME: { section: "sources.bitbucket" },
  BITBUCKET_SOURCE_TOKEN: { section: "sources.bitbucket", secret: true },
  BITBUCKET_SOURCE_PROJECTS: { section: "sources.bitbucket" },
  BITBUCKET_SOURCE_ALLOW_INSECURE_HTTP: { section: "sources.bitbucket", default: "false" },
  BITBUCKET_SOURCE_SSH_HOST: { section: "sources.bitbucket" },
  BITBUCKET_SOURCE_SSH_PORT: { section: "sources.bitbucket", default: 22 },
  BITBUCKET_SOURCE_SSH_USERNAME: { section: "sources.bitbucket" },
  BITBUCKET_SOURCE_SSH_PRIVATE_KEY: { section: "sources.bitbucket", secret: true },
  BITBUCKET_SOURCE_SSH_HOST_KEY_SHA256: { section: "sources.bitbucket" },
  BITBUCKET_SOURCE_SHARED_HOME: {
    section: "sources.bitbucket",
    default: "/var/atlassian/application-data/bitbucket/shared",
  },
  BITBUCKET_SOURCE_MAX_ARCHIVE_BYTES: { section: "sources.bitbucket", default: 40 * GIB },

  GHEC_TARGET_URL: { section: "targets.ghec", default: "https://api.github.com" },
  GHEC_TARGET_ORGS: { section: "targets.ghec" },

  GHES_TARGET_ID: { section: "targets.ghes", default: "ghes", example: "production" },
  GHES_TARGET_NAME: { section: "targets.ghes" },
  GHES_TARGET_URL: { section: "targets.ghes" },
  GHES_TARGET_ORGS: { section: "targets.ghes" },
  GHES_TARGET_USERNAME: { section: "targets.ghes" },
  GHES_TARGET_TOKEN: { section: "targets.ghes", secret: true },
  GHES_TARGET_SSH_HOST: { section: "targets.ghes" },
  GHES_TARGET_SSH_PORT: { section: "targets.ghes", default: 122 },
  GHES_TARGET_SSH_USERNAME: { section: "targets.ghes", default: "admin" },
  GHES_TARGET_SSH_PRIVATE_KEY: { section: "targets.ghes", secret: true },
  GHES_TARGET_SSH_HOST_KEY_SHA256: { section: "targets.ghes" },
  GHES_TARGET_REMOTE_DIR: { section: "targets.ghes", default: "/home/admin" },

  EXPORTER_RUNTIME: { section: "exporter", default: "docker" },
  EXPORTER_ARCHIVE_VOLUME: { section: "exporter" },
  GITLAB_EXPORTER_IMAGE: { section: "exporter" },
  BITBUCKET_EXPORTER_IMAGE: { section: "exporter" },
  EXPORTER_MEMORY: { section: "exporter", default: "2g" },
  EXPORTER_CPUS: { section: "exporter", default: "2" },
  EXPORTER_PIDS_LIMIT: { section: "exporter", default: "256" },
  EXPORTER_TMPFS_SIZE: { section: "exporter", default: "1g" },

  ARCHIVE_DIR: { section: "archive" },

  MIGRATION_RETENTION_DAYS: { section: "retention", default: 90 },
  MIGRATION_RETENTION_ROWS: { section: "retention", default: 100_000 },
  PROFILE_RETENTION_DAYS: { section: "retention", default: 90 },
  PROFILE_RETENTION_RUNS: { section: "retention", default: 500 },

  GHES_TARGET_EXPORT_TIMEOUT_MS: { section: "timeouts", default: SIX_HOURS_MS },
  GHES_TARGET_SSH_TIMEOUT_MS: { section: "timeouts", default: SIX_HOURS_MS },
  GITLAB_SOURCE_ARCHIVE_DOWNLOAD_TIMEOUT_MS: { section: "timeouts", default: 30 * 60 * 1_000 },

  ANALYSIS_DIR: { section: "analyzer", default: "/analysis" },
  ANALYSIS_WORKSPACE_LIMIT_BYTES: { section: "analyzer" },
  ANALYSIS_RUN_ONCE: { section: "analyzer", default: "false" },
  ANALYSIS_HEALTH_PORT: { section: "analyzer" },
} as const satisfies Record<string, CatalogEntry>;

export type ConfigVariable = keyof typeof CONFIG_CATALOG;

/** Variables documented for operators but read by the adapter, Compose or proxy, not this code. */
export const EXTERNALLY_OWNED_VARIABLES = [
  "ADDRESS_HEADER",
  "GH_MIGRATE_PUBLISH_HOST",
  "ORIGIN",
  "PORT",
  "XFF_DEPTH",
] as const;

/** Compose and packaging inputs that appear only in .env.example. */
export const DEPLOYMENT_ONLY_VARIABLES = [
  "BITBUCKET_EXPORTER_BUILD_CONTEXT",
  "GH_MIGRATE_ANALYZER_IMAGE",
  "GH_MIGRATE_IMAGE",
  "GITLAB_EXPORTER_BUILD_CONTEXT",
] as const;
