import type { Migration } from "$lib/migrate/types";
import { requireMigrationTargetProfile } from "$lib/server/core/targets";
import { BITBUCKET_CLOUD_API_URL } from "$lib/source/editions";
import {
  abortRepositoryMigration,
  createBitbucketCloudMigrationSource,
} from "../github/migration-source";
import type { MigrationEventEmitter } from "../github/monitor";
import { buildCloudArchive } from "../ports/source-runtime";
import { requestForMigration, validatePersistedServerCredentialScope } from "../validate";
import { monitorGhecMigration } from "./archive-to-ghec";
import type { BitbucketToGhecOptions } from "./bitbucket-to-ghec";
import {
  classifyNativeFailure,
  createRunningMigration,
  nativeToGhecDependencies,
  prepareNativeTarget,
  uploadAndExecuteNativeArchive,
} from "./native-to-ghec";

const defaults = { ...nativeToGhecDependencies, buildCloudArchive, monitorGhecMigration };
let deps = defaults;
export function __setCloudToGhecDependenciesForTests(overrides: Partial<typeof defaults>) {
  deps = { ...defaults, ...overrides };
  return () => {
    deps = defaults;
  };
}

function assertRoute(request: BitbucketToGhecOptions) {
  const profile = requireMigrationTargetProfile(request.targetProfileId);
  if (
    profile.platform !== "ghec" ||
    profile.apiUrl !== "https://api.github.com" ||
    request.sourceApiUrl !== BITBUCKET_CLOUD_API_URL ||
    request.sourceProvider !== "bitbucket-server" ||
    request.sourceToken ||
    request.sourceApp ||
    validatePersistedServerCredentialScope(request)
  )
    throw new Error("Bitbucket Cloud migration is outside the configured route");
  return profile;
}
export const cloudToGhec = {
  async run(request: BitbucketToGhecOptions) {
    const profile = assertRoute(request);
    const migration = createRunningMigration({
      request,
      sourceProvider: "bitbucket-server",
      sourceApiUrl: BITBUCKET_CLOUD_API_URL,
      targetProfile: profile,
    });
    let clients = null;
    let uncertain = false;
    try {
      clients = await prepareNativeTarget(request, migration, deps);
      const archivePath = await deps.buildCloudArchive(
        migration.sourceOrg,
        migration.sourceRepo,
        request.signal,
      );
      return await uploadAndExecuteNativeArchive({
        request,
        migration,
        clients,
        archivePath,
        archiveName: "bitbucket-cloud.tar.gz",
        sourceRepoUrl: `https://bitbucket.org/${migration.sourceOrg}/${migration.sourceRepo}`,
        uploadMessage: "Uploading Bitbucket Cloud archive",
        createMigrationSource: createBitbucketCloudMigrationSource,
        signal: request.signal,
        emit: request.emit,
        dependencies: deps,
        markRemoteStartMayHaveSucceeded: (value) => {
          uncertain = value;
        },
      });
    } catch {
      return classifyNativeFailure({
        migration,
        clients,
        sourceWriteMayHaveSucceeded: false,
        remoteStartMayHaveSucceeded: uncertain,
        signal: request.signal,
        abortMigration: (c, id) => abortRepositoryMigration(c.targetGraphql, id),
      });
    }
  },
  async resume(migration: Migration, emit: MigrationEventEmitter, signal?: AbortSignal) {
    try {
      const profile = assertRoute({ ...requestForMigration(migration), emit });
      if (
        !migration.githubMigrationId ||
        migration.targetApiUrl !== profile.apiUrl ||
        migration.targetPlatform !== profile.platform ||
        !["env-pat", "env-app"].includes(migration.authMode ?? "")
      )
        throw new Error();
      const clients = deps.createClients(deps.resolveTargetAuth(), migration.targetApiUrl);
      return await deps.monitorGhecMigration(
        clients,
        migration,
        migration.githubMigrationId,
        emit,
        signal,
      );
    } catch {
      return {
        ...migration,
        state: "reconciliation_required" as const,
        failureReason:
          "Check the admitted Bitbucket Cloud route and target import before restarting",
        completedAt: new Date().toISOString(),
      };
    }
  },
};
