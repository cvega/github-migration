/**
 * The wizard's stages and configuration steps, the order the operator moves
 * through them, and the shapes the step validators share.
 */
import type { SourceProvider } from "$lib/source-provider";

export type MigrationWorkflowStage = "route" | "configure" | "review";
export type MigrationConfigurationStep =
  | "repositories"
  | "source-access"
  | "destination"
  | "options";
export type MigrationFormStep = "route" | MigrationConfigurationStep;

export interface MigrationWorkflowPosition {
  stage: MigrationWorkflowStage;
  configurationStep: MigrationConfigurationStep;
}

export interface MigrationFormIssue {
  step: MigrationFormStep;
  field: string;
  message: string;
}

export interface MigrationValidationState {
  mode: "single" | "batch";
  sourceProvider: SourceProvider | "";
  targetProfileId: string;
  targetProfileAvailable: boolean;
  targetProfileCompatible: boolean;
  targetProfileExecutionReady: boolean;
  hasSourceNamespaces: boolean;
  sourceNamespace: string;
  sourceRepository: string;
  sourceRepositoryName: string;
  repositoryInput: string;
  choosingProjects?: boolean;
  validRepositories: string[];
  invalidRepositories: string[];
  sourceApiUrl: string;
  sourceAuthReady: boolean;
  targetOrganization: string;
  targetAuthReady: boolean;
}

export const MIGRATION_CONFIGURATION_STEPS: readonly MigrationConfigurationStep[] = [
  "repositories",
  "source-access",
  "destination",
  "options",
];

const WORKFLOW_POSITIONS: readonly MigrationWorkflowPosition[] = [
  { stage: "route", configurationStep: "repositories" },
  { stage: "configure", configurationStep: "repositories" },
  { stage: "configure", configurationStep: "source-access" },
  { stage: "configure", configurationStep: "destination" },
  { stage: "configure", configurationStep: "options" },
  { stage: "review", configurationStep: "options" },
];

function positionIndex(position: MigrationWorkflowPosition): number {
  return WORKFLOW_POSITIONS.findIndex(
    (candidate) =>
      candidate.stage === position.stage &&
      candidate.configurationStep === position.configurationStep,
  );
}

export function nextWorkflowPosition(
  position: MigrationWorkflowPosition,
): MigrationWorkflowPosition {
  const index = positionIndex(position);
  return WORKFLOW_POSITIONS[Math.min(Math.max(index, 0) + 1, WORKFLOW_POSITIONS.length - 1)]!;
}

export function previousWorkflowPosition(
  position: MigrationWorkflowPosition,
): MigrationWorkflowPosition {
  const index = positionIndex(position);
  return WORKFLOW_POSITIONS[Math.max(index - 1, 0)]!;
}

export function formIssue(
  step: MigrationFormStep,
  field: string,
  message: string,
): MigrationFormIssue {
  return { step, field, message };
}
