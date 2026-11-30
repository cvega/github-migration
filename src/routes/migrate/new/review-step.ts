/** The review stage: the readiness summary and the request that launches the work. */
import { preflightReadiness } from "$lib/migrate/ghes-evidence";
import type { NameCheck } from "./name-conflicts.svelte";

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
  launchLabel: string;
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
  endpoint: "/api/migrate" | "/api/migrate/batches";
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

/** What the launch action starts now, and what keeps the rest waiting. */
export interface LaunchPlan {
  /** The repositories this launch starts: those whose names on GHES are all decided. */
  repositories: string[];
  /** Repositories that stay in the list until their names are decided. */
  waiting: string[];
  label: string;
  /** Why repositories wait or what is still being checked; empty when there is nothing to say. */
  status: string;
  /** True while nothing may launch: the check is running, or every repository waits. */
  blocked: boolean;
}

interface LaunchPlanOptions {
  repositories: string[];
  /** The launch wording when every repository launches. */
  label: string;
  check: NameCheck;
  /** The GHES host whose names are checked. */
  host: string;
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/**
 * Only repositories whose names are all decided launch; the rest wait in the
 * list. A check that could not run does not block: the import still stops on
 * any name without a decision, before anything is imported.
 */
export function buildLaunchPlan(options: LaunchPlanOptions): LaunchPlan {
  const { repositories, label, check, host } = options;
  const all = { repositories, waiting: [], label, status: "", blocked: false };
  if (check.status === "none") return all;
  if (check.status === "checking")
    return { ...all, status: `Checking names on ${host}`, blocked: true };
  if (check.status === "failed")
    return {
      ...all,
      status: `Names on ${host} were not checked. The import stops if a name needs a decision.`,
    };
  const readiness = preflightReadiness(check.preflight);
  const waiting = repositories.filter((repository) => readiness.waiting.includes(repository));
  if (waiting.length === 0) return all;
  const ready = repositories.filter((repository) => !waiting.includes(repository));
  const names = plural(readiness.undecided, "name", "names");
  if (ready.length === 0)
    return {
      ...all,
      repositories: [],
      waiting,
      status: `Decide ${names} to launch`,
      blocked: true,
    };
  return {
    repositories: ready,
    waiting,
    label: `Launch ${plural(ready.length, "repository", "repositories")}`,
    status: `${waiting.length} ${waiting.length === 1 ? "waits" : "wait"} for ${readiness.undecided} undecided ${readiness.undecided === 1 ? "name" : "names"}`,
    blocked: false,
  };
}
