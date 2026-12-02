import {
  describeDiscoveryFailure,
  describeEmptyDiscovery,
  describeScopeNotice,
  type EnterpriseDiscovery,
  enterpriseNamespaces,
  enterpriseSelectionError,
} from "$lib/server/application/adapters/namespace-discovery";
import {
  resolveProfileConnection,
  selectedProfileConnection,
} from "$lib/server/application/adapters/profile-connection";
import { recordOperatorAuditEvent } from "$lib/server/core/auth/audit";
import { configIssueOf } from "$lib/server/core/config-issue";
import { enqueueProfiles, profileQueueStatus } from "$lib/server/profile/database/queue";
import { isSourceProvider } from "$lib/source-provider";
import { operationResult } from "../operation-result";

export function readProfileQueue(queryParams: URLSearchParams) {
  const provider = queryParams.get("provider");
  if (!isSourceProvider(provider))
    return operationResult({ error: "Invalid provider" }, { status: 400 });
  return operationResult(profileQueueStatus(provider), {
    headers: { "cache-control": "no-store" },
  });
}

export async function queueEnterpriseProfiles(
  input: Record<string, unknown>,
  signal: AbortSignal,
  locals: App.Locals,
) {
  const { sourceProvider, scope, enterprise } = input;
  if (!isSourceProvider(sourceProvider) || scope !== "enterprise")
    return operationResult({ error: "Choose an enterprise source." }, { status: 400 });
  let connection: ReturnType<typeof resolveProfileConnection>;
  let discovery: EnterpriseDiscovery;
  try {
    const selected = selectedProfileConnection(sourceProvider, input.sourceApiUrl);
    const enterpriseError = enterpriseSelectionError(sourceProvider, enterprise, selected?.hosting);
    if (enterpriseError) return operationResult({ error: enterpriseError }, { status: 400 });
    connection = selected ?? resolveProfileConnection(sourceProvider);
    discovery = await enterpriseNamespaces(
      sourceProvider,
      signal,
      typeof enterprise === "string" ? enterprise : "",
      undefined,
      connection.hosting,
    );
  } catch (error) {
    const issue = configIssueOf(error);
    if (issue) return operationResult({ error: issue.text }, { status: 400 });
    const failure = describeDiscoveryFailure(sourceProvider, error);
    console.warn(`[profile queue] ${sourceProvider} discovery failed (${failure.log})`);
    return operationResult({ error: failure.message, reason: failure.reason }, { status: 502 });
  }
  const { keys, found, outOfScope } = discovery;
  if (keys.length === 0) {
    console.warn(
      `[profile queue] ${sourceProvider} discovery found ${found} namespaces, ${outOfScope} outside ${discovery.scopeVariable}`,
    );
    return operationResult(
      { error: describeEmptyDiscovery(sourceProvider, discovery), found, outOfScope },
      { status: 422 },
    );
  }
  const added = enqueueProfiles(sourceProvider, keys, connection.apiUrl);
  recordOperatorAuditEvent(locals, {
    action: "profile.queued",
    resourceType: "profile",
    resourceId: sourceProvider,
    metadata: { added },
  });
  return operationResult(
    {
      added,
      discovered: keys.length,
      found,
      outOfScope,
      scopeNotice: describeScopeNotice(sourceProvider, discovery),
    },
    { status: 202 },
  );
}
