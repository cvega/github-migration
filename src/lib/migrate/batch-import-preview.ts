export interface BatchImportPreview {
  decisions?: { complete: boolean; message: string | null };
  repositoryCount: number;
  imports: {
    sizeBytes: number;
    oversized: boolean;
    repositories: { sourceRepo: string; targetRepo: string; sizeBytes: number }[];
  }[];
}
