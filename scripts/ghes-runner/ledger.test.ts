import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { type CommandAttempt, isSqliteBusy, RunnerLedger } from "./ledger";

// These are simulated supervisor receipts, not markers parsed from GHES output.
const endBoundary = {
  prepare: "prepare-ended",
  map: "map-ended",
  import: "import-ended",
  audit: "audit-ended",
  unlock: "unlock-ended",
} as const;

type TransportResult =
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

let directory: string;
let path: string;
let runner: RunnerLedger;
let observer: RunnerLedger;

const attempt = {
  id: "attempt-1",
  appliance: "fixture-appliance",
  command: "map",
  fingerprint: "fixture-input-sha",
} satisfies CommandAttempt;

const next = { ...attempt, id: "attempt-2" };
const exit = (exitCode: number, binding: CommandAttempt = attempt) => ({
  kind: "closed" as const,
  exitCode,
  proof: {
    attempt: binding,
    boundary: "map-ended" as const,
    guardReleased: true,
    pendingWork: false,
  },
});
const transport = (send: () => Promise<TransportResult>) => ({
  connect: async (binding: CommandAttempt) => async () => verifiedExit(binding, await send()),
});
const unexpected = () => {
  throw new Error("Transport was called");
};

const claimStore = (target: string) => join(directory, "independent", basename(target));

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "ghes-runner-"));
  mkdirSync(join(directory, "independent"));
  path = join(directory, "attempts.sqlite");
  runner = RunnerLedger.provision(path, claimStore(path), 5);
  observer = new RunnerLedger(path, claimStore(path), 5);
});

afterEach(() => {
  observer.close();
  runner.close();
  rmSync(directory, { recursive: true });
});

test("deduplicates dispatch and lets a returning dashboard observe the terminal receipt", async () => {
  runner.submit(attempt);
  const response = Promise.withResolvers<ReturnType<typeof exit>>();
  const running = runner.execute(
    attempt,
    transport(() => response.promise),
  );
  expect(observer.submit(attempt).state).toBe("dispatched");
  expect((await observer.execute(attempt, transport(unexpected)))?.state).toBe("dispatched");
  expect(observer.fenceBeforeStart(attempt).state).toBe("dispatched");
  observer.submit(next);
  expect((await observer.execute(next, transport(unexpected)))?.state).toBe("queued");
  observer.close();
  observer = new RunnerLedger(path, claimStore(path), 5);
  response.resolve(exit(1));
  await running;
  expect(observer.status(attempt)).toMatchObject({ state: "finished", exitCode: 1 });
  expect((await observer.execute(attempt, transport(unexpected)))?.state).toBe("finished");
  expect(
    (
      await observer.execute(
        next,
        transport(async () => exit(0, next)),
      )
    )?.state,
  ).toBe("finished");
});

test("fences delayed submissions before admission or after admission but before dispatch", async () => {
  runner.submit(next);
  for (const candidate of [attempt, next]) {
    expect(observer.fenceBeforeStart(candidate).state).toBe("never_started");
    expect(runner.submit(candidate).state).toBe("never_started");
    expect((await runner.execute(candidate, transport(unexpected)))?.state).toBe("never_started");
  }
});

test("a lost SSH reply blocks only that appliance and cannot be fenced as never started", async () => {
  runner.submit(attempt);
  expect((await runner.execute(attempt, transport(unexpected)))?.state).toBe("unconfirmed");
  expect(observer.fenceBeforeStart(attempt).state).toBe("unconfirmed");
  observer.submit(next);
  expect((await observer.execute(next, transport(unexpected)))?.state).toBe("queued");
  const independent = { ...next, id: "attempt-3", appliance: "other-fixture" };
  observer.submit(independent);
  expect(
    (
      await observer.execute(
        independent,
        transport(async () => exit(0, independent)),
      )
    )?.state,
  ).toBe("finished");
});

test("rejects mismatched attempt bindings even when a receipt exists", async () => {
  runner.submit(attempt);
  await runner.execute(
    attempt,
    transport(async () => exit(0)),
  );
  for (const different of [
    { ...attempt, appliance: "other-fixture" },
    { ...attempt, command: "unlock" as const },
    { ...attempt, fingerprint: "different-input" },
  ]) {
    expect(() => observer.status(different)).toThrow("different work");
    expect(() => observer.submit(different)).toThrow("different work");
    expect(() => observer.fenceBeforeStart(different)).toThrow("different work");
  }
});

