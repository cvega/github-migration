import { json } from "@sveltejs/kit";
import { getFormDefaults, isCredentialOverrideAllowed } from "$lib/server/core/auth";
import { recordOperatorAuditEvent } from "$lib/server/core/auth/audit";
import { config } from "$lib/server/core/config";
import {
  type CredentialScopeInput,
  getInputSourceProvider,
  validateCredentialScope,
} from "$lib/server/core/credential-scope";
import { normalizeGitHubApiUrl, sourceTlsPolicyError } from "$lib/server/core/github";
import { getMigrationTargetProfile } from "$lib/server/core/targets";
import { resolveEffectiveSourceApiUrl } from "$lib/server/migrate/ports/source-runtime";
import {
  getSourceProviderAdapter,
  type SourceProvider,
  type SourceProviderAdapter,
} from "$lib/source-provider";
import { getServerSourceProviderAdapter } from "./adapters/source-providers";
import { getMigrationCapability } from "./capabilities";
import { parseJsonBody } from "./request-body";

function allowedRequestSourceApiUrls(): Set<string> {
  const configured = getFormDefaults().sourceApiUrl;
  const candidates = [
    "https://api.github.com",
    configured,
    ...config.sources.github.allowedApiUrls(),
  ];
  const allowed = new Set<string>();
  for (const candidate of candidates) {
    try {
      allowed.add(normalizeGitHubApiUrl(candidate));
    } catch {
      // Invalid administrator entries do not widen outbound access.
    }
  }
  return allowed;
}

type AuthCredentials = CredentialScopeInput;

type AdmissionAudit = { locals: App.Locals; resourceType: "migration" | "batch" };

type BodyValidator<T> = (
  data: Record<string, unknown>,
) => { ok: true; value: T } | { ok: false; error: string };

export async function parseValidatedBody<T>(
  request: Request,
  validate: BodyValidator<T>,
): Promise<{ body: T } | { errorResponse: Response }> {
  const parsed = await parseJsonBody(request);
  if ("error" in parsed) {
    return { errorResponse: json({ error: parsed.error }, { status: parsed.status }) };
  }
  const result = validate(parsed.data);
  if (!result.ok) {
    return { errorResponse: json({ error: result.error }, { status: 400 }) };
  }
  return { body: result.value };
}

export async function parseAuthenticatedBody<T extends AuthCredentials>(
  request: Request,
  validate: BodyValidator<T>,
  audit?: AdmissionAudit,
): Promise<{ body: T } | { errorResponse: Response }> {
  const parsed = await parseValidatedBody(request, validate);
  if ("errorResponse" in parsed) return parsed;
  const admission = checkMigrationAdmission(parsed.body, audit);
  if (!admission.admitted) {
    return { errorResponse: json({ error: admission.message }, { status: 400 }) };
  }
  return parsed;
}

/** Why a migration or batch was not admitted; each cause is one named rule below. */
type AdmissionCause =
  | "route-paused"
  | "credential-override-disabled"
  | "source-credentials-server-only"
  | "source-option-unsupported"
  | "target-credentials-server-only"
  | "source-url-invalid"
  | "source-tls-not-allowed"
  | "route-not-ready"
  | "credential-scope"
  | "source-url-not-allowed";

type MigrationAdmission =
  | { admitted: true }
  | { admitted: false; cause: AdmissionCause; message: string };

type Rejection = { cause: AdmissionCause; message: string };

interface AdmissionRequest {
  input: CredentialScopeInput;
  provider: SourceProvider;
  adapter: SourceProviderAdapter;
  targetProfileId: string | undefined;
  targetsGhes: boolean;
  hasRequestSourceCredentials: boolean;
  hasRequestTargetCredentials: boolean;
}

interface ResolvedAdmissionRequest extends AdmissionRequest {
  sourceApiUrl: string;
}

function rejection(cause: AdmissionCause, message: string | null): Rejection | null {
  return message === null ? null : { cause, message };
}

/** A paused route is never admitted, whatever else the request says. */
function pausedRoute({ adapter, targetsGhes }: AdmissionRequest): Rejection | null {
  const route = adapter.ghes;
  return targetsGhes && route.status === "paused" ? rejection("route-paused", route.reason) : null;
}

function credentialOverride(request: AdmissionRequest): Rejection | null {
  if (isCredentialOverrideAllowed()) return null;
  if (!request.hasRequestSourceCredentials && !request.hasRequestTargetCredentials) return null;
  return rejection(
    "credential-override-disabled",
    "Credential override is disabled — use the server-configured credentials",
  );
}

function serverOnlySourceCredentials({
  adapter,
  hasRequestSourceCredentials,
}: AdmissionRequest): Rejection | null {
  if (adapter.capabilities.requestSourceCredentials || !hasRequestSourceCredentials) return null;
  return rejection(
    "source-credentials-server-only",
    `${adapter.presentation.shortName} source credentials must be configured on the server`,
  );
}

type SourceOptionSupport = (adapter: SourceProviderAdapter) => boolean;

/** Source options that only some providers' importers understand. */
const SOURCE_OPTION_SUPPORT: ReadonlyArray<[keyof CredentialScopeInput, SourceOptionSupport]> = [
  ["noSslVerify", (adapter) => adapter.capabilities.sourceTlsBypass],
  ["lockSource", (adapter) => adapter.sourceArchiveOptions],
  ["archiveSource", (adapter) => adapter.sourceArchiveOptions],
  ["directPassthrough", (adapter) => adapter.capabilities.directPassthrough],
  ["gitArchivePath", (adapter) => adapter.sourceArchiveOptions],
  ["metadataArchivePath", (adapter) => adapter.sourceArchiveOptions],
];

