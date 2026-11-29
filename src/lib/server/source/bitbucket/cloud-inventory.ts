import { z } from "zod";
import { config } from "$lib/server/core/config";
import { discardBody, readBoundedBody } from "$lib/server/core/http/body";
import { BITBUCKET_CLOUD_API_URL, BITBUCKET_CLOUD_REPO_SLUG } from "$lib/source/editions";
import type {
  SourceInventoryProgress,
  SourceNamespaceInventory,
  SourceProjectInventory,
} from "$lib/source/types";
import { BitbucketCloudDiscovery } from "./cloud-discovery";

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

export class CloudInventoryClient {
  readonly apiUrl = BITBUCKET_CLOUD_API_URL;
  #calls = 0;
  getApiCalls() {
    return this.#calls;
  }
  async inventory(
    namespace: string,
    options: { signal?: AbortSignal; onProgress?: (progress: SourceInventoryProgress) => void },
    transport: (req: Request, init: RequestInit) => Promise<Response> = fetch,
  ): Promise<SourceNamespaceInventory> {
    const settings = config.sources.bitbucket;
    if (settings.edition() !== "cloud") throw new Error("Bitbucket Cloud is not active");
    const client = new BitbucketCloudDiscovery(settings.cloudCredentials());
    const projects: SourceProjectInventory[] = [];
    const paths = new Set<string>();
    const ids = new Set<string>();
    let next: string | undefined;
    do {
      const request = client.request(namespace, next);
      this.#calls++;
      const timeout = AbortSignal.timeout(30_000);
      const res = await transport(request, {
        signal: options.signal ? AbortSignal.any([timeout, options.signal]) : timeout,
      });
      if (!res.ok) {
        await discardBody(res);
        throw new Error("Bitbucket Cloud repository list failed");
      }
      const data = page.parse(
        JSON.parse(
          await readBoundedBody(res, 8 * 1024 ** 2, () => new Error("Repository list too large")),
        ),
      );
      for (const item of data.values) {
        if (
          item.workspace.slug !== namespace ||
          item.full_name !== `${namespace}/${item.slug}` ||
          paths.has(item.full_name) ||
          ids.has(item.uuid) ||
          projects.length >= 10000
        )
          throw new Error("Invalid Bitbucket Cloud repository inventory");
        paths.add(item.full_name);
        ids.add(item.uuid);
        projects.push({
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
        });
      }
      options.onProgress?.({
        provider: "bitbucket-server",
        namespace,
        discovered: projects.length,
        page: this.#calls,
      });
      next = data.next;
    } while (next);
    return {
      version: 1,
      provider: "bitbucket-server",
      sourceApiUrl: this.apiUrl,
      namespace,
      projectCount: { kind: "exact", value: projects.length },
      projects,
    };
  }
}
