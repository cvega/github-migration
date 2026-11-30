import { describe, expect, test } from "bun:test";
import { GitLabClient } from "./client";
import { GITLAB_IDENTITY_PAGE_LIMIT, gitLabIdentityCollector } from "./identity-evidence";

const json = (data: unknown, headers: Record<string, string> = {}) =>
  Response.json(data, { headers });

function fixture(responses: Response[]) {
  const calls: URL[] = [];
  const client = new GitLabClient({
    baseUrl: "https://gitlab.invalid",
    token: "offline-fixture",
    maxRetries: 0,
    fetch: async (input) => {
      calls.push(new URL(input.toString()));
      const response = responses.shift();
      if (!response) throw new Error("unexpected fixture request");
      return response;
    },
  });
  return { collector: gitLabIdentityCollector(client), calls };
}

const member = (id: number, username: string, extra: Record<string, unknown> = {}) => ({
  id,
  username,
  web_url: `https://gitlab.invalid/${username}`,
  ...extra,
});
const project = (namespace: Record<string, string>, shared: string[] = []) => ({
  namespace,
  shared_with_groups: shared.map((path) => ({ group_full_path: path })),
});
const userNamespace = { kind: "user", full_path: "owner", web_url: "https://gitlab.invalid/owner" };

describe("GitLab identity evidence", () => {
  test("lists effective members with GitLab's own word for an account that cannot sign in", async () => {
    const { collector, calls } = fixture([
      json(
        [
          member(1, "amy", { state: "active", email: "amy@corp.example" }),
          member(2, "bo", { state: "blocked" }),
        ],
        { "X-Next-Page": "2" },
      ),
      json([
        member(3, "cy", { state: "ldap_blocked" }),
        member(4, "di", { state: "banned" }),
        member(5, "ed", { state: "deactivated" }),
        member(6, "fay", { state: "something_new" }),
        member(7, "gus"),
      ]),
      json(project(userNamespace)),
    ]);
    const found = await collector.list("group/project");
    expect(found.complete).toBe(true);
    expect(
      found.users.map(({ login, state, email, bot, key, sourceId }) => ({
        login,
        state,
        email,
        bot,
        key,
        sourceId,
      })),
    ).toEqual([
      {
        login: "amy",
        state: { active: true },
        email: "amy@corp.example",
        bot: null,
        key: "https://gitlab.invalid/amy",
        sourceId: "1",
      },
      {
        login: "bo",
        state: { active: false, word: "blocked" },
        email: null,
        bot: null,
        key: "https://gitlab.invalid/bo",
        sourceId: "2",
      },
      {
        login: "cy",
        state: { active: false, word: "blocked" },
        email: null,
        bot: null,
        key: "https://gitlab.invalid/cy",
        sourceId: "3",
      },
      {
        login: "di",
        state: { active: false, word: "banned" },
        email: null,
        bot: null,
        key: "https://gitlab.invalid/di",
        sourceId: "4",
      },
      {
        login: "ed",
        state: { active: false, word: "deactivated" },
        email: null,
        bot: null,
        key: "https://gitlab.invalid/ed",
        sourceId: "5",
      },
      // A state GitLab adds later, or none, is not reported rather than assumed active.
      {
        login: "fay",
        state: null,
        email: null,
        bot: null,
        key: "https://gitlab.invalid/fay",
        sourceId: "6",
      },
      {
        login: "gus",
        state: null,
        email: null,
        bot: null,
        key: "https://gitlab.invalid/gus",
        sourceId: "7",
      },
    ]);
    expect(calls.map((url) => url.pathname)).toEqual([
      "/api/v4/projects/group%2Fproject/members/all",
      "/api/v4/projects/group%2Fproject/members/all",
      "/api/v4/projects/group%2Fproject",
    ]);
  });

  test("lists the project's own group and the groups it is shared with, each once", async () => {
    const group = {
      kind: "group",
      full_path: "platform/services",
      web_url: "https://gitlab.invalid/groups/platform/services",
    };
    const { collector } = fixture([
      json([]),
      json(project(group, ["security", "platform/services"])),
    ]);
    expect((await collector.list("platform/services/api")).groups).toEqual([
      { key: "https://gitlab.invalid/groups/platform/services", name: "services" },
      { key: "https://gitlab.invalid/groups/security", name: "security" },
    ]);
  });

  test("reads the bot flag and an email from the user record, keeping a listed email", async () => {
    const { collector, calls } = fixture([
      json({ bot: true, public_email: "" }),
      json({ bot: false, email: "private@corp.example", public_email: "public@corp.example" }),
      json({ public_email: "public@corp.example" }),
    ]);
    const base = {
      key: "https://gitlab.invalid/amy",
      login: "amy",
      sourceId: "7",
      state: null,
      bot: null,
    };
    expect(await collector.complete({ ...base, email: null })).toMatchObject({
      bot: true,
      email: null,
    });
    expect(await collector.complete({ ...base, email: null })).toMatchObject({
      bot: false,
      email: "private@corp.example",
    });
    // No bot field is missing evidence, and an email the listing gave is kept.
    expect(await collector.complete({ ...base, email: "listed@corp.example" })).toMatchObject({
      bot: null,
      email: "listed@corp.example",
    });
    expect(calls.map((url) => url.pathname)).toEqual(Array(3).fill("/api/v4/users/7"));
  });

  test("a blank email is not reported, and never hides one another field gives", async () => {
    const listing = fixture([
      json([
        member(1, "amy", { state: "active", email: " " }),
        member(2, "bo", { state: "active", email: "\u200b" }),
        member(3, "cy", { state: "active", email: "\t\n" }),
        // Invisible without being whitespace or a format character: a filler and a selector.
        member(4, "dee", { state: "active", email: "\u3164" }),
        member(5, "eli", { state: "active", email: "\u034f\ufe0f" }),
      ]),
      json(project(userNamespace)),
    ]);
    const found = await listing.collector.list("group/project");
    expect(found.users.map(({ login, email }) => [login, email])).toEqual([
      ["amy", null],
      ["bo", null],
      ["cy", null],
      ["dee", null],
      ["eli", null],
    ]);

    const { collector } = fixture([
      json({ bot: false, email: " ", public_email: "public@corp.example" }),
      json({ bot: false, email: "\u00a0", public_email: "   " }),
      json({ bot: false, email: "private@corp.example" }),
      json({ bot: false, email: "\u3164", public_email: "public@corp.example" }),
      json({ bot: false, email: "\ufe0f", public_email: "\u{e0100}" }),
      json({ bot: false, email: "private@corp.example" }),
    ]);
    const base = {
      key: "https://gitlab.invalid/amy",
      login: "amy",
      sourceId: "7",
      state: null,
      bot: null,
    };
    expect(await collector.complete({ ...base, email: null })).toMatchObject({
      key: base.key,
      email: "public@corp.example",
    });
    expect(await collector.complete({ ...base, email: null })).toMatchObject({ email: null });
    // A blank from an earlier read is no email to keep.
    expect(await collector.complete({ ...base, email: " " })).toMatchObject({
      email: "private@corp.example",
    });
    // The same three reads with invisible characters that are not whitespace.
    expect(await collector.complete({ ...base, email: null })).toMatchObject({
      key: base.key,
      email: "public@corp.example",
    });
    expect(await collector.complete({ ...base, email: null })).toMatchObject({ email: null });
    expect(await collector.complete({ ...base, email: "\u115f" })).toMatchObject({
      email: "private@corp.example",
    });
  });

  test("stops at the page limit and says the listing is incomplete", async () => {
    const pages = Array.from({ length: GITLAB_IDENTITY_PAGE_LIMIT + 1 }, (_, page) =>
      json([member(page + 1, `user${page + 1}`)], { "X-Next-Page": String(page + 2) }),
    );
    const { collector } = fixture([...pages, json(project(userNamespace))]);
    const found = await collector.list("group/project");
    expect(found.complete).toBe(false);
    expect(found.users).toHaveLength(GITLAB_IDENTITY_PAGE_LIMIT);
  });

  test.each([
    [
      "a member without a username",
      [json([{ id: 1, web_url: "https://gitlab.invalid/x" }])],
      "list",
    ],
    ["a project without a namespace", [json([]), json({})], "list"],
    ["a user record that is not an object", [json("nope")], "complete"],
  ] as const)("refuses %s", async (_name, responses, call) => {
    const { collector } = fixture([...responses]);
    const user = {
      key: "https://gitlab.invalid/amy",
      login: "amy",
      sourceId: "7",
      email: null,
      state: null,
      bot: null,
    };
    const run = call === "list" ? collector.list("group/project") : collector.complete(user);
    await expect(run).rejects.toThrow(/evidence is malformed/);
  });
});