test.each(["before receipt", "after receipt"])("survives runner exit %s", async (boundary) => {
  const nonce = crypto.randomUUID();
  const source = `
    import { RunnerLedger } from ${JSON.stringify(import.meta.resolve("./ledger"))};
    const runner = new RunnerLedger(${JSON.stringify(path)}, ${JSON.stringify(claimStore(path))});
    const attempt = ${JSON.stringify(attempt)};
    runner.submit(attempt);
    await runner.execute(attempt, { connect: async () => async () => {
      if (${JSON.stringify(boundary)} === "before receipt") process.exit(17);
      return 0;
    } }, ${JSON.stringify(nonce)});
    process.exit(17);
  `;
  const child = Bun.spawnSync([process.execPath, "--no-env-file", "-e", source]);
  expect(child.exitCode).toBe(17);
  const state = boundary === "before receipt" ? "dispatched" : "finished";
  expect(observer.status(attempt)?.state).toBe(state);
  expect((await observer.execute(attempt, transport(unexpected)))?.state).toBe(state);
  observer.submit(next);
  expect(
    (
      await observer.execute(
        next,
        transport(async () => exit(0, next)),
      )
    )?.state,
  ).toBe(boundary === "before receipt" ? "queued" : "finished");
  if (boundary === "before receipt") {
    observer.confirmInactive(attempt, nonce);
    expect((await observer.execute(attempt, transport(unexpected)))?.state).toBe(
      "operator_confirmed_inactive",
    );
  } else expect(() => observer.confirmInactive(attempt, nonce)).toThrow();
});

test("a connect failure records that nothing was sent and frees capacity", async () => {
  runner.submit(attempt);
  const receipt = await runner.execute(attempt, { connect: async () => unexpected() });
  expect(receipt).toMatchObject({ state: "never_started", exitCode: null });
  expect(observer.submit(attempt).state).toBe("never_started");
  expect((await observer.execute(attempt, transport(unexpected)))?.state).toBe("never_started");
  observer.submit(next);
  expect(
    (
      await observer.execute(
        next,
        transport(async () => exit(0, next)),
      )
    )?.state,
  ).toBe("finished");
});

test("retains a completion across SQLite contention without calling transport again", async () => {
  runner.submit(attempt);
  const response = Promise.withResolvers<ReturnType<typeof exit>>();
  let sends = 0;
  const execution = runner.execute(
    attempt,
    transport(() => {
      sends++;
      return response.promise;
    }),
  );
  const writer = new Database(path);
  try {
    writer.exec("BEGIN IMMEDIATE");
    response.resolve(exit(0));
    await Bun.sleep(80);
    expect(observer.status(attempt)?.state).toBe("dispatched");
    expect(sends).toBe(1);
  } finally {
    writer.close();
  }
  expect(await execution).toMatchObject({ state: "finished", exitCode: 0 });
  expect(observer.status(attempt)?.state).toBe("finished");
  expect(sends).toBe(1);
});

test.each([
  { kind: "closed", exitCode: 0 },
  { ...exit(0), proof: { ...exit(0).proof, boundary: "prepare-ended" } },
  { ...exit(0), proof: { ...exit(0).proof, guardReleased: false } },
  { ...exit(0), proof: { ...exit(0).proof, pendingWork: true } },
  { ...exit(0), proof: { ...exit(0).proof, attempt: next } },
  { ...exit(0), proof: { ...exit(0).proof, attempt: { ...attempt, appliance: "other" } } },
  { ...exit(0), proof: { ...exit(0).proof, attempt: { ...attempt, command: "audit" } } },
  { ...exit(0), proof: { ...exit(0).proof, attempt: { ...attempt, fingerprint: "stale" } } },
] satisfies TransportResult[])(
  "holds on incomplete or mismatched completion evidence %#",
  async (result) => {
    runner.submit(attempt);
    expect(
      await runner.execute(
        attempt,
        transport(async () => result),
      ),
    ).toMatchObject({
      state: "unconfirmed",
      exitCode: null,
    });
    observer.submit(next);
    expect((await observer.execute(next, transport(unexpected)))?.state).toBe("queued");
  },
);

