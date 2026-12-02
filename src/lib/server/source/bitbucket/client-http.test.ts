import { describe, expect, test } from "bun:test";
import {
  BitbucketCommitNotFoundError,
  BitbucketFileNotFoundError,
  BitbucketServerApiError,
  BitbucketServerClient,
} from "./client";

// Transport behavior shared by every Bitbucket Server request: backoff schedule,
// abort semantics, error classification, and path validation. Pagination and
// export payload rules stay in client.test.ts.

type Queued = Response | Error;

function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function bitbucket(
  queue: Queued[],
  overrides: Partial<ConstructorParameters<typeof BitbucketServerClient>[0]> = {},
) {
  const calls: Array<{ url: URL; init?: RequestInit }> = [];
  const delays: number[] = [];
  const client = new BitbucketServerClient({
    baseUrl: "https://bitbucket.example.com",
    username: "migration-user",
    password: "never-print-this",
    fetch: async (input, init) => {
      calls.push({ url: new URL(input.toString()), init });
      const next = queue.shift();
      if (!next) throw new Error("unexpected fetch");
      if (next instanceof Error) throw next;
      return next;
    },
    sleep: async (milliseconds) => {
      delays.push(milliseconds);
    },
    random: () => 0.5,
    ...overrides,
  });
  return { client, calls, delays };
}

describe("Bitbucket Server retry policy", () => {
  test("backs off exponentially with jitter up to the delay budget", async () => {
    const { client, delays } = bitbucket(
      [new Error("reset"), json({}, 500), json({}, 502), json({ ok: true })],
      { maxRetries: 3, maxRetryDelayMs: 900, random: () => 1 },
    );
    expect(await client.get("/application-properties")).toEqual({ ok: true });
    // 250 * 2^attempt * 1.2, then capped at 900.
    expect(delays).toEqual([300, 600, 900]);
  });

  test("names a failed read and a failed write differently", async () => {
    const read = bitbucket([new Error("reset")], { maxRetries: 0 });
    await expect(read.client.get("/application-properties")).rejects.toMatchObject({
      status: 0,
      message: "Bitbucket Server API request failed",
    });

    const write = bitbucket([new Error("reset")], { maxRetries: 3 });
    await expect(write.client.post("/migration/exports", {})).rejects.toMatchObject({
      status: 0,
      message: "Bitbucket Server API write outcome is unknown",
    });
    expect(write.calls).toHaveLength(1);
    expect(write.delays).toEqual([]);
  });

  test("never retries an HTTP failure of a write", async () => {
    const { client, calls } = bitbucket([json({}, 503), json({ id: 1 })], { maxRetries: 3 });
    await expect(client.post("/migration/exports", {})).rejects.toMatchObject({
      status: 503,
      message: "Bitbucket Server API request failed with HTTP 503",
    });
    expect(calls).toHaveLength(1);
  });

  test("stops before a retry when the caller aborts during a retryable response", async () => {
    const controller = new AbortController();
    const retryable = json({}, 503);
    const { client, calls, delays } = bitbucket([retryable, json({})], { maxRetries: 2 });
    const original = retryable.body?.cancel.bind(retryable.body);
    Object.defineProperty(retryable.body, "cancel", {
      value: async (reason?: unknown) => {
        controller.abort();
        return original?.(reason);
      },
    });
    await expect(
      client.get("/application-properties", {}, { signal: controller.signal }),
    ).rejects.toMatchObject({ status: 0, message: "Bitbucket Server API request aborted" });
    expect(calls).toHaveLength(1);
    expect(delays).toEqual([]);
  });

  test("reports a cancelled request, whether before sending or while in flight", async () => {
    const before = new AbortController();
    before.abort();
    const skipped = bitbucket([json({})]);
    await expect(
      skipped.client.get("/application-properties", {}, { signal: before.signal }),
    ).rejects.toMatchObject({ status: 0, message: "Bitbucket Server API request aborted" });
    expect(skipped.calls).toHaveLength(0);

    const during = new AbortController();
    const inFlight = bitbucket([], {
      fetch: async (_input, init) => {
        during.abort();
        throw init?.signal?.reason;
      },
    });
    await expect(
      inFlight.client.get("/application-properties", {}, { signal: during.signal }),
    ).rejects.toMatchObject({ status: 0, message: "Bitbucket Server API request aborted" });
  });

  test("never dispatches or counts a call for a request that was cancelled beforehand", async () => {
    const cancelled = new AbortController();
    cancelled.abort();
    const { signal } = cancelled;
    const requests: Array<[string, (client: BitbucketServerClient) => Promise<unknown>]> = [
      ["get", (client) => client.get("/application-properties", {}, { signal })],
      ["post", (client) => client.post("/migration/exports", {}, { signal })],
      ["paginate", (client) => client.paginate("/projects", {}, { signal })],
      ["getRepositorySizes", (client) => client.getRepositorySizes("P", "r", signal)],
      ["startRepositoryExport", (client) => client.startRepositoryExport("P", "r", signal)],
      ["getRepositoryExport", (client) => client.getRepositoryExport("7", signal)],
    ];
    for (const [name, request] of requests) {
      const { client, calls } = bitbucket([json({})]);
      await expect(request(client), name).rejects.toBeInstanceOf(BitbucketServerApiError);
      expect(calls, name).toHaveLength(0);
      expect(client.getApiCalls(), name).toBe(0);
    }
  });

  test("uses the real timer when no sleep is injected and aborts it on cancel", async () => {
    const queue: Queued[] = [json({}, 503, { "retry-after": "0" }), json({ ok: true })];
    const fetch = async () => {
      const next = queue.shift();
      if (!(next instanceof Response)) throw new Error("unexpected fetch");
      return next;
    };
    const client = new BitbucketServerClient({
      baseUrl: "https://bitbucket.example.com",
      username: "user",
      password: "secret",
      fetch,
    });
    expect(await client.get("/application-properties")).toEqual({ ok: true });

    const controller = new AbortController();
    queue.push(json({}, 503, { "retry-after": "20" }));
    const pending = client.get("/application-properties", {}, { signal: controller.signal });
    setTimeout(() => controller.abort(), 5);
    await expect(pending).rejects.toMatchObject({
      status: 0,
      message: "Bitbucket Server API request aborted",
    });
  });
});

