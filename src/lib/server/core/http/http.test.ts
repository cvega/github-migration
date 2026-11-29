import { describe, expect, test } from "bun:test";
import { discardBody, parseHeaderInteger, readBoundedBody } from "./body";
import { parseLinkRelations } from "./link-header";
import { MAX_TIMER_DELAY_MS, requestSignal, resolveHttpSettings } from "./options";
import { collectPages, readPagingQuery } from "./paging";
import { assertSafeApiPath, buildApiUrl } from "./path";
import { isRetryableStatus, RetryPolicy, retryAfterDelayMs } from "./retry";

// The transport rules every source API client shares. Provider clients keep
// only their own policy, so these are tested once here rather than per client.

const encoder = new TextEncoder();

function streamOf(chunks: Uint8Array[]): Response {
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    }),
  );
}

class TooLarge extends Error {}

describe("parseHeaderInteger", () => {
  test.each([
    ["0", 0],
    ["42", 42],
    ["007", 7],
    [null, null],
    ["", null],
    ["-1", null],
    ["1.5", null],
    ["1e3", null],
    [" 1", null],
    ["99999999999999999999", null],
  ])("%j -> %j", (value, expected) => {
    expect(parseHeaderInteger(value)).toBe(expected);
  });
});

describe("readBoundedBody", () => {
  const tooLarge = () => new TooLarge("too large");

  test("returns a body that fits exactly, decoding multi-byte characters split across chunks", async () => {
    const bytes = encoder.encode("héllo €");
    const response = streamOf([bytes.slice(0, 2), bytes.slice(2, 9), bytes.slice(9)]);
    expect(await readBoundedBody(response, bytes.byteLength, tooLarge)).toBe("héllo €");
  });

  test("rejects a body one byte over the limit and stops reading", async () => {
    let pulls = 0;
    const response = new Response(
      new ReadableStream({
        pull(controller) {
          pulls += 1;
          controller.enqueue(encoder.encode("abcd"));
        },
      }),
    );
    await expect(readBoundedBody(response, 7, tooLarge)).rejects.toBeInstanceOf(TooLarge);
    expect(pulls).toBeLessThanOrEqual(3);
  });

  test("rejects a declared length over the limit without reading the body", async () => {
    let read = false;
    const response = new Response(
      new ReadableStream({
        pull() {
          read = true;
        },
      }),
      { headers: { "content-length": "100" } },
    );
    await expect(readBoundedBody(response, 99, tooLarge)).rejects.toBeInstanceOf(TooLarge);
    expect(read).toBe(false);
  });

  test("trusts the streamed count over an understated or malformed declared length", async () => {
    const understated = new Response("0123456789", { headers: { "content-length": "3" } });
    await expect(readBoundedBody(understated, 5, tooLarge)).rejects.toBeInstanceOf(TooLarge);
    const malformed = new Response("ok", { headers: { "content-length": "many" } });
    expect(await readBoundedBody(malformed, 5, tooLarge)).toBe("ok");
  });

  test("reads a response that has no body stream", async () => {
    expect(await readBoundedBody(new Response(null), 1, tooLarge)).toBe("");
  });

  test("discarding a body tolerates a stream that refuses to cancel", async () => {
    const response = new Response(
      new ReadableStream({
        cancel() {
          throw new Error("cannot cancel");
        },
      }),
    );
    await discardBody(response);
    await discardBody(new Response(null));
  });
});

describe("assertSafeApiPath", () => {
  test.each(["/", "/version", "/projects/group%2Fproject/export", "/a/b.c/d..e", "/%252e%252ex"])(
    "accepts %s",
    (path) => {
      expect(() => assertSafeApiPath(path, "Test API")).not.toThrow();
    },
  );

  test.each([
    ["version", "must be absolute and same-origin"],
    ["//host/x", "must be absolute and same-origin"],
    ["/a\\b", "must be absolute and same-origin"],
    ["/a?x=1", "must be absolute and same-origin"],
    ["/a#x", "must be absolute and same-origin"],
    ["/../x", "must not contain dot segments"],
    ["/a/./b", "must not contain dot segments"],
    ["/%2e%2e/x", "must not contain dot segments"],
    ["/%252e%252e/x", "must not contain dot segments"],
    ["/%25252e/x", "must not contain dot segments"],
    ["/%E0%A4%A", "contains invalid encoding"],
    ["/a/%zz", "contains invalid encoding"],
  ])("rejects %s", (path, reason) => {
    expect(() => assertSafeApiPath(path, "Test API")).toThrow(
      new TypeError(`Test API path ${reason}`),
    );
  });
});

