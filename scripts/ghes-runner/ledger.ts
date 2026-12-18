import { Database } from "bun:sqlite";
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";

const attemptSchema = z.object({
  id: z.string(),
  appliance: z.string(),
  command: z.enum(["prepare", "map", "import", "audit", "unlock"]),
  fingerprint: z.string(),
});
export type CommandAttempt = z.infer<typeof attemptSchema>;

interface CommandTransport {
  // Only the returned function can send. Return an exit only after command-specific validation.
  connect(binding: CommandAttempt): Promise<() => Promise<number | null>>;
}

const rowSchema = attemptSchema.extend({
  state: z.enum([
    "queued",
    "dispatched",
    "finished",
    "never_started",
    "unconfirmed",
    "operator_confirmed_inactive",
  ]),
  exitCode: z.number().int().nullable(),
  claimNonce: z.uuid().nullable(),
});

const receiptSchema = rowSchema
  .extend({
    state: z.enum(["finished", "never_started", "unconfirmed"]),
    claimNonce: z.uuid(),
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

type StoreRole = "ledger" | "journal" | "claims";

function readStoreId(db: Database, role: StoreRole) {
  const table = db
    .query("SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'store_pair'")
    .get();
  if (!table) return null;
  const row = db.query("SELECT id, role FROM store_pair WHERE singleton = 1").get();
  const parsed = z.object({ id: z.uuid(), role: z.literal(role) }).safeParse(row);
  return parsed.success ? parsed.data.id : null;
}

function writeStoreId(db: Database, id: string, role: StoreRole) {
  db.transaction(() => {
    db.exec(
      "CREATE TABLE store_pair (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), id TEXT NOT NULL, role TEXT NOT NULL) STRICT",
    );
    db.query("INSERT INTO store_pair (singleton, id, role) VALUES (1, ?, ?)").run(id, role);
  }).immediate();
}

const provision = Symbol("provision store pair");

function writePairPin(pinPath: string) {
  // The pin must survive independently of either database. Reserve it before
  // creating the stores so an interrupted provision cannot be retried silently.
  const fd = openSync(pinPath, "wx", 0o600);
  try {
    writeFileSync(fd, crypto.randomUUID());
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  const directory = openSync(dirname(pinPath), "r");
  try {
    fsyncSync(directory);
  } finally {
    closeSync(directory);
  }
}

function openPairId(path: string, receiptPath: string, claimPath: string, fresh: boolean): string {
  const pinPath = `${path}.identity`;
  if (fresh) {
    if ([pinPath, path, receiptPath, claimPath].some(existsSync))
      throw new Error("GHES runner store pair already exists or is incomplete");
    writePairPin(pinPath);
    closeSync(openSync(path, "wx", 0o600));
    closeSync(openSync(receiptPath, "wx", 0o600));
    closeSync(openSync(claimPath, "wx", 0o600));
  }
  if (![pinPath, path, receiptPath, claimPath].every(existsSync))
    throw new Error("GHES runner store pair is incomplete");

  const pin = z.uuid().safeParse(readFileSync(pinPath, "utf8"));
  if (!pin.success) throw new Error("GHES runner store pair identity is invalid");
  return pin.data;
}

function heldClaim(reason: "claim_mismatch" | "database_busy" = "claim_mismatch") {
  return { state: "held", reason, receiptPending: false } as const;
}

function holdOnBusy<T>(operation: () => T) {
  try {
    return operation();
  } catch (error) {
    if (!isSqliteBusy(error)) throw error;
    return heldClaim("database_busy");
  }
}

export class RunnerLedger {
  readonly #db: Database;
  readonly #receipts: Database;
  readonly #claims: Database;
  readonly pairId: string;

  static provision(path: string, claimPath: string, busyTimeoutMs = 5000) {
    return new RunnerLedger(path, claimPath, busyTimeoutMs, provision);
  }

  constructor(path: string, claimPath: string, busyTimeoutMs = 5000, mode?: typeof provision) {
    if (!Number.isSafeInteger(busyTimeoutMs) || busyTimeoutMs < 0 || busyTimeoutMs > 5000)
      throw new RangeError("Invalid SQLite busy timeout");
    const receiptPath = `${path}.receipts`;
    const fresh = mode === provision;
    this.pairId = openPairId(path, receiptPath, claimPath, fresh);
    const ledger = new Database(path, { strict: true, create: false });
    let journal: Database | undefined;
    let claims: Database | undefined;
    try {
      journal = new Database(receiptPath, { strict: true, create: false });
      claims = new Database(claimPath, { strict: true, create: false });
      if (!fresh) {
        if (
          readStoreId(ledger, "ledger") !== this.pairId ||
          readStoreId(journal, "journal") !== this.pairId ||
          readStoreId(claims, "claims") !== this.pairId
        )
          throw new Error("GHES runner store pair does not match its pinned identity");
      }
      for (const db of [ledger, journal, claims]) {
        db.exec(`
          PRAGMA busy_timeout = ${busyTimeoutMs};
          PRAGMA journal_mode = WAL;
          PRAGMA synchronous = FULL;
        `);
      }
      if (fresh) this.#initializeStores(ledger, journal, claims);
      this.#db = ledger;
      this.#receipts = journal;
      this.#claims = claims;
    } catch (error) {
      claims?.close();
      journal?.close();
      ledger.close();
      throw error;
    }
  }

  #initializeStores(ledger: Database, journal: Database, claims: Database) {
    ledger.exec(`
      CREATE TABLE IF NOT EXISTS attempts (
        id TEXT PRIMARY KEY, appliance TEXT NOT NULL, command TEXT NOT NULL,
        fingerprint TEXT NOT NULL, state TEXT NOT NULL
          CHECK (state IN ('queued','dispatched','finished','never_started','unconfirmed','operator_confirmed_inactive')),
        exit_code INTEGER, claim_nonce TEXT UNIQUE,
        CHECK (state != 'dispatched' OR claim_nonce IS NOT NULL),
        CHECK ((state = 'finished') = (exit_code IS NOT NULL))
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS appliance_in_flight ON attempts (appliance)
        WHERE state IN ('dispatched', 'unconfirmed');
    `);
    // A writer holding the attempt ledger cannot block this receipt journal.
    journal.exec(`
      CREATE TABLE IF NOT EXISTS receipts (
        claim_nonce TEXT PRIMARY KEY, id TEXT NOT NULL, appliance TEXT NOT NULL, command TEXT NOT NULL,
        fingerprint TEXT NOT NULL, state TEXT NOT NULL
          CHECK (state IN ('finished','never_started','unconfirmed')),
        exit_code INTEGER,
        CHECK ((state = 'finished') = (exit_code IS NOT NULL))
      ) STRICT;
    `);
    claims.exec(`
      CREATE TABLE claims (
        id TEXT PRIMARY KEY, appliance TEXT NOT NULL, nonce TEXT NOT NULL UNIQUE, fingerprint TEXT NOT NULL,
        held INTEGER NOT NULL CHECK (held IN (0, 1))
      ) STRICT;
      CREATE UNIQUE INDEX outstanding_claim ON claims (appliance) WHERE held = 1;
    `);
    writeStoreId(claims, this.pairId, "claims");
    writeStoreId(ledger, this.pairId, "ledger");
    writeStoreId(journal, this.pairId, "journal");
  }

  close() {
    this.#claims.close();
    this.#receipts.close();
    this.#db.close();
  }

  #readAttempt(attempt: CommandAttempt) {
    const raw = this.#db
      .query(
        "SELECT id, appliance, command, fingerprint, state, exit_code AS exitCode, claim_nonce AS claimNonce FROM attempts WHERE id = ?",
      )
      .get(attempt.id);
    return readBoundRow(raw, attempt);
  }

  #readClaim(attempt: CommandAttempt) {
    const witness = this.#claims
      .query("SELECT nonce, appliance, held, fingerprint FROM claims WHERE id = ?")
      .get(attempt.id);
    return z
      .object({ nonce: z.uuid(), appliance: z.string(), held: z.int(), fingerprint: z.string() })
      .nullable()
      .parse(witness);
  }

  #read(attempt: CommandAttempt) {
    const row = this.#readAttempt(attempt);
    const claim = this.#readClaim(attempt);
    if (!claim) {
      if (
        row?.claimNonce ||
        row?.state === "finished" ||
        row?.state === "operator_confirmed_inactive"
      )
        return heldClaim();
      return row;
    }
    if (
      row?.claimNonce !== claim.nonce ||
      claim.appliance !== attempt.appliance ||
      claim.fingerprint !== attempt.fingerprint
    )
      return heldClaim();
    if (
      claim.held &&
      (row.state === "finished" ||
        row.state === "never_started" ||
        row.state === "operator_confirmed_inactive")
    )
      return heldClaim();
    return row;
  }

  #observe(attempt: CommandAttempt) {
    return holdOnBusy(() => {
      const initial = this.#read(attempt);
      if (initial?.state !== "held") return initial;
      // Claim writers hold the ledger lock while committing the independent witness.
      // An unlocked read can see that witness before the matching ledger commit.
      return this.#db.transaction(() => this.#read(attempt)).immediate();
    });
  }

  #readReceipt(attempt: CommandAttempt, claimNonce: string) {
    const raw = this.#receipts
      .query(
        "SELECT id, appliance, command, fingerprint, state, exit_code AS exitCode, claim_nonce AS claimNonce FROM receipts WHERE claim_nonce = ?",
      )
      .get(claimNonce);
    const row = readBoundRow(raw, attempt);
    return row ? receiptSchema.parse(row) : null;
  }

  status(attempt: CommandAttempt) {
    const row = this.#observe(attempt);
    if (row?.state === "held") return row;
    return (
      row && {
        ...row,
        receiptPending:
          row.state === "dispatched" &&
          row.claimNonce !== null &&
          this.#readReceipt(attempt, row.claimNonce) !== null,
      }
    );
  }

  #register(attempt: CommandAttempt, state: "queued" | "never_started") {
    return holdOnBusy(() =>
      this.#db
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
        .immediate(),
    );
  }

  submit(attempt: CommandAttempt) {
    return this.#register(attempt, "queued");
  }

  fenceBeforeStart(attempt: CommandAttempt) {
    return this.#register(attempt, "never_started");
  }

  #claim(attempt: CommandAttempt, nonce: string) {
    return this.#db
      .transaction(() => {
        if (this.#read(attempt)?.state !== "queued") return null;
        // A caller-supplied nonce must never adopt an old journal entry.
        if (this.#readReceipt(attempt, nonce)) throw new Error("Claim nonce already used");
        const claimed =
          this.#db
            .query(`
          UPDATE attempts SET state = 'dispatched', claim_nonce = ? WHERE id = ?
            AND NOT EXISTS (
              SELECT 1 FROM attempts WHERE appliance = ?
                AND state IN ('dispatched','unconfirmed')
            )
        `)
            .run(nonce, attempt.id, attempt.appliance).changes === 1;
        if (!claimed) return null;
        // Commit this fence before committing the dispatch in the runner ledger.
        // A crash between the writes can hold capacity but cannot allow a resend.
        const recorded =
          this.#claims
            .query(`
          INSERT INTO claims (id, appliance, nonce, fingerprint, held)
          SELECT ?, ?, ?, ?, 1 WHERE NOT EXISTS (
            SELECT 1 FROM claims WHERE appliance = ? AND held = 1
          )
        `)
            .run(attempt.id, attempt.appliance, nonce, attempt.fingerprint, attempt.appliance)
            .changes === 1;
        if (!recorded) {
          this.#db
            .query("UPDATE attempts SET state = 'queued', claim_nonce = NULL WHERE id = ?")
            .run(attempt.id);
          return null;
        }
        return nonce;
      })
      .immediate();
  }

  // Offline only, under the daemon's exclusive directory lock. The independent
  // witness binds even a missing or rolled-back attempt to its original input.
  confirmInactive(attempt: CommandAttempt, nonce: string) {
    this.#db
      .transaction(() => {
        const claim = this.#readClaim(attempt);
        const row = this.#readAttempt(attempt);
        const receipt = this.#readReceipt(attempt, nonce);
        if (
          claim?.held !== 1 ||
          claim.nonce !== nonce ||
          claim.appliance !== attempt.appliance ||
          claim.fingerprint !== attempt.fingerprint ||
          (row?.claimNonce && row.claimNonce !== nonce) ||
          row?.state === "finished" ||
          row?.state === "never_started" ||
          (receipt && receipt.state !== "unconfirmed")
        )
          throw new Error("No matching unresolved GHES claim");

        this.#db
          .query(`
        INSERT INTO attempts (id, appliance, command, fingerprint, state, claim_nonce)
        VALUES (?, ?, ?, ?, 'operator_confirmed_inactive', ?)
        ON CONFLICT(id) DO UPDATE SET state = excluded.state, claim_nonce = excluded.claim_nonce
      `)
          .run(attempt.id, attempt.appliance, attempt.command, attempt.fingerprint, nonce);
      })
      .immediate();

    // Commit the replay fence first. A crash here still blocks other work
    // and hides the inactive result until the administrator repeats recovery.
    const released = this.#claims
      .query(`
      UPDATE claims SET held = 0
      WHERE id = ? AND appliance = ? AND nonce = ? AND fingerprint = ? AND held = 1
    `)
      .run(attempt.id, attempt.appliance, nonce, attempt.fingerprint);
    if (released.changes !== 1) throw new Error("GHES runner claim mismatch");
  }

  async recoverReceipts() {
    const pending = this.#db
      .query("SELECT id, appliance, command, fingerprint FROM attempts WHERE state = 'dispatched'")
      .all();
    for (const raw of pending) {
      await this.publishPending(attemptSchema.parse(raw));
    }
  }

  // Safe to retry on reconnect. This path never calls the transport.
  async publishPending(attempt: CommandAttempt) {
    const binding = { ...attempt };
    const claim = this.#observe(binding);
    if (claim?.state === "held") return claim;
    if (claim?.state !== "dispatched" || claim.claimNonce === null) return this.status(binding);
    const receipt = this.#readReceipt(binding, claim.claimNonce);
    if (!receipt) return this.status(binding);
    await writeWithBusyRetry(() => {
      this.#db
        .transaction(() => {
          const published =
            this.#db
              .query(`
        UPDATE attempts SET state = ?, exit_code = ?
        WHERE id = ? AND appliance = ? AND command = ? AND fingerprint = ?
          AND claim_nonce = ? AND state = 'dispatched'
      `)
              .run(
                receipt.state,
                receipt.exitCode,
                receipt.id,
                receipt.appliance,
                receipt.command,
                receipt.fingerprint,
                receipt.claimNonce,
              ).changes === 1;
          if (published && receipt.state !== "unconfirmed") {
            const released =
              this.#claims
                .query("UPDATE claims SET held = 0 WHERE id = ? AND appliance = ? AND nonce = ?")
                .run(receipt.id, receipt.appliance, receipt.claimNonce).changes === 1;
            if (!released) throw new Error("GHES runner claim mismatch; appliance remains held");
          }
        })
        .immediate();
    });
    return this.status(binding);
  }

  async #record(
    attempt: CommandAttempt,
    claimNonce: string,
    state: "finished" | "never_started" | "unconfirmed",
    exitCode: number | null,
  ) {
    const stored = await writeWithBusyRetry(() => {
      this.#receipts
        .query(
          "INSERT INTO receipts (claim_nonce, id, appliance, command, fingerprint, state, exit_code) VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          claimNonce,
          attempt.id,
          attempt.appliance,
          attempt.command,
          attempt.fingerprint,
          state,
          exitCode,
        );
    });
    if (!stored) throw new Error("Receipt journal is busy; attempt remains held");
    return this.publishPending(attempt);
  }

  async execute(
    request: CommandAttempt,
    transport: CommandTransport,
    nonce: string = crypto.randomUUID(),
  ) {
    const attempt = { ...request };
    const claimNonce = holdOnBusy(() => this.#claim(attempt, nonce));
    if (claimNonce === null) return this.status(attempt);
    if (typeof claimNonce !== "string") return claimNonce;

    let send: () => Promise<number | null>;
    try {
      send = await transport.connect({ ...attempt });
    } catch {
      return this.#record(attempt, claimNonce, "never_started", null);
    }

    // Crashing after claim and before receipt is ambiguous. A reopened runner
    // must never repeat a transport call for this attempt.
    const outcome = await Promise.resolve()
      .then(send)
      .catch(() => null);
    const exit = Number.isSafeInteger(outcome) ? outcome : null;
    return this.#record(attempt, claimNonce, exit === null ? "unconfirmed" : "finished", exit);
  }
}
