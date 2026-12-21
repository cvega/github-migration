export const IMPORT_STEPS = ["Export", "Check", "Upload", "Map", "Import", "Unlock"] as const;

type ImportStatus =
  | "Waiting"
  | "Running"
  | "Needs review"
  | "Awaiting verification"
  | "Needs an administrator"
  | "Succeeded"
  | "Failed"
  | "Cancelled";
type StepStatus = "Pending" | "Complete" | "Running" | "Needs review" | "Failed";

type ImportFailure =
  | { kind: "missing"; repositories: readonly string[] }
  | { kind: "unexpected"; repository: string }
  | { kind: "preflight"; count: number }
  | { kind: "mapping"; subject: "people" | "teams"; names: readonly string[] };

export type BatchImportRepository = {
  migrationId: string;
  source: string;
  target?: string;
  sizeKb: number | null;
  status:
    | "Waiting"
    | "In export"
    | "Uploaded"
    | "Running"
    | "Cancelled"
    | "Importing"
    | "Awaiting verification"
    | "Succeeded"
    | "Missing from export"
    | "Failed";
  failureMessage?: string;
};

export type ApplianceWait = {
  reason: "active" | "unconfirmed";
  batchId?: string;
  importNumber?: number;
};

export type RunnerReview =
  | { acknowledged: false; token: string; leader: string }
  | { acknowledged: true; actor?: string; at?: string };

export type BatchImport = {
  number: number;
  status: ImportStatus;
  steps: Record<(typeof IMPORT_STEPS)[number], StepStatus>;
  projects: readonly string[];
  targetOrganization: string;
  host: string;
  sizeKb: number | null;
  repositories: readonly BatchImportRepository[];
  mappingReview?: {
    reviewLabel?: string;
    archiveBinding?: string;
    message: string;
    continueMember: string | null;
  };
  runnerReview?: RunnerReview;
  waitsFor?: number;
  failureMessage?: string;
  actions?: { member: string; canCancel: boolean; canRestart: boolean };
  failures?: readonly ImportFailure[];
};

export function importFailureMessage(failure: ImportFailure, { host }: BatchImport) {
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
      return mappingReviewMessage(failure.subject, failure.names, host);
    }
  }
}

export function mappingReviewMessage(
  kind: "people" | "teams",
  namesToMap: readonly string[],
  host: string,
) {
  const names = namesToMap.slice(0, 5).join(", ");
  const rest = namesToMap.length > 5 ? ` and ${namesToMap.length - 5} more` : "";
  const subject =
    namesToMap.length === 1
      ? kind === "people"
        ? "person in this import isn't"
        : "team in this import isn't"
      : `${kind} in this import aren't`;
  return `${namesToMap.length} ${subject} mapped on ${host}: ${names}${rest}. Nothing has been imported. Map them, then continue the import.`;
}