describe("buildApiUrl", () => {
  test("joins the path to the API root and sets only defined query values", () => {
    const url = buildApiUrl(
      "https://git.example.com/api/v4",
      "/projects/1/issues",
      { page: 2, state: "opened", draft: false, skip: undefined },
      "Test API",
    );
    expect(url.href).toBe(
      "https://git.example.com/api/v4/projects/1/issues?page=2&state=opened&draft=false",
    );
  });

  test("validates the path before building anything", () => {
    expect(() => buildApiUrl("https://git.example.com", "/../x", {}, "Test API")).toThrow(
      "Test API path must not contain dot segments",
    );
  });
});

describe("parseLinkRelations", () => {
  test("lists one entry per rel parameter with lower-cased tokens", () => {
    const header =
      '<https://x/a?page=2>; rel="Next Alternate"; title="a, b", <https://x/a?page=9>; REL=last, <https://x/z>; rel="first"; rel="prev"';
    expect(parseLinkRelations(header)).toEqual([
      { target: "https://x/a?page=2", relations: ["next", "alternate"] },
      { target: "https://x/a?page=9", relations: ["last"] },
      { target: "https://x/z", relations: ["first"] },
      { target: "https://x/z", relations: ["prev"] },
    ]);
  });

  test("keeps commas inside targets and quoted parameters", () => {
    expect(parseLinkRelations('<https://x/a,b?c=1,2>; title="x, y"; rel="next"')).toEqual([
      { target: "https://x/a,b?c=1,2", relations: ["next"] },
    ]);
  });

  test("returns no relations for an empty header or entries without rel", () => {
    expect(parseLinkRelations("")).toEqual([]);
    expect(parseLinkRelations('<https://x/a>; title="t"; type=text')).toEqual([]);
  });

  test.each([
    "garbage",
    "<>; rel=next",
    "https://x/a; rel=next",
    '<https://x/a>; rel="next',
    '<https://x/a>; rel="next",',
    '<https://x/a>; rel="next" extra',
    '<https://x/a>; rel="next", garbage',
    "<https://x/a>;",
  ])("rejects malformed header %j", (header) => {
    expect(parseLinkRelations(header)).toBeNull();
  });

  test("is stateless across calls", () => {
    const header = '<https://x/a>; rel="next"';
    expect(parseLinkRelations(header)).toEqual(parseLinkRelations(header));
  });
});

describe("resolveHttpSettings", () => {
  test("applies defaults", () => {
    const settings = resolveHttpSettings({});
    expect(settings).toMatchObject({
      maxRetries: 2,
      maxPages: 100,
      requestTimeoutMs: 30_000,
      maxRetryDelayMs: 30_000,
      maxResponseBytes: 8 * 1024 * 1024,
    });
    expect(settings.fetch).toBe(globalThis.fetch);
    expect(settings.now).toBe(Date.now);
    expect(settings.random).toBe(Math.random);
  });

  test("uses injected collaborators and clamps the retry delay to the timer range", () => {
    const fetch = async () => new Response();
    const random = () => 0.5;
    const now = () => 1;
    const sleep = async () => {};
    const settings = resolveHttpSettings({
      fetch,
      random,
      now,
      sleep,
      maxRetryDelayMs: MAX_TIMER_DELAY_MS * 2,
    });
    expect(settings).toMatchObject({ fetch, random, now, sleep });
    expect(settings.maxRetryDelayMs).toBe(MAX_TIMER_DELAY_MS);
  });

  test.each([
    ["maxRetries", -1, 0],
    ["maxRetries", 1.5, 0],
    ["maxPages", 0, 1],
    ["requestTimeoutMs", 0, 1],
    ["maxRetryDelayMs", Number.NaN, 1],
    ["maxResponseBytes", Number.MAX_SAFE_INTEGER + 2, 1],
  ])("rejects %s=%p", (name, value, minimum) => {
    expect(() => resolveHttpSettings({ [name]: value })).toThrow(
      new TypeError(`${name} must be an integer greater than or equal to ${minimum}`),
    );
  });

  test("accepts zero retries", () => {
    expect(resolveHttpSettings({ maxRetries: 0 }).maxRetries).toBe(0);
  });

  test("a request signal fires on timeout or on the caller's cancellation", async () => {
    const timeout = requestSignal(undefined, 1);
    await Bun.sleep(10);
    expect(timeout.aborted).toBe(true);

    const caller = new AbortController();
    const combined = requestSignal(caller.signal, 60_000);
    expect(combined.aborted).toBe(false);
    caller.abort(new Error("stop"));
    expect(combined.aborted).toBe(true);
  });
});

