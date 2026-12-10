export interface BatchImportPreview {
  decisions?: {
    complete: boolean;
    message: string | null;
    lookupUnavailable?: boolean;
    manual?: string | null;
    left?: {
      mode: "unset" | "suspended" | "ghost";
      heading: string;
      host: string;
      csv?: string;
      existing?: number;
    };
  };
  repositoryCount: number;
  imports: {
    sizeBytes: number;
    oversized: boolean;
    repositories: { sourceRepo: string; targetRepo: string; sizeBytes: number }[];
  }[];
}
