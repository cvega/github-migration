import { z } from "zod";
import type { ProfileInventoryMetricKey, ProfileInventorySummary } from "$lib/profile/types";
import { GITLAB_PROFILE_METRIC_KEYS } from "$lib/source/gitlab-metrics";
import {
  type GitLabApprovalPolicy,
  gitLabApprovalPolicySchema,
} from "$lib/source/gitlab-metrics/approval-rules.metric";
import {
  type GitLabMembershipScope,
  gitLabMembershipScopeSchema,
} from "$lib/source/gitlab-metrics/members.metric";
import {
  GITLAB_WEBHOOK_EVENT_CATEGORIES,
  gitLabWebhookEventCategoriesSchema,
} from "$lib/source/gitlab-webhooks";
import { identityCountsSchema, numericObservationSchema } from "$lib/source/numeric-observation";
import type {
  BitbucketProfileEnrichment,
  GitLabProfileEnrichment,
  NumericObservation,
  ProfileNumericMetric,
  SourceNamespaceInventory,
} from "$lib/source/types";

const BITBUCKET_PROFILE_METRIC_KEYS = [
  "commits",
  "pullRequests",
  "branches",
  "tags",
  "forks",
] as const;

/** Most membership scopes serialized into a summary; the rest are counted, not listed. */
export const MAX_SUMMARY_MEMBERSHIP_SCOPES = 100;

const PROFILE_INVENTORY_METRIC_KEYS = [
  ...GITLAB_PROFILE_METRIC_KEYS,
  ...BITBUCKET_PROFILE_METRIC_KEYS,
] as const;

const STORAGE_KEYS = [
  "repositorySizeBytes",
  "storageSizeBytes",
  "lfsObjectsSizeBytes",
  "packagesSizeBytes",
  "wikiSizeBytes",
  "uploadsSizeBytes",
  "jobArtifactsSizeBytes",
  "pipelineArtifactsSizeBytes",
  "snippetsSizeBytes",
  "containerRegistrySizeBytes",
] as const;

const profileInventorySummarySchema = z
  .object({
    identityCounts: identityCountsSchema.optional(),
    projectCount: numericObservationSchema,
    approvalPolicy: gitLabApprovalPolicySchema.optional(),
    membershipScopes: z
      .array(gitLabMembershipScopeSchema)
      .max(MAX_SUMMARY_MEMBERSHIP_SCOPES)
      .optional(),
    membershipScopesOmitted: z.number().int().nonnegative().optional(),
    pullMirrorProjects: numericObservationSchema.optional(),
    containerRegistryTags: numericObservationSchema.optional(),
    deployKeyAccess: z
      .object({ readOnly: numericObservationSchema, pushCapable: numericObservationSchema })
      .strict()
      .optional(),
    webhookEvents: z
      .object({
        projectWebhooks: gitLabWebhookEventCategoriesSchema,
        groupWebhooks: gitLabWebhookEventCategoriesSchema,
      })
      .strict()
      .optional(),
    projectsCaptured: z.number().int().nonnegative(),
    visibility: z
      .object({
        public: z.number().int().nonnegative(),
        private: z.number().int().nonnegative(),
        internal: z.number().int().nonnegative(),
      })
      .strict(),
    archivedProjects: z.number().int().nonnegative(),
    projectsWithoutDefaultBranch: z.number().int().nonnegative(),
    storage: z
      .object(
        Object.fromEntries(STORAGE_KEYS.map((key) => [key, numericObservationSchema])) as Record<
          (typeof STORAGE_KEYS)[number],
          typeof numericObservationSchema
        >,
      )
      .strict(),
    metrics: z
      .object(
        Object.fromEntries(
          PROFILE_INVENTORY_METRIC_KEYS.map((key) => [key, numericObservationSchema.optional()]),
        ) as Record<ProfileInventoryMetricKey, z.ZodOptional<typeof numericObservationSchema>>,
      )
      .strict()
      .optional(),
  })
  .strict();

export function parseProfileInventorySummary(value: unknown): ProfileInventorySummary {
  return profileInventorySummarySchema.parse(value);
}

function toSummaryObservation({
  observation,
}: Pick<ProfileNumericMetric, "observation">): NumericObservation {
  return observation.kind === "unavailable"
    ? { kind: "unavailable", reason: observation.reason }
    : { kind: observation.kind, value: observation.value };
}

function sumObservations(observations: NumericObservation[]): NumericObservation {
  const known = observations.filter(
    (observation): observation is Exclude<NumericObservation, { kind: "unavailable" }> =>
      observation.kind !== "unavailable",
  );
  const value = known.reduce((total, observation) => total + observation.value, 0);
  if (known.length === 0 && observations.length > 0) {
    return observations[0] as Extract<NumericObservation, { kind: "unavailable" }>;
  }
  return observations.some(
    (observation) => observation.kind === "at-least" || observation.kind === "unavailable",
  )
    ? { kind: "at-least", value }
    : { kind: "exact", value };
}

/** Derive a bounded view model without exposing the full persisted inventory. */
export function summarizeProfileInventory(
  inventory: SourceNamespaceInventory,
): ProfileInventorySummary {
  const unavailable = inventory.projectCount.kind === "unavailable" ? inventory.projectCount : null;
  const summary: ProfileInventorySummary = {
    ...(inventory.identityCounts && { identityCounts: inventory.identityCounts.all }),
    projectCount: inventory.projectCount,
    projectsCaptured: inventory.projects.length,
    visibility: { public: 0, private: 0, internal: 0 },
    archivedProjects: 0,
    projectsWithoutDefaultBranch: 0,
    storage: Object.fromEntries(
      STORAGE_KEYS.map((key) => [
        key,
        unavailable ?? sumObservations(inventory.projects.map((project) => project[key])),
      ]),
    ) as ProfileInventorySummary["storage"],
  };

  for (const project of inventory.projects) {
    summary.visibility[project.visibility] += 1;
    if (project.archived) summary.archivedProjects += 1;
    if (project.defaultBranch === null) summary.projectsWithoutDefaultBranch += 1;
  }
  return summary;
}

