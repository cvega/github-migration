import {
  type MigrationTargetProfile,
  supportsMigrationTarget,
  type TargetPlatform,
} from "$lib/migration-target";
import type { ConfigVariable } from "$lib/server/core/config/catalog";
import type { Hosting } from "$lib/server/core/config/hosting";
import { matchSourceEdition, type SourceEdition } from "$lib/source/editions";
import {
  getSourceProviderAdapter,
  SOURCE_PROVIDERS,
  type SourceProvider,
} from "$lib/source-provider";
import { isTargetAuthAvailable } from "../core/auth";
import type { ConfigIssue } from "../core/config-issue";
import { getMigrationTargetProfile, getMigrationTargetProfiles } from "../core/targets";
import {
  getServerSourceProviderAdapter,
  migrationConnectionError,
} from "./adapters/source-providers";

type CapabilityStatus = "ready" | "blocked" | "unsupported";

type CapabilityReasonCode =
  | "target-profile-not-configured"
  | "migration-route-unsupported"
  | "source-auth-missing"
  | "gitlab-archive-storage-missing"
  | "bitbucket-cloud-storage-missing"
  | "bitbucket-sftp-missing"
  | "target-auth-missing"
  | "ghes-execution-invalid";

interface CapabilityReason {
  code: CapabilityReasonCode;
  message: string;
  environment: string[];
  /** Named settings and fixed rules behind the reason; never configured values. */
  issues?: string[];
}

export interface MigrationCapability {
  sourceProvider: SourceProvider;
  sourceEdition?: SourceEdition["id"];
  targetProfileId: string;
  targetPlatform: TargetPlatform | null;
  status: CapabilityStatus;
  reasons: CapabilityReason[];
}

export interface CapabilityReport {
  migrations: MigrationCapability[];
}

export interface CapabilityContext {
  sourceApiUrl?: string;
  sourceAuthProvided?: boolean;
  targetAuthProvided?: boolean;
}

interface CapabilityLogger {
  info(message: string): void;
}

export const TARGET_AUTH_ENV: ConfigVariable[] = [
  "GHEC_TARGET_TOKEN",
  "GHEC_TARGET_APP_ID",
  "GHEC_TARGET_APP_PRIVATE_KEY",
  "GHEC_TARGET_APP_INSTALLATION_ID",
];

function configIssueReason(
  code: CapabilityReasonCode,
  summary: string,
  issues: ConfigIssue[],
): CapabilityReason {
  const texts = issues.map((issue) => issue.text);
  const variables = issues.flatMap((issue) => (issue.variable ? [issue.variable] : []));
  return {
    code,
    message: `${summary}: ${texts.join("; ")}`,
    environment: [...new Set(variables)],
    issues: texts,
  };
}

function unconfiguredTarget(
  sourceProvider: SourceProvider,
  targetProfileId: string,
): MigrationCapability {
  return {
    sourceProvider,
    targetProfileId,
    targetPlatform: null,
    status: "blocked",
    reasons: [
      {
        code: "target-profile-not-configured",
        message: `Migration target profile '${targetProfileId}' is not configured`,
        environment: ["GHES_TARGET_URL"],
      },
    ],
  };
}

function unsupportedRouteMessage(
  sourceProvider: SourceProvider,
  targetProfile: MigrationTargetProfile,
): string {
  const adapter = getSourceProviderAdapter(sourceProvider);
  return `${adapter.displayName} migrations to ${targetProfile.displayName} are not supported`;
}

function sourceAuthReason(
  sourceProvider: SourceProvider,
  context: CapabilityContext,
): CapabilityReason | null {
  const adapter = getSourceProviderAdapter(sourceProvider);
  const server = getServerSourceProviderAdapter(sourceProvider);
  const requestAuth =
    adapter.capabilities.requestSourceCredentials && context.sourceAuthProvided === true;
  if (requestAuth) return null;
  const error = context.sourceApiUrl
    ? migrationConnectionError(sourceProvider, context.sourceApiUrl)
    : null;
  if (!error && (context.sourceApiUrl || server.connection().authAvailable)) return null;
  return {
    code: "source-auth-missing",
    message: error ?? `Missing ${adapter.displayName} source authentication`,
    environment: server.sourceAuthSettings(
      context.sourceApiUrl
        ? matchSourceEdition(sourceProvider, context.sourceApiUrl)?.hosting
        : undefined,
    ),
  };
}

