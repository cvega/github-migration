/**
 * The configuration stage: one validator per step (repositories, source
 * access, destination; options need none), plus the repository-list parsing
 * and request-credential checks they rely on.
 */
import type { createMigrationForm } from "$lib/migrate/migration-form.svelte";
import { getSourceProviderAdapter } from "$lib/source-provider";
import {
  formIssue,
  type MigrationFormIssue,
  type MigrationValidationState,
} from "./workflow-steps";

export interface ParsedRepositories {
  parsed: string[];
  normalized: string[];
  valid: string[];
  invalid: string[];
}

/** Split a pasted list on lines and commas; a bare name resolves against `sourceOrg`. */
export function parseRepositories(input: string, sourceOrg: string): ParsedRepositories {
  const parsed = input
    .split(/[\n,]+/)
    .map((repository) => repository.trim())
    .filter(Boolean);
  const normalized = sourceOrg
    ? parsed.map((repository) =>
        repository.includes("/") ? repository : `${sourceOrg}/${repository}`,
      )
    : parsed;
  return {
    parsed,
    normalized,
    valid: normalized.filter((repository) => repository.includes("/")),
    invalid: normalized.filter((repository) => !repository.includes("/")),
  };
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

type MigrationFormState = ReturnType<typeof createMigrationForm>["state"];

/** Whether credentials typed into the form for one side are complete. */
export function requestAuthReady(state: MigrationFormState): boolean {
  const mode = state.targetAuthMode;
  if (mode === "pat") return state.targetToken.trim().length > 0;
  if (mode !== "app") return false;
  return [state.targetAppId, state.targetAppInstallationId, state.targetAppKey].every(
    (value) => value.trim().length > 0,
  );
}

function singleRepositoryIssue(state: MigrationValidationState): MigrationFormIssue | null {
  const repository = state.hasSourceNamespaces
    ? state.sourceRepositoryName.trim()
    : state.sourceRepository.trim();
  if (!repository) {
    return formIssue("repositories", "sourceRepository", "Enter a source repository.");
  }
  if (!state.hasSourceNamespaces && !repository.includes("/")) {
    return formIssue(
      "repositories",
      "sourceRepository",
      "Enter the repository in owner/repository format.",
    );
  }
  return null;
}

function batchRepositoryIssues(state: MigrationValidationState): MigrationFormIssue[] {
  const issues: MigrationFormIssue[] = [];
  if (!state.repositoryInput.trim()) {
    issues.push(formIssue("repositories", "repositoryInput", "Enter at least one repository."));
  } else if (state.validRepositories.length === 0) {
    issues.push(
      formIssue(
        "repositories",
        "repositoryInput",
        "Enter at least one repository in owner/repository format.",
      ),
    );
  }
  if (state.invalidRepositories.length > 0) {
    issues.push(
      formIssue(
        "repositories",
        "repositoryInput",
        `Fix repositories without an owner: ${state.invalidRepositories.join(", ")}.`,
      ),
    );
  }
  return issues;
}

export function validateRepositoriesStep(state: MigrationValidationState): MigrationFormIssue[] {
  const issues: MigrationFormIssue[] = [];
  if (state.hasSourceNamespaces && !state.sourceNamespace.trim()) {
    issues.push(
      formIssue("repositories", "sourceNamespace", "Choose or enter a source namespace."),
    );
  }
  if (state.mode === "batch") return [...issues, ...batchRepositoryIssues(state)];
  const repositoryIssue = singleRepositoryIssue(state);
  return repositoryIssue ? [...issues, repositoryIssue] : issues;
}

export function validateSourceAccessStep(state: MigrationValidationState): MigrationFormIssue[] {
  const issues: MigrationFormIssue[] = [];
  const sourceApiUrl = state.sourceApiUrl.trim();
  // A source with a public API (such as GitHub.com) may leave the URL blank.
  const hasPublicApi =
    !!state.sourceProvider && getSourceProviderAdapter(state.sourceProvider).publicApiUrl !== null;
  if (!hasPublicApi && !sourceApiUrl) {
    issues.push(formIssue("source-access", "sourceApiUrl", "Enter the source API URL."));
  } else if (sourceApiUrl && !isHttpUrl(sourceApiUrl)) {
    issues.push(
      formIssue("source-access", "sourceApiUrl", "Enter a valid HTTP or HTTPS source API URL."),
    );
  }
  if (!state.sourceAuthReady) {
    issues.push(
      formIssue(
        "source-access",
        "sourceAuth",
        "Configure credentials for this source on the server.",
      ),
    );
  }
  return issues;
}

export function validateDestinationStep(state: MigrationValidationState): MigrationFormIssue[] {
  const issues: MigrationFormIssue[] = [];
  if (!state.targetOrganization.trim()) {
    issues.push(
      formIssue("destination", "targetOrganization", "Choose or enter a target organization."),
    );
  }
  if (!state.targetAuthReady) {
    issues.push(formIssue("destination", "targetAuth", "Provide valid destination credentials."));
  }
  return issues;
}