/** Unique scopes in collection order, bounded so page data cannot grow with project count. */
function boundMembershipScopes(
  enrichment: GitLabProfileEnrichment,
): Pick<ProfileInventorySummary, "membershipScopes" | "membershipScopesOmitted"> {
  const unique = new Map<string, GitLabMembershipScope>();
  for (const { metrics } of enrichment.projects) {
    for (const scope of metrics.members.scopes) {
      const key = `${scope.kind}:${scope.path}`;
      if (!unique.has(key)) unique.set(key, scope);
    }
  }
  const scopes = [...unique.values()];
  return {
    membershipScopes: scopes.slice(0, MAX_SUMMARY_MEMBERSHIP_SCOPES),
    membershipScopesOmitted: Math.max(0, scopes.length - MAX_SUMMARY_MEMBERSHIP_SCOPES),
  };
}

function sumGitLabProfileMetrics(
  enrichment: GitLabProfileEnrichment,
): NonNullable<ProfileInventorySummary["metrics"]> {
  return Object.fromEntries(
    GITLAB_PROFILE_METRIC_KEYS.map((key) => {
      const observations = enrichment.projects.map(({ metrics: projectMetrics }) =>
        toSummaryObservation(projectMetrics[key]),
      );
      return [key, sumObservations(observations)];
    }),
  ) as NonNullable<ProfileInventorySummary["metrics"]>;
}

/** True when any project has the policy; null when none does but some projects are unknown. */
function gitLabApprovalPresence(
  enrichment: GitLabProfileEnrichment,
  field: keyof GitLabApprovalPolicy,
): boolean | null {
  let unknown = false;
  for (const { metrics } of enrichment.projects) {
    const evidence = metrics.approvalRules[field];
    if (evidence === true) return true;
    if (evidence === null) unknown = true;
  }
  return unknown ? null : false;
}

/** A project whose key total is known but whose split is missing counts as malformed, not zero. */
function gitLabDeployKeyCount(
  enrichment: GitLabProfileEnrichment,
  field: "readOnlyCount" | "pushCapableCount",
): NumericObservation {
  return sumObservations(
    enrichment.projects.map(({ metrics: { deployKeys } }) => {
      const total = toSummaryObservation(deployKeys);
      if (total.kind === "unavailable") return total;
      const value = deployKeys[field];
      return value === null ? { kind: "unavailable", reason: "malformed" } : { ...total, value };
    }),
  );
}

function countGitLabPullMirrorProjects(enrichment: GitLabProfileEnrichment): NumericObservation {
  return sumObservations(
    enrichment.projects.map(
      ({
        metrics: {
          mirrors: { pullMirror },
        },
      }) =>
        pullMirror.kind === "unavailable"
          ? pullMirror
          : { kind: "exact", value: Number(pullMirror.kind === "enabled") },
    ),
  );
}

function gitLabWebhookEvents(
  enrichment: GitLabProfileEnrichment,
): ProfileInventorySummary["webhookEvents"] {
  const categoriesUsedBy = (hooks: "projectWebhooks" | "groupWebhooks") =>
    GITLAB_WEBHOOK_EVENT_CATEGORIES.filter((category) =>
      enrichment.projects.some(({ metrics }) => metrics[hooks].eventCategories.includes(category)),
    );
  return {
    projectWebhooks: categoriesUsedBy("projectWebhooks"),
    groupWebhooks: categoriesUsedBy("groupWebhooks"),
  };
}

/** Add UI-facing aggregates while retaining detailed v2 observations separately. */
export function summarizeGitLabEnrichment(
  summary: ProfileInventorySummary,
  enrichment: GitLabProfileEnrichment,
): ProfileInventorySummary {
  return {
    ...summary,
    metrics: sumGitLabProfileMetrics(enrichment),
    containerRegistryTags: sumObservations(
      enrichment.projects.map(({ metrics }) =>
        toSummaryObservation({ observation: metrics.containerRegistry.tags }),
      ),
    ),
    approvalPolicy: {
      requiresApprovals: gitLabApprovalPresence(enrichment, "requiresApprovals"),
      hasRequiredProtectedBranchRules: gitLabApprovalPresence(
        enrichment,
        "hasRequiredProtectedBranchRules",
      ),
    },
    ...boundMembershipScopes(enrichment),
    pullMirrorProjects: countGitLabPullMirrorProjects(enrichment),
    deployKeyAccess: {
      readOnly: gitLabDeployKeyCount(enrichment, "readOnlyCount"),
      pushCapable: gitLabDeployKeyCount(enrichment, "pushCapableCount"),
    },
    webhookEvents: gitLabWebhookEvents(enrichment),
  };
}

/** Add Bitbucket repository aggregates without fabricating unsupported metrics. */
export function summarizeBitbucketEnrichment(
  summary: ProfileInventorySummary,
  enrichment: BitbucketProfileEnrichment,
): ProfileInventorySummary {
  const metrics = Object.fromEntries(
    BITBUCKET_PROFILE_METRIC_KEYS.map((key) => {
      const observations = enrichment.projects.map(({ metrics: projectMetrics }) =>
        toSummaryObservation(projectMetrics[key]),
      );
      return [key, sumObservations(observations)];
    }),
  ) as NonNullable<ProfileInventorySummary["metrics"]>;
  return { ...summary, metrics };
}
