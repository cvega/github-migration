import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { createProfileClient } from "./github";

// The profile client owns its retry timers so shutdown can cancel them: retry
// decisions come from the provider's own failure shape, every wait is injected
// and abortable, and no more than three retries are attempted per request.

type Step = { status: number; headers?: Record<string, string>; body?: unknown } | Error;

function reply(step: Step): Response {
  if (step instanceof Error) throw step;
  return Response.json(step.body ?? { message: "fixture", login: "acme" }, {
    status: step.status,
    headers: step.headers,
  });
}

function profileClient(
  steps: Step[],
  options: { runSignal?: AbortSignal; deadline?: () => AbortSignal } = {},
) {
  const delays: number[] = [];
  const waitSignals: AbortSignal[] = [];
  const signals: Array<AbortSignal | null | undefined> = [];
  let calls = 0;
  const client = createProfileClient(
    { token: "fixture" },
    "https://api.github.com",
    options.runSignal ?? new AbortController().signal,
    {
      deadline: options.deadline,
      fetch: async (_url, init) => {
        calls++;
        signals.push(init?.signal);
        const step = steps.shift();
        if (!step) throw new Error("unexpected fetch");
        return reply(step);
      },
      wait: async (milliseconds, signal) => {
        delays.push(milliseconds);
        if (signal) waitSignals.push(signal);
      },
    },
  );
  return { client, delays, waitSignals, signals, calls: () => calls };
}

