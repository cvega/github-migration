/**
 * Abort reason used when this process stops running migrations itself (server
 * shutdown or a development reload) rather than an operator cancelling one.
 * Executors must not cancel remote imports for it: the remote outcome stays
 * unknown and recovery resumes from the saved checkpoint.
 */
export class MigrationRetired extends Error {
  constructor() {
    super("Migration run retired by server shutdown");
    this.name = "MigrationRetired";
  }
}

export function isMigrationRetirement(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true && signal.reason instanceof MigrationRetired;
}
