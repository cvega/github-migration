import { safeErrorReason } from "./safe-error";

type Teardown = () => void | Promise<void>;

// A development-server restart re-evaluates server modules inside the same
// process, so the previous evaluation's closures are the only handle on its
// timers, listeners and data-directory lock. The registry lives on globalThis
// because module-local state is replaced by the restart.
const REGISTRY = Symbol.for("gh-migrate.instance-teardown");
const STARTUP_GATE = Symbol.for("gh-migrate.instance-startup");
type Registry = { [REGISTRY]?: Teardown; [STARTUP_GATE]?: Promise<void> };

/** Tears down a previous in-process instance, if any, before a new one starts. */
export async function retirePreviousInstance(): Promise<void> {
  const holder = globalThis as Registry;
  const previous = holder[REGISTRY];
  delete holder[REGISTRY];
  if (!previous) return;
  try {
    await previous();
  } catch (error) {
    // The data-directory lock still decides whether the new instance may start.
    console.error("[hooks] Previous instance teardown failed", safeErrorReason(error));
  }
}

/**
 * Serializes overlapping evaluations. Claim the gate before any other await:
 * it resolves once the previous evaluation has registered (or failed) and its
 * instance has been retired. Call the returned function when this evaluation
 * has registered its own teardown or abandoned startup; extra calls are no-ops.
 */
export async function beginInstanceStartup(): Promise<() => void> {
  const holder = globalThis as Registry;
  const predecessor = holder[STARTUP_GATE] ?? Promise.resolve();
  let open!: () => void;
  holder[STARTUP_GATE] = new Promise<void>((resolve) => {
    open = resolve;
  });
  await predecessor;
  await retirePreviousInstance();
  return open;
}

export interface InstanceRegistration {
  /** Retires this instance, unless a successor has since replaced it. */
  retire(): Promise<void>;
  /** Drops the registration without running teardown (failed startup). */
  forget(): void;
}

/**
 * Records how to tear this instance down. `retire` runs it only while it is
 * still the registered instance, so a stale hot-dispose callback cannot tear
 * down its successor.
 */
export function registerInstanceTeardown(teardown: Teardown): InstanceRegistration {
  const holder = globalThis as Registry;
  holder[REGISTRY] = teardown;
  const forget = () => {
    if (holder[REGISTRY] === teardown) delete holder[REGISTRY];
  };
  return {
    forget,
    async retire() {
      if (holder[REGISTRY] !== teardown) return;
      forget();
      await teardown();
    },
  };
}
