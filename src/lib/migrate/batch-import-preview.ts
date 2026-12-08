export interface BatchImportPreview {
  repositoryCount: number;
  imports: {
    sizeBytes: number;
    oversized: boolean;
    repositories: { sourceRepo: string; targetRepo: string; sizeBytes: number }[];
  }[];
}
