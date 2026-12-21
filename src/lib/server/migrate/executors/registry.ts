import type { CreateMigrationRequest, Migration } from "$lib/migrate/types";
import { getMigrationExecutor, type MigrationExecutor } from "$lib/source-provider";
import type { GhesMigrationOptions } from "../ghes/import";
import type { MigrationEventEmitter } from "../github/monitor";
import type { Claims, PrepareRetryPolicy } from "../runs/active";
import { cloudToGhec } from "./bitbucket-cloud-to-ghec";
import { cloudToGhes } from "./bitbucket-cloud-to-ghes";
import { resumeBitbucketToGhecMigration, runBitbucketToGhecMigration } from "./bitbucket-to-ghec";
import { resumeBitbucketToGhesMigration, runBitbucketToGhesMigration } from "./bitbucket-to-ghes";
import { resumeGitHubToGhecMigration, runGitHubToGhecMigration } from "./github-to-ghec";
import { resumeGitLabToGhecMigration, runGitLabToGhecMigration } from "./gitlab-to-ghec";
import { resumeGitLabToGhesMigration, runGitLabToGhesMigration } from "./gitlab-to-ghes";

interface MigrationExecutionOptions extends CreateMigrationRequest {
  claims?: Claims;
  verification?: GhesMigrationOptions["verification"];
  prepareRetry?: PrepareRetryPolicy;
  id?: string;
  signal?: AbortSignal;
  emit: MigrationEventEmitter;
}

export interface RegisteredMigrationExecutor {
  run(options: MigrationExecutionOptions): Promise<Migration>;
  resume(
    migration: Migration,
    emit: MigrationEventEmitter,
    signal?: AbortSignal,
  ): Promise<Migration>;
}

const executors = {
  "bitbucket-cloud-ghes": cloudToGhes,
  "bitbucket-cloud-archive": cloudToGhec,
  "github-api": {
    run: runGitHubToGhecMigration,
    resume: resumeGitHubToGhecMigration,
  },
  "gitlab-native": {
    run: runGitLabToGhecMigration,
    resume: resumeGitLabToGhecMigration,
  },
  "gitlab-ghes": {
    run: runGitLabToGhesMigration,
    resume: resumeGitLabToGhesMigration,
  },
  "bitbucket-server-native": {
    run: runBitbucketToGhecMigration,
    resume: resumeBitbucketToGhecMigration,
  },
  "bitbucket-server-ghes": {
    run: runBitbucketToGhesMigration,
    resume: resumeBitbucketToGhesMigration,
  },
} satisfies Record<MigrationExecutor, RegisteredMigrationExecutor>;

export function getRegisteredMigrationExecutor(
  request: Pick<CreateMigrationRequest, "sourceProvider" | "sourceApiUrl"> & {
    targetPlatform?: Migration["targetPlatform"];
  },
): RegisteredMigrationExecutor {
  const sourceProvider = request.sourceProvider ?? "github";
  const executorId = getMigrationExecutor(
    sourceProvider,
    request.targetPlatform,
    request.sourceApiUrl,
  );
  if (!executorId) {
    throw new TypeError(`${sourceProvider} cannot migrate to ${request.targetPlatform ?? "ghec"}`);
  }
  return executors[executorId];
}

export function getExecutorForMigration(migration: Migration): RegisteredMigrationExecutor {
  return getRegisteredMigrationExecutor({
    sourceProvider: migration.sourceProvider,
    targetPlatform: migration.targetPlatform,
    sourceApiUrl: migration.sourceApiUrl,
  });
}
