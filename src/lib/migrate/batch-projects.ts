import type { Visibility } from "$lib/repository-visibility";
import type { SourceProvider } from "$lib/source-provider";

export interface BatchProjectRepository {
  path: string;
  sizeKb: number | null;
  lowerBound?: boolean;
}

export interface BatchProject {
  assignment?: {
    grantId: string;
    route: string;
    source: string;
    groups: boolean;
    destination: string;
    targetOrg: string;
    sourceProvider: SourceProvider;
    visibility: Visibility;
    groupedImports: boolean;
    verificationHold?: boolean;
    canMigrate: boolean;
  };
  namespace: string;
  profiledAt: string | null;
  repositories: BatchProjectRepository[];
}
