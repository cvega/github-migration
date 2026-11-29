import { safeErrorReason } from "./safe-error";

type Teardown = () => void | Promise<void>;

// A development-server restart re-evaluates server modules inside the same
// process, so the previous evaluation's closures are the only handle on its
// timers, listeners and data-directory lock. The registry lives on globalThis
// because module-local state is replaced by the restart.
const REGISTRY = Symbol.for("gh-migrate.instance-teardown");
type Registry = { [REGISTRY]?: Teardown };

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
 * Records how to tear this instance down. The returned function retires it only
 * while it is still the registered instance, so a stale hot-dispose callback
 * cannot tear down its successor.
 */
export function registerInstanceTeardown(teardown: Teardown): () => Promise<void> {
  const holder = globalThis as Registry;
  holder[REGISTRY] = teardown;
  return async () => {
    if (holder[REGISTRY] !== teardown) return;
    delete holder[REGISTRY];
    await teardown();
  };
}