/** A GHEC import needs the source's archive transport and GitHub target credentials. */
function ghecExecutionReasons(
  sourceProvider: SourceProvider,
  context: CapabilityContext,
): CapabilityReason[] {
  const reasons: CapabilityReason[] = [];
  const hosting = context.sourceApiUrl
    ? matchSourceEdition(sourceProvider, context.sourceApiUrl)?.hosting
    : undefined;
  const archive = getServerSourceProviderAdapter(sourceProvider).ghecArchive(hosting);
  const archiveIssues = archive?.issues() ?? [];
  if (archive && archiveIssues.length > 0) {
    reasons.push(configIssueReason(archive.code, archive.summary, archiveIssues));
  }
  if (context.targetAuthProvided !== true && !isTargetAuthAvailable()) {
    reasons.push({
      code: "target-auth-missing",
      message: "Missing GitHub target authentication",
      environment: TARGET_AUTH_ENV,
    });
  }
  return reasons;
}

/** A GHES import runs the source's exporter and ghe-migrator, each with server settings. */
function ghesExecutionReasons(
  sourceProvider: SourceProvider,
  targetProfileId: string,
  hosting?: Hosting,
): CapabilityReason[] {
  const issues = getServerSourceProviderAdapter(sourceProvider).ghesConfigIssues?.(
    targetProfileId,
    hosting,
  );
  if (!issues?.length) return [];
  const { displayName } = getSourceProviderAdapter(sourceProvider);
  return [
    configIssueReason(
      "ghes-execution-invalid",
      `GHES migration execution is not fully configured for ${displayName}`,
      issues,
    ),
  ];
}

export function getMigrationCapability(
  sourceProvider: SourceProvider,
  targetProfileId = "ghec",
  context: CapabilityContext = {},
): MigrationCapability {
  const targetProfile = getMigrationTargetProfile(targetProfileId);
  if (!targetProfile) return unconfiguredTarget(sourceProvider, targetProfileId);
  const apiUrl =
    context.sourceApiUrl ?? getServerSourceProviderAdapter(sourceProvider).connection().apiUrl;
  const edition = matchSourceEdition(sourceProvider, apiUrl);
  const route = {
    sourceProvider,
    targetProfileId: targetProfile.id,
    targetPlatform: targetProfile.platform,
  };
  if (!supportsMigrationTarget(sourceProvider, targetProfile.platform, apiUrl || undefined)) {
    const message = unsupportedRouteMessage(sourceProvider, targetProfile);
    return {
      ...route,
      status: "unsupported",
      reasons: [{ code: "migration-route-unsupported", message, environment: [] }],
    };
  }
  const sourceAuth = sourceAuthReason(sourceProvider, context);
  const reasons = [
    ...(sourceAuth ? [sourceAuth] : []),
    ...(targetProfile.platform === "ghec"
      ? ghecExecutionReasons(sourceProvider, context)
      : ghesExecutionReasons(sourceProvider, targetProfile.id, edition?.hosting)),
  ];
  return { ...route, status: reasons.length === 0 ? "ready" : "blocked", reasons };
}

function connectionCapabilities(provider: SourceProvider, targetId: string): MigrationCapability[] {
  const adapter = getServerSourceProviderAdapter(provider);
  const routes: MigrationCapability[] = [];
  for (const hosting of ["cloud", "self-hosted"] as const) {
    if (hosting === "cloud" && !adapter.cloudConfigured()) continue;
    const { apiUrl } = adapter.connection(hosting);
    const edition = matchSourceEdition(provider, apiUrl);
    if (edition?.hosting !== hosting) continue;
    routes.push({
      ...getMigrationCapability(provider, targetId, { sourceApiUrl: apiUrl }),
      sourceEdition: edition.id,
    });
  }
  return routes.length ? routes : [getMigrationCapability(provider, targetId)];
}

export function getCapabilityReport(): CapabilityReport {
  return {
    migrations: getMigrationTargetProfiles().flatMap((target) =>
      SOURCE_PROVIDERS.flatMap((provider) => connectionCapabilities(provider, target.id)),
    ),
  };
}

export function logCapabilityReport(
  report: CapabilityReport,
  logger: CapabilityLogger = console,
): void {
  const routes = report.migrations.map((capability) => {
    const route = `${capability.sourceEdition ?? capability.sourceProvider}->${capability.targetProfileId}`;
    if (capability.status === "ready") return `${route}=ready`;
    const reasonCodes = capability.reasons
      .map((reason) =>
        reason.issues ? `${reason.code}: ${reason.issues.join("; ")}` : reason.code,
      )
      .join(",");
    return `${route}=${capability.status}(${reasonCodes})`;
  });
  logger.info(`[setup] Migration capabilities: ${routes.join("; ")}`);
}
