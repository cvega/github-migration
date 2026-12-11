/** The review stage: the readiness summary and the request that launches the work. */

export interface MigrationRepositoryMapping {
  source: string;
  target: string;
}

export interface MigrationReviewModel {
  title: "Migration readiness" | "Batch readiness";
  repositoryCount: number;
  allRepositoryMappings: MigrationRepositoryMapping[];
  repositoryMappings: MigrationRepositoryMapping[];
  additionalRepositoryCount: number;
  launchLabel: "Start migration" | "Start batch migration";
  queueMessage: string;
}

interface MigrationReviewOptions {
  mode: "single" | "batch";
  sourceRepository: string;
  targetOrganization: string;
  targetRepository: string;
  repositories: string[];
  activeMigrations: number;
  maxConcurrent: number;
}

const PREVIEWED_MAPPINGS = 3;

function repositoryName(repository: string): string {
  return repository.split("/").at(-1) ?? repository;
}

function capacityMessage(activeMigrations: number, maxConcurrent: number): string {
  if (activeMigrations >= maxConcurrent) {
    return `All ${maxConcurrent} migration slots are in use; this work will queue automatically.`;
  }
  return activeMigrations > 0
    ? `${activeMigrations} of ${maxConcurrent} migration slots are in use.`
    : "Migration capacity is available.";
}

export function buildMigrationReviewModel(options: MigrationReviewOptions): MigrationReviewModel {
  const single = options.mode === "single";
  const repositories = single ? [options.sourceRepository] : options.repositories;
  const allRepositoryMappings = repositories.map((source) => ({
    source,
    target: `${options.targetOrganization}/${single ? options.targetRepository : repositoryName(source)}`,
  }));
  const repositoryMappings = allRepositoryMappings.slice(0, PREVIEWED_MAPPINGS);
  return {
    title: single ? "Migration readiness" : "Batch readiness",
    repositoryCount: repositories.length,
    allRepositoryMappings,
    repositoryMappings,
    additionalRepositoryCount: Math.max(repositories.length - repositoryMappings.length, 0),
    launchLabel: single ? "Start migration" : "Start batch migration",
    queueMessage: capacityMessage(options.activeMigrations, options.maxConcurrent),
  };
}

interface SubmissionPlanOptions {
  mode: "single" | "batch";
  commonFields: Record<string, unknown>;
  sourceRepo: string;
  targetOrg: string;
  targetRepo: string;
  repositories: string[];
}

export interface SubmissionPlan {
  endpoint: "/api/migrate" | "/api/migrate/batches" | "/api/migrate/batches/dry-run";
  body: Record<string, unknown>;
  destination(id: string): string;
}

export function buildSubmissionPlan(options: SubmissionPlanOptions): SubmissionPlan {
  if (options.mode === "single") {
    return {
      endpoint: "/api/migrate",
      body: {
        ...options.commonFields,
        sourceRepo: options.sourceRepo,
        targetOrg: options.targetOrg,
        targetRepo: options.targetRepo,
      },
      destination: (id) => `/migrate/${id}`,
    };
  }
  return {
    endpoint: "/api/migrate/batches",
    body: {
      ...options.commonFields,
      repos: options.repositories,
      targetOrg: options.targetOrg,
    },
    destination: (id) => `/migrate/batches/${id}`,
  };
}
