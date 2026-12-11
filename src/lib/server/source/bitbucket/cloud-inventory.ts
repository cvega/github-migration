import { z } from "zod";
import { config } from "$lib/server/core/config";
import { discardBody, readBoundedBody } from "$lib/server/core/http/body";
import { sourceFetch } from "$lib/server/core/source-ca";
import { BITBUCKET_CLOUD_API_URL, BITBUCKET_CLOUD_REPO_SLUG } from "$lib/source/editions";
import type {
  SourceInventoryProgress,
  SourceNamespaceInventory,
  SourceProjectInventory,
} from "$lib/source/types";
import { BitbucketCloudDiscovery } from "./cloud-discovery";
import { collectCloudIdentities } from "./cloud-identities";

const repo = z.object({
  uuid: z.string().min(1),
  slug: z.string().regex(BITBUCKET_CLOUD_REPO_SLUG),
  name: z.string().min(1),
  full_name: z.string(),
  workspace: z.object({ slug: z.string() }),
  size: z.number().int().nonnegative().optional(),
  is_private: z.boolean(),
  mainbranch: z.object({ name: z.string() }).nullable(),
  updated_on: z.iso.datetime({ offset: true }).nullable(),
});
const page = z.object({ values: z.array(repo), next: z.url().optional() });
const unavailable = { kind: "unavailable", reason: "not-reported" } as const;

type CloudRepository = z.infer<typeof repo>;
type Transport = (req: Request, init: RequestInit) => Promise<Response>;
const MAX_REPOSITORIES = 10000;

/** The inventory record for one listed repository; Cloud reports only the Git size. */
function projectFromRepository(item: CloudRepository): SourceProjectInventory {
  return {
    provider: "bitbucket-server",
    path: item.full_name,
    sourceId: item.uuid,
    name: item.name,
    visibility: item.is_private ? "private" : "public",
    archived: false,
    defaultBranch: item.mainbranch?.name ?? null,
    lastActivityAt: item.updated_on,
    repositorySizeBytes:
      item.size === undefined ? unavailable : { kind: "exact", value: item.size },
    storageSizeBytes: unavailable,
    lfsObjectsSizeBytes: unavailable,
    packagesSizeBytes: unavailable,
    wikiSizeBytes: unavailable,
    uploadsSizeBytes: unavailable,
    jobArtifactsSizeBytes: unavailable,
    pipelineArtifactsSizeBytes: unavailable,
    snippetsSizeBytes: unavailable,
    containerRegistrySizeBytes: unavailable,
  };
}

/**
 * Accumulates listed repositories, refusing the whole inventory when any entry is
 * outside the workspace, repeats a path or ID, or exceeds the repository limit.
 */
class InventoryProjects {
  readonly projects: SourceProjectInventory[] = [];
  readonly #paths = new Set<string>();
  readonly #ids = new Set<string>();

  constructor(private readonly namespace: string) {}

  add(item: CloudRepository): void {
    if (
      item.workspace.slug !== this.namespace ||
      item.full_name !== `${this.namespace}/${item.slug}` ||
      this.#paths.has(item.full_name) ||
      this.#ids.has(item.uuid) ||
      this.projects.length >= MAX_REPOSITORIES
    )
      throw new Error("Invalid Bitbucket Cloud repository inventory");
    this.#paths.add(item.full_name);
    this.#ids.add(item.uuid);
    this.projects.push(projectFromRepository(item));
  }
}

/** Fetch and parse one Cloud API page, bounded in time and size. */
async function fetchJson(request: Request, transport: Transport, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(30_000);
  const res = await transport(request, {
    signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
  });
  if (!res.ok) {
    await discardBody(res);
    throw Object.assign(new Error("Bitbucket Cloud repository list failed"), {
      status: res.status,
    });
  }
  return JSON.parse(
    await readBoundedBody(res, 8 * 1024 ** 2, () => new Error("Repository list too large")),
  ) as unknown;
}