describe("paging", () => {
  const keys = { size: "per_page", start: "page", firstStart: 1 };

  test("defaults to the largest page from the first position", () => {
    expect(readPagingQuery({}, keys)).toEqual({ size: 100, start: 1 });
    expect(readPagingQuery({}, { size: "limit", start: "start", firstStart: 0 })).toEqual({
      size: 100,
      start: 0,
    });
  });

  test("reads explicit values", () => {
    expect(readPagingQuery({ per_page: 25, page: 3 }, keys)).toEqual({ size: 25, start: 3 });
  });

  test.each([
    [{ per_page: "5" }, "per_page must be a number"],
    [{ page: "2" }, "page must be a number"],
    [{ per_page: true }, "per_page must be a number"],
    [{ per_page: 0 }, "per_page must be an integer greater than or equal to 1"],
    [{ per_page: 1.5 }, "per_page must be an integer greater than or equal to 1"],
    [{ page: 0 }, "page must be an integer greater than or equal to 1"],
    [{ per_page: 101 }, "per_page must not exceed 100"],
  ])("rejects %j", (query, message) => {
    expect(() => readPagingQuery(query, keys)).toThrow(new TypeError(message));
  });

  test("collects every page in order", async () => {
    async function* pages() {
      yield [1, 2];
      yield [];
      yield [3];
    }
    expect(await collectPages(pages())).toEqual([1, 2, 3]);
  });
});

describe("retry rules", () => {
  test("retries only throttling and server errors", () => {
    expect([200, 400, 404, 428, 429, 499, 500, 503, 599].map(isRetryableStatus)).toEqual([
      false,
      false,
      false,
      false,
      true,
      false,
      true,
      true,
      true,
    ]);
  });

  test("reads Retry-After as seconds or an HTTP date relative to now", () => {
    const now = Date.UTC(2026, 0, 1);
    expect(retryAfterDelayMs("5", now)).toBe(5_000);
    expect(retryAfterDelayMs("0", now)).toBe(0);
    expect(retryAfterDelayMs(new Date(now + 3_000).toUTCString(), now)).toBe(3_000);
    expect(retryAfterDelayMs(new Date(now - 3_000).toUTCString(), now)).toBe(0);
    expect(retryAfterDelayMs("soon", now)).toBeNull();
    expect(retryAfterDelayMs("", now)).toBeNull();
    expect(retryAfterDelayMs(null, now)).toBeNull();
  });
});

