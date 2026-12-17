import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CommandAttempt, OfflineGhesRunner } from "./ghes-runner";

let directory: string;
let path: string;
let runner: OfflineGhesRunner;
let observer: OfflineGhesRunner;

const attempt = {
  id: "attempt-1",
  appliance: "fixture-appliance",
  command: "map",
  fingerprint: "fixture-input-sha",
} satisfies CommandAttempt;

const next = { ...attempt, id: "attempt-2" };
const exit = (exitCode: number) => ({ kind: "closed" as const, exitCode });
const unexpected = () => {
  throw new Error("Transport was called");
};

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "ghes-runner-"));
  path = join(directory, "attempts.sqlite");
  runner = new OfflineGhesRunner(path);
  observer = new OfflineGhesRunner(path);
});

afterEach(() => {
  observer.close();
  runner.close();
  rmSync(directory, { recursive: true });
});

test("deduplicates dispatch and lets a returning dashboard observe the terminal receipt", async () => {
  runner.submit(attempt);
  const response = Promise.withResolvers<ReturnType<typeof exit>>();
  const running = runner.execute(attempt, () => response.promise);
  expect(observer.submit(attempt).state).toBe("dispatched");
  expect((await observer.execute(attempt, unexpected))?.state).toBe("dispatched");
  expect(observer.fenceBeforeStart(attempt).state).toBe("dispatched");
  observer.submit(next);
  expect((await observer.execute(next, unexpected))?.state).toBe("queued");
  observer.close();
  observer = new OfflineGhesRunner(path);
  response.resolve(exit(1));
  await running;
  expect(observer.status(attempt)).toMatchObject({ state: "finished", exitCode: 1 });
  expect((await observer.execute(attempt, unexpected))?.state).toBe("finished");
  expect((await observer.execute(next, async () => exit(0)))?.state).toBe("finished");
});

test("fences delayed submissions before admission or after admission but before dispatch", async () => {
  runner.submit(next);
  for (const candidate of [attempt, next]) {
    expect(observer.fenceBeforeStart(candidate).state).toBe("never_started");
    expect(runner.submit(candidate).state).toBe("never_started");
    expect((await runner.execute(candidate, unexpected))?.state).toBe("never_started");
  }
});

test("a lost SSH reply blocks only that appliance and cannot be fenced as never started", async () => {
  runner.submit(attempt);
  expect((await runner.execute(attempt, unexpected))?.state).toBe("unconfirmed");
  expect(observer.fenceBeforeStart(attempt).state).toBe("unconfirmed");
  observer.submit(next);
  expect((await observer.execute(next, unexpected))?.state).toBe("queued");
  const independent = { ...next, id: "attempt-3", appliance: "other-fixture" };
  observer.submit(independent);
  expect((await observer.execute(independent, async () => exit(0)))?.state).toBe("finished");
});

test("rejects mismatched attempt bindings even when a receipt exists", async () => {
  runner.submit(attempt);
  await runner.execute(attempt, async () => exit(0));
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
  const source = `
    import { OfflineGhesRunner } from ${JSON.stringify(import.meta.resolve("./ghes-runner"))};
    const runner = new OfflineGhesRunner(${JSON.stringify(path)});
    const attempt = ${JSON.stringify(attempt)};
    runner.submit(attempt);
    await runner.execute(attempt, async () => {
      if (${JSON.stringify(boundary)} === "before receipt") process.exit(17);
      return { kind: "closed", exitCode: 0 };
    });
    process.exit(17);
  `;
  const child = Bun.spawnSync([process.execPath, "--no-env-file", "-e", source]);
  expect(child.exitCode).toBe(17);
  const state = boundary === "before receipt" ? "dispatched" : "finished";
  expect(observer.status(attempt)?.state).toBe(state);
  expect((await observer.execute(attempt, unexpected))?.state).toBe(state);
  observer.submit(next);
  expect((await observer.execute(next, async () => exit(0)))?.state).toBe(
    boundary === "before receipt" ? "queued" : "finished",
  );
});
