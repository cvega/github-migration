import { selectedProfileConnection } from "$lib/server/application/adapters/profile-connection";
import { profileStarters } from "$lib/server/application/adapters/profile-starters";
import { recordOperatorAuditEvent } from "$lib/server/core/auth/audit";
import { configIssueOf } from "$lib/server/core/config-issue";
import { validateProfileCredentialScope } from "$lib/server/core/credential-scope";
import { knownFailureMessage } from "$lib/server/core/known-failure";
import { safeErrorReason } from "$lib/server/core/safe-error";
import {
  countProfileRuns,
  listProfileRunsWithInventoryCounts,
  ProfileRunCapacityError,
} from "$lib/server/profile/database/runs";
import { validateStartProfileRequest } from "$lib/server/profile/request";
import {
  BitbucketProfileCapacityError,
  GitLabProfileCapacityError,
} from "$lib/server/profile/service";
import { BitbucketServerSourceConfigurationError } from "$lib/server/source/bitbucket/config";
import { GitLabSourceConfigurationError } from "$lib/server/source/gitlab/config";
import { LoopbackSourceError } from "$lib/source/url";
import { operationResult } from "../operation-result";

const defaults = {
  countProfileRuns,
  listProfileRuns: listProfileRunsWithInventoryCounts,
  startOrgProfile: profileStarters.github,
  startGitLabProfile: profileStarters.gitlab,
  startBitbucketServerProfile: profileStarters["bitbucket-server"],
};
let dependencies = { ...defaults };
export function __setProfileRouteDependenciesForTests(
  overrides: Partial<typeof defaults>,
): () => void {
  dependencies = { ...defaults, ...overrides };
  return () => {
    dependencies = { ...defaults };
  };
}

export function startProfile(locals: App.Locals, input: Record<string, unknown>) {
  const parsed = validateStartProfileRequest(input);
  if (!parsed.ok) return operationResult({ error: parsed.error }, { status: 400 });
  const { sourceProvider, org } = parsed.value;
  try {
    const connection = selectedProfileConnection(sourceProvider, input.sourceApiUrl);
    const scopeError = validateProfileCredentialScope(sourceProvider, org, connection?.hosting);
    if (scopeError) return operationResult({ error: scopeError }, { status: 403 });
    const starters = {
      github: dependencies.startOrgProfile,
      gitlab: dependencies.startGitLabProfile,
      "bitbucket-server": dependencies.startBitbucketServerProfile,
    };
    const run = starters[sourceProvider](org, connection?.hosting);
    recordOperatorAuditEvent(locals, {
      action: "profile.started",
      resourceType: "profile",
      resourceId: run.id,
      metadata: { sourceProvider },
    });
    return operationResult(run, { status: 201 });
  } catch (error) {
    if (
      error instanceof ProfileRunCapacityError ||
      error instanceof GitLabProfileCapacityError ||
      error instanceof BitbucketProfileCapacityError
    ) {
      return operationResult(
        { error: error.message },
        { status: 429, headers: { "retry-after": "30" } },
      );
    }
    if (error instanceof LoopbackSourceError)
      return operationResult({ error: error.message }, { status: 400 });
    const configIssue = configIssueOf(error);
    if (configIssue) {
      // Names the variable and rule only; the configured value is never included.
      return operationResult({ error: configIssue.text }, { status: 400 });
    }
    const knownMessage = knownFailureMessage(error);
    if (knownMessage) {
      // Before the pattern match below, whose "configured" test would mislabel this as missing credentials.
      return operationResult({ error: knownMessage }, { status: 500 });
    }
    if (
      error instanceof GitLabSourceConfigurationError ||
      error instanceof BitbucketServerSourceConfigurationError ||
      (error instanceof Error && /token|credential|app configured|configured/i.test(error.message))
    ) {
      return operationResult(
        { error: "No source credentials configured on the server" },
        { status: 400 },
      );
    }
    console.error("[api] POST /api/profile failed", safeErrorReason(error));
    return operationResult({ error: "Internal server error" }, { status: 500 });
  }
}

export function listProfiles(queryParams: URLSearchParams) {
  const limit = Math.min(
    100,
    Math.max(1, Number.parseInt(queryParams.get("limit") ?? "50", 10) || 50),
  );
  const requested = Math.max(1, Number.parseInt(queryParams.get("page") ?? "1", 10) || 1);
  const total = dependencies.countProfileRuns();
  const totalPages = Math.max(1, Math.ceil(total / limit));
  const page = Math.min(requested, totalPages);
  return {
    runs: dependencies.listProfileRuns(limit, (page - 1) * limit),
    pagination: { page, totalPages, total, limit },
  };
}
