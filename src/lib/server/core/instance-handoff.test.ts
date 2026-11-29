import { afterEach, expect, spyOn, test } from "bun:test";
import { registerInstanceTeardown, retirePreviousInstance } from "./instance-handoff";

afterEach(async () => {
  await retirePreviousInstance();
});

test("retires the registered instance exactly once", async () => {
  let calls = 0;
  registerInstanceTeardown(() => {
    calls += 1;
  });
  await retirePreviousInstance();
  await retirePreviousInstance();
  expect(calls).toBe(1);
});

test("a stale retirement cannot tear down its successor", async () => {
  const torn: string[] = [];
  const retireFirst = registerInstanceTeardown(() => void torn.push("first"));
  registerInstanceTeardown(() => void torn.push("second"));
  await retireFirst();
  expect(torn).toEqual([]);
  await retirePreviousInstance();
  expect(torn).toEqual(["second"]);
});

test("retiring through the returned handle runs teardown once and clears the registration", async () => {
  let calls = 0;
  const retire = registerInstanceTeardown(async () => {
    calls += 1;
  });
  await retire();
  await retire();
  await retirePreviousInstance();
  expect(calls).toBe(1);
});

test("a failed teardown is reported without a secret-bearing error and does not block startup", async () => {
  const error = spyOn(console, "error").mockImplementation(() => {});
  try {
    registerInstanceTeardown(() => {
      throw new Error("token=ghp_secretvalue");
    });
    await retirePreviousInstance();
    expect(error).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(error.mock.calls)).not.toContain("ghp_secretvalue");
  } finally {
    error.mockRestore();
  }
});
