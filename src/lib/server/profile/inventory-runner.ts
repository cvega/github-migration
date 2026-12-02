import { publicFailureMessage, safeErrorReason } from "$lib/server/core/safe-error";
import type {
  BitbucketProfileEnrichment,
  GitLabProfileEnrichment,
  SourceInventoryProgress,
  SourceNamespaceInventory,
} from "$lib/source/types";
import type { RepositoryIdentities } from "./collection/identity-records";
import { failProfileInventoryRun, settleProfileInventoryRun } from "./database/inventories";
import { createProfileRun, getProfileRun } from "./database/runs";
import type { ProfileRun } from "./types";

export interface InventoryProfileClient {
  apiUrl: string;
  getApiCalls(): number;
}

export interface InventoryProfileInput {
  id: string;
  namespace: string;
  runAlreadyCreated?: boolean;
  signal?: AbortSignal;
}

type SourceProfileEnrichment = GitLabProfileEnrichment | BitbucketProfileEnrichment;

interface InventoryRunnerDeps<Client extends InventoryProfileClient> {
  discover(
    client: Client,
    namespace: string,
    options: { onProgress?: (progress: SourceInventoryProgress) => void; signal?: AbortSignal },
  ): Promise<SourceNamespaceInventory>;
  enrich?(
    client: Client,
    inventory: SourceNamespaceInventory,
    options: { signal?: AbortSignal },
  ): Promise<SourceProfileEnrichment>;
  collectIdentities?(
    client: Client,
    inventory: SourceNamespaceInventory,
    options: { signal?: AbortSignal },
  ): Promise<ReadonlyMap<string, RepositoryIdentities>>;
  isApiError?(error: unknown): boolean;
}

export type GitLabInventoryRunnerDeps<Client extends InventoryProfileClient> =
  InventoryRunnerDeps<Client>;
export type BitbucketInventoryRunnerDeps<Client extends InventoryProfileClient> =
  InventoryRunnerDeps<Client>;

function result(id: string): ProfileRun {
  const run = getProfileRun(id);
  if (!run) throw new Error(`Profile run '${id}' vanished after execution`);
  return run;
}

export async function runGitLabInventoryProfile<Client extends InventoryProfileClient>(
  client: Client,
  input: InventoryProfileInput,
  onProgress?: (progress: SourceInventoryProgress) => void,
  deps?: GitLabInventoryRunnerDeps<Client>,
): Promise<ProfileRun> {
  if (!deps) throw new Error("GitLab inventory runner dependencies are required");
  return runInventoryProfile(client, input, onProgress, deps, {
    sourceProvider: "gitlab",
    discoveryName: "GitLab",
    inventoryName: "GitLab",
  });
}

export async function runBitbucketInventoryProfile<Client extends InventoryProfileClient>(
  client: Client,
  input: InventoryProfileInput,
  onProgress?: (progress: SourceInventoryProgress) => void,
  deps?: BitbucketInventoryRunnerDeps<Client>,
): Promise<ProfileRun> {
  if (!deps) throw new Error("Bitbucket inventory runner dependencies are required");
  return runInventoryProfile(client, input, onProgress, deps, {
    sourceProvider: "bitbucket-server",
    discoveryName: "Bitbucket",
    inventoryName: "Bitbucket Server",
  });
}

interface InventoryProvider {
  sourceProvider: "gitlab" | "bitbucket-server";
  /** Name used in the wrong-provider discovery error. */
  discoveryName: string;
  /** Name used in the persisted failure reasons. */
  inventoryName: string;
}

async function runInventoryProfile<Client extends InventoryProfileClient>(
  client: Client,
  input: InventoryProfileInput,
  onProgress: ((progress: SourceInventoryProgress) => void) | undefined,
  deps: InventoryRunnerDeps<Client>,
  provider: InventoryProvider,
): Promise<ProfileRun> {
  const initialCalls = client.getApiCalls();
  if (!input.runAlreadyCreated)
    createProfileRun({
      id: input.id,
      sourceProvider: provider.sourceProvider,
      sourceApiUrl: client.apiUrl,
      org: input.namespace,
    });
  try {
    input.signal?.throwIfAborted();
    const inventory = await deps.discover(client, input.namespace, {
      onProgress,
      signal: input.signal,
    });
    input.signal?.throwIfAborted();
    if (inventory.provider !== provider.sourceProvider)
      throw new TypeError(
        `${provider.discoveryName} discovery returned an inventory for a different provider`,
      );
    const enrichment =
      inventory.projectCount.kind !== "unavailable" && deps.enrich
        ? await deps.enrich(client, inventory, { signal: input.signal })
        : undefined;
    input.signal?.throwIfAborted();
    const identities =
      inventory.projectCount.kind === "unavailable"
        ? undefined
        : await deps.collectIdentities?.(client, inventory, { signal: input.signal });
    input.signal?.throwIfAborted();
    settleProfileInventoryRun(
      input.id,
      inventory,
      client.getApiCalls() - initialCalls,
      undefined,
      enrichment,
      identities,
    );
  } catch (error) {
    const name = provider.inventoryName;
    const reason = deps.isApiError?.(error)
      ? safeErrorReason(error, `${name} inventory request failed`)
      : error instanceof TypeError || (error instanceof Error && error.name === "ZodError")
        ? `${name} inventory response was invalid`
        : publicFailureMessage(error, `${name} inventory profiling failed`);
    failProfileInventoryRun(input.id, reason, client.getApiCalls() - initialCalls);
  }
  return result(input.id);
}
