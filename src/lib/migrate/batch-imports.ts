export const IMPORT_STEPS = ["Export", "Check", "Upload", "Map", "Import", "Unlock"] as const;

type ImportStatus = "Waiting" | "Running" | "Needs review" | "Succeeded" | "Failed";
type StepStatus = "Pending" | "Complete" | "Running" | "Needs review" | "Failed";

type ImportFailure =
  | { kind: "missing"; repositories: readonly string[] }
  | { kind: "unexpected"; repository: string }
  | { kind: "preflight"; count: number }
  | { kind: "mapping"; subject: "people" | "teams"; names: readonly string[] }
  | { kind: "after-start"; lockedCount: number };

export type BatchImportRepository = {
  migrationId: string;
  source: string;
  target?: string;
  sizeKb: number;
  status:
    | "Waiting"
    | "In export"
    | "Uploaded"
    | "Importing"
    | "Succeeded"
    | "Missing from export"
    | "Failed"
    | "On GHES, locked"
    | "Not created";
  failureMessage?: string;
};

export type BatchImport = {
  number: number;
  status: ImportStatus;
  steps: Record<(typeof IMPORT_STEPS)[number], StepStatus>;
  projects: readonly string[];
  targetOrganization: string;
  host: string;
  sizeKb: number;
  repositories: readonly BatchImportRepository[];
  waitsFor?: number;
  failures?: readonly ImportFailure[];
};

export function importFailureMessage(failure: ImportFailure, { host, repositories }: BatchImport) {
  switch (failure.kind) {
    case "missing": {
      const [repo] = failure.repositories;
      return failure.repositories.length === 1
        ? `${repo} was requested but isn't in the export, so nothing from this import was uploaded. Check that the source credential can read ${repo}, then restart the import, or restart it without ${repo}.`
        : `${failure.repositories.length} requested repositories aren't in the export, so nothing from this import was uploaded. Check that the source credential can read them, then restart the import, or restart it without them.`;
    }
    case "unexpected":
      return `The export for this import contains ${failure.repository}, which wasn't requested, so nothing was uploaded. Restart the import. If this repeats, the export is incomplete; report it.`;
    case "preflight":
      return `Nothing from this import was uploaded because ${failure.count} of its repositories can't be imported. Each one's reason is on its row.`;
    case "mapping": {
      const names = failure.names.slice(0, 5).join(", ");
      const rest = failure.names.length > 5 ? ` and ${failure.names.length - 5} more` : "";
      const subject =
        failure.names.length === 1
          ? failure.subject === "people"
            ? "person in this import isn't"
            : "team in this import isn't"
          : `${failure.subject} in this import aren't`;
      return `${failure.names.length} ${subject} mapped on ${host}: ${names}${rest}. Nothing has been imported. Map them, then continue the import.`;
    }
    case "after-start":
      return `This import stopped after it started on ${host}. ${failure.lockedCount} of ${repositories.length} repositories exist there and stay locked. Ask an administrator to check the import on ${host} before continuing.`;
  }
}