describe("RetryPolicy", () => {
  class Aborted extends Error {}

  function policy(overrides: Partial<ConstructorParameters<typeof RetryPolicy>[0]> = {}) {
    const slept: number[] = [];
    const retry = new RetryPolicy(
      {
        maxRetries: 2,
        maxRetryDelayMs: 1_000,
        random: () => 0.5,
        now: () => 10_000,
        sleep: async (milliseconds) => {
          slept.push(milliseconds);
        },
        ...overrides,
      },
      () => new Aborted("aborted"),
    );
    return { retry, slept };
  }

  test("allows exactly maxRetries retries", () => {
    const { retry } = policy();
    expect([0, 1, 2, 3].map((attempt) => retry.canRetry(attempt))).toEqual([
      true,
      true,
      false,
      false,
    ]);
  });

  test("backs off exponentially with ±20% jitter, capped at the delay budget", () => {
    const low = policy({ random: () => 0, maxRetryDelayMs: 10_000 }).retry;
    const high = policy({ random: () => 1, maxRetryDelayMs: 10_000 }).retry;
    expect([0, 1, 2].map((attempt) => low.backoffDelayMs(attempt))).toEqual([200, 400, 800]);
    expect([0, 1, 2].map((attempt) => high.backoffDelayMs(attempt))).toEqual([300, 600, 1_200]);
    expect(policy({ random: () => 1 }).retry.backoffDelayMs(5)).toBe(1_000);
  });

  test("prefers Retry-After, then the provider hint, then backoff, and flags an over-budget wait", () => {
    const { retry } = policy();
    const headers = (retryAfter?: string) =>
      new Headers(retryAfter === undefined ? {} : { "retry-after": retryAfter });

    expect(retry.cooldown(headers("2"), 0, () => 7)).toEqual({
      delayMs: 2_000,
      withinBudget: false,
    });
    expect(retry.cooldown(headers("1"), 0, () => 7)).toEqual({
      delayMs: 1_000,
      withinBudget: true,
    });
    expect(retry.cooldown(headers(), 0, () => 7)).toEqual({ delayMs: 7, withinBudget: true });
    expect(retry.cooldown(headers(), 0, () => 0)).toEqual({ delayMs: 0, withinBudget: true });
    expect(retry.cooldown(headers(), 1)).toEqual({ delayMs: 500, withinBudget: true });
    expect(retry.cooldown(headers("junk"), 0, () => null)).toEqual({
      delayMs: 250,
      withinBudget: true,
    });
  });

  test("gives the hint the same clock reading Retry-After used", () => {
    const readings: number[] = [];
    const { retry } = policy({
      now: () => {
        readings.push(readings.length);
        return 10_000;
      },
    });
    let hinted = -1;
    retry.cooldown(new Headers(), 0, (nowMs) => {
      hinted = nowMs;
      return null;
    });
    expect(hinted).toBe(10_000);
    expect(readings).toHaveLength(1);
  });

  test("waits through the injected sleep and reports any interruption as the provider's abort", async () => {
    const { retry, slept } = policy();
    await retry.wait(25);
    expect(slept).toEqual([25]);

    const interrupted = policy({
      sleep: async () => {
        throw new Error("signal reason");
      },
    }).retry;
    await expect(interrupted.wait(5)).rejects.toBeInstanceOf(Aborted);
  });

  test("runs attempts until one finishes, sleeping the requested delay between them", async () => {
    const { retry, slept } = policy();
    const seen: number[] = [];
    const value = await retry.run(undefined, async (attempt) => {
      seen.push(attempt);
      return attempt < 2 ? { retryAfterMs: 10 * (attempt + 1) } : { value: "done" };
    });
    expect(value).toBe("done");
    expect(seen).toEqual([0, 1, 2]);
    expect(slept).toEqual([10, 20]);
  });

  test("passes the caller's signal to every wait and lets an attempt end the loop by throwing", async () => {
    const signals: Array<AbortSignal | undefined> = [];
    const controller = new AbortController();
    const { retry } = policy({
      sleep: async (_milliseconds, signal) => {
        signals.push(signal);
      },
    });
    await expect(
      retry.run(controller.signal, async (attempt) => {
        if (attempt === 2) throw new Error("terminal");
        return { retryAfterMs: 1 };
      }),
    ).rejects.toThrow("terminal");
    expect(signals).toEqual([controller.signal, controller.signal]);
  });

  test("accepts a value that is itself undefined", async () => {
    const { retry } = policy();
    expect(await retry.run(undefined, async () => ({ value: undefined }))).toBeUndefined();
  });
});
