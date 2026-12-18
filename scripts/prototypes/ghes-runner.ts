import { Database } from "bun:sqlite";
import { z } from "zod";

export interface CommandAttempt {
  id: string;
  appliance: string;
  command: "prepare" | "map" | "import" | "audit" | "unlock";
  fingerprint: string;
}

// These are simulated supervisor receipts, not markers parsed from GHES output.
const endBoundary = {
  prepare: "prepare-ended",
  map: "map-ended",
  import: "import-ended",
  audit: "audit-ended",
  unlock: "unlock-ended",
} as const;

export type TransportResult =
  | {
      kind: "closed";
      exitCode: number;
      proof?: {
        attempt: CommandAttempt;
        boundary: (typeof endBoundary)[CommandAttempt["command"]];
        guardReleased: boolean;
        pendingWork: boolean;
      };
    }
  | { kind: "unconfirmed" };

export interface OfflineTransport {
  // Connecting must not submit the command. Only the returned function can send it.
  connect(): Promise<() => Promise<TransportResult>>;
}

function verifiedExit(attempt: CommandAttempt, result: TransportResult): number | null {
  if (result.kind !== "closed" || !Number.isSafeInteger(result.exitCode)) return null;
  const proof = result.proof;
  if (
    proof?.guardReleased !== true ||
    proof.pendingWork !== false ||
    proof.boundary !== endBoundary[attempt.command] ||
    proof.attempt.id !== attempt.id ||
    proof.attempt.appliance !== attempt.appliance ||
    proof.attempt.command !== attempt.command ||
    proof.attempt.fingerprint !== attempt.fingerprint
  )
    return null;
  return result.exitCode;
}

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

  constructor(path: string, busyTimeoutMs = 5000) {
    if (!Number.isSafeInteger(busyTimeoutMs) || busyTimeoutMs < 0 || busyTimeoutMs > 5000)
      throw new RangeError("Invalid SQLite busy timeout");
    this.#db = new Database(path, { strict: true });
    this.#db.exec(`
      PRAGMA busy_timeout = ${busyTimeoutMs};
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

  async #publish(
    attempt: CommandAttempt,
    state: "finished" | "never_started" | "unconfirmed",
    exitCode: number | null,
  ) {
    const update = this.#db.query(
      "UPDATE attempts SET state = ?, exit_code = ? WHERE id = ? AND state = 'dispatched'",
    );
    for (;;) {
      try {
        update.run(state, exitCode, attempt.id);
        return this.status(attempt);
      } catch (error) {
        if (!(error instanceof Error) || !("code" in error) || error.code !== "SQLITE_BUSY")
          throw error;
        // Retry only the ledger write. The attempt remains held until it commits.
        await Bun.sleep(25);
      }
    }
  }

  async execute(request: CommandAttempt, transport: OfflineTransport) {
    const attempt = { ...request };
    if (!this.#claim(attempt)) return this.status(attempt);

    let send: () => Promise<TransportResult>;
    try {
      send = await transport.connect();
    } catch {
      return this.#publish(attempt, "never_started", null);
    }

    // Crashing after claim and before receipt is ambiguous. A reopened runner
    // must never repeat a transport call for this attempt.
    const outcome = await Promise.resolve()
      .then(send)
      .catch(() => ({ kind: "unconfirmed" as const }));
    const exit = verifiedExit(attempt, outcome);
    return this.#publish(attempt, exit === null ? "unconfirmed" : "finished", exit);
  }
}