test.each([
  ["prepare", "prepare-ended"],
  ["map", "map-ended"],
  ["import", "import-ended"],
  ["audit", "audit-ended"],
  ["unlock", "unlock-ended"],
] as const)("accepts the simulated terminal boundary for %s", async (command, boundary) => {
  const binding = { ...attempt, command };
  runner.submit(binding);
  const result = { ...exit(0, binding), proof: { ...exit(0, binding).proof, boundary } };
  expect(
    await runner.execute(
      binding,
      transport(async () => result),
    ),
  ).toMatchObject({
    state: "finished",
    exitCode: 0,
  });
});

test("recognizes a real extended SQLite busy result", () => {
  const reader = new Database(path);
  try {
    reader.exec("BEGIN");
    reader.query("SELECT count(*) FROM attempts").get();
    runner.submit(attempt);
    let busy: unknown;
    try {
      reader.exec("UPDATE attempts SET state = 'never_started'");
    } catch (error) {
      busy = error;
    }
    expect(busy).toMatchObject({ code: "SQLITE_BUSY_SNAPSHOT", errno: 517 });
    expect(isSqliteBusy(busy)).toBe(true);
    expect(isSqliteBusy(Object.assign(new Error("locked"), { errno: 6 }))).toBe(false);
  } finally {
    reader.close();
  }
});

test("a receipt stays pending after bounded retries and publishes after process exit", async () => {
  const source = `
    import { Database } from "bun:sqlite";
    import { RunnerLedger } from ${JSON.stringify(import.meta.resolve("./ledger"))};
    const path = ${JSON.stringify(path)};
    const runner = new RunnerLedger(path, ${JSON.stringify(claimStore(path))}, 5);
    const attempt = ${JSON.stringify(attempt)};
    runner.submit(attempt);
    const locker = new Database(path);
    const snapshot = await runner.execute(attempt, { connect: async () => async () => {
      locker.exec("BEGIN IMMEDIATE");
      return 0;
    }});
    if (snapshot?.state !== "dispatched" || !snapshot.receiptPending) process.exit(2);
    process.exit(17);
  `;
  const child = Bun.spawnSync([process.execPath, "--no-env-file", "-e", source], { timeout: 3000 });
  expect(child.exitCode).toBe(17);
  expect(observer.status(attempt)).toMatchObject({ state: "dispatched", receiptPending: true });
  expect(observer.fenceBeforeStart(attempt).state).toBe("dispatched");
  observer.submit(next);
  expect((await observer.execute(next, transport(unexpected)))?.state).toBe("queued");
  for (const result of await Promise.all([
    runner.publishPending(attempt),
    observer.publishPending(attempt),
  ])) {
    expect(result).toMatchObject({ state: "finished", receiptPending: false, exitCode: 0 });
  }
  expect((await observer.execute(attempt, transport(unexpected)))?.state).toBe("finished");
  expect(
    (
      await observer.execute(
        next,
        transport(async () => exit(0, next)),
      )
    )?.state,
  ).toBe("finished");
});

test.each(["lost reply", "fresh receipt"] as const)(
  "a surviving journal cannot release a recreated claim with %s",
  async (outcome) => {
    runner.submit(attempt);
    expect(
      await runner.execute(
        attempt,
        transport(async () => exit(0)),
      ),
    ).toMatchObject({
      state: "finished",
      exitCode: 0,
    });

    observer.close();
    runner.close();
    const oldJournal = `${path}.receipts`;
    path = join(directory, "recreated.sqlite");
    runner = RunnerLedger.provision(path, claimStore(path), 5);
    observer = new RunnerLedger(path, claimStore(path), 5);
    // Simulate stale receipt rows inside a valid pair without defeating the startup check.
    const journal = new Database(`${path}.receipts`);
    try {
      journal.query("ATTACH DATABASE ? AS old_journal").run(oldJournal);
      journal.exec("INSERT INTO receipts SELECT * FROM old_journal.receipts");
    } finally {
      journal.close();
    }
    runner.submit(attempt);
    const reply = Promise.withResolvers<TransportResult>();
    const execution = runner.execute(
      attempt,
      transport(() => reply.promise),
    );
    try {
      expect(observer.status(attempt)).toMatchObject({
        state: "dispatched",
        receiptPending: false,
      });
      expect(await observer.publishPending(attempt)).toMatchObject({
        state: "dispatched",
        receiptPending: false,
      });
      observer.submit(next);
      expect((await observer.execute(next, transport(unexpected)))?.state).toBe("queued");
    } finally {
      reply.resolve(outcome === "lost reply" ? { kind: "unconfirmed" } : exit(7));
      await execution;
    }
    expect(await execution).toMatchObject(
      outcome === "lost reply"
        ? { state: "unconfirmed", exitCode: null }
        : { state: "finished", exitCode: 7 },
    );
    expect(
      (
        await observer.execute(
          next,
          transport(async () => exit(0, next)),
        )
      )?.state,
    ).toBe(outcome === "lost reply" ? "queued" : "finished");
  },
);

