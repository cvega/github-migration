export interface BatchImportPreview {
  decisions?: {
    complete: boolean;
    shareAccess?: keyof typeof shareMessages;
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

export const shareMessages = {
  limited: "GitLab may hide shared groups. Check project access before migrating.",
  unavailable: "GitLab project share access is unavailable. Run a new profile before migrating.",
  unsupported:
    "GHES import cannot preserve extra access from a GitLab project share. Exclude the affected repository.",
};