describe("profile client retry delays", () => {
  test("backs off quadratically on server errors and stops after three retries", async () => {
    const { client, delays, calls } = profileClient([
      { status: 500 },
      { status: 502 },
      { status: 503 },
      { status: 504 },
      { status: 200 },
    ]);
    await expect(client.orgs.get({ org: "acme" })).rejects.toMatchObject({ status: 504 });
    expect(delays).toEqual([1_000, 4_000, 9_000]);
    expect(calls()).toBe(4);
  });

  test("succeeds as soon as a retry returns a good response", async () => {
    const { client, delays, calls } = profileClient([{ status: 500 }, { status: 200 }]);
    const { data } = await client.orgs.get({ org: "acme" });
    expect(data).toMatchObject({ login: "acme" });
    expect(delays).toEqual([1_000]);
    expect(calls()).toBe(2);
  });

  test.each([
    ["404", { status: 404 }],
    ["401", { status: 401 }],
    ["403 without rate-limit evidence", { status: 403 }],
  ] as Array<[string, Step]>)("does not retry %s", async (_name, step) => {
    const { client, delays, calls } = profileClient([step, { status: 200 }]);
    await expect(client.orgs.get({ org: "acme" })).rejects.toThrow();
    expect(delays).toEqual([]);
    expect(calls()).toBe(1);
  });

  test("treats a failed transport like a server error because Octokit reports it as HTTP 500", async () => {
    const { client, delays, calls } = profileClient([new Error("socket closed"), { status: 200 }]);
    await client.orgs.get({ org: "acme" });
    expect(delays).toEqual([1_000]);
    expect(calls()).toBe(2);
  });

  describe("with a pinned clock", () => {
    // Reset delays are computed from the wall clock, so pin it.
    const now = Date.UTC(2026, 0, 1);
    const resetIn = (seconds: number) => String(now / 1_000 + seconds);
    beforeEach(() => setSystemTime(new Date(now)));
    afterEach(() => setSystemTime());

    test("waits for the reported primary rate-limit reset plus a second of slack", async () => {
      const { client, delays } = profileClient([
        {
          status: 403,
          headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": resetIn(100) },
        },
        { status: 200 },
      ]);
      await client.orgs.get({ org: "acme" });
      expect(delays).toEqual([101_000]);
    });

    test("waits a minute when no reset is reported", async () => {
      const { client, delays } = profileClient([
        { status: 403, headers: { "x-ratelimit-remaining": "0" } },
        { status: 200 },
      ]);
      await client.orgs.get({ org: "acme" });
      expect(delays).toEqual([60_000]);
    });

    test("does not wait for a reset that has already passed", async () => {
      const { client, delays } = profileClient([
        { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1" } },
        { status: 200 },
      ]);
      await client.orgs.get({ org: "acme" });
      // The slack second does not offset a reset that is long past.
      expect(delays).toEqual([0]);
    });

    test("caps a far-future reset at the largest timer delay", async () => {
      const { client, delays } = profileClient([
        {
          status: 403,
          headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": resetIn(10_000_000) },
        },
        { status: 200 },
      ]);
      await client.orgs.get({ org: "acme" });
      expect(delays).toEqual([2_147_483_647]);
    });
  });

  test("follows Retry-After on secondary limits and 429, defaulting to a minute", async () => {
    const { client, delays } = profileClient([
      { status: 429, headers: { "retry-after": "7" } },
      { status: 429 },
      {
        status: 403,
        body: { message: "You have exceeded a secondary rate limit." },
        headers: { "retry-after": "3" },
      },
      { status: 200 },
    ]);
    await client.orgs.get({ org: "acme" });
    expect(delays).toEqual([7_000, 60_000, 3_000]);
  });

  test("passes the operation's deadline-bound signal to every wait and request", async () => {
    const deadline = new AbortController();
    const { client, waitSignals, signals } = profileClient([{ status: 500 }, { status: 200 }], {
      deadline: () => deadline.signal,
    });
    await client.orgs.get({ org: "acme" });
    expect(signals).toHaveLength(2);
    expect(waitSignals).toHaveLength(1);
    const operation = signals[0];
    expect(operation).toBeDefined();
    // Both dispatches and the wait share the one operation signal.
    expect(signals[1]).toBe(operation);
    expect(waitSignals[0]).toBe(operation ?? undefined);
    expect(operation?.aborted).toBe(false);
    deadline.abort();
    expect([...signals, ...waitSignals].every((signal) => signal?.aborted)).toBe(true);
  });
});

describe("profile client cancellation", () => {
  test("never dispatches once the run has been cancelled", async () => {
    const run = new AbortController();
    run.abort(new Error("run stopped"));
    const { client, calls } = profileClient([{ status: 200 }], { runSignal: run.signal });
    await expect(client.orgs.get({ org: "acme" })).rejects.toThrow("run stopped");
    expect(calls()).toBe(0);
  });

  test("stops waiting for a retry when the run is cancelled", async () => {
    const run = new AbortController();
    const delays: number[] = [];
    const client = createProfileClient({ token: "fixture" }, "https://api.github.com", run.signal, {
      fetch: async () => reply({ status: 500 }),
      wait: (milliseconds, signal) =>
        new Promise((_resolve, reject) => {
          delays.push(milliseconds);
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
          queueMicrotask(() => run.abort(new Error("run stopped")));
        }),
    });
    await expect(client.orgs.get({ org: "acme" })).rejects.toThrow("run stopped");
    expect(delays).toEqual([1_000]);
  });

  test("drains in-flight requests that outlive their caller", async () => {
    const deadline = new AbortController();
    const dispatched = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const client = createProfileClient(
      { token: "fixture" },
      "https://api.github.com",
      new AbortController().signal,
      {
        deadline: () => deadline.signal,
        fetch: async () => {
          dispatched.resolve();
          await release.promise;
          return reply({ status: 200 });
        },
      },
    );
    const request = client.orgs.get({ org: "acme" });
    await dispatched.promise;
    deadline.abort(new Error("deadline passed"));
    await expect(request).rejects.toThrow("deadline passed");

    let drained = false;
    const draining = client.drainProfileRequests().then(() => {
      drained = true;
    });
    await Bun.sleep(10);
    expect(drained).toBe(false);
    release.resolve();
    await draining;
    expect(drained).toBe(true);
    await client.drainProfileRequests();
  });
});