test.each(["ledger", "journal"] as const)("refuses startup with a missing %s", (missing) => {
  const target = join(directory, "missing.sqlite");
  RunnerLedger.provision(target, claimStore(target), 5).close();
  const removed = missing === "ledger" ? target : `${target}.receipts`;
  unlinkSync(removed);
  expect(() => new RunnerLedger(target, claimStore(target), 5).close()).toThrow("store pair");
  expect(existsSync(removed)).toBe(false);
});

test("refuses a journal from a different initialized pair", () => {
  const first = join(directory, "first.sqlite");
  const second = join(directory, "second.sqlite");
  RunnerLedger.provision(first, claimStore(first), 5).close();
  RunnerLedger.provision(second, claimStore(second), 5).close();
  renameSync(`${second}.receipts`, `${first}.receipts`);
  expect(() => new RunnerLedger(first, claimStore(first), 5).close()).toThrow("store pair");
});

test("refuses a partially initialized pair", () => {
  const target = join(directory, "partial.sqlite");
  RunnerLedger.provision(target, claimStore(target), 5).close();
  const journal = new Database(`${target}.receipts`);
  journal.exec("DELETE FROM store_pair");
  journal.close();
  expect(() => new RunnerLedger(target, claimStore(target), 5).close()).toThrow("store pair");
});

test("refuses a matching pair opened with the ledger and journal swapped", () => {
  const target = join(directory, "swapped.sqlite");
  const temporary = join(directory, "swap.sqlite");
  RunnerLedger.provision(target, claimStore(target), 5).close();
  renameSync(target, temporary);
  renameSync(`${target}.receipts`, target);
  renameSync(temporary, `${target}.receipts`);
  expect(() => new RunnerLedger(target, claimStore(target), 5).close()).toThrow("store pair");
});

test("losing both stores refuses startup while the independently pinned hold remains", async () => {
  const target = join(directory, "lost.sqlite");
  const original = RunnerLedger.provision(target, claimStore(target), 5);
  const pairId = original.pairId;
  original.submit(attempt);
  expect(await original.execute(attempt, transport(unexpected))).toMatchObject({
    state: "unconfirmed",
  });
  original.close();
  copyFileSync(target, `${target}.backup`);
  copyFileSync(`${target}.receipts`, `${target}.receipts.backup`);
  unlinkSync(target);
  unlinkSync(`${target}.receipts`);
  expect(() => new RunnerLedger(target, claimStore(target), 5).close()).toThrow("store pair");
  expect(existsSync(target)).toBe(false);
  expect(existsSync(`${target}.receipts`)).toBe(false);
  expect(readFileSync(`${target}.identity`, "utf8")).toBe(pairId);
  expect(() => RunnerLedger.provision(target, claimStore(target), 5).close()).toThrow("store pair");

  const replacement = join(directory, "replacement.sqlite");
  const fresh = RunnerLedger.provision(replacement, claimStore(replacement), 5);
  expect(fresh.pairId).not.toBe(pairId);
  fresh.close();
  renameSync(replacement, target);
  renameSync(`${replacement}.receipts`, `${target}.receipts`);
  expect(() => new RunnerLedger(target, claimStore(target), 5).close()).toThrow("pinned identity");

  renameSync(`${target}.backup`, target);
  renameSync(`${target}.receipts.backup`, `${target}.receipts`);
  const recovered = new RunnerLedger(target, claimStore(target), 5);
  try {
    expect(recovered.pairId).toBe(pairId);
    expect(recovered.fenceBeforeStart(attempt).state).toBe("unconfirmed");
    expect((await recovered.publishPending(attempt))?.state).toBe("unconfirmed");
    recovered.submit(next);
    expect((await recovered.execute(next, transport(unexpected)))?.state).toBe("queued");
  } finally {
    recovered.close();
  }
});

