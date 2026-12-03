/**
 * The only module that touches `process.env`. Nothing is read or validated at
 * startup, so each setting keeps the validation timing of the code that uses
 * it: an optional integration is only validated when that integration is used.
 */
import { CONFIG_CATALOG } from "./catalog.ts";

export type Environment = Readonly<Record<string, string | undefined>>;
export type EnvironmentSource = () => Environment;

export const processEnvironment: EnvironmentSource = () => process.env;

/**
 * A source that consults `source` on the first read and then keeps returning
 * what that read observed, so one configuration instance cannot see two
 * different environments. Only cataloged variables are captured.
 */
export function readOnce(source: EnvironmentSource): EnvironmentSource {
  let snapshot: Environment | undefined;
  return () => {
    if (!snapshot) {
      const live = source();
      snapshot = Object.freeze(
        Object.fromEntries(Object.keys(CONFIG_CATALOG).map((name) => [name, live[name]])),
      );
    }
    return snapshot;
  };
}

/** The environment a child process inherits, with command-specific overrides on top. */
export function childProcessEnvironment(
  overrides?: Record<string, string>,
): Record<string, string | undefined> {
  return overrides ? { ...process.env, ...overrides } : process.env;
}
