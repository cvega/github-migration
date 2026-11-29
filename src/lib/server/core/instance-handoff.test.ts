import { afterEach, expect, spyOn, test } from "bun:test";
import {
  beginInstanceStartup,
  registerInstanceTeardown,
  retirePreviousInstance,
} from "./instance-handoff";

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
  const first = registerInstanceTeardown(() => void torn.push("first"));
  registerInstanceTeardown(() => void torn.push("second"));
  await first.retire();
  expect(torn).toEqual([]);
  await retirePreviousInstance();
  expect(torn).toEqual(["second"]);
});

test("retiring through the returned handle runs teardown once and clears the registration", async () => {
  let calls = 0;
  const { retire } = registerInstanceTeardown(async () => {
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

test("a forgotten registration is never torn down and cannot forget its successor", async () => {
  const torn: string[] = [];
  const first = registerInstanceTeardown(() => void torn.push("first"));
  first.forget();
  await retirePreviousInstance();
  expect(torn).toEqual([]);

  const second = registerInstanceTeardown(() => void torn.push("second"));
  first.forget();
  await retirePreviousInstance();
  expect(torn).toEqual(["second"]);
  second.forget();
});

test("serializes overlapping startups so each sees its predecessor's registration", async () => {
  const order: string[] = [];
  const endFirst = await beginInstanceStartup();
  const second = beginInstanceStartup().then((end) => {
    order.push("second began");
    return end;
  });
  await Bun.sleep(5);
  expect(order).toEqual([]);

  registerInstanceTeardown(() => void order.push("first torn down"));
  endFirst();
  const endSecond = await second;
  expect(order).toEqual(["first torn down", "second began"]);
  endSecond();
});

test("releasing the startup gate twice is harmless", async () => {
  const endFirst = await beginInstanceStartup();
  const second = beginInstanceStartup();
  endFirst();
  endFirst();
  (await second)();
});
