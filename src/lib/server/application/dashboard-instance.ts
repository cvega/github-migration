import { startQueuedProfile } from "$lib/server/application/adapters/profile-starters";
import { getCapabilityReport, logCapabilityReport } from "$lib/server/application/capabilities";
import { settleDashboardShutdown } from "$lib/server/application/dashboard-shutdown";
import { initializeAuthentication } from "$lib/server/core/auth/startup";
import { pruneAuthRecords } from "$lib/server/core/auth/throttle";
import { config } from "$lib/server/core/config";
import { closeStore, getDb, initStore } from "$lib/server/core/db";
import { beginInstanceStartup, registerInstanceTeardown } from "$lib/server/core/instance-handoff";
import { acquireInstanceLock, type InstanceLock } from "$lib/server/core/instance-lock";
import { safeErrorReason } from "$lib/server/core/safe-error";
import {
  recoverDryRunExports,
  retireDryRunExports,
} from "$lib/server/migrate/executors/gitlab-dry-run";
import {
  recoverOrphans,
  reopenMigrationAdmission,
  retireMigrations,
} from "$lib/server/migrate/manager";
import { startDestinationCounts } from "$lib/server/migrate/runs/destination-counts";
import { recoverInterruptedMigrations } from "$lib/server/migrate/runs/startup-recovery";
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

/** State one instance shares between its startup and its retirement. */
interface DashboardInstance {
  readonly options: DashboardInstanceOptions;
  readonly lock: InstanceLock;
  /** Settles when initialization completes; rejects if it failed. */
  ready: Promise<void>;
  authEnabled: boolean;
  stopDestinationCounts?: () => void;
  profileDispatch?: ReturnType<typeof setInterval>;
  retiring?: Promise<0 | 1>;
}

interface SignalHandlers {
  attach(): void;
  detach(): void;
}

/**
 * Takes the data directory, initializes the store, recovers interrupted work and
 * starts the dispatch loop. Returns whether authentication is enabled.
 */
export async function startDashboardInstance(
  options: DashboardInstanceOptions,
): Promise<{ authEnabled: boolean }> {
  // Development reload: wait for any overlapping evaluation to register, then
  // retire the previous instance in this process before taking the lock.
  // Another process still cannot acquire the lock.
  const endStartup = options.hot ? await beginInstanceStartup() : () => {};
  const instance = startInstance(options, endStartup);
  const signals = signalHandlers(instance);
  if (options.hot) {
    await retireOnReload(instance, options.hot, endStartup, signals);
  } else {
    await instance.ready;
    signals.attach();
  }
  return { authEnabled: instance.authEnabled };
}

/** Takes the lock and begins initialization; `ready` settles when it completes. */
function startInstance(
  options: DashboardInstanceOptions,
  endStartup: () => void,
): DashboardInstance {
  let lock: InstanceLock;
  try {
    lock = acquireInstanceLock(options.dataDirectory);
  } catch (error) {
    endStartup();
    throw error;
  }
  const instance: DashboardInstance = {
    options,
    lock,
    authEnabled: false,
    ready: Promise.resolve(),
  };
  // Assigned before returning, so callers can register the instance for a
  // reload before initialization yields.
  instance.ready = initializeInstance(instance);
  return instance;
}

async function initializeInstance(instance: DashboardInstance): Promise<void> {
  const { dataDirectory, building, dev } = instance.options;
  try {
    initStore(`${dataDirectory}/gh-migrate.db`, [...DOMAIN_STORES]);
    // A predecessor sharing this module graph fenced admission while retiring.
    reopenMigrationAdmission();
    if (!building) instance.authEnabled = await enableAuthentication(dev);
    logCapabilityReport(getCapabilityReport());
    if (!building) await recoverDryRunExports();
    recoverOrphans();
    if (!building) {
      instance.profileDispatch = startProfileDispatch();
      instance.stopDestinationCounts = startDestinationCounts();
    }
  } catch (error) {
    closeStore();
    instance.lock.release();
    throw error;
  }
}

async function enableAuthentication(dev: boolean): Promise<boolean> {
  const authStartup = await initializeAuthentication(
    {
      ...config.instance.bootstrap(),
      development: dev,
    },
    getDb(),
  );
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
  return authStartup.authEnabled;
}

function startProfileDispatch(): ReturnType<typeof setInterval> {
  return setInterval(() => {
    try {
      dispatchProfiles(startQueuedProfile);
    } catch (error) {
      console.error("[profile queue] Dispatch failed", safeErrorReason(error));
    }
  }, 3000).unref();
}

// Every caller awaits one drain, so a repeated signal cannot skip it.
// Production (`reload` false) is the original shutdown: drain profile runs,
// classify interrupted migrations, close the store, release the lock. It never
// aborts running migrations. A development reload instead detaches this
// process's local runs (see retireMigrations), leaves every persisted state to
// the successor's recovery, and keeps the lock unless they have settled.
function retireInstance(instance: DashboardInstance, reload: boolean): Promise<0 | 1> {
  instance.retiring ??= settleRetirement(instance, reload);
  return instance.retiring;
}

async function settleRetirement(instance: DashboardInstance, reload: boolean): Promise<0 | 1> {
  await instance.ready.catch(() => {});
  clearInterval(instance.profileDispatch);
  instance.stopDestinationCounts?.();
  await retireDryRunExports();
  if (reload && !(await retireMigrations(instance.options.retireTimeoutMs))) {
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
    instance.lock.release();
  }
  return exitCode;
}

async function shutdownInstance(instance: DashboardInstance, signal: string): Promise<void> {
  console.log(`[hooks] ${signal} received - shutting down`);
  let exitCode: 0 | 1 = 1;
  try {
    exitCode = await retireInstance(instance, false);
  } finally {
    process.exit(exitCode);
  }
}

function signalHandlers(instance: DashboardInstance): SignalHandlers {
  const onSigterm = () => void shutdownInstance(instance, "SIGTERM");
  const onSigint = () => void shutdownInstance(instance, "SIGINT");
  return {
    attach() {
      process.on("SIGTERM", onSigterm);
      process.on("SIGINT", onSigint);
    },
    detach() {
      process.off("SIGTERM", onSigterm);
      process.off("SIGINT", onSigint);
    },
  };
}

/**
 * Registers the instance for retirement by the next development reload, then
 * waits for initialization. Called before initialization yields so an
 * overlapping reload finds this instance and waits for it. Signals stay
 * attached until the drain completes so a signal during it still waits instead
 * of killing the process.
 */
async function retireOnReload(
  instance: DashboardInstance,
  hot: HotModule,
  endStartup: () => void,
  signals: SignalHandlers,
): Promise<void> {
  signals.attach();
  const registration = registerInstanceTeardown(async () => {
    await retireInstance(instance, true);
    signals.detach();
  });
  endStartup();
  hot.dispose(registration.retire);
  try {
    await instance.ready;
  } catch (error) {
    registration.forget();
    signals.detach();
    throw error;
  }
}
