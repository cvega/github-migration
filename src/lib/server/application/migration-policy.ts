import {
  type CredentialScopeInput,
  getInputSourceProvider,
  validateCredentialScope,
} from "$lib/server/core/credential-scope";
import { sourceTlsPolicyError } from "$lib/server/core/github";
import { getMigrationTargetProfile } from "$lib/server/core/targets";
import { resolveEffectiveSourceApiUrl } from "$lib/server/migrate/ports/source-runtime";
import { LoopbackSourceError } from "$lib/source/url";
import {
  getSourceProviderAdapter,
  type SourceProvider,
  type SourceProviderAdapter,
} from "$lib/source-provider";
import { getMigrationCapability } from "./capabilities";
import { type OperationResult, operationResult } from "./operation-result";
import { parseJsonBody } from "./request-body";

type AuthCredentials = CredentialScopeInput;

type BodyValidator<T> = (
  data: Record<string, unknown>,
) => { ok: true; value: T } | { ok: false; error: string };

export async function parseValidatedBody<T>(
  request: Request,
  validate: BodyValidator<T>,
): Promise<{ body: T } | { failure: OperationResult<{ error: string }> }> {
  const parsed = await parseJsonBody(request);
  if ("error" in parsed) {
    return { failure: operationResult({ error: parsed.error }, { status: parsed.status }) };
  }
  const result = validate(parsed.data);
  if (!result.ok) {
    return { failure: operationResult({ error: result.error }, { status: 400 }) };
  }
  return { body: result.value };
}

export async function parseAuthenticatedBody<T extends AuthCredentials>(
  request: Request,
  validate: BodyValidator<T>,
): Promise<{ body: T } | { failure: OperationResult<{ error: string }> }> {
  const parsed = await parseValidatedBody(request, validate);
  if ("failure" in parsed) return parsed;
  const admission = checkMigrationAdmission(parsed.body);
  if (!admission.admitted) {
    return { failure: operationResult({ error: admission.message }, { status: 400 }) };
  }
  return parsed;
}

/** Why a migration or batch was not admitted; each cause is one named rule below. */
type AdmissionCause =
  | "source-option-unsupported"
  | "target-credentials-server-only"
  | "source-url-invalid"
  | "source-tls-not-allowed"
  | "route-not-ready"
  | "credential-scope";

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
  hasRequestTargetCredentials: boolean;
}

interface ResolvedAdmissionRequest extends AdmissionRequest {
  sourceApiUrl: string;
}

function rejection(cause: AdmissionCause, message: string | null): Rejection | null {
  return message === null ? null : { cause, message };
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
    sourceApiUrl: request.sourceApiUrl,
    targetAuthProvided: !request.targetsGhes && request.hasRequestTargetCredentials,
  });
  if (capability.status === "ready") return null;
  return rejection(
    "route-not-ready",
    capability.reasons[0]?.message ?? "Migration path is not available",
  );
}

function credentialScope({ input, sourceApiUrl }: ResolvedAdmissionRequest): Rejection | null {
  return rejection("credential-scope", validateCredentialScope({ ...input, sourceApiUrl }));
}

/** Rules that hold before the source URL is resolved, in the order they are reported. */
const REQUEST_RULES = [unsupportedSourceOption, serverOnlyGhesTargetCredentials];

/** Rules that need the resolved source URL, in the order they are reported. */
const RESOLVED_REQUEST_RULES = [sourceTlsOverride, routeReadiness, credentialScope];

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
  } catch (error) {
    return {
      cause: "source-url-invalid",
      message: error instanceof LoopbackSourceError ? error.message : "Source API URL is invalid",
    };
  }
  return firstRejection(RESOLVED_REQUEST_RULES, { ...request, sourceApiUrl });
}

/**
 * Decide whether a migration or batch request may start: the credentials,
 * options and source URL are allowed for its provider and target, the route is
 * ready, and the server-credential scope covers every repository.
 */
export function checkMigrationAdmission(input: CredentialScopeInput): MigrationAdmission {
  const request = admissionRequest(input);
  const rejected = firstRejection(REQUEST_RULES, request) ?? resolvedRejection(request);
  if (!rejected) return { admitted: true };
  return { admitted: false, ...rejected };
}

/** The admission rejection message, or null when the request is admitted. */
export function validateAuthAvailable(creds: CredentialScopeInput): string | null {
  const admission = checkMigrationAdmission(creds);
  return admission.admitted ? null : admission.message;
}
