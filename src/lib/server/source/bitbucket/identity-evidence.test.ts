import { describe, expect, test } from "bun:test";
import { BitbucketServerClient } from "./client";
import {
  BITBUCKET_IDENTITY_PULL_REQUEST_LIMIT,
  bitbucketIdentityCollector,
} from "./identity-evidence";

const page = (values: unknown[], isLastPage = true, nextPageStart?: number) =>
  Response.json({ values, isLastPage, size: values.length, nextPageStart });
const account = (slug: string, extra: Record<string, unknown> = {}) => ({
  user: { name: slug, slug, ...extra },
});

/** Answers each path from `routes`; a missing path is the empty last page. */
function fixture(routes: Record<string, () => Response>) {
  const calls: string[] = [];
  const client = new BitbucketServerClient({
    baseUrl: "https://bitbucket.invalid/context",
    username: "fixture",
    password: "inert",
    sleep: async () => {},
    fetch: async (input) => {
      const url = new URL(input.toString());
      const path = url.pathname.replace("/context/rest/api/1.0/projects/PROF01", "");
      calls.push(path);
      return routes[path]?.() ?? page([]);
    },
  });
  return { collector: bitbucketIdentityCollector(client), calls };
}

describe("Bitbucket Data Center identity evidence", () => {
  test("reads permission holders and pull-request participants with their full records", async () => {
    const { collector, calls } = fixture({
      "/repos/api/permissions/users": () =>
        page([account("amy", { emailAddress: "amy@corp.example", active: true, type: "NORMAL" })]),
      "/permissions/users": () => page([account("bot", { active: true, type: "SERVICE" })]),
      "/repos/api/pull-requests": () =>
        page([
          {
            author: account("cy", { active: false, type: "NORMAL" }),
            reviewers: [account("amy")],
            participants: [account("odd", { type: "UNKNOWN" })],
          },
        ]),
      "/repos/api/permissions/groups": () => page([{ group: { name: "release managers" } }]),
      "/permissions/groups": () => page([{ group: { name: "stash-users" } }]),
    });
    const found = await collector.list("PROF01/api");
    expect(found.complete).toBe(true);
    const web = "https://bitbucket.invalid/context";
    expect(found.users).toEqual([
      // A later, sparser record of the same user never erases what an earlier one reported.
      {
        key: `${web}/users/amy`,
        login: "amy",
        sourceId: "amy",
        email: "amy@corp.example",
        state: { active: true },
        bot: false,
      },
      {
        key: `${web}/users/bot`,
        login: "bot",
        sourceId: "bot",
        email: null,
        state: { active: true },
        bot: true,
      },
      {
        key: `${web}/users/cy`,
        login: "cy",
        sourceId: "cy",
        email: null,
        state: { active: false, word: "deactivated" },
        bot: false,
      },
      {
        key: `${web}/users/odd`,
        login: "odd",
        sourceId: "odd",
        email: null,
        state: null,
        bot: null,
      },
    ]);
    expect(found.groups).toEqual([
      { key: `${web}/admin/groups/view?name=release%20managers#PROF01`, name: "release managers" },
      { key: `${web}/admin/groups/view?name=stash-users#PROF01`, name: "stash-users" },
    ]);
    expect(calls).toEqual([
      "/repos/api/permissions/users",
      "/repos/api/permissions/groups",
      "/permissions/users",
      "/permissions/groups",
      "/repos/api/pull-requests",
    ]);
    expect(await collector.complete(found.users[0]!)).toBe(found.users[0]!);
  });

  test("a blank email is not reported, and never hides one a later record gives", async () => {
    const { collector } = fixture({
      "/repos/api/permissions/users": () =>
        page([
          account("amy", { emailAddress: " ", active: true, type: "NORMAL" }),
          account("bo", { emailAddress: "\u00a0", active: true, type: "NORMAL" }),
          account("cy", { emailAddress: "\u200b", active: true, type: "NORMAL" }),
          // Invisible without being whitespace or a format character: a filler and a selector.
          account("dee", { emailAddress: "\u3164", active: true, type: "NORMAL" }),
          account("eli", { emailAddress: "\u034f\ufe0f", active: true, type: "NORMAL" }),
        ]),
      "/repos/api/pull-requests": () =>
        page([
          { author: account("amy", { emailAddress: "amy@corp.example" }) },
          { author: account("dee", { emailAddress: "dee@corp.example" }) },
        ]),
    });
    const found = await collector.list("PROF01/api");
    expect(found.users.map(({ login, email }) => [login, email])).toEqual([
      ["amy", "amy@corp.example"],
      ["bo", null],
      ["cy", null],
      ["dee", "dee@corp.example"],
      ["eli", null],
    ]);
  });

  test("reads a project's grants once for all of its repositories", async () => {
    const { collector, calls } = fixture({});
    await collector.list("PROF01/api");
    await collector.list("PROF01/web");
    expect(calls.filter((path) => path === "/permissions/users")).toHaveLength(1);
    expect(calls.filter((path) => path === "/permissions/groups")).toHaveLength(1);
  });

  test.each([401, 403])(
    "a permission list refused with HTTP %s leaves the result incomplete, not empty",
    async (status) => {
      const { collector } = fixture({
        "/repos/api/permissions/users": () => new Response("{}", { status }),
        "/repos/api/pull-requests": () => page([{ author: account("amy") }]),
      });
      const found = await collector.list("PROF01/api");
      expect(found.complete).toBe(false);
      expect(found.users.map((user) => user.login)).toEqual(["amy"]);
    },
  );

  test("stops reading pull requests at the history limit and says so", async () => {
    let start = 0;
    const { collector } = fixture({
      "/repos/api/pull-requests": () => {
        const values = Array.from({ length: 100 }, (_, index) => ({
          author: account(`user${start + index}`),
        }));
        start += 100;
        return page(values, false, start);
      },
    });
    const found = await collector.list("PROF01/api");
    expect(found.complete).toBe(false);
    expect(found.users).toHaveLength(BITBUCKET_IDENTITY_PULL_REQUEST_LIMIT);
  });

  test("refuses a malformed record, another failure and a path that is not project/repository", async () => {
    const malformed = fixture({ "/repos/api/permissions/users": () => page([{ user: {} }]) });
    await expect(malformed.collector.list("PROF01/api")).rejects.toThrow(
      "Bitbucket identity evidence is malformed",
    );
    const failing = fixture({
      "/repos/api/permissions/users": () => new Response("{}", { status: 500 }),
    });
    await expect(failing.collector.list("PROF01/api")).rejects.toThrow();
    await expect(failing.collector.list("PROF01")).rejects.toThrow("Bitbucket repository path");
  });
});
