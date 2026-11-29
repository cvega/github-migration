/**
 * Characterization tests for the live profile controller: its repository-page
 * refresh, its event stream, and the polling fallback after the stream gives up.
 * Effects, EventSource, fetch and timers are replaced with controllable fakes.
 */
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";

type Cleanup = (() => void) | undefined;
const effects: Array<() => Cleanup> = [];
const runes = globalThis as unknown as {
  $state: <Value>(value: Value) => Value;
  $effect: (fn: () => Cleanup) => void;
};
runes.$state = (value) => value;
runes.$effect = (fn) => {
  effects.push(fn);
};

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;
  constructor(readonly url: string) {
    FakeEventSource.instances.push(this);
  }
  addEventListener() {}
  close() {
    this.closed = true;
  }
  emit(data: unknown) {
    this.onmessage?.({
      data: typeof data === "string" ? data : JSON.stringify(data),
    } as MessageEvent);
  }
}

const realEventSource = globalThis.EventSource;
const realFetch = globalThis.fetch;
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
const realSetInterval = globalThis.setInterval;
const realClearInterval = globalThis.clearInterval;
globalThis.EventSource = FakeEventSource as unknown as typeof EventSource;

const { LiveProfileController } = await import("./live.svelte");

let timers: Map<number, { fn: () => void; delay: number; repeat: boolean }>;
let nextTimer: number;
let requests: string[];
let responses: Map<string, () => Response>;

function runTimers(filter: (delay: number) => boolean = () => true) {
  for (const [id, timer] of [...timers]) {
    if (!filter(timer.delay)) continue;
    if (!timer.repeat) timers.delete(id);
    timer.fn();
  }
}

async function settle() {
  for (let index = 0; index < 10; index += 1) await Promise.resolve();
}

beforeEach(() => {
  effects.length = 0;
  FakeEventSource.instances = [];
  timers = new Map();
  nextTimer = 0;
  requests = [];
  responses = new Map();
  const schedule = (repeat: boolean) =>
    ((fn: () => void, delay = 0) => {
      nextTimer += 1;
      timers.set(nextTimer, { fn, delay, repeat });
      return nextTimer;
    }) as unknown as typeof setTimeout;
  const cancel = ((id: number) => {
    timers.delete(id);
  }) as unknown as typeof clearTimeout;
  globalThis.setTimeout = schedule(false);
  globalThis.setInterval = schedule(true) as unknown as typeof setInterval;
  globalThis.clearTimeout = cancel;
  globalThis.clearInterval = cancel as unknown as typeof clearInterval;
  globalThis.fetch = (async (input: string) => {
    requests.push(input);
    const respond = [...responses].find(([prefix]) => input.startsWith(prefix))?.[1];
    if (!respond) throw new Error(`unexpected ${input}`);
    return respond();
  }) as unknown as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  globalThis.setTimeout = realSetTimeout;
  globalThis.clearTimeout = realClearTimeout;
  globalThis.setInterval = realSetInterval;
  globalThis.clearInterval = realClearInterval;
});

afterAll(() => {
  globalThis.EventSource = realEventSource;
});

function pageData(state: string, overrides: Record<string, unknown> = {}) {
  return {
    run: { id: "run-1", state },
    repos: ["initial"],
    repoPage: { page: 1 },
    planningRepos: ["plan"],
    targetNameExceptions: {},
    inventorySummary: { total: 1 },
    scale: "small",
    composition: "mixed",
    summary: "summary",
    estimate: "estimate",
    ...overrides,
  };
}

function liveFixture(data: ReturnType<typeof pageData>, search = "") {
  const pages: number[] = [];
  const live = new LiveProfileController({
    getData: () => data as never,
    getDetailQuery: () => "view=detail",
    getRepositoryQuery: () => "view=repos",
    getRepositoryPage: () => 1,
    getRepositorySearch: () => search,
    getReadinessFilter: () => "all",
    setRepositoryPage: (page) => pages.push(page),
  });
  const cleanups = effects.map((effect) => effect());
  return { live, pages, cleanups };
}

