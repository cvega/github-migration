import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  bitbucketCloudIdentityCollector,
  CLOUD_IDENTITY_PAGE_LIMIT,
} from "./cloud-identity-evidence";

const KEYS = [
  "BITBUCKET_SOURCE_EDITION",
  "BITBUCKET_CLOUD_WORKSPACE",
  "BITBUCKET_CLOUD_EMAIL",
  "BITBUCKET_CLOUD_API_TOKEN",
  "BITBUCKET_CLOUD_TOKEN_EXPIRES_AT",
] as const;
const saved = new Map(KEYS.map((key) => [key, process.env[key]]));

beforeEach(() => {
  Object.assign(process.env, {
    BITBUCKET_SOURCE_EDITION: "cloud",
    BITBUCKET_CLOUD_WORKSPACE: "workspace",
    BITBUCKET_CLOUD_EMAIL: "fixture@example.invalid",
    BITBUCKET_CLOUD_API_TOKEN: "inert-cloud",
    BITBUCKET_CLOUD_TOKEN_EXPIRES_AT: "2099-01-01",
  });
});
afterEach(() => {
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const PULLS = "https://api.bitbucket.org/2.0/repositories/workspace/repo/pullrequests";
const uuid = (digit: number) => `{00000000-0000-4000-8000-00000000000${digit}}`;
const author = (digit: number, type?: string) => ({ author: { uuid: uuid(digit), type } });

function fixture(responses: (Response | (() => Response))[]) {
  const calls: { url: string; authorization: string | null; redirect?: string }[] = [];
  const collector = bitbucketCloudIdentityCollector(async (input, init) => {
    calls.push({
      url: input.toString(),
      authorization: new Headers(init.headers).get("Authorization"),
      redirect: init.redirect,
    });
    const response = responses.shift();
    if (!response) throw new Error("unexpected fixture request");
    return typeof response === "function" ? response() : response;
  });
  return { collector, calls };
}

describe("Bitbucket Cloud identity evidence", () => {
  test("lists pull-request authors once each, keyed by the account URL the archive writes", async () => {
    const { collector, calls } = fixture([
      Response.json({
        values: [author(1, "user"), author(2, "app_user")],
        next: `${PULLS}?page=2`,
      }),
      Response.json({ values: [author(1, "user"), author(3, "team"), author(4)] }),
    ]);
    const found = await collector.list("workspace/repo");
    expect(found).toMatchObject({ groups: [], complete: true });
    expect(
      found.users.map(({ key, login, bot, email, state }) => ({ key, login, bot, email, state })),
    ).toEqual(
      [1, 2, 3, 4].map((digit) => ({
        key: `https://bitbucket.org/00000000-0000-4000-8000-00000000000${digit}`,
        login: `00000000-0000-4000-8000-00000000000${digit}`,
        // A person is a `user`, an app an `app_user`; any other type, or none, is not reported.
        bot: digit === 1 ? false : digit === 2 ? true : null,
        email: null,
        state: null,
      })),
    );
    expect(calls.map((call) => call.url)).toEqual([
      `${PULLS}?state=OPEN&state=MERGED&state=DECLINED&state=SUPERSEDED`,
      `${PULLS}?page=2`,
    ]);
    expect(
      calls.every((call) => call.authorization?.startsWith("Basic ") && call.redirect === "error"),
    ).toBe(true);
  });

  test.each([
    ["active", { active: true }],
    ["inactive", { active: false, word: "deactivated" }],
    ["closed", { active: false, word: "deactivated" }],
    [undefined, null],
    ["suspended_by_admin", null],
  ] as const)("reads account status %s from the account record", async (status, state) => {
    const { collector, calls } = fixture([Response.json({ account_status: status })]);
    const user = {
      key: "https://bitbucket.org/00000000-0000-4000-8000-000000000001",
      login: "00000000-0000-4000-8000-000000000001",
      sourceId: uuid(1),
      email: null,
      state: null,
      bot: false,
    };
    expect(await collector.complete(user)).toEqual({ ...user, state });
    expect(calls[0]?.url).toBe(
      `https://api.bitbucket.org/2.0/users/${encodeURIComponent(uuid(1))}`,
    );
  });

  test("stops at the page limit and says the listing is incomplete", async () => {
    let pageNumber = 1;
    const next = () => {
      pageNumber += 1;
      return Response.json({
        values: [author(pageNumber % 9)],
        next: `${PULLS}?page=${pageNumber}`,
      });
    };
    const { collector, calls } = fixture(Array(CLOUD_IDENTITY_PAGE_LIMIT + 5).fill(next));
    const found = await collector.list("workspace/repo");
    expect(found.complete).toBe(false);
    expect(calls).toHaveLength(CLOUD_IDENTITY_PAGE_LIMIT);
  });

  test.each([
    [
      "a link to another host",
      `https://api.bitbucket.org.example/2.0/repositories/workspace/repo/pullrequests`,
      "Invalid Bitbucket Cloud identity link",
    ],
    [
      "a link to another repository",
      "https://api.bitbucket.org/2.0/repositories/workspace/other/pullrequests",
      "Invalid Bitbucket Cloud identity link",
    ],
    [
      "a link that repeats",
      `${PULLS}?state=OPEN&state=MERGED&state=DECLINED&state=SUPERSEDED`,
      "Invalid Bitbucket Cloud pagination",
    ],
  ])("refuses %s before sending the credential", async (_name, link, message) => {
    const { collector, calls } = fixture([Response.json({ values: [], next: link })]);
    await expect(collector.list("workspace/repo")).rejects.toThrow(message);
    expect(calls).toHaveLength(1);
  });

  test("refuses another workspace, an invalid repository, a failed response and a changed edition", async () => {
    const outside = fixture([]);
    await expect(outside.collector.list("other/repo")).rejects.toThrow("out of scope");
    await expect(outside.collector.list("workspace/Bad Repo")).rejects.toThrow(
      "Invalid Bitbucket Cloud repository",
    );
    expect(outside.calls).toEqual([]);
    const failed = fixture([new Response("provider detail", { status: 500 })]);
    await expect(failed.collector.list("workspace/repo")).rejects.toThrow(
      "Bitbucket Cloud identity request failed",
    );
    process.env.BITBUCKET_SOURCE_EDITION = "data-center";
    await expect(fixture([]).collector.list("workspace/repo")).rejects.toThrow("not active");
  });
});
