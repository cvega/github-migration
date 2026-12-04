import { expect, mock, test } from "bun:test";
import { profileProbes } from "./github-profile-probes";

const active = new Promise<never>(() => {});
const path = "/repos/{owner}/{repo}/hooks";

test("healthy first verdict releases concurrent probes across runs", async () => {
  const make = () => profileProbes("https://fanout.example", true);
  const first = Promise.withResolvers<void>();
  const followers = Promise.withResolvers<void>();
  const send = mock(() => followers.promise);
  const calls = [
    make().request(path, () => first.promise, active),
    make().request(path, send, active),
    make().request(path, send, active),
    make().request(path, send, active),
  ];
  try {
    expect(send).toHaveBeenCalledTimes(0);
    first.resolve();
    // Flush every continuation of the initial verdict while followers remain in flight.
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(send).toHaveBeenCalledTimes(3);
  } finally {
    followers.resolve();
    await Promise.all(calls);
  }
});

test("a later HTTP failure suppresses new probes even after an in-flight success", async () => {
  let clock = 0;
  const make = () => profileProbes("https://outage.example", true, () => clock);
  const ok = mock(async () => "ok");
  const run = make();
  await run.request(path, ok, active);
  const held = Promise.withResolvers<string>();
  const prior = run.request(path, () => held.promise, active);
  const unavailable = () =>
    Promise.reject(Object.assign(new Error(), { status: 503, response: { headers: {} } }));
  try {
    await expect(make().request(path, unavailable, active)).rejects.toThrow("unavailable");
  } finally {
    held.resolve("ok");
    await prior;
  }
  await expect(run.request(path, ok, active)).rejects.toThrow("unavailable");
  expect(ok).toHaveBeenCalledTimes(1);
  clock += 3_600_000;
  const recovery = Promise.withResolvers<string>();
  const probe = run.request(path, () => recovery.promise, active);
  const waiter = make().request(path, ok, active);
  expect(ok).toHaveBeenCalledTimes(1);
  recovery.resolve("recovered");
  expect(await Promise.all([probe, waiter])).toEqual(["recovered", "ok"]);
});

test("an expired waiter drains independently and an expired leader releases its live waiters", async () => {
  const probes = profileProbes("https://deadline.example", true);
  const transport = Promise.withResolvers<void>();
  const leaderDeadline = Promise.withResolvers<never>();
  const waiterDeadline = Promise.withResolvers<never>();
  const send = mock(async () => "available");
  const leader = probes.request(path, () => transport.promise, leaderDeadline.promise);
  const expired = probes.request(path, send, waiterDeadline.promise);
  const live = probes.request(path, send, active);
  try {
    waiterDeadline.reject(new Error("waiter deadline"));
    await expect(expired).rejects.toThrow("waiter deadline");
    expect(send).not.toHaveBeenCalled();
    leaderDeadline.reject(new Error("leader deadline"));
    expect(await live).toBe("available");
    expect(send).toHaveBeenCalledTimes(1);
  } finally {
    transport.resolve();
    await leader;
  }
});

test.each([
  ["code-scanning/alerts", 404],
  ["collaborators", 403],
  ["hooks", 403],
] as const)(
  "batched %s probes fan out after a repository-local HTTP %i",
  async (resource, status) => {
    const route = `/repos/{owner}/{repo}/${resource}`;
    const make = () => profileProbes(`https://${resource.split("/")[0]}.batch.example`, true);
    const failure = (http: number) =>
      Object.assign(new Error("private diagnostic"), { status: http, response: { headers: {} } });
    const initial = Promise.withResolvers<void>();
    const leader = make().request(route, () => initial.promise, active);
    const outage = Promise.withResolvers<number>();
    const local = Promise.withResolvers<number>();
    const measured = Promise.withResolvers<number>();
    const repos = [outage, local, measured];
    const send = mock((repo: typeof measured) => repo.promise);
    const results = Promise.allSettled(
      repos.map((repo) => make().request(route, () => send(repo), active)),
    );
    try {
      expect(send).not.toHaveBeenCalled();
      initial.reject(failure(status));
      await expect(leader).rejects.toThrow();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(send).toHaveBeenCalledTimes(3);
      outage.reject(failure(503));
      await new Promise<void>((resolve) => setImmediate(resolve));
      local.reject(failure(status));
      measured.resolve(7);
      expect(await results).toMatchObject([
        { status: "rejected" },
        { status: "rejected" },
        { status: "fulfilled", value: 7 },
      ]);
      await expect(make().request(route, () => send(measured), active)).rejects.toThrow(
        "unavailable",
      );
      expect(send).toHaveBeenCalledTimes(3);
    } finally {
      for (const repo of repos) repo.resolve(0);
      await results;
    }
  },
);
