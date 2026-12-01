import { z } from "zod";
import { identityCountsSchema, numericObservationSchema } from "$lib/source/numeric-observation";
import type { SourceNamespaceInventory, SourceProjectInventory } from "$lib/source/types";
import {
  getSourceProviderAdapter,
  SOURCE_PROVIDERS,
  type SourceProvider,
} from "$lib/source-provider";
import { bitbucketProjectDetails } from "./provider-details";
import { createUniqueProjectCheck } from "./unique-projects";
import { assertPersistableSourceApiUrl } from "./url";

export type {
  SourceInventoryProgress,
  SourceNamespaceInventory,
  SourceProjectInventory,
} from "$lib/source/types";

export const MAX_SOURCE_INVENTORY_PROJECTS = 10_000;

export function assertSourceInventoryProjectLimit(
  provider: SourceProvider,
  projectCount: number,
): void {
  const limit = getSourceProviderAdapter(provider).inventoryProjectLimit;
  if (limit === null) {
    throw new TypeError(`${provider} is not registered as an inventory provider`);
  }
  if (projectCount > limit) {
    throw new RangeError(`${provider} inventory exceeds the ${limit}-project collection limit`);
  }
}

const optionalWebUrl = z
  .string()
  .max(2_048)
  .refine((value) => {
    try {
      const url = new URL(value);
      return (
        (url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password
      );
    } catch {
      return false;
    }
  }, "must be an HTTP(S) URL without credentials");

const sourceProjectProviderDetailsSchema = z.discriminatedUnion("provider", [
  z
    .object({
      provider: z.literal("gitlab"),
      commitCount: numericObservationSchema.optional(),
      webUrl: optionalWebUrl.optional(),
      description: z.string().max(10_000).nullable().optional(),
      topics: z.array(z.string().min(1).max(255)).max(100).optional(),
      emptyRepository: z.boolean().optional(),
      forkedFromPath: z.string().min(1).max(2_048).optional(),
      features: z
        .object({
          issues: z.boolean().optional(),
          mergeRequests: z.boolean().optional(),
          wiki: z.boolean().optional(),
          snippets: z.boolean().optional(),
          containerRegistry: z.boolean().optional(),
        })
        .strict()
        .optional(),
    })
    .strict(),
  z
    .object({
      provider: z.literal("bitbucket-server"),
      webUrl: optionalWebUrl.optional(),
      description: z.string().max(10_000).nullable().optional(),
      scmId: z.string().min(1).max(255).optional(),
      forkable: z.boolean().optional(),
      rootLfsRules: z.enum(["found", "none", "unknown"]).optional(),
      forkedFromPath: z.string().min(1).max(2_048).optional(),
      state: z.string().min(1).max(255).optional(),
    })
    .strict(),
]);

const sourceProjectInventorySchema = z
  .object({
    provider: z.enum(SOURCE_PROVIDERS),
    identityCounts: identityCountsSchema.optional(),
    sourceId: z.string().min(1).max(255),
    path: z.string().min(1).max(2_048),
    name: z.string().min(1).max(255),
    visibility: z.enum(["public", "private", "internal"]),
    archived: z.boolean(),
    defaultBranch: z.string().max(255).nullable(),
    lastActivityAt: z.string().datetime({ offset: true }).nullable(),
    repositorySizeBytes: numericObservationSchema,
    storageSizeBytes: numericObservationSchema,
    lfsObjectsSizeBytes: numericObservationSchema,
    packagesSizeBytes: numericObservationSchema,
    wikiSizeBytes: numericObservationSchema,
    uploadsSizeBytes: numericObservationSchema,
    jobArtifactsSizeBytes: numericObservationSchema,
    pipelineArtifactsSizeBytes: numericObservationSchema,
    snippetsSizeBytes: numericObservationSchema,
    containerRegistrySizeBytes: numericObservationSchema,
    providerDetails: sourceProjectProviderDetailsSchema.optional(),
  })
  .strict();

const sourceNamespaceInventoryShape = z
  .object({
    version: z.literal(1),
    provider: z.enum(SOURCE_PROVIDERS),
    sourceApiUrl: z.string().min(1).max(2_048),
    namespace: z.string().min(1).max(2_048),
    projectCount: numericObservationSchema,
    identityCounts: z
      .object({ all: identityCountsSchema, direct: identityCountsSchema })
      .strict()
      .optional(),
    projects: z.array(sourceProjectInventorySchema).max(MAX_SOURCE_INVENTORY_PROJECTS),
  })
  .strict();

type ShapedNamespaceInventory = z.output<typeof sourceNamespaceInventoryShape>;
type SourceProviderAdapter = ReturnType<typeof getSourceProviderAdapter>;

function addInventoryIssue(
  context: z.RefinementCtx,
  path: (string | number)[],
  message: string,
): void {
  context.addIssue({ code: "custom", path, message });
}

/** A count that is known must match the captured projects; an unknown count captures none. */
function checkInventoryTotals(
  inventory: ShapedNamespaceInventory,
  adapter: SourceProviderAdapter,
  context: z.RefinementCtx,
): void {
  if (!adapter.isValidNamespace(inventory.namespace)) {
    addInventoryIssue(context, ["namespace"], "is not valid for the provider");
  }
  if (
    adapter.inventoryProjectLimit === null ||
    inventory.projects.length > adapter.inventoryProjectLimit
  ) {
    addInventoryIssue(context, ["projects"], "exceeds the provider inventory project limit");
  }
  if (
    inventory.projectCount.kind !== "unavailable" &&
    inventory.projectCount.value !== inventory.projects.length
  ) {
    addInventoryIssue(context, ["projectCount"], "must equal the number of projects");
  }
  if (inventory.projectCount.kind === "unavailable" && inventory.projects.length > 0) {
    addInventoryIssue(context, ["projects"], "must be empty when the project count is unavailable");
  }
}

/** Every project must come from the inventory's provider and lie inside its namespace. */
function checkInventoryProject(
  project: ShapedNamespaceInventory["projects"][number],
  index: number,
  inventory: ShapedNamespaceInventory,
  adapter: SourceProviderAdapter,
  context: z.RefinementCtx,
): void {
  if (project.provider !== inventory.provider) {
    addInventoryIssue(
      context,
      ["projects", index, "provider"],
      "must match the inventory provider",
    );
  }
  if (project.providerDetails && project.providerDetails.provider !== project.provider) {
    addInventoryIssue(
      context,
      ["projects", index, "providerDetails", "provider"],
      "must match the project provider",
    );
  }
  if (!getSourceProviderAdapter(project.provider).isValidProjectPath(project.path)) {
    addInventoryIssue(
      context,
      ["projects", index, "path"],
      "is not a valid project path for the provider",
    );
  }
  if (!adapter.isProjectInNamespace(project.path, inventory.namespace)) {
    addInventoryIssue(
      context,
      ["projects", index, "path"],
      "must belong to the inventory namespace",
    );
  }
}

const sourceNamespaceInventorySchema = sourceNamespaceInventoryShape.superRefine(
  (inventory, context) => {
    const adapter = getSourceProviderAdapter(inventory.provider);
    checkInventoryTotals(inventory, adapter, context);
    const checkUniqueProject = createUniqueProjectCheck(context);
    for (const [index, project] of inventory.projects.entries()) {
      checkInventoryProject(project, index, inventory, adapter, context);
      checkUniqueProject(project, index);
    }
  },
);

export function parseSourceNamespaceInventory(
  value: unknown,
  validateUrl: (url: string, provider: SourceProvider) => void = assertPersistableSourceApiUrl,
): SourceNamespaceInventory {
  const parsed = sourceNamespaceInventorySchema.parse(value);
  validateUrl(parsed.sourceApiUrl, parsed.provider);
  return parsed;
}

/**
 * Project details in the form they are stored: a Bitbucket project always
 * records whether root LFS rules were checked, defaulting to `unknown`.
 */
export function storedProviderDetails(
  project: SourceProjectInventory,
): SourceProjectInventory["providerDetails"] {
  if (project.provider !== "bitbucket-server") return project.providerDetails;
  const bitbucket = bitbucketProjectDetails(project.providerDetails);
  return {
    ...bitbucket,
    provider: "bitbucket-server",
    rootLfsRules: bitbucket?.rootLfsRules ?? "unknown",
  };
}

export function parseSourceProjectInventory(value: unknown): SourceProjectInventory {
  return sourceProjectInventorySchema.parse(value);
}
