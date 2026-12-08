export interface BatchProjectRepository {
  path: string;
  sizeKb: number | null;
  lowerBound?: boolean;
}

export interface BatchProject {
  namespace: string;
  profiledAt: string | null;
  repositories: BatchProjectRepository[];
}
