import { expect, test } from "bun:test";
import type { GhesTargetConnectionConfig } from "$lib/server/core/ghes-target";
import { isActiveOrganizationOwner, matchesExportedTeam, readCreatedTeam } from "./created-team";

test.each(["complete", "conflict", "missing permission"])(
  "created team REST evidence: %s",
  async (scenario) => {
    const config = {
      siteAdminToken: "fixture",
      profile: { apiUrl: "https://ghes.example/api/v3" },
    } as GhesTargetConnectionConfig;
    const read = readCreatedTeam(config, "target", "dev", undefined, {
      async fetch(request) {
        const url = new URL(request instanceof Request ? request.url : request.toString());
        const root = "/api/v3/orgs/target/teams/dev";
        if (url.pathname === root)
          return Response.json({
            name: "Developers",
            slug: "dev",
            organization: { login: "target" },
          });
        if (url.pathname === root + "/members") {
          if (scenario === "conflict") return Response.json({}, { status: 409 });
          if (url.searchParams.get("role") === "maintainer") return Response.json([]);
          if (url.searchParams.get("page") === "2") return Response.json([{ login: "second" }]);
          url.searchParams.set("page", "2");
          return Response.json([{ login: "first" }], {
            headers: { link: `<${url.href}>; rel="next"` },
          });
        }
        if (url.pathname === root + "/repos")
          return Response.json([
            {
              full_name: "target/project",
              permissions:
                scenario === "missing permission"
                  ? {}
                  : { pull: true, triage: true, push: true, maintain: false, admin: false },
            },
          ]);
        return Response.json({}, { status: 404 });
      },
    });

    if (scenario === "complete")
      expect(await read).toEqual({
        name: "Developers",
        org: "target",
        slug: "dev",
        members: ["member/first", "member/second"],
        repositories: ["target/project/push"],
      });
    else await expect(read).rejects.toThrow();
  },
);

test.each([
  { target: "Former-User", members: ["member/active"], matches: true },
  { target: "Former-User", members: ["member/active", "member/extra"], matches: false },
  { target: "Former-User", members: ["member/active", "maintainer/former-user"], matches: false },
  { target: "ghost", members: ["member/active"], matches: true },
])(
  "checks absent or mismatched mapped $target against $members",
  async ({ target, members, matches }) => {
    const exported = {
      name: "Developers",
      members: ["active", "departed"].map((user) => ({ user, role: "member" })),
      permissions: [],
    };
    const skipped: string[] = [];
    const result = await matchesExportedTeam(
      exported,
      "target",
      "dev",
      {
        get: (user) => ({ target: user === "departed" ? target : "active", decision: "map" }),
      },
      [],
      {
        org: "target",
        slug: "dev",
        name: "Developers",
        members: [...members],
        repositories: [],
      },
      async (login) => {
        expect(login).toBe("Former-User");
        return true;
      },
      (login) => skipped.push(login),
    );
    expect(result).toBe(matches);
    if (matches) expect(skipped).toEqual([target]);
  },
);

test.each([
  ["read", "pull", "member", true],
  ["read", "push", "member", false],
  ["read", "pull", "maintainer", false],
  ["write", "push", "member", true],
  ["write", "pull", "member", false],
  ["write", "maintain", "member", false],
] as const)(
  "compares exported %s with GHES %s and %s",
  async (exportedAccess, access, role, matches) => {
    const repository = "https://gitlab.example/group/repo";
    const result = await matchesExportedTeam(
      {
        name: "Readers",
        members: [{ user: "root", role: "member" }],
        permissions: [{ repository, access: exportedAccess }],
      },
      "target",
      "readers",
      { get: () => ({ target: "ghe-admin", decision: "map" }) },
      [
        {
          model_name: "repository",
          source_url: repository,
          target_url: "https://ghes.example/target/repo",
        },
      ],
      {
        org: "target",
        slug: "readers",
        name: "Readers",
        members: [`${role}/ghe-admin`],
        repositories: [`target/repo/${access}`],
      },
      async () => false,
      () => {},
    );
    expect(result).toBe(matches);
  },
);

test.each([
  { owner: true, matches: true },
  { owner: false, matches: false },
])(
  "requires organization ownership to accept GHES maintainer readback ($owner)",
  async ({ owner, matches }) => {
    const result = await matchesExportedTeam(
      { name: "Developers", members: [{ user: "source", role: "member" }], permissions: [] },
      "target",
      "dev",
      { get: () => ({ target: "mapped-user", decision: "map" }) },
      [],
      {
        org: "target",
        slug: "dev",
        name: "Developers",
        members: ["maintainer/mapped-user"],
        repositories: [],
      },
      async () => false,
      () => {},
      async (login) => {
        expect(login).toBe("mapped-user");
        return owner;
      },
    );
    expect(result).toBe(matches);
  },
);

test.each([
  { role: "admin", state: "active", username: "mapped-user", expected: true },
  { role: "admin", state: "pending", username: "mapped-user", expected: false },
  { role: "member", state: "active", username: "mapped-user", expected: false },
  { role: "admin", state: "active", username: "other-user", expected: false },
])(
  "checks exact active ownership: $role $state $username",
  async ({ role, state, username, expected }) => {
    const config = {
      siteAdminToken: "fixture",
      profile: { apiUrl: "https://ghes.example/api/v3" },
    } as GhesTargetConnectionConfig;
    expect(
      await isActiveOrganizationOwner(config, "target", "mapped-user", undefined, {
        async fetch(request) {
          const url = new URL(request instanceof Request ? request.url : request.toString());
          expect(url.pathname).toBe("/api/v3/orgs/target/memberships/mapped-user");
          return Response.json({
            role,
            state,
            user: { login: username },
            organization: { login: "target" },
          });
        },
      }),
    ).toBe(expected);
  },
);