describe("Bitbucket Server error classification", () => {
  test("recognizes a missing commit only when requested, without exposing error content", async () => {
    const missing = {
      errors: [
        {
          exceptionName: "com.atlassian.bitbucket.commit.NoSuchCommitException",
          message: "private response",
        },
      ],
    };
    const asked = bitbucket([json(missing, 404)]);
    await expect(
      asked.client.get("/projects/P/repos/r/commits", {}, { distinguishMissingCommit: true }),
    ).rejects.toBeInstanceOf(BitbucketCommitNotFoundError);
    const notAsked = bitbucket([json(missing, 404)]);
    await expect(notAsked.client.get("/projects/P/repos/r/commits")).rejects.toMatchObject({
      status: 404,
      message: "Bitbucket Server API request failed with HTTP 404",
    });
    const oversized = bitbucket([new Response("private response".repeat(2000), { status: 404 })]);
    await expect(
      oversized.client.get("/projects/P/repos/r/commits", {}, { distinguishMissingCommit: true }),
    ).rejects.toMatchObject({
      status: 404,
      message: "Bitbucket Server API request failed with HTTP 404",
    });
  });

  test("propagates cancellation while reading a missing commit response", async () => {
    const controller = new AbortController();
    const response = new Response(
      new ReadableStream({
        pull(stream) {
          controller.abort();
          stream.enqueue(new TextEncoder().encode("{}"));
          stream.close();
        },
      }),
      { status: 404 },
    );
    const { client, calls } = bitbucket([response]);
    await expect(
      client.get(
        "/projects/P/repos/r/commits",
        {},
        {
          distinguishMissingCommit: true,
          signal: controller.signal,
        },
      ),
    ).rejects.toMatchObject({ status: 0, message: "Bitbucket Server API request aborted" });
    expect(calls).toHaveLength(1);
  });

  test("distinguishes a missing file from other 404 responses only when asked", async () => {
    const missing = {
      errors: [{ exceptionName: "com.atlassian.bitbucket.content.NoSuchPathException" }],
    };
    const asked = bitbucket([json(missing, 404)]);
    await expect(
      asked.client.get("/projects/P/repos/r/raw/x", {}, { distinguishMissingFile: true }),
    ).rejects.toBeInstanceOf(BitbucketFileNotFoundError);

    const otherCause = bitbucket([json({ errors: [{ exceptionName: "Other" }] }, 404)]);
    await expect(
      otherCause.client.get("/projects/P/repos/r/raw/x", {}, { distinguishMissingFile: true }),
    ).rejects.toMatchObject({
      status: 404,
      message: "Bitbucket Server API request failed with HTTP 404",
    });

    const notAsked = bitbucket([json(missing, 404)]);
    await expect(notAsked.client.get("/projects/P/repos/r/raw/x")).rejects.toMatchObject({
      status: 404,
      message: "Bitbucket Server API request failed with HTTP 404",
    });

    const unreadable = bitbucket([new Response("not json", { status: 404 })]);
    await expect(
      unreadable.client.get("/projects/P/repos/r/raw/x", {}, { distinguishMissingFile: true }),
    ).rejects.toMatchObject({ status: 404 });
  });

  test("reads repository sizes from the web context rather than the REST root", async () => {
    const { client, calls } = bitbucket([json({ repository: 1024 })]);
    expect(await client.getRepositorySizes("PROJ", "repo")).toEqual({ repository: 1024 });
    expect(calls[0]?.url.href).toBe("https://bitbucket.example.com/projects/PROJ/repos/repo/sizes");
    expect(calls[0]?.init?.method).toBe("GET");

    const failing = bitbucket([new Error("reset")], { maxRetries: 2 });
    await expect(failing.client.getRepositorySizes("PROJ", "repo")).rejects.toMatchObject({
      message: "Bitbucket Server API write outcome is unknown",
    });
    expect(failing.calls).toHaveLength(1);
  });

  test("rejects unsafe API paths and invalid options before any request", async () => {
    const { client, calls } = bitbucket([json({})]);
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
        () =>
          new BitbucketServerClient({
            baseUrl: "https://bitbucket.example.com",
            username: "u",
            password: "p",
            [option]: value,
          }),
      ).toThrow(`${option} must be an integer greater than or equal to ${minimum}`);
    }
  });

  test("reports export state and progress that the server returned invalidly", async () => {
    const state = bitbucket([json({ state: "" })]);
    await expect(state.client.getRepositoryExport("7")).rejects.toThrow("export state was invalid");
    const message = bitbucket([json({ state: "RUNNING", progress: { message: 3 } })]);
    await expect(message.client.getRepositoryExport("7")).rejects.toThrow("message was invalid");
    expect(new BitbucketServerApiError(1, "x")).toBeInstanceOf(Error);
  });
});
