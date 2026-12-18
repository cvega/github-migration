import type { MigrationTargetProfile } from "$lib/migration-target";
import type { Hosting } from "$lib/server/core/config/hosting";
import { config } from "./config";
import { type ConfigIssue, collectConfigIssues } from "./config-issue";
import {
  type ExporterSandboxPolicy,
  exporterSandboxChecks,
  getExporterSandboxPolicy,
} from "./exporter-sandbox";
import { getMigrationTargetProfile } from "./targets";

export interface GhesTargetConnectionConfig {
  profile: MigrationTargetProfile & { platform: "ghes" };
  siteAdminUsername: string;
  siteAdminToken: string;
  sshHost: string;
  sshPort: number;
  sshUsername: string;
  sshPrivateKey: string;
  sshHostFingerprint: string;
  remoteDirectory: string;
}

interface GhesExporterConfig extends GhesTargetConnectionConfig {
  exporterRuntime: string;
  exporterImage: string;
  exporterArchiveVolume: string;
  archiveDirectory: string;
  sandbox: ExporterSandboxPolicy;
}

export interface GhesTargetExecutionConfig extends GhesExporterConfig {
  gitlabUsername: string;
  gitlabToken: string;
}

export interface BitbucketGhesTargetExecutionConfig extends GhesExporterConfig {
  bitbucketUsername: string;
  bitbucketPassword: string;
}

const ghes = config.targets.ghes;

function ghesProfile(profileId?: string): MigrationTargetProfile & { platform: "ghes" } {
  const effectiveProfileId = profileId?.trim() || ghes.id();
  const profile = getMigrationTargetProfile(effectiveProfileId);
  if (profile?.platform !== "ghes") {
    throw new TypeError(`GHES target profile '${effectiveProfileId}' is not configured`);
  }
  return profile as MigrationTargetProfile & { platform: "ghes" };
}

export function getGhesTargetConnectionConfig(profileId?: string): GhesTargetConnectionConfig {
  const profile = ghesProfile(profileId);
  return {
    profile,
    siteAdminUsername: ghes.adminUsername(),
    siteAdminToken: ghes.adminToken(),
    sshHost: ghes.sshHost() || new URL(profile.webUrl).hostname,
    sshPort: ghes.sshPort(),
    sshUsername: ghes.sshUsername(),
    sshPrivateKey: ghes.sshPrivateKey(),
    sshHostFingerprint: ghes.sshHostFingerprint(),
    remoteDirectory: ghes.remoteDirectory(),
  };
}

function getExporterConfig(): Pick<
  GhesExporterConfig,
  "exporterRuntime" | "exporterArchiveVolume" | "archiveDirectory" | "sandbox"
> {
  return {
    exporterRuntime: config.exporter.runtime(),
    exporterArchiveVolume: config.exporter.archiveVolume(),
    archiveDirectory: config.archive.directory(),
    sandbox: getExporterSandboxPolicy(),
  };
}

const gitlabSettings = {
  exporterImage: () => config.exporter.gitlabImage(),
  gitlabUsername: (hosting?: Hosting) => config.sources.gitlab.requiredUsername(hosting),
  gitlabToken: (hosting?: Hosting) => config.sources.gitlab.requiredToken(hosting),
};

const bitbucketSettings = {
  exporterImage: () => config.exporter.bitbucketImage(),
  bitbucketUsername: () => config.sources.bitbucket.requiredUsername(),
  bitbucketPassword: () => config.sources.bitbucket.requiredPassword(),
};

/** Exporter settings each GHES source needs beyond the shared appliance and exporter settings. */
const EXPORTER_SOURCE_SETTINGS = {
  gitlab: gitlabSettings,
  "bitbucket-server": bitbucketSettings,
} as const;

export function getGhesTargetExecutionConfig(
  profileId?: string,
  hosting?: Hosting,
): GhesTargetExecutionConfig {
  return {
    ...getGhesTargetConnectionConfig(profileId),
    ...getExporterConfig(),
    exporterImage: gitlabSettings.exporterImage(),
    gitlabUsername: gitlabSettings.gitlabUsername(hosting),
    gitlabToken: gitlabSettings.gitlabToken(hosting),
  };
}

export function getBitbucketGhesTargetExecutionConfig(
  profileId?: string,
): BitbucketGhesTargetExecutionConfig {
  return {
    ...getGhesTargetConnectionConfig(profileId),
    ...getExporterConfig(),
    exporterImage: bitbucketSettings.exporterImage(),
    bitbucketUsername: bitbucketSettings.bitbucketUsername(),
    bitbucketPassword: bitbucketSettings.bitbucketPassword(),
  };
}

/**
 * Explain why GHES execution is not configured for a source provider. Issues
 * name settings and fixed rules only, never configured values; an empty list
 * means the same loaders used at execution time accept the configuration.
 */
export function getGhesTargetConfigIssues(
  profileId?: string,
  sourceProvider: "gitlab" | "bitbucket-server" = "gitlab",
  hosting?: Hosting,
): ConfigIssue[] {
  return [
    ...getGhesArchiveConfigIssues(profileId),
    ...collectConfigIssues([
      config.exporter.runtime,
      config.exporter.archiveVolume,
      ...exporterSandboxChecks,
      ...Object.values(EXPORTER_SOURCE_SETTINGS[sourceProvider]).map((read) => () => read(hosting)),
    ]),
  ];
}

export function getGhesArchiveConfigIssues(profileId: string | undefined): ConfigIssue[] {
  return collectConfigIssues([
    () => ghesProfile(profileId),
    ghes.adminUsername,
    ghes.adminToken,
    ghes.sshPort,
    ghes.sshPrivateKey,
    ghes.sshHostFingerprint,
    ghes.runner,
    ghes.remoteDirectory,
    config.archive.directory,
  ]);
}