describe("LiveProfileController", () => {
  test("reads values from page data until a refresh replaces them", () => {
    const { live } = liveFixture(pageData("running"));
    expect<unknown>(live.run).toEqual({ id: "run-1", state: "running" });
    expect<unknown>(live.repos).toEqual(["initial"]);
    expect<unknown>(live.repoPage).toEqual({ page: 1 });
    expect<unknown>(live.planningRepos).toEqual(["plan"]);
    expect<unknown>(live.targetNameExceptions).toEqual({});
    expect<unknown>(live.inventorySummary).toEqual({ total: 1 });
    expect<unknown>(live.scale).toBe("small");
    expect<unknown>(live.composition).toBe("mixed");
    expect<unknown>(live.summary).toBe("summary");
    expect<unknown>(live.estimate).toBe("estimate");
  });

  test("refreshes the repository page of a finished run", async () => {
    responses.set("/api/profile/run-1?view=repos", () =>
      Response.json({ repos: ["fresh"], repoPage: { page: 3 } }),
    );
    const { live, pages, cleanups } = liveFixture(pageData("completed"), "widget");
    expect(FakeEventSource.instances).toHaveLength(0);
    expect([...timers.values()].map((timer) => timer.delay)).toEqual([200]);
    runTimers();
    await settle();
    expect(requests).toEqual(["/api/profile/run-1?view=repos"]);
    expect<unknown>(live.repos).toEqual(["fresh"]);
    expect<unknown>(live.summary).toBe("summary");
    expect(pages).toEqual([3]);
    for (const cleanup of cleanups) cleanup?.();
  });

  test("keeps the last repository page when its refresh fails", async () => {
    responses.set("/api/profile/run-1?view=repos", () => new Response(null, { status: 500 }));
    const { live } = liveFixture(pageData("completed"));
    runTimers();
    await settle();
    expect<unknown>(live.repos).toEqual(["initial"]);
    responses.set("/api/profile/run-1?view=repos", () => {
      throw new Error("offline");
    });
    effects[0]?.();
    runTimers();
    await settle();
    expect<unknown>(live.repos).toEqual(["initial"]);
  });

  test("streams progress, coalesces refreshes and closes after done", async () => {
    responses.set("/api/profile/run-1?view=status", () =>
      Response.json({ run: { id: "run-1", state: "running" }, inventorySummary: { total: 5 } }),
    );
    const { live, cleanups } = liveFixture(pageData("running"));
    const source = FakeEventSource.instances[0]!;
    expect(source.url).toBe("/api/profile/run-1/events");

    source.emit("{not json");
    source.emit({ type: "progress", phase: "inventory" });
    source.emit({ type: "inventory-progress", discovered: 12, page: 2 });
    source.emit({ type: "inventory-progress", discovered: 13 });
    expect<unknown>(live.livePhase).toBe("inventory");
    expect<unknown>(live.inventoryProgress).toEqual({ discovered: 12, page: 2 });
    expect([...timers.values()].filter((timer) => timer.delay === 500)).toHaveLength(1);
    runTimers((delay) => delay === 500);
    await settle();
    expect(requests).toEqual(["/api/profile/run-1?view=status"]);
    expect<unknown>(live.inventorySummary).toEqual({ total: 5 });

    responses.set("/api/profile/run-1?view=status", () =>
      Response.json({ run: { id: "run-1", state: "completed" }, inventorySummary: { total: 6 } }),
    );
    responses.set("/api/profile/run-1?view=detail", () =>
      Response.json(pageData("completed", { repos: ["detail"] })),
    );
    source.emit({ type: "done" });
    expect<unknown>(live.livePhase).toBeNull();
    expect<unknown>(live.inventoryProgress).toBeNull();
    await settle();
    expect(requests.slice(1)).toEqual([
      "/api/profile/run-1?view=status",
      "/api/profile/run-1?view=detail",
    ]);
    expect<unknown>(live.repos).toEqual(["detail"]);
    expect<unknown>(live.run.state).toBe("completed");
    expect(source.closed).toBe(true);
    for (const cleanup of cleanups) cleanup?.();
  });

  test("runs one trailing refresh when progress arrives during a refresh", async () => {
    let release: (() => void) | undefined;
    let calls = 0;
    responses.set("/api/profile/run-1?view=status", () => {
      calls += 1;
      return Response.json({ run: { id: "run-1", state: "running" } });
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fetcher = globalThis.fetch;
    globalThis.fetch = (async (input: string) => {
      await gate;
      return fetcher(input);
    }) as unknown as typeof fetch;
    liveFixture(pageData("running"));
    const source = FakeEventSource.instances[0]!;
    source.emit({ type: "progress", phase: "a" });
    runTimers((delay) => delay === 500);
    source.emit({ type: "progress", phase: "b" });
    runTimers((delay) => delay === 500);
    source.emit({ type: "progress", phase: "c" });
    runTimers((delay) => delay === 500);
    release?.();
    await settle();
    await settle();
    expect(calls).toBe(2);
  });

  test("polls status after the stream gives up and stops when the run ends", async () => {
    let state = "running";
    responses.set("/api/profile/run-1?view=status", () =>
      Response.json({ run: { id: "run-1", state } }),
    );
    responses.set("/api/profile/run-1?view=detail", () => new Response(null, { status: 500 }));
    liveFixture(pageData("running"));
    for (let attempt = 0; attempt <= 20; attempt += 1) {
      FakeEventSource.instances.at(-1)?.onerror?.();
      runTimers((delay) => delay !== 5_000);
    }
    await settle();
    expect(requests).toEqual(["/api/profile/run-1?view=status"]);
    const polls = [...timers.values()].filter((timer) => timer.delay === 5_000);
    expect(polls).toHaveLength(1);
    FakeEventSource.instances.at(-1)?.onerror?.();
    expect([...timers.values()].filter((timer) => timer.delay === 5_000)).toHaveLength(1);

    state = "completed";
    runTimers((delay) => delay === 5_000);
    await settle();
    expect(requests.at(-2)).toBe("/api/profile/run-1?view=status");
    expect(requests.at(-1)).toBe("/api/profile/run-1?view=detail");
    expect([...timers.values()].filter((timer) => timer.delay === 5_000)).toHaveLength(0);
  });

  test("treats a failed status refresh as an unknown state", async () => {
    responses.set("/api/profile/run-1?view=status", () => new Response(null, { status: 503 }));
    const { live, cleanups } = liveFixture(pageData("running"));
    FakeEventSource.instances[0]?.emit({ type: "progress", phase: "x" });
    runTimers((delay) => delay === 500);
    await settle();
    responses.set("/api/profile/run-1?view=status", () => {
      throw new Error("offline");
    });
    FakeEventSource.instances[0]?.emit({ type: "progress", phase: "y" });
    runTimers((delay) => delay === 500);
    await settle();
    expect<unknown>(live.run.state).toBe("running");
    FakeEventSource.instances[0]?.emit({ type: "progress", phase: "z" });
    for (const cleanup of cleanups) cleanup?.();
    expect([...timers.values()].filter((timer) => timer.delay === 500)).toHaveLength(0);
    expect(FakeEventSource.instances[0]?.closed).toBe(true);
  });
});
