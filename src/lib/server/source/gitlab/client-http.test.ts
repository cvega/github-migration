import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  GitLabApiError,
  GitLabClient,
  GitLabPullMirrorAbsentError,
  GitLabRequestBudgetError,
} from "./client";

// Transport behavior shared by every GitLab request: retry policy, abort
// semantics, bounded bodies, and error classification. Pagination rules are
// pinned separately in pagination-evidence.test.ts.

type Queued = Response | Error;

function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function script(queue: Queued[]) {
  const calls: Array<{ url: URL; init?: RequestInit }> = [];
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    calls.push({ url: new URL(input.toString()), init });
    const next = queue.shift();
    if (!next) throw new Error("unexpected fetch");
    if (next instanceof Error) throw next;
    return next;
  };
  return { fetch, calls };
}

function gitlab(
  queue: Queued[],
  overrides: Partial<ConstructorParameters<typeof GitLabClient>[0]> = {},
) {
  const scripted = script(queue);
  const delays: number[] = [];
  const client = new GitLabClient({
    baseUrl: "https://gitlab.com",
    token: "token",
    fetch: scripted.fetch,
    sleep: async (milliseconds) => {
      delays.push(milliseconds);
    },
    random: () => 0.5,
    now: () => 1_000_000,
    ...overrides,
  });
  return { client, calls: scripted.calls, delays };
}

function interrupted(): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"ok":'));
      },
      pull(controller) {
        controller.error(new TypeError("connection reset while reading"));
      },
    }),
  );
}

describe("GitLab retry policy", () => {
  test("uses jittered exponential backoff capped by the retry delay budget", async () => {
    const { client, delays } = gitlab(
      [new Error("reset"), json({}, 503), json({}, 500), json({ ok: true })],
      { maxRetries: 3, maxRetryDelayMs: 600, random: () => 0 },
    );
    expect((await client.get<{ ok: boolean }>("/version")).data).toEqual({ ok: true });
    // 250 * 2^attempt * 0.8, then capped at 600.
    expect(delays).toEqual([200, 400, 600]);
  });

  test("honors Retry-After seconds, HTTP dates, and rate-limit reset on throttling", async () => {
    const now = 1_000_000;
    const { client, delays } = gitlab(
      [
        json({}, 429, { "Retry-After": "3" }),
        json({}, 503, { "Retry-After": new Date(now + 5_000).toUTCString() }),
        json({}, 429, { "RateLimit-Reset": String(now / 1_000 + 7) }),
        json({}, 500, { "RateLimit-Remaining": "0", "RateLimit-Reset": String(now / 1_000 + 9) }),
        json({}, 500, { "RateLimit-Remaining": "4", "RateLimit-Reset": String(now / 1_000 + 11) }),
        json({ ok: true }),
      ],
      { maxRetries: 5, now: () => now, random: () => 0.5 },
    );
    await client.get("/version");
    // The date header is whole-second resolution relative to the fixed clock.
    expect(delays).toEqual([3_000, 5_000, 7_000, 9_000, 250 * 2 ** 4]);
  });

  test("does not retry a request when the retry would exceed the delay budget", async () => {
    const { client, calls } = gitlab([json({}, 503, { "Retry-After": "31" }), json({})], {
      maxRetries: 2,
    });
    await expect(client.get("/version")).rejects.toMatchObject({
      status: 503,
      message: "GitLab API returned HTTP 503 with a cooldown beyond the retry delay budget",
    });
    expect(calls).toHaveLength(1);
  });

  test("returns a terminal retryable status once retries are exhausted", async () => {
    const { client, calls } = gitlab([json({}, 502), json({}, 502)], { maxRetries: 1 });
    await expect(client.get("/version")).rejects.toMatchObject({
      status: 502,
      message: "GitLab API request failed with HTTP 502",
    });
    expect(calls).toHaveLength(2);
  });

  test("retries a body that cannot be read but not malformed JSON", async () => {
    const { client, calls } = gitlab([interrupted(), json({ ok: true })], { maxRetries: 1 });
    expect((await client.get("/version")).data).toEqual({ ok: true });
    expect(calls).toHaveLength(2);

    const exhausted = gitlab([interrupted()], { maxRetries: 0 });
    await expect(exhausted.client.get("/version")).rejects.toMatchObject({
      status: 0,
      message: "GitLab API response body could not be read",
    });

    const malformed = gitlab([new Response("{"), json({})], { maxRetries: 2 });
    await expect(malformed.client.get("/version")).rejects.toMatchObject({
      status: 200,
      message: "GitLab API returned invalid JSON",
    });
    expect(malformed.calls).toHaveLength(1);
  });

  test("reports an abort that lands while a body is being read", async () => {
    const controller = new AbortController();
    const body = new ReadableStream<Uint8Array>({
      pull() {
        controller.abort();
        throw new TypeError("aborted while reading");
      },
    });
    const { client, calls } = gitlab([new Response(body)], { maxRetries: 2 });
    await expect(client.get("/version", {}, { signal: controller.signal })).rejects.toMatchObject({
      status: 0,
      message: "GitLab API request aborted",
    });
    expect(calls).toHaveLength(1);
  });

  test("stops before a retry when the caller aborts during a retryable response", async () => {
    const controller = new AbortController();
    const retryable = json({}, 503);
    const { client, calls, delays } = gitlab([retryable, json({})], { maxRetries: 2 });
    const original = retryable.body?.cancel.bind(retryable.body);
    Object.defineProperty(retryable.body, "cancel", {
      value: async (reason?: unknown) => {
        controller.abort();
        return original?.(reason);
      },
    });
    await expect(client.get("/version", {}, { signal: controller.signal })).rejects.toMatchObject({
      status: 0,
      message: "GitLab API request aborted",
    });
    expect(calls).toHaveLength(1);
    expect(delays).toEqual([]);
  });

  test("uses the real timer when no sleep is injected and aborts it on cancel", async () => {
    const scripted = script([json({}, 503, { "Retry-After": "0" }), json({ ok: true })]);
    const client = new GitLabClient({
      baseUrl: "https://gitlab.com",
      token: "token",
      fetch: scripted.fetch,
    });
    expect((await client.get("/version")).data).toEqual({ ok: true });

    const controller = new AbortController();
    const waiting = new GitLabClient({
      baseUrl: "https://gitlab.com",
      token: "token",
      fetch: script([json({}, 503, { "Retry-After": "20" })]).fetch,
    });
    const pending = waiting.get("/version", {}, { signal: controller.signal });
    setTimeout(() => controller.abort(), 5);
    await expect(pending).rejects.toMatchObject({
      status: 0,
      message: "GitLab API request aborted",
    });
  });
});