export async function cloudBranchesReadable(workspace: string, repo: string, signal: AbortSignal) {
  if (!BITBUCKET_CLOUD_REPO_SLUG.test(repo)) return false;
  const scoped = new BitbucketCloudDiscovery(config.sources.bitbucket.cloudCredentials());
  const request = new Request(
    `${BITBUCKET_CLOUD_API_URL}/repositories/${workspace}/${repo}/refs/branches?pagelen=1`,
    { headers: scoped.headers(workspace), redirect: "error" },
  );
  const page = await fetchJson(request, sourceFetch(BITBUCKET_CLOUD_API_URL), signal);
  return z.object({ values: z.array(z.unknown()) }).safeParse(page).success;
}

const workspacePage = z.object({
  values: z.array(z.object({ workspace: z.object({ slug: z.string() }) })),
  next: z.string().optional(),
});

export async function cloudWorkspacePage(cursor: number, limit: number, signal: AbortSignal) {
  const settings = config.sources.bitbucket;
  const key = settings.cloudWorkspace();
  const host = new URL(BITBUCKET_CLOUD_API_URL).host;
  if (key) return { host, entries: cursor === 0 ? [{ key, name: key }] : [], next: null };
  const client = new BitbucketCloudDiscovery(settings.cloudCredentials());
  const request = client.workspaceListRequest(cursor + 1, limit);
  const data = workspacePage.parse(
    await fetchJson(request, sourceFetch(BITBUCKET_CLOUD_API_URL), signal),
  );
  return {
    host,
    entries: data.values.map(({ workspace: { slug } }) => ({ key: slug, name: slug })),
    next: data.next ? cursor + 1 : null,
  };
}

export class CloudInventoryClient {
  readonly apiUrl = BITBUCKET_CLOUD_API_URL;
  #calls = 0;
  getApiCalls() {
    return this.#calls;
  }
  async identities(
    inventory: SourceNamespaceInventory,
    { signal }: { signal?: AbortSignal },
    transport: Transport = sourceFetch(BITBUCKET_CLOUD_API_URL),
  ) {
    const settings = config.sources.bitbucket;
    const scoped = new BitbucketCloudDiscovery(settings.cloudCredentials());
    return collectCloudIdentities(
      inventory,
      async (url, path) => {
        if (
          settings.edition() !== "cloud" ||
          url.origin !== "https://api.bitbucket.org" ||
          url.pathname !== path ||
          url.username ||
          url.password ||
          url.hash
        )
          throw new Error("Invalid Bitbucket Cloud identity request");
        const request = new Request(url, {
          redirect: "error",
          headers: scoped.headers(inventory.namespace),
        });
        this.#calls++;
        return fetchJson(request, transport, signal);
      },
      signal,
    );
  }
  async inventory(
    namespace: string,
    options: { signal?: AbortSignal; onProgress?: (progress: SourceInventoryProgress) => void },
    transport: Transport = sourceFetch(BITBUCKET_CLOUD_API_URL),
  ): Promise<SourceNamespaceInventory> {
    const settings = config.sources.bitbucket;
    if (settings.edition() !== "cloud") throw new Error("Bitbucket Cloud is not active");
    const client = new BitbucketCloudDiscovery(settings.cloudCredentials());
    const listed = new InventoryProjects(namespace);
    let next: string | undefined;
    do {
      // The discovery client refuses a continuation outside the workspace before it is sent.
      const request = client.request(namespace, next);
      this.#calls++;
      const data = page.parse(await fetchJson(request, transport, options.signal));
      for (const item of data.values) listed.add(item);
      options.onProgress?.({
        provider: "bitbucket-server",
        namespace,
        discovered: listed.projects.length,
        page: this.#calls,
      });
      next = data.next;
    } while (next);
    return {
      version: 1,
      provider: "bitbucket-server",
      sourceApiUrl: this.apiUrl,
      namespace,
      projectCount: { kind: "exact", value: listed.projects.length },
      projects: listed.projects,
    };
  }
}