function unsupportedSourceOption({ adapter, input }: AdmissionRequest): Rejection | null {
  const unsupported = SOURCE_OPTION_SUPPORT.some(
    ([option, supported]) => input[option] && !supported(adapter),
  );
  if (!unsupported) return null;
  return rejection(
    "source-option-unsupported",
    `${adapter.presentation.shortName} migrations do not support GitHub source archive, lock, passthrough, or SSL override options`,
  );
}

function serverOnlyGhesTargetCredentials(request: AdmissionRequest): Rejection | null {
  if (!request.targetsGhes || !request.hasRequestTargetCredentials) return null;
  return rejection(
    "target-credentials-server-only",
    "GHES target credentials must be configured on the server",
  );
}

function sourceTlsOverride({ input, sourceApiUrl }: ResolvedAdmissionRequest): Rejection | null {
  return input.noSslVerify
    ? rejection("source-tls-not-allowed", sourceTlsPolicyError(sourceApiUrl))
    : null;
}

function routeReadiness(request: ResolvedAdmissionRequest): Rejection | null {
  const capability = getMigrationCapability(request.provider, request.targetProfileId ?? "ghec", {
    sourceAuthProvided:
      request.adapter.capabilities.requestSourceCredentials && request.hasRequestSourceCredentials,
    targetAuthProvided: !request.targetsGhes && request.hasRequestTargetCredentials,
  });
  if (capability.status === "ready") return null;
  return rejection(
    "route-not-ready",
    capability.reasons[0]?.message ?? "Migration path is not available",
  );
}

function credentialScope({ input }: ResolvedAdmissionRequest): Rejection | null {
  return rejection("credential-scope", validateCredentialScope(input));
}

/**
 * Request credentials may reach only administrator-approved sources; server
 * credentials only the source they were configured for.
 */
function allowedSourceUrl(request: ResolvedAdmissionRequest): Rejection | null {
  const { adapter, provider, sourceApiUrl } = request;
  if (adapter.capabilities.requestSourceCredentials && request.hasRequestSourceCredentials) {
    return allowedRequestSourceApiUrls().has(sourceApiUrl)
      ? null
      : rejection(
          "source-url-not-allowed",
          "Source API URL is not in the administrator-approved source allowlist",
        );
  }
  return rejection(
    "source-url-not-allowed",
    getServerSourceProviderAdapter(provider).configuredSourceUrlError(sourceApiUrl),
  );
}

/** Rules that hold before the source URL is resolved, in the order they are reported. */
const REQUEST_RULES = [
  pausedRoute,
  credentialOverride,
  serverOnlySourceCredentials,
  unsupportedSourceOption,
  serverOnlyGhesTargetCredentials,
];

/** Rules that need the resolved source URL, in the order they are reported. */
const RESOLVED_REQUEST_RULES = [
  sourceTlsOverride,
  routeReadiness,
  credentialScope,
  allowedSourceUrl,
];

function admissionRequest(input: CredentialScopeInput): AdmissionRequest {
  const provider = getInputSourceProvider(input);
  const targetProfileId =
    typeof input.targetProfileId === "string" ? input.targetProfileId : undefined;
  return {
    input,
    provider,
    adapter: getSourceProviderAdapter(provider),
    targetProfileId,
    targetsGhes: getMigrationTargetProfile(targetProfileId)?.platform === "ghes",
    hasRequestSourceCredentials: Boolean(input.sourceToken || input.sourceApp),
    hasRequestTargetCredentials: Boolean(input.targetToken || input.targetApp),
  };
}

function firstRejection<T>(rules: ReadonlyArray<(request: T) => Rejection | null>, request: T) {
  for (const rule of rules) {
    const result = rule(request);
    if (result) return result;
  }
  return null;
}

function resolvedRejection(request: AdmissionRequest): Rejection | null {
  let sourceApiUrl: string;
  try {
    sourceApiUrl = resolveEffectiveSourceApiUrl(request.input);
  } catch {
    return { cause: "source-url-invalid", message: "Source API URL is invalid" };
  }
  return firstRejection(RESOLVED_REQUEST_RULES, { ...request, sourceApiUrl });
}

function recordPausedStart(request: AdmissionRequest, audit: AdmissionAudit): void {
  recordOperatorAuditEvent(audit.locals, {
    action: `${audit.resourceType}.start_blocked`,
    resourceType: audit.resourceType,
    metadata: { sourceProvider: request.provider, targetPlatform: "ghes", reason: "route-paused" },
  });
}

/**
 * Decide whether a migration or batch request may start: the route is open, the
 * credentials, options and source URL are allowed for its provider and target,
 * the route is ready, and the server-credential scope covers every repository.
 */
export function checkMigrationAdmission(
  input: CredentialScopeInput,
  audit?: AdmissionAudit,
): MigrationAdmission {
  const request = admissionRequest(input);
  const rejected = firstRejection(REQUEST_RULES, request) ?? resolvedRejection(request);
  if (!rejected) return { admitted: true };
  if (audit && rejected.cause === "route-paused") recordPausedStart(request, audit);
  return { admitted: false, ...rejected };
}

/** The admission rejection message, or null when the request is admitted. */
export function validateAuthAvailable(
  creds: CredentialScopeInput,
  audit?: AdmissionAudit,
): string | null {
  const admission = checkMigrationAdmission(creds, audit);
  return admission.admitted ? null : admission.message;
}
