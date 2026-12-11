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
    canMigrate: boolean;
  };
  namespace: string;
  profiledAt: string | null;
  repositories: BatchProjectRepository[];
}
