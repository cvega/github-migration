import type { Migration } from "$lib/migrate/types";
import type { MigrationTargetProfile } from "$lib/migration-target";
import type { SourceProvider } from "$lib/source/types";
import { getSourceProjectIdentity } from "$lib/source-provider";

/**
 * A new migration row for an admitted request: identity from the request, no
 * remote evidence yet. Admission (pending) and direct executor runs (running)
 * share this shape so both record the same identity fields.
 */
export function newMigrationRecord(input: {
  id: string;
  batchId: string | null;
  state: "pending" | "running";
  sourceProvider: SourceProvider;
  sourceApiUrl: string;
  sourceRepo: string;
  targetProfile: Pick<MigrationTargetProfile, "id" | "platform" | "apiUrl">;
  targetOrg: string;
  targetRepo?: string;
}): Migration {
  const identity = getSourceProjectIdentity(input.sourceProvider, input.sourceRepo);
  return {
    id: input.id,
    batchId: input.batchId,
    githubMigrationId: null,
    sourceProvider: input.sourceProvider,
    sourceApiUrl: input.sourceApiUrl,
    targetProfileId: input.targetProfile.id,
    targetPlatform: input.targetProfile.platform,
    targetApiUrl: input.targetProfile.apiUrl,
    sourceOrg: identity.namespace,
    sourceRepo: identity.name,
    targetOrg: input.targetOrg,
    targetRepo: input.targetRepo || identity.name,
    state: input.state,
    failureReason: null,
    migrationLogUrl: null,
    warningsCount: 0,
    sourceCounts: null,
    targetCounts: null,
    sourceSizeKb: null,
    startedAt: new Date().toISOString(),
    completedAt: null,
    elapsedSeconds: null,
    authMode: null,
    requestOptions: null,
  };
}
