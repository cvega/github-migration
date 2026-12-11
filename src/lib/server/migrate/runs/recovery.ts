import type { CreateMigrationRequest, Migration } from "$lib/migrate/types";
import { getDb } from "$lib/server/core/db";
import { getMigrationExecutor } from "$lib/source-provider";
import { isGroupedImportMember } from "../database/grouped-imports";
import {
  getQueuedEnvMigrations,
  getRecoverableMigrations,
  undispatchedState,
  updateMigrationState,
} from "../database/migrations";
import {
  migrationTlsPolicyError,
  requestForMigration,
  safeParsePersistedRequestOptions,
  validatePersistedServerCredentialScope,
} from "../validate";
import { activeMigrationRuns } from "./active";
import { recordExistingGhesQueueHold } from "./queue";
import { auditSourceTlsOverride } from "./source-tls-audit";
import { recoverInterruptedMigrations } from "./startup-recovery";

export interface MigrationRecoveryDependencies {
  launchRecoveredPipeline(migration: Migration): boolean;
  drainQueue(): void;
  hasExecutor(migration: Migration): boolean;
  validateScope(request: CreateMigrationRequest): string | null;
}

function defaults(
  dependencies: Pick<MigrationRecoveryDependencies, "launchRecoveredPipeline" | "drainQueue">,
): MigrationRecoveryDependencies {
  return {
    ...dependencies,
    hasExecutor: (migration) =>
      getMigrationExecutor(
        migration.sourceProvider,
        migration.targetPlatform,
        migration.sourceApiUrl,
      ) !== null,
    validateScope: validatePersistedServerCredentialScope,
  };
}

function recoveryError(
  migration: Migration,
  request: CreateMigrationRequest,
  dependencies: MigrationRecoveryDependencies,
): string | null {
  const scopeError = dependencies.validateScope(request);
  if (scopeError) return scopeError;
  const tlsError = migrationTlsPolicyError(request);
  if (tlsError) auditSourceTlsOverride(migration, "recovery", "denied", undefined);
  return tlsError;
}

function resumeMigration(migration: Migration, dependencies: MigrationRecoveryDependencies) {
  if (!dependencies.hasExecutor(migration)) {
    updateMigrationState(migration.id, "reconciliation_required", {
      failureReason:
        "No executor is available for this route. Confirm the remote migration is inactive before completing review.",
      completedAt: new Date().toISOString(),
    });
    return;
  }
  const request = requestForMigration(
    migration,
    safeParsePersistedRequestOptions(migration.requestOptions) ?? {},
  );
  const scopeError = recoveryError(migration, request, dependencies);
  if (scopeError) {
    updateMigrationState(migration.id, "reconciliation_required", {
      failureReason: scopeError,
      completedAt: new Date().toISOString(),
    });
    return;
  }
  dependencies.launchRecoveredPipeline(migration);
}

function restoreQueuedMigration(migration: Migration, dependencies: MigrationRecoveryDependencies) {
  // The shared queue restores owned imports as a unit and checks every member before running.
  if (migration.ownerUserId && isGroupedImportMember(migration.id)) return;
  if (!dependencies.hasExecutor(migration)) {
    updateMigrationState(migration.id, undispatchedState(migration.id), {
      failureReason: `${migration.sourceProvider} migration execution is not supported`,
      completedAt: new Date().toISOString(),
    });
    return;
  }
  const options = safeParsePersistedRequestOptions(migration.requestOptions);
  if (!options) {
    updateMigrationState(migration.id, undispatchedState(migration.id), {
      failureReason: "Queued migration request options lost (internal error)",
      completedAt: new Date().toISOString(),
    });
    return;
  }
  const request = requestForMigration(migration, options);
  const scopeError = recoveryError(migration, request, dependencies);
  if (scopeError) {
    updateMigrationState(migration.id, undispatchedState(migration.id), {
      failureReason: scopeError,
      completedAt: new Date().toISOString(),
    });
    return;
  }
  activeMigrationRuns.enqueue(migration.id, request);
}

export function recoverMigrationRuns(
  overrides: Pick<MigrationRecoveryDependencies, "launchRecoveredPipeline" | "drainQueue"> &
    Partial<Pick<MigrationRecoveryDependencies, "hasExecutor" | "validateScope">>,
): void {
  const dependencies = { ...defaults(overrides), ...overrides };
  recoverInterruptedMigrations(getDb());

  for (const migration of getRecoverableMigrations()) resumeMigration(migration, dependencies);
  for (const migration of getQueuedEnvMigrations()) restoreQueuedMigration(migration, dependencies);
  recordExistingGhesQueueHold();
  dependencies.drainQueue();
}
