import { describe, expect, test } from "bun:test";
import { countByPagination } from "./github";

// A one-item first page counts a collection only when its Link header describes
// exactly one next page (2) and one last page of the same collection. Anything
// the header cannot prove is rejected rather than turned into a count.

const API = "https://api.github.com/repos/o/r/commits";

function clientFor(items: number, link: string | undefined, url: string | undefined = API) {
  return {
    request: async () => ({
      data: Array.from({ length: items }, () => ({})),
      headers: link === undefined ? {} : { link },
      url,
    }),
  } as unknown as Parameters<typeof countByPagination>[0];
}

const NOT_PROVABLE = "not provable";

describe("countByPagination Link header grammar", () => {
  test.each<[string, number, string | undefined, number | typeof NOT_PROVABLE]>([
    ["no header, empty page", 0, undefined, 0],
    ["no header, single item", 1, undefined, 1],
    ["empty header", 1, "", 1],
    [
      "next and last",
      1,
      `<${API}?page=2&per_page=1>; rel="next", <${API}?page=9&per_page=1>; rel="last"`,
      9,
    ],
    [
      "first, next and last",
      1,
      `<${API}?page=1>; rel="first", <${API}?page=2>; rel="next", <${API}?page=4>; rel="last"`,
      4,
    ],
    ["unquoted relations", 1, `<${API}?page=2>; rel=next, <${API}?page=3>; rel=last`, 3],
    [
      "relation names are case-insensitive",
      1,
      `<${API}?page=2>; REL="NEXT", <${API}?page=3>; Rel="Last"`,
      3,
    ],
    [
      "multi-token relations",
      1,
      `<${API}?page=2>; rel="next alternate", <${API}?page=6>; rel="alternate  last"`,
      6,
    ],
    [
      "quoted commas in other parameters",
      1,
      `<${API}?page=2>; title="a, b"; rel="next", <${API}?page=3>; rel="last"`,
      3,
    ],
    ["both relations on one target", 1, `<${API}?page=2>; rel="next"; rel="last"`, 2],
    [
      "leading zeros in page numbers",
      1,
      `<${API}?page=02>; rel="next", <${API}?page=0010>; rel="last"`,
      10,
    ],
    [
      "relative targets resolve against the response URL",
      1,
      '<?page=2>; rel="next", <?page=5>; rel="last"',
      5,
    ],
    [
      "parameter order and extra query values must match",
      1,
      `<${API}?a=1&b=2&page=2>; rel="next", <${API}?b=2&a=1&page=7>; rel="last"`,
      7,
    ],
    [
      "previous relation",
      1,
      `<${API}?page=1>; rel="prev", <${API}?page=2>; rel="next", <${API}?page=4>; rel="last"`,
      NOT_PROVABLE,
    ],
    [
      "previous spelled out",
      1,
      `<${API}?page=1>; rel="previous", <${API}?page=2>; rel="next", <${API}?page=4>; rel="last"`,
      NOT_PROVABLE,
    ],
    ["first relation alone", 1, `<${API}?page=1>; rel="first"`, NOT_PROVABLE],
    ["next without last", 1, `<${API}?page=2>; rel="next"`, NOT_PROVABLE],
    ["last without next", 1, `<${API}?page=4>; rel="last"`, NOT_PROVABLE],
    [
      "two next links",
      1,
      `<${API}?page=2>; rel="next", <${API}?page=2>; rel="next", <${API}?page=4>; rel="last"`,
      NOT_PROVABLE,
    ],
    [
      "two last links",
      1,
      `<${API}?page=2>; rel="next", <${API}?page=4>; rel="last", <${API}?page=4>; rel="last"`,
      NOT_PROVABLE,
    ],
    [
      "next is not page 2",
      1,
      `<${API}?page=3>; rel="next", <${API}?page=4>; rel="last"`,
      NOT_PROVABLE,
    ],
    [
      "last before next",
      1,
      `<${API}?page=2>; rel="next", <${API}?page=1>; rel="last"`,
      NOT_PROVABLE,
    ],
    [
      "different collections",
      1,
      `<${API}?page=2>; rel="next", <${API}/other?page=4>; rel="last"`,
      NOT_PROVABLE,
    ],
    [
      "different filters",
      1,
      `<${API}?page=2&sha=a>; rel="next", <${API}?page=4&sha=b>; rel="last"`,
      NOT_PROVABLE,
    ],
    ["fragment is ignored", 1, `<${API}?page=2#a>; rel="next", <${API}?page=4#b>; rel="last"`, 4],
    [
      "per_page other than 1",
      1,
      `<${API}?page=2>; rel="next", <${API}?page=4&per_page=30>; rel="last"`,
      NOT_PROVABLE,
    ],
    [
      "per_page repeated",
      1,
      `<${API}?page=2&per_page=1&per_page=1>; rel="next", <${API}?page=4>; rel="last"`,
      NOT_PROVABLE,
    ],
    [
      "page repeated",
      1,
      `<${API}?page=2&page=2>; rel="next", <${API}?page=4>; rel="last"`,
      NOT_PROVABLE,
    ],
    ["page missing", 1, `<${API}>; rel="next", <${API}?page=4>; rel="last"`, NOT_PROVABLE],
    [
      "page not numeric",
      1,
      `<${API}?page=two>; rel="next", <${API}?page=4>; rel="last"`,
      NOT_PROVABLE,
    ],
    [
      "page not a safe integer",
      1,
      `<${API}?page=2>; rel="next", <${API}?page=99999999999999999999>; rel="last"`,
      NOT_PROVABLE,
    ],
    [
      "non-HTTP target",
      1,
      `<ftp://api.github.com/x?page=2>; rel="next", <ftp://api.github.com/x?page=4>; rel="last"`,
      NOT_PROVABLE,
    ],
    [
      "links on an empty page",
      0,
      `<${API}?page=2>; rel="next", <${API}?page=4>; rel="last"`,
      NOT_PROVABLE,
    ],
    [
      "trailing comma",
      1,
      `<${API}?page=2>; rel="next", <${API}?page=4>; rel="last",`,
      NOT_PROVABLE,
    ],
    ["missing angle brackets", 1, `${API}?page=2; rel="next"`, NOT_PROVABLE],
    ["empty target", 1, '<>; rel="next"', NOT_PROVABLE],
    ["unterminated quoted parameter", 1, `<${API}?page=2>; rel="next`, NOT_PROVABLE],
    ["garbage after a valid entry", 1, `<${API}?page=2>; rel="next" junk`, NOT_PROVABLE],
    ["entries without a relation are ignored", 1, `<${API}?page=7>; title="x"`, 1],
    ["unrelated relations are ignored", 1, `<${API}?page=7>; rel="canonical"`, 1],
  ])("%s", async (_name, items, link, expected) => {
    const request = countByPagination(clientFor(items, link), "GET /x", {});
    if (expected === NOT_PROVABLE) {
      await expect(request).rejects.toThrow("Cannot determine count from pagination for GET /x");
    } else {
      expect(await request).toBe(expected);
    }
  });

  test("falls back to a placeholder origin for relative targets without a response URL", async () => {
    const request = countByPagination(
      clientFor(1, '<?page=2>; rel="next", <?page=5>; rel="last"', ""),
      "GET /x",
      {},
    );
    expect(await request).toBe(5);
  });

  test("rejects a response that is not a single-item array before reading links", async () => {
    const wrong = {
      request: async () => ({ data: { not: "an array" }, headers: {}, url: API }),
    } as unknown as Parameters<typeof countByPagination>[0];
    await expect(countByPagination(wrong, "GET /x", {})).rejects.toThrow(
      "Invalid count response for GET /x",
    );
    await expect(countByPagination(clientFor(2, undefined), "GET /x", {})).rejects.toThrow(
      "Invalid count response for GET /x",
    );
  });
});
