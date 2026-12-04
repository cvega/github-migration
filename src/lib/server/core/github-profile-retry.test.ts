import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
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

const scanning = "GET /repos/{owner}/{repo}/code-scanning/alerts";
const disabled = {
  message: "Advanced Security must be enabled for this repository to use code scanning.",
};

function appliance(host: string, fetch: () => Response, now?: () => number) {
  let calls = 0;
  const client = createProfileClient(
    { token: "fixture" },
    `https://${host}/api/v3`,
    new AbortController().signal,
    {
      now,
      fetch: async () => {
        calls++;
        return fetch();
      },
      wait: async () => {},
    },
  );
  return {
    client,
    calls: () => calls,
    scan: (repo: string) => client.request(scanning, { owner: "private-owner", repo }),
  };
}

test("runs reuse a cached unavailable signal for an hour on the same appliance", async () => {
  const host = "scan.example";
  let clock = Date.now();
  const make = (origin = host) =>
    appliance(
      origin,
      () => Response.json(disabled, { status: 403 }),
      () => clock,
    );
  const info = spyOn(console, "info").mockImplementation(() => {});
  const error = spyOn(console, "error").mockImplementation(() => {});
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const first = make();
    for (const repo of ["a", "b", "c"])
      await expect(first.scan(repo)).rejects.toThrow("Optional GitHub probe unavailable");
    expect(first.calls()).toBe(1);
    await first.client.drainProfileRequests();
    const second = make();
    await expect(second.scan("d")).rejects.toThrow();
    await second.client.drainProfileRequests();
    expect(second.calls()).toBe(0);
    expect(info.mock.calls).toEqual(
      [2, 1].map((n) => [
        `[profile] code scanning unavailable on scan.example (403); skipped for ${n} repositories in this run`,
      ]),
    );
    const other = make("other-scan.example");
    await expect(other.scan("e")).rejects.toThrow();
    expect(other.calls()).toBe(1);
    clock += 3_599_999;
    await expect(second.scan("before-expiry")).rejects.toThrow();
    expect(second.calls()).toBe(0);
    clock++;
    await expect(second.scan("f")).rejects.toThrow();
    expect(second.calls()).toBe(1);
    expect(error).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  } finally {
    info.mockRestore();
    error.mockRestore();
    warn.mockRestore();
  }
});

test.each([
  ["GET /repos/{owner}/{repo}/tags/protection", 404],
  ["GET /orgs/{org}/codespaces/secrets", 404],
  ["GET /orgs/{org}/installations", 404],
  ["GET /orgs/{org}/properties/schema", 404],
  ["GET /orgs/{org}/dependabot/secrets", 500],
] as const)("appliance caches %s after one HTTP %i", async (route, status) => {
  const run = appliance("features.example", () => Response.json({}, { status }));
  for (const org of ["first", "second"])
    await expect(run.client.request(route, { org, owner: org, repo: "project" })).rejects.toThrow();
  expect(run.calls()).toBe(1);
});

test.each([401, 403, 429])(
  "authentication and throttling failures stay visible and do not suppress scanning (%i)",
  async (status) => {
    let first = true;
    const run = appliance("permissions.example", () => {
      if (!first) return Response.json([]);
      first = false;
      return Response.json({ message: "private diagnostic" }, { status });
    });
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      if (status === 429) await run.scan("a");
      else await expect(run.scan("a")).rejects.toMatchObject({ status });
      await run.scan("b");
      expect(run.calls()).toBe(status === 429 ? 3 : 2);
      expect(warn.mock.calls).toEqual([
        [`[profile] request failed on permissions.example (${status})`],
      ]);
    } finally {
      warn.mockRestore();
    }
  },
);

test("Retry-After on an optional 503 does not cause a retry", async () => {
  const run = appliance("maintenance.example", () =>
    Response.json({}, { status: 503, headers: { "retry-after": "1" } }),
  );
  await expect(
    run.client.request("GET /orgs/{org}/actions/secrets", { org: "one" }),
  ).rejects.toThrow();
  expect(run.calls()).toBe(1);
});

test("rate-limited scanning retries even when the response mentions Advanced Security", async () => {
  let limited = true;
  const run = appliance("limit.example", () => {
    if (!limited) return Response.json([]);
    limited = false;
    return Response.json(disabled, { status: 403, headers: { "retry-after": "1" } });
  });
  await run.scan("first");
  await run.scan("second");
  expect(run.calls()).toBe(3);
});

test.each([
  "GET /orgs/{org}/actions/secrets",
  "GET /orgs/{org}/actions/variables",
  "GET /orgs/{org}/actions/runners",
  "GET /orgs/{org}/teams",
  "GET /orgs/{org}/rulesets",
  "GET /repos/{owner}/{repo}/hooks",
  "GET /repos/{owner}/{repo}/collaborators",
  scanning,
] as const)("a subsequent run skips %s after a cached HTTP 502", async (route) => {
  const make = () => appliance("optional.example", () => Response.json({}, { status: 502 }));
  const first = make();
  const second = make();
  const request = (run: typeof first) =>
    run.client.request(route, { org: "org", owner: "org", repo: "repo" });
  await expect(request(first)).rejects.toThrow("Optional GitHub probe unavailable");
  await expect(request(second)).rejects.toThrow("Optional GitHub probe unavailable");
  expect(first.calls()).toBe(1);
  expect(second.calls()).toBe(0);
});

test("optional transport failures log safe metadata and leave the signal available", async () => {
  using warn = spyOn(console, "warn").mockImplementation(() => {});
  let failing = true;
  const run = appliance("transport.example", () => {
    if (failing) {
      failing = false;
      throw new Error("private network diagnostic");
    }
    return Response.json([]);
  });
  await run.scan("private-repo");
  await run.scan("another");
  expect(run.calls()).toBe(3);
  expect(warn.mock.calls).toHaveLength(1);
  for (const call of warn.mock.calls)
    expect(call).toEqual(["[profile] request failed on transport.example (network)"]);
});
