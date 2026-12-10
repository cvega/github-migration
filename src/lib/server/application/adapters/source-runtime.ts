import { missingSourceConnection } from "$lib/server/core/config-issue";
import { getInputSourceProvider } from "$lib/server/core/credential-scope";
import {
  isDefinitiveExportRejection,
  type MigrationSourceRuntime,
} from "$lib/server/migrate/ports/source-runtime";
import { profiledExportBytes, profiledTeamGrants } from "$lib/server/profile/database/inventories";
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
import { matchSourceEdition } from "$lib/source/editions";

import { getServerSourceProviderAdapter, migrationConnectionError } from "./source-providers";

function gitlabClient(url?: string) {
  const hosting = url ? matchSourceEdition("gitlab", url)?.hosting : undefined;
  if (url && migrationConnectionError("gitlab", url))
    throw missingSourceConnection("gitlab", hosting ?? "self-hosted", "migration");
  return getGitLabSourceClient(hosting);
}

export function createMigrationSourceRuntime(): MigrationSourceRuntime {
  return {
    profiledExportBytes,
    profiledTeamGrants,
    buildCloudArchive,
    migrationConnectionError,
    resolveEffectiveSourceApiUrl: (input) => {
      const requested = typeof input.sourceApiUrl === "string" ? input.sourceApiUrl.trim() : "";
      return getServerSourceProviderAdapter(getInputSourceProvider(input)).resolveSourceApiUrl(
        requested,
      );
    },
    getGitLabMigrationSourceClient: gitlabClient,
    getGitLabGhesSourceClient: gitlabClient,
    getBitbucketMigrationSourceClient: () => getBitbucketServerSourceClient("self-hosted"),
    getBitbucketMigrationSourceConfig: () => getBitbucketServerSourceConfig("self-hosted"),
    downloadGitLabMigrationArchive: downloadGitLabArchive,
    downloadBitbucketMigrationArchive: downloadBitbucketArchive,
    isDefinitiveGitLabApiError: (error) =>
      error instanceof GitLabApiError && isDefinitiveExportRejection(error.status),
    isDefinitiveBitbucketApiError: (error) =>
      error instanceof BitbucketServerApiError && isDefinitiveExportRejection(error.status),
  };
}
