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

const receiptSchema = rowSchema
  .extend({
    state: z.enum(["finished", "never_started", "unconfirmed"]),
  })
  .refine(({ state, exitCode }) => (state === "finished") === (exitCode !== null));

function readBoundRow(raw: unknown, attempt: CommandAttempt) {
  if (raw === null) return null;
  const row = rowSchema.parse(raw);
  if (
    row.id !== attempt.id ||
    row.appliance !== attempt.appliance ||
    row.command !== attempt.command ||
    row.fingerprint !== attempt.fingerprint
  )
    throw new Error("Attempt ID already bound to different work");
  return row;
}

export function isSqliteBusy(error: unknown): boolean {
  // Extended SQLite result codes keep the primary result in the low byte.
  return (
    error instanceof Error &&
    "errno" in error &&
    typeof error.errno === "number" &&
    (error.errno & 0xff) === 5
  );
}

async function writeWithBusyRetry(write: () => void): Promise<boolean> {
  for (let retry = 0; retry <= 5; retry++) {
    try {
      write();
      return true;
    } catch (error) {
      if (!isSqliteBusy(error)) throw error;
      if (retry < 5) await Bun.sleep(25);
    }
  }
  return false;
}

export class OfflineGhesRunner {
  readonly #db: Database;
  readonly #receipts: Database;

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
    // A writer holding the attempt ledger cannot block this receipt journal.
    this.#receipts = new Database(`${path}.receipts`, { strict: true });
    this.#receipts.exec(`
      PRAGMA busy_timeout = ${busyTimeoutMs};
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS receipts (
        id TEXT PRIMARY KEY, appliance TEXT NOT NULL, command TEXT NOT NULL,
        fingerprint TEXT NOT NULL, state TEXT NOT NULL
          CHECK (state IN ('finished','never_started','unconfirmed')),
        exit_code INTEGER,
        CHECK ((state = 'finished') = (exit_code IS NOT NULL))
      ) STRICT;
    `);
  }

  close() {
    this.#receipts.close();
    this.#db.close();
  }

  #read(attempt: CommandAttempt) {
    const raw = this.#db
      .query(
        "SELECT id, appliance, command, fingerprint, state, exit_code AS exitCode FROM attempts WHERE id = ?",
      )
      .get(attempt.id);
    return readBoundRow(raw, attempt);
  }

  #readReceipt(attempt: CommandAttempt) {
    const raw = this.#receipts
      .query(
        "SELECT id, appliance, command, fingerprint, state, exit_code AS exitCode FROM receipts WHERE id = ?",
      )
      .get(attempt.id);
    const row = readBoundRow(raw, attempt);
    return row ? receiptSchema.parse(row) : null;
  }

  status(attempt: CommandAttempt) {
    const row = this.#read(attempt);
    return (
      row && {
        ...row,
        receiptPending: row.state === "dispatched" && this.#readReceipt(attempt) !== null,
      }
    );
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

  // Safe to retry on reconnect. This path never calls the transport.
  async publishPending(attempt: CommandAttempt) {
    const binding = { ...attempt };
    if (this.#read(binding)?.state !== "dispatched") return this.status(binding);
    const receipt = this.#readReceipt(binding);
    if (!receipt) return this.status(binding);
    await writeWithBusyRetry(() => {
      this.#db
        .query(`
        UPDATE attempts SET state = ?, exit_code = ?
        WHERE id = ? AND appliance = ? AND command = ? AND fingerprint = ? AND state = 'dispatched'
      `)
        .run(
          receipt.state,
          receipt.exitCode,
          receipt.id,
          receipt.appliance,
          receipt.command,
          receipt.fingerprint,
        );
    });
    return this.status(binding);
  }

  async #record(
    attempt: CommandAttempt,
    state: "finished" | "never_started" | "unconfirmed",
    exitCode: number | null,
  ) {
    const stored = await writeWithBusyRetry(() => {
      this.#receipts
        .query(
          "INSERT INTO receipts (id, appliance, command, fingerprint, state, exit_code) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run(attempt.id, attempt.appliance, attempt.command, attempt.fingerprint, state, exitCode);
    });
    if (!stored) throw new Error("Receipt journal is busy; attempt remains held");
    return this.publishPending(attempt);
  }

  async execute(request: CommandAttempt, transport: OfflineTransport) {
    const attempt = { ...request };
    if (!this.#claim(attempt)) return this.status(attempt);

    let send: () => Promise<TransportResult>;
    try {
      send = await transport.connect();
    } catch {
      return this.#record(attempt, "never_started", null);
    }

    // Crashing after claim and before receipt is ambiguous. A reopened runner
    // must never repeat a transport call for this attempt.
    const outcome = await Promise.resolve()
      .then(send)
      .catch(() => ({ kind: "unconfirmed" as const }));
    const exit = verifiedExit(attempt, outcome);
    return this.#record(attempt, exit === null ? "unconfirmed" : "finished", exit);
  }
}