describe("GitLab request budget", () => {
  test("refuses to send beyond the call ceiling and before a retry", async () => {
    const first = gitlab([json({}, 503), json({})], { maxRetries: 2 });
    await expect(first.client.get("/version", {}, { apiCallCeiling: 1 })).rejects.toBeInstanceOf(
      GitLabRequestBudgetError,
    );
    expect(first.calls).toHaveLength(1);
    expect(first.delays).toEqual([]);

    const network = gitlab([new Error("reset"), json({})], { maxRetries: 2 });
    await expect(network.client.get("/version", {}, { apiCallCeiling: 1 })).rejects.toMatchObject({
      status: 0,
      message: "GitLab API request budget exhausted",
    });
    expect(network.calls).toHaveLength(1);

    const spent = gitlab([json({})]);
    await expect(spent.client.get("/version", {}, { apiCallCeiling: 0 })).rejects.toThrow(
      "request budget exhausted",
    );
    expect(spent.calls).toHaveLength(0);
  });
});

describe("GitLab error classification", () => {
  test("recognizes only the bounded pull-mirror error envelope", async () => {
    const absent = gitlab([json({ message: "The project is not mirrored" }, 400)]);
    await expect(absent.client.get("/projects/1/mirror/pull")).rejects.toBeInstanceOf(
      GitLabPullMirrorAbsentError,
    );

    const other = gitlab([json({ message: "something else" }, 400)]);
    await expect(other.client.get("/projects/1/mirror/pull")).rejects.toMatchObject({
      status: 400,
      message: "GitLab API request failed with HTTP 400",
    });

    const unrelated = gitlab([json({ message: "The project is not mirrored" }, 400)]);
    await expect(unrelated.client.get("/projects/1/issues")).rejects.toMatchObject({
      status: 400,
      message: "GitLab API request failed with HTTP 400",
    });

    const unreadable = gitlab([new Response("not json", { status: 400 })]);
    await expect(unreadable.client.get("/projects/1/mirror/pull")).rejects.toMatchObject({
      status: 400,
    });

    const oversized = gitlab([
      json({ message: "The project is not mirrored", pad: "x".repeat(5000) }, 400),
    ]);
    await expect(oversized.client.get("/projects/1/mirror/pull")).rejects.toMatchObject({
      status: 400,
      message: "GitLab API request failed with HTTP 400",
    });
  });

  test("sends HEAD requests without reading the body and with the same errors as GET", async () => {
    const ok = gitlab([new Response("ignored", { headers: { "X-Total": "9" } })]);
    const { headers } = await ok.client.head("/projects/1/issues", {
      per_page: 1,
      skip: undefined,
    });
    expect(headers.get("x-total")).toBe("9");
    expect(ok.calls[0]?.init?.method).toBe("HEAD");
    expect(ok.calls[0]?.url.search).toBe("?per_page=1");

    const failed = gitlab([json({}, 404)]);
    await expect(failed.client.head("/projects/1/issues")).rejects.toMatchObject({ status: 404 });
  });

  test("bounds response size by declared length and by streamed bytes", async () => {
    const declared = gitlab([json({ a: 1 }, 200, { "Content-Length": "999" })], {
      maxResponseBytes: 8,
    });
    await expect(declared.client.get("/version")).rejects.toMatchObject({
      status: 200,
      message: "GitLab API response exceeds 8 bytes",
    });

    const streamed = gitlab([new Response(JSON.stringify({ padding: "x".repeat(40) }))], {
      maxResponseBytes: 16,
    });
    await expect(streamed.client.get("/version")).rejects.toMatchObject({
      message: "GitLab API response exceeds 16 bytes",
    });
  });

  test("rejects unsafe API paths and invalid options before any request", async () => {
    const { client, calls } = gitlab([json({})]);
    for (const path of ["version", "//host/x", "/a\\b", "/a?b=1", "/a#b"]) {
      await expect(client.get(path)).rejects.toThrow("absolute and same-origin");
    }
    await expect(client.get("/%E0%A4%A")).rejects.toThrow("invalid encoding");
    await expect(client.get("/a/%2e")).rejects.toThrow("dot segments");
    expect(calls).toHaveLength(0);

    for (const [option, value, minimum] of [
      ["maxRetries", -1, 0],
      ["maxPages", 0, 1],
      ["requestTimeoutMs", 1.5, 1],
      ["maxRetryDelayMs", 0, 1],
      ["maxResponseBytes", Number.NaN, 1],
    ] as const) {
      expect(
        () => new GitLabClient({ baseUrl: "https://gitlab.com", token: "t", [option]: value }),
      ).toThrow(`${option} must be an integer greater than or equal to ${minimum}`);
    }
    expect(() => new GitLabClient({ baseUrl: "https://gitlab.com", token: " " })).toThrow(
      "GitLab token is required",
    );
  });
});

