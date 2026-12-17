import { Database } from "bun:sqlite";
import { z } from "zod";

export interface CommandAttempt {
  id: string;
  appliance: string;
  command: "prepare" | "map" | "import" | "audit" | "unlock";
  fingerprint: string;
}

/** A fake transport supplies this only after validated exit and clean channel close. */
export type TransportResult = { kind: "closed"; exitCode: number } | { kind: "unconfirmed" };

const rowSchema = z.object({
  id: z.string(),
  appliance: z.string(),
  command: z.string(),
  fingerprint: z.string(),
  state: z.enum(["queued", "dispatched", "finished", "never_started", "unconfirmed"]),
  exitCode: z.number().int().nullable(),
});

export class OfflineGhesRunner {
  readonly #db: Database;

  constructor(path: string) {
    this.#db = new Database(path, { strict: true });
    this.#db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS attempts (
        id TEXT PRIMARY KEY, appliance TEXT NOT NULL, command TEXT NOT NULL,
        fingerprint TEXT NOT NULL, state TEXT NOT NULL
          CHECK (state IN ('queued','dispatched','finished','never_started','unconfirmed')),
        exit_code INTEGER,
        CHECK ((state = 'finished') = (exit_code IS NOT NULL))
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS appliance_in_flight ON attempts (appliance)
        WHERE state IN ('dispatched', 'unconfirmed');
    `);
  }

  close() {
    this.#db.close();
  }

  #read(attempt: CommandAttempt) {
    const raw = this.#db
      .query(
        "SELECT id, appliance, command, fingerprint, state, exit_code AS exitCode FROM attempts WHERE id = ?",
      )
      .get(attempt.id);
    if (raw === null) return null;
    const row = rowSchema.parse(raw);
    if (
      row.appliance !== attempt.appliance ||
      row.command !== attempt.command ||
      row.fingerprint !== attempt.fingerprint
    )
      throw new Error("Attempt ID already bound to different work");
    return row;
  }

  status(attempt: CommandAttempt) {
    return this.#read(attempt);
  }

  #register(attempt: CommandAttempt, state: "queued" | "never_started") {
    return this.#db
      .transaction(() => {
        const current = this.#read(attempt);
        if (!current) {
          this.#db
            .query(
              "INSERT INTO attempts (id, appliance, command, fingerprint, state) VALUES (?, ?, ?, ?, ?)",
            )
            .run(attempt.id, attempt.appliance, attempt.command, attempt.fingerprint, state);
        } else if (state === "never_started" && current.state === "queued") {
          this.#db
            .query("UPDATE attempts SET state = 'never_started' WHERE id = ?")
            .run(attempt.id);
        }
        return this.#read(attempt)!;
      })
      .immediate();
  }

  submit(attempt: CommandAttempt) {
    return this.#register(attempt, "queued");
  }

  fenceBeforeStart(attempt: CommandAttempt) {
    return this.#register(attempt, "never_started");
  }

  #claim(attempt: CommandAttempt) {
    return this.#db
      .transaction(() => {
        if (this.#read(attempt)?.state !== "queued") return false;
        return (
          this.#db
            .query(`
        UPDATE attempts SET state = 'dispatched' WHERE id = ?
          AND NOT EXISTS (
            SELECT 1 FROM attempts WHERE appliance = ?
              AND state IN ('dispatched','unconfirmed')
          )
      `)
            .run(attempt.id, attempt.appliance).changes === 1
        );
      })
      .immediate();
  }

  async execute(request: CommandAttempt, transport: () => Promise<TransportResult>) {
    const attempt = { ...request };
    if (!this.#claim(attempt)) return this.status(attempt);

    // Once the claim commits, a crash before or after sending looks the same.
    // A reopened runner must never repeat the transport call for this attempt.
    const outcome = await Promise.resolve()
      .then(transport)
      .catch(() => ({ kind: "unconfirmed" as const }));
    const closed = outcome.kind === "closed" && Number.isSafeInteger(outcome.exitCode);
    this.#db
      .query(`
      UPDATE attempts SET state = ?, exit_code = ? WHERE id = ? AND state = 'dispatched'
    `)
      .run(closed ? "finished" : "unconfirmed", closed ? outcome.exitCode : null, attempt.id);
    return this.status(attempt);
  }
}