test("restoring both runner stores before dispatch cannot resend an independently recorded claim", async () => {
  const target = join(directory, "rollback.sqlite");
  const claimPath = claimStore(target);
  const original = RunnerLedger.provision(target, claimPath, 5);
  original.submit(attempt);
  original.close();
  copyFileSync(target, `${target}.backup`);
  copyFileSync(`${target}.receipts`, `${target}.receipts.backup`);

  const executing = new RunnerLedger(target, claimPath, 5);
  let sends = 0;
  expect(
    await executing.execute(
      attempt,
      transport(async () => {
        sends++;
        return { kind: "unconfirmed" };
      }),
    ),
  ).toMatchObject({ state: "unconfirmed" });
  executing.close();

  renameSync(`${target}.backup`, target);
  renameSync(`${target}.receipts.backup`, `${target}.receipts`);
  const recovered = new RunnerLedger(target, claimPath, 5);
  try {
    const held = { state: "held", reason: "claim_mismatch", receiptPending: false } as const;
    expect(recovered.status(attempt)).toEqual(held);
    expect(recovered.fenceBeforeStart(attempt)).toEqual(held);
    expect(recovered.submit(attempt)).toEqual(held);
    expect(await recovered.publishPending(attempt)).toEqual(held);
    await expect(
      recovered.execute(
        attempt,
        transport(async () => {
          sends++;
          return exit(0);
        }),
      ),
    ).resolves.toEqual(held);
    recovered.submit(next);
    expect((await recovered.execute(next, transport(unexpected)))?.state).toBe("queued");
    expect(sends).toBe(1);
  } finally {
    recovered.close();
  }
});

test.each(["status", "publishPending"] as const)(
  "%s waits for a concurrent claim to commit before reporting a mismatch",
  async (operation) => {
    runner.submit(attempt);
    const waitingObserver = new RunnerLedger(path, claimStore(path), 2000);
    const source = `
      import { Database } from "bun:sqlite";
      const ledger = new Database(${JSON.stringify(path)});
      const claims = new Database(${JSON.stringify(claimStore(path))});
      const { id, appliance, fingerprint } = ${JSON.stringify(attempt)};
      const nonce = crypto.randomUUID();
      ledger.exec("BEGIN IMMEDIATE");
      ledger.query("UPDATE attempts SET state = 'dispatched', claim_nonce = ? WHERE id = ?").run(nonce, id);
      claims.query("INSERT INTO claims (id, appliance, nonce, fingerprint, held) VALUES (?, ?, ?, ?, 1)").run(id, appliance, nonce, fingerprint);
      console.log("staged");
      await Bun.stdin.stream().getReader().read();
      await Bun.sleep(100);
      ledger.exec("COMMIT");
    `;
    const child = Bun.spawn([process.execPath, "--no-env-file", "-e", source], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "inherit",
    });
    try {
      const message = await child.stdout.getReader().read();
      expect(new TextDecoder().decode(message.value).trim()).toBe("staged");
      child.stdin.write("commit");
      child.stdin.end();
      expect(await waitingObserver[operation](attempt)).toMatchObject({
        state: "dispatched",
        receiptPending: false,
      });
      expect(await child.exited).toBe(0);
    } finally {
      child.kill();
      await child.exited;
      waitingObserver.close();
    }
  },
);

