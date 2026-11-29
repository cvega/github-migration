import { getInputSourceProvider } from "$lib/server/core/credential-scope";
import {
  isDefinitiveExportRejection,
  type MigrationSourceRuntime,
} from "$lib/server/migrate/ports/source-runtime";
import { downloadBitbucketArchive } from "$lib/server/source/bitbucket/archive";
import { BitbucketServerApiError } from "$lib/server/source/bitbucket/client";
import { buildCloudArchive } from "$lib/server/source/bitbucket/cloud-archive";
import {
  getBitbucketServerSourceClient,
  getBitbucketServerSourceConfig,
} from "$lib/server/source/bitbucket/config";
import { downloadGitLabArchive } from "$lib/server/source/gitlab/archive";
import { GitLabApiError } from "$lib/server/source/gitlab/client";
import { getGitLabSourceClient } from "$lib/server/source/gitlab/config";
import { getServerSourceProviderAdapter } from "./source-providers";

export function createMigrationSourceRuntime(): MigrationSourceRuntime {
  return {
    buildCloudArchive,
    resolveEffectiveSourceApiUrl: (input) => {
      const requested = typeof input.sourceApiUrl === "string" ? input.sourceApiUrl.trim() : "";
      return getServerSourceProviderAdapter(getInputSourceProvider(input)).resolveSourceApiUrl(
        requested,
        Boolean(input.sourceToken || input.sourceApp),
      );
    },
    getGitLabMigrationSourceClient: getGitLabSourceClient,
    getGitLabGhesSourceClient: getGitLabSourceClient,
    getBitbucketMigrationSourceClient: getBitbucketServerSourceClient,
    getBitbucketMigrationSourceConfig: getBitbucketServerSourceConfig,
    downloadGitLabMigrationArchive: downloadGitLabArchive,
    downloadBitbucketMigrationArchive: downloadBitbucketArchive,
    isDefinitiveGitLabApiError: (error) =>
      error instanceof GitLabApiError && isDefinitiveExportRejection(error.status),
    isDefinitiveBitbucketApiError: (error) =>
      error instanceof BitbucketServerApiError && isDefinitiveExportRejection(error.status),
  };
}
