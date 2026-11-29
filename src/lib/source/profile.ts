import { z } from "zod";
import {
  GITLAB_PROFILE_METRIC_KEYS,
  GITLAB_PROFILE_METRICS,
  type GitLabMetricKey,
} from "$lib/source/gitlab-metrics";
import { profileNumericMetricSchema } from "$lib/source/observations";
import type { BitbucketProfileEnrichment, GitLabProfileEnrichment } from "$lib/source/types";
import type { SourceProvider } from "$lib/source-provider";
import { createUniqueProjectCheck } from "./unique-projects";

const BITBUCKET_PROFILE_METRIC_KEYS = [
  "commits",
  "pullRequests",
  "branches",
  "tags",
  "forks",
] as const;

/**
 * Checks what the object schema cannot: every metric belongs to the enrichment
 * provider, and no project repeats a sourceId or path.
 */
function refineProfileEnrichment<Key extends string>(
  provider: SourceProvider,
  metricKeys: readonly Key[],
  pathKey?: (path: string) => string,
) {
  return (
    enrichment: {
      projects: { sourceId: string; path: string; metrics: Record<Key, { provider: string }> }[];
    },
    context: z.RefinementCtx,
  ): void => {
    const checkUniqueProject = createUniqueProjectCheck(context, pathKey);
    for (const [index, project] of enrichment.projects.entries()) {
      for (const key of metricKeys) {
        if (project.metrics[key].provider !== provider) {
          context.addIssue({
            code: "custom",
            path: ["projects", index, "metrics", key, "provider"],
            message: "must match the enrichment provider",
          });
        }
      }
      checkUniqueProject(project, index);
    }
  };
}

const gitLabProjectProfileSchema = z
  .object({
    sourceId: z.string().min(1).max(255),
    path: z.string().min(1).max(2_048),
    metrics: z
      .object(
        Object.fromEntries(
          GITLAB_PROFILE_METRICS.map(({ key, ...descriptor }) => [
            key,
            "fields" in descriptor
              ? profileNumericMetricSchema.extend(descriptor.fields)
              : profileNumericMetricSchema,
          ]),
        ) as Record<GitLabMetricKey, typeof profileNumericMetricSchema>,
      )
      .strict(),
  })
  .strict();

const gitLabProfileEnrichmentSchema = z
  .object({
    version: z.literal(2),
    provider: z.literal("gitlab"),
    sourceApiUrl: z.string().min(1).max(2_048),
    namespace: z.string().min(1).max(2_048),
    projects: z.array(gitLabProjectProfileSchema).max(10_000),
  })
  .strict()
  .superRefine(refineProfileEnrichment("gitlab", GITLAB_PROFILE_METRIC_KEYS));

export const bitbucketActivitySchema = z
  .object({
    defaultBranch: z.string().nullable(),
    tipCommittedAt: z.string().datetime().nullable(),
    review: z
      .object({
        open: z.number().int().nonnegative(),
        merged: z.number().int().nonnegative(),
        declined: z.number().int().nonnegative(),
        oldestOpenCreatedAt: z.string().datetime().nullable(),
        latestUpdatedAt: z.string().datetime().nullable(),
      })
      .strict()
      .nullable(),
  })
  .strict();

const bitbucketProjectProfileSchema = z
  .object({
    sourceId: z.string().min(1).max(255),
    path: z.string().min(1).max(2_048),
    activity: bitbucketActivitySchema,
    metrics: z
      .object({
        commits: profileNumericMetricSchema,
        pullRequests: profileNumericMetricSchema,
        branches: profileNumericMetricSchema,
        tags: profileNumericMetricSchema,
        forks: profileNumericMetricSchema,
      })
      .strict(),
  })
  .strict();

const bitbucketProfileEnrichmentSchema = z
  .object({
    version: z.literal(2),
    provider: z.literal("bitbucket-server"),
    sourceApiUrl: z.string().min(1).max(2_048),
    namespace: z.string().min(1).max(2_048),
    projects: z.array(bitbucketProjectProfileSchema).max(10_000),
  })
  .strict()
  .superRefine(
    refineProfileEnrichment("bitbucket-server", BITBUCKET_PROFILE_METRIC_KEYS, (path) =>
      path.toLowerCase(),
    ),
  );

export function parseGitLabProfileEnrichment(value: unknown): GitLabProfileEnrichment {
  return gitLabProfileEnrichmentSchema.parse(value) as GitLabProfileEnrichment;
}

export function parseBitbucketProfileEnrichment(value: unknown): BitbucketProfileEnrichment {
  return bitbucketProfileEnrichmentSchema.parse(value) as BitbucketProfileEnrichment;
}
