import { env } from "node:process";
import { profileStarters } from "$lib/server/application/adapters/profile-starters";
import { getCapabilityReport, logCapabilityReport } from "$lib/server/application/capabilities";
import { settleDashboardShutdown } from "$lib/server/application/dashboard-shutdown";
import { initializeAuthentication } from "$lib/server/core/auth/startup";
import { pruneAuthRecords } from "$lib/server/core/auth/throttle";
import { closeStore, getDb, initStore } from "$lib/server/core/db";
import { beginInstanceStartup, registerInstanceTeardown } from "$lib/server/core/instance-handoff";
import { acquireInstanceLock, type InstanceLock } from "$lib/server/core/instance-lock";
import { safeErrorReason } from "$lib/server/core/safe-error";
import { recoverInterruptedMigrations } from "$lib/server/migrate/database/schema";
import {
  recoverOrphans,
  reopenMigrationAdmission,
  retireMigrations,
} from "$lib/server/migrate/manager";
import { dispatchProfiles } from "$lib/server/profile/database/queue";
import { stopActiveProfileRuns } from "$lib/server/profile/service";
import { DOMAIN_STORES } from "$lib/server/schemas";

/** The subset of Vite's `import.meta.hot` used to retire a replaced instance. */
interface HotModule {
  dispose(callback: () => void | Promise<void>): void;
}

export interface DashboardInstanceOptions {
  dataDirectory: string;
  building: boolean;
  dev: boolean;
  /**
   * Present only when a development server may re-evaluate this process's
   * modules. Production passes nothing and keeps signal-only shutdown.
   */
  hot?: HotModule;
  /** How long a reload waits for local runs to detach; defaults to five seconds. */
  retireTimeoutMs?: number;
}

/**
 * Takes the data directory, initializes the store, recovers interrupted work and
 * starts the dispatch loop. Returns whether authentication is enabled.
 */
export async function startDashboardInstance(
  options: DashboardInstanceOptions,
): Promise<{ authEnabled: boolean }> {
  const { dataDirectory, building, dev, hot, retireTimeoutMs } = options;
  // Development reload: wait for any overlapping evaluation to register, then
  // retire the previous instance in this process before taking the lock.
  // Another process still cannot acquire the lock.
  const endStartup = hot ? await beginInstanceStartup() : () => {};
  let instanceLock: InstanceLock;
  try {
    instanceLock = acquireInstanceLock(dataDirectory);
  } catch (error) {
    endStartup();
    throw error;
  }
  let authEnabled = false;
  let profileDispatch: ReturnType<typeof setInterval> | undefined;

  async function initialize(): Promise<void> {
    try {
      initStore(`${dataDirectory}/gh-migrate.db`, [...DOMAIN_STORES]);
      // A predecessor sharing this module graph fenced admission while retiring.
      reopenMigrationAdmission();
      if (!building) {
        const authStartup = await initializeAuthentication(
          {
            username: env.GH_MIGRATE_USER,
            password: env.GH_MIGRATE_PASS,
            allowUnauthenticated: env.GH_MIGRATE_ALLOW_UNAUTHENTICATED,
            development: dev,
          },
          getDb(),
        );
        authEnabled = authStartup.authEnabled;
        pruneAuthRecords();
        if (authStartup.bootstrappedUser) {
          console.log("[auth] Created the first administrator from bootstrap credentials");
        }
        if (!authStartup.authEnabled) {
          console.warn(
            authStartup.unauthenticatedReason === "explicit"
              ? "[hooks] Unauthenticated mode explicitly enabled; anyone who can reach the app has operator access."
              : "[hooks] Development fallback to unauthenticated mode: no bootstrap credentials were found (GH_MIGRATE_USER and GH_MIGRATE_PASS) and GH_MIGRATE_ALLOW_UNAUTHENTICATED is unset. Anyone who can reach the app has operator access.",
          );
        }
      }
      logCapabilityReport(getCapabilityReport());
      recoverOrphans();
      if (!building)
        profileDispatch = setInterval(() => {
          try {
            dispatchProfiles((provider, namespace) => profileStarters[provider](namespace));
          } catch (error) {
            console.error("[profile queue] Dispatch failed", safeErrorReason(error));
          }
        }, 3000).unref();
    } catch (error) {
      closeStore();
      instanceLock.release();
      throw error;
    }
  }
  const ready = initialize();

  // Every caller awaits one drain, so a repeated signal cannot skip it.
  // Production (`reload` false) is the original shutdown: drain profile runs,
  // classify interrupted migrations, close the store, release the lock. It never
  // aborts running migrations. A development reload instead detaches this
  // process's local runs (see retireMigrations), leaves every persisted state to
  // the successor's recovery, and keeps the lock unless they have settled.
  let retiring: Promise<0 | 1> | undefined;
  function retireInstance(reload: boolean): Promise<0 | 1> {
    retiring ??= (async () => {
      await ready.catch(() => {});
      clearInterval(profileDispatch);
      if (reload && !(await retireMigrations(retireTimeoutMs))) {
        throw new Error(
          "Migration runs did not stop before the reload; restart the development server",
        );
      }
      let exitCode: 0 | 1 = 1;
      try {
        exitCode = await settleDashboardShutdown(
          stopActiveProfileRuns,
          reload ? () => {} : () => recoverInterruptedMigrations(getDb()),
        );
      } finally {
        closeStore();
        instanceLock.release();
      }
      return exitCode;
    })();
    return retiring;
  }

  async function shutdown(signal: string): Promise<void> {
    console.log(`[hooks] ${signal} received - shutting down`);
    let exitCode: 0 | 1 = 1;
    try {
      exitCode = await retireInstance(false);
    } finally {
      process.exit(exitCode);
    }
  }
  const onSigterm = () => void shutdown("SIGTERM");
  const onSigint = () => void shutdown("SIGINT");
  const attachSignals = () => {
    process.on("SIGTERM", onSigterm);
    process.on("SIGINT", onSigint);
  };
  const detachSignals = () => {
    process.off("SIGTERM", onSigterm);
    process.off("SIGINT", onSigint);
  };

  if (hot) {
    // Registered before initialization yields so an overlapping reload finds
    // this instance and waits for it. Signals stay attached until the drain
    // completes so a signal during it still waits instead of killing the process.
    attachSignals();
    const registration = registerInstanceTeardown(async () => {
      await retireInstance(true);
      detachSignals();
    });
    endStartup();
    hot.dispose(registration.retire);
    try {
      await ready;
    } catch (error) {
      registration.forget();
      detachSignals();
      throw error;
    }
  } else {
    await ready;
    attachSignals();
  }
  return { authEnabled };
}
