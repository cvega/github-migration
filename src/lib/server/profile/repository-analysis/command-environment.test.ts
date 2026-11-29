/** Characterizes the environment an analyzer command inherits from the worker. */
import { afterEach, expect, test } from "bun:test";
import { runAnalyzerCommand } from "./analyze-repository";

const KEY = "ANALYZER_COMMAND_FIXTURE";

afterEach(() => {
  delete process.env[KEY];
});

const printFixture = [process.execPath, "-e", `process.stdout.write(process.env.${KEY} ?? "")`];

test("a command inherits the worker environment", async () => {
  process.env[KEY] = "inherited";
  expect((await runAnalyzerCommand(printFixture, { timeoutMs: 10_000 })).stdout).toBe("inherited");
});

test("command overrides replace inherited values", async () => {
  process.env[KEY] = "inherited";
  const result = await runAnalyzerCommand(printFixture, {
    timeoutMs: 10_000,
    environment: { [KEY]: "override" },
  });
  expect(result.stdout).toBe("override");
});