describe("GitLab export lifecycle requests", () => {
  test("reports an export creation failure, abort, or lost response distinctly", async () => {
    const rejected = gitlab([json({}, 403)]);
    await expect(rejected.client.startProjectExport("group/project")).rejects.toMatchObject({
      status: 403,
      message: "GitLab API request failed with HTTP 403",
    });

    const lost = gitlab([new Error("socket closed")]);
    await expect(lost.client.startProjectExport("group/project")).rejects.toMatchObject({
      status: 0,
      message: "GitLab export creation outcome is unknown",
    });

    const controller = new AbortController();
    controller.abort();
    const aborted = gitlab([json({})]);
    await expect(
      aborted.client.startProjectExport("group/project", controller.signal),
    ).rejects.toMatchObject({ status: 0, message: "GitLab API request aborted" });
    expect(aborted.calls).toHaveLength(0);

    const midFlight = new AbortController();
    const interruptedStart = new GitLabClient({
      baseUrl: "https://gitlab.com",
      token: "token",
      fetch: async (_input, init) => {
        midFlight.abort();
        throw init?.signal?.reason;
      },
    });
    await expect(
      interruptedStart.startProjectExport("group/project", midFlight.signal),
    ).rejects.toMatchObject({ status: 0, message: "GitLab API request aborted" });
  });

  test("unlocks an archived project and treats a lost response as unknown", async () => {
    const unlocked = gitlab([json({ archived: false })]);
    await unlocked.client.unarchiveProject("group/project");
    expect(unlocked.calls[0]?.init?.method).toBe("POST");
    expect(unlocked.calls[0]?.url.pathname).toBe("/api/v4/projects/group%2Fproject/unarchive");
    expect(unlocked.client.getApiCalls()).toBe(1);

    const refused = gitlab([json({}, 409)]);
    await expect(refused.client.unarchiveProject("group/project")).rejects.toMatchObject({
      status: 409,
      message: "GitLab project unlock failed with HTTP 409",
    });

    const lost = gitlab([new Error("socket closed")]);
    await expect(lost.client.unarchiveProject("group/project")).rejects.toMatchObject({
      status: 0,
      message: "GitLab project unlock outcome is unknown",
    });
    expect(lost.calls).toHaveLength(1);
  });

  test("never dispatches or counts a call for a request that was cancelled beforehand", async () => {
    const cancelled = new AbortController();
    cancelled.abort();
    const { signal } = cancelled;
    const directory = await mkdtemp(join(tmpdir(), "gitlab-preabort-"));
    const requests: Array<[string, (client: GitLabClient) => Promise<unknown>]> = [
      ["startProjectExport", (client) => client.startProjectExport("g/p", signal)],
      ["unarchiveProject", (client) => client.unarchiveProject("g/p", signal)],
      ["isProjectArchived", (client) => client.isProjectArchived("g/p", signal)],
      ["getProjectExport", (client) => client.getProjectExport("g/p", signal)],
      ["get", (client) => client.get("/version", {}, { signal })],
      ["head", (client) => client.head("/version", {}, { signal })],
      ["paginate", (client) => client.paginate("/projects", {}, { signal })],
      ["count", (client) => client.count("/projects", {}, { signal })],
      [
        "downloadProjectExport",
        (client) =>
          client.downloadProjectExport("g/p", join(directory, "out"), {
            signal,
            maxBytes: 8,
            timeoutMs: 1_000,
          }),
      ],
    ];
    try {
      for (const [name, request] of requests) {
        const { client, calls } = gitlab([json({ archived: false })]);
        await expect(request(client), name).rejects.toBeInstanceOf(GitLabApiError);
        expect(calls, name).toHaveLength(0);
        expect(client.getApiCalls(), name).toBe(0);
      }
      // An unlock is a write, so a cancelled one still reports an unknown outcome.
      const { client } = gitlab([json({})]);
      await expect(client.unarchiveProject("g/p", signal)).rejects.toMatchObject({
        status: 0,
        message: "GitLab project unlock outcome is unknown",
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("reads the archived flag strictly", async () => {
    expect(await gitlab([json({ archived: true })]).client.isProjectArchived("g/p")).toBe(true);
    await expect(
      gitlab([json({ archived: "yes" })]).client.isProjectArchived("g/p"),
    ).rejects.toThrow("archive state was invalid");
  });

  test("downloads only within the byte and time bounds", async () => {
    const directory = await mkdtemp(join(tmpdir(), "gitlab-http-"));
    const target = join(directory, "export.tar.gz");
    const options = { maxBytes: 8, timeoutMs: 1_000 };
    try {
      const streamed = gitlab([new Response("123456789")]);
      await expect(
        streamed.client.downloadProjectExport("g/p", target, options),
      ).rejects.toMatchObject({ status: 200, message: "GitLab export archive exceeds 8 bytes" });

      const refused = gitlab([json({}, 404)]);
      await expect(
        refused.client.downloadProjectExport("g/p", target, options),
      ).rejects.toMatchObject({
        status: 404,
        message: "GitLab export download failed with HTTP 404",
      });

      const lost = gitlab([new Error("socket closed")]);
      await expect(lost.client.downloadProjectExport("g/p", target, options)).rejects.toMatchObject(
        {
          status: 0,
          message: "GitLab export download failed",
        },
      );
      expect(lost.calls).toHaveLength(1);

      const empty = gitlab([new Response(null)]);
      await expect(
        empty.client.downloadProjectExport("g/p", target, options),
      ).rejects.toMatchObject({ message: "GitLab export was empty" });

      const broken = gitlab([interrupted()]);
      await expect(
        broken.client.downloadProjectExport("g/p", target, options),
      ).rejects.toMatchObject({ status: 0, message: "GitLab export download failed" });

      const controller = new AbortController();
      controller.abort();
      const cancelled = gitlab([json({})]);
      await expect(
        cancelled.client.downloadProjectExport("g/p", target, {
          ...options,
          signal: controller.signal,
        }),
      ).rejects.toBeInstanceOf(GitLabApiError);
      expect(cancelled.calls).toHaveLength(0);

      expect(() =>
        gitlab([]).client.downloadProjectExport("g/p", target, { maxBytes: 0, timeoutMs: 1 }),
      ).toThrow();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