test("an orphaned claim with no ledger row is visible and keeps its appliance held", async () => {
  const nonce = crypto.randomUUID();
  const claims = new Database(claimStore(path));
  try {
    claims
      .query("INSERT INTO claims (id, appliance, nonce, fingerprint, held) VALUES (?, ?, ?, ?, 1)")
      .run(attempt.id, attempt.appliance, nonce, attempt.fingerprint);
  } finally {
    claims.close();
  }
  const held = { state: "held", reason: "claim_mismatch", receiptPending: false } as const;
  expect(observer.status(attempt)).toEqual(held);
  expect(observer.fenceBeforeStart(attempt)).toEqual(held);
  expect(await observer.publishPending(attempt)).toEqual(held);
  expect(await observer.execute(attempt, transport(unexpected))).toEqual(held);

  observer.submit(next);
  expect((await observer.execute(next, transport(unexpected)))?.state).toBe("queued");
  expect(() => observer.confirmInactive({ ...attempt, fingerprint: "different" }, nonce)).toThrow();
  expect(() => observer.confirmInactive(attempt, crypto.randomUUID())).toThrow();
  observer.confirmInactive(attempt, nonce);
  expect(observer.submit(attempt).state).toBe("operator_confirmed_inactive");
  expect(
    (
      await observer.execute(
        next,
        transport(async () => exit(0, next)),
      )
    )?.state,
  ).toBe("finished");
});

test("SQLite timeout leaves an orphan held across status, publication, and dispatch", async () => {
  const claims = new Database(claimStore(path));
  const locker = new Database(path);
  const nonce = crypto.randomUUID();
  let connects = 0;
  const shouldNotConnect = {
    connect: async () => {
      connects++;
      return unexpected;
    },
  };
  observer.submit(next);
  try {
    claims
      .query("INSERT INTO claims (id, appliance, nonce, fingerprint, held) VALUES (?, ?, ?, ?, 1)")
      .run(attempt.id, attempt.appliance, nonce, attempt.fingerprint);
    locker.exec("BEGIN IMMEDIATE");
    const busy = { state: "held", reason: "database_busy", receiptPending: false } as const;
    expect(observer.status(attempt)).toEqual(busy);
    expect(await observer.publishPending(attempt)).toEqual(busy);
    expect(await observer.execute(attempt, shouldNotConnect)).toEqual(busy);
    expect(await observer.execute(next, shouldNotConnect)).toEqual(busy);
    expect(connects).toBe(0);
    expect(observer.submit(attempt)).toEqual(busy);
    expect(observer.fenceBeforeStart(attempt)).toEqual(busy);
    expect(claims.query("SELECT nonce, held FROM claims WHERE id = ?").get(attempt.id)).toEqual({
      nonce,
      held: 1,
    });
  } finally {
    locker.close();
    claims.close();
  }
  expect(observer.status(attempt)).toMatchObject({ state: "held", reason: "claim_mismatch" });
  expect((await observer.execute(next, transport(unexpected)))?.state).toBe("queued");
});

test("interrupted offline release stays held until exact recovery completes", async () => {
  const nonce = crypto.randomUUID();
  runner.submit(attempt);
  await runner.execute(
    attempt,
    transport(async () => ({ kind: "unconfirmed" })),
    nonce,
  );
  const writer = new Database(claimStore(path));
  try {
    writer.exec("BEGIN IMMEDIATE");
    expect(() => runner.confirmInactive(attempt, nonce)).toThrow();
    const ledger = new Database(path);
    try {
      expect(ledger.query("SELECT state FROM attempts").get()).toEqual({
        state: "operator_confirmed_inactive",
      });
    } finally {
      ledger.close();
    }
  } finally {
    writer.close();
  }
  await observer.recoverReceipts();
  expect(observer.status(attempt)?.state).toBe("held");
  observer.submit(next);
  expect((await observer.execute(next, transport(unexpected)))?.state).toBe("queued");
  expect(() => observer.confirmInactive(attempt, crypto.randomUUID())).toThrow();
  observer.confirmInactive(attempt, nonce);
  expect(await runner.publishPending(attempt)).toMatchObject({
    state: "operator_confirmed_inactive",
    exitCode: null,
    receiptPending: false,
  });
  expect((await runner.execute(attempt, transport(unexpected)))?.state).toBe(
    "operator_confirmed_inactive",
  );
  expect(
    (
      await runner.execute(
        next,
        transport(async () => exit(0, next)),
      )
    )?.state,
  ).toBe("finished");
});
