import { describe, expect, test } from "bun:test";
import { GitLabClient } from "./client";
import fixtures from "./pagination-evidence.fixtures.json";

// The fixture rows are the recorded outcomes of the pagination rules: a mutated
// set of GitLab headers (one or two fields changed from a consistent base) and
// the observation or error they must produce. They pin what counts as exact,
// lower-bound, unavailable or contradictory evidence.

// JSON rows omit absent headers, which the inferred fixture type models as undefined.
type Headers = Record<string, string | undefined>;

function response(items: number, headers: Headers): Response {
  return new Response(JSON.stringify(Array.from({ length: items }, (_, id) => ({ id }))), {
    headers: {
      "content-type": "application/json",
      ...Object.fromEntries(Object.entries(headers).filter(([, value]) => value !== undefined)),
    },
  });
}

function clientFor(pages: Array<{ items: number; headers: Headers }>): GitLabClient {
  const queue = [...pages];
  return new GitLabClient({
    baseUrl: "https://gitlab.com",
    token: "token",
    maxRetries: 0,
    fetch: async () => {
      const next = queue.shift();
      if (!next) throw new Error("unexpected fetch");
      return response(next.items, next.headers);
    },
  });
}

async function countOutcome(items: number, headers: Headers): Promise<string> {
  try {
    return JSON.stringify(await clientFor([{ items, headers }]).count("/x"));
  } catch (error) {
    return `error: ${(error as Error).message}`;
  }
}

async function traversalOutcome(
  perPage: number,
  pages: Array<{ items: number; headers: Headers }>,
): Promise<string> {
  const seen: number[] = [];
  let completed = "no-complete";
  try {
    const options = {
      onPaginationComplete: (total: number | null, read: number) => {
        completed = `complete total=${total} read=${read}`;
      },
    };
    for await (const page of clientFor(pages).paginatePages("/x", { per_page: perPage }, options)) {
      seen.push(page.length);
    }
    return `pages=${JSON.stringify(seen)} ${completed}`;
  } catch (error) {
    const message = (error as Error).message;
    // The fixture queue ends where the traversal asks for another page.
    return `pages=${JSON.stringify(seen)} ${message === "GitLab API request failed" ? "continues" : `error: ${message}`}`;
  }
}

describe("GitLab count evidence", () => {
  test.each(fixtures.count)("items=$items $headers", async ({ items, headers, expected }) => {
    expect(await countOutcome(items, headers)).toBe(expected);
  });
});

describe("GitLab traversal evidence", () => {
  test.each(fixtures.pages)("per_page=$perPage $pages", async ({ perPage, pages, expected }) => {
    expect(await traversalOutcome(perPage, pages)).toBe(expected);
  });
});
