/**
 * The only module that touches `process.env`. Settings are read on every
 * access rather than snapshotted at startup, so each setting keeps the
 * validation timing of the code that uses it: an optional integration is only
 * validated when that integration is used.
 */

export type Environment = Readonly<Record<string, string | undefined>>;
export type EnvironmentSource = () => Environment;

export const processEnvironment: EnvironmentSource = () => process.env;

/** The environment a child process inherits, with command-specific overrides on top. */
export function childProcessEnvironment(
  overrides?: Record<string, string>,
): Record<string, string | undefined> {
  return overrides ? { ...process.env, ...overrides } : process.env;
}
