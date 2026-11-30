import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { closeStore, getDb, initStore } from "$lib/server/core/db";
import {
  applyGroupProposals,
  approveEvidenceGroup,
  recordPreflightIdentity,
} from "$lib/server/migrate/database/identity-groups";
import {
  discoverIdentityMapping,
  listIdentityMappings,
  saveIdentityMappings,
} from "$lib/server/migrate/database/identity-mappings";
import { sourceIdentityRef } from "$lib/server/migrate/source-identity";
import { DOMAIN_STORES } from "$lib/server/schemas";
import { actions, load } from "./+page.server";

type Action = NonNullable<(typeof actions)[keyof typeof actions]>;

async function post(action: Action | undefined, name: string, fields: Record<string, string>) {
  if (!action) throw new Error(`Missing ${name} action`);
  const body = new FormData();
  for (const [key, value] of Object.entries(fields)) body.set(key, value);
  return action({
    request: new Request(`http://localhost/mannequins?/${name}`, { method: "POST", body }),
    locals: { authEnabled: false },
  } as never);
}

const keys = [
  "GH_TARGET_PAT",
  "GH_TARGET_ORG",
  "GH_TARGET_APP_ID",
  "GH_TARGET_APP_PRIVATE_KEY",
  "GH_TARGET_APP_INSTALLATION_ID",
  "GHES_TARGET_ID",
  "GHES_TARGET_API_URL",
  "GHES_TARGET_ORG",
  "GHES_TARGET_ADMIN_PAT",
] as const;
const original = new Map(keys.map((key) => [key, process.env[key]]));

beforeEach(() => {
  initStore(":memory:", [...DOMAIN_STORES]);
  for (const key of keys) delete process.env[key];
  process.env.GH_TARGET_ORG = "cloud-org";
  process.env.GH_TARGET_PAT = "cloud-token";
  process.env.GHES_TARGET_API_URL = "https://ghes.example.com";
  process.env.GHES_TARGET_ORG = "server-org";
  process.env.GHES_TARGET_ADMIN_PAT = "server-token";
});

afterEach(() => {
  closeStore();
  for (const key of keys) {
    const value = original.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("mannequin target selection", () => {
  test("loads each target using only its own host and credential", async () => {
    saveIdentityMappings("https://ghes.example.com/api/v3", "server-org", "mannequin-login", [
      { sourceIdentity: "alice", targetLogin: "octocat" },
    ]);
    saveIdentityMappings("https://api.github.com", "cloud-org", "mannequin-login", [
      { sourceIdentity: "alice", targetLogin: "octocat" },
    ]);
    const calls: Array<{ url: string; authorization: string | null }> = [];
    const fakeFetch: typeof fetch = Object.assign(
      async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const request = new Request(input, init);
        calls.push({ url: request.url, authorization: request.headers.get("authorization") });
        const body = request.url.endsWith("/graphql")
          ? {
              data: {
                organization: {
                  id: "ORG",
                  login: request.url.startsWith("https://api.github.com")
                    ? "cloud-org"
                    : "server-org",
                  mannequins: {
                    totalCount: 0,
                    pageInfo: { endCursor: null, hasNextPage: false },
                    nodes: [],
                  },
                },
              },
            }
          : request.url.includes("/memberships/")
            ? { state: "active" }
            : { login: "octocat" };
        return Response.json(body);
      },
      { preconnect: fetch.preconnect },
    );
    const fetchMock = spyOn(globalThis, "fetch").mockImplementation(fakeFetch);

    try {
      const ghes = await load({ url: new URL("http://localhost/mannequins?target=ghes") } as never);
      expect(ghes).toMatchObject({
        target: { id: "ghes", platform: "ghes" },
        organization: "server-org",
        error: null,
      });
      const check = actions.checkMappings;
      if (!check) throw new Error("Missing check action");
      const form = (target: string, organization: string) => {
        const data = new FormData();
        data.set("target", target);
        data.set("organization", organization);
        return new Request("http://localhost/mannequins?/checkMappings", {
          method: "POST",
          body: data,
        });
      };
      expect(await check({ request: form("ghes", "server-org") } as never)).toMatchObject({
        checked: [{ user: "ready", match: "missing" }],
      });
      expect(calls).toHaveLength(3);
      expect(calls.every((call) => call.url.startsWith("https://ghes.example.com/api/"))).toBe(
        true,
      );
      expect(calls.every((call) => call.authorization === "token server-token")).toBe(true);

      calls.length = 0;
      const ghec = await load({ url: new URL("http://localhost/mannequins?target=ghec") } as never);
      expect(ghec).toMatchObject({
        target: { id: "ghec", platform: "ghec" },
        organization: "cloud-org",
        error: null,
      });
      expect(await check({ request: form("ghec", "cloud-org") } as never)).toMatchObject({
        checked: [{ user: "ready", match: "missing" }],
      });
      expect(calls).toHaveLength(3);
      expect(calls.every((call) => call.url.startsWith("https://api.github.com/"))).toBe(true);
      expect(calls.every((call) => call.authorization === "token cloud-token")).toBe(true);
    } finally {
      fetchMock.mockRestore();
    }
  });

  test("saves a discovered GHES identity mapping after verifying the target user", async () => {
    discoverIdentityMapping(
      "https://ghes.example.com/api/v3",
      "server-org",
      "ghe-migrator:bitbucket-server",
      "http://bitbucket:7990/users/admin",
    );
    const fakeFetch: typeof fetch = Object.assign(async () => Response.json({ login: "octocat" }), {
      preconnect: fetch.preconnect,
    });
    const fetchMock = spyOn(globalThis, "fetch").mockImplementation(fakeFetch);
    try {
      const data = new FormData();
      data.set("target", "ghes");
      data.set("organization", "server-org");
      data.set("sourceKind", "ghe-migrator:bitbucket-server");
      data.set(
        "sourceRef",
        sourceIdentityRef("ghe-migrator:bitbucket-server", "http://bitbucket:7990/users/admin"),
      );
      data.set("targetLogin", "octocat");
      const approve = actions.approve;
      if (!approve) throw new Error("Missing GHES mapping action");
      const result = await approve({
        request: new Request("http://localhost/mannequins?/approve", {
          method: "POST",
          body: data,
        }),
      } as never);
      expect(result).toMatchObject({ success: expect.stringContaining("Mapped to @octocat") });
      expect(listIdentityMappings("https://ghes.example.com/api/v3", "server-org")).toMatchObject([
        { targetLogin: "octocat", status: "approved" },
      ]);
    } finally {
      fetchMock.mockRestore();
    }
  });

  test("a stale approval never replaces a decision recorded while it verified the user", async () => {
    const api = "https://ghes.example.com/api/v3";
    const kind = "ghe-migrator:gitlab";
    const jsmith = "https://gitlab.example/users/jsmith";
    const ref = sourceIdentityRef(kind, jsmith);
    discoverIdentityMapping(api, "server-org", kind, jsmith);
    let lookups = 0;
    // Another administrator keeps jsmith separate while this approval waits on GHES.
    const fakeFetch: typeof fetch = Object.assign(
      async () => {
        lookups += 1;
        saveIdentityMappings(api, "server-org", kind, [
          { sourceIdentity: jsmith, targetLogin: "jsmith-gitlab", decision: "separate" },
        ]);
        return Response.json({ login: "jsmith" });
      },
      { preconnect: fetch.preconnect },
    );
    const fetchMock = spyOn(globalThis, "fetch").mockImplementation(fakeFetch);
    const fields = {
      target: "ghes",
      organization: "server-org",
      sourceKind: kind,
      sourceRef: ref,
      targetLogin: "jsmith",
    };
    const approvals = getDb().query(
      "SELECT COUNT(*) AS n FROM audit_events WHERE action = 'migration.identity_mapping_approved'",
    );
    try {
      expect(await post(actions.approve, "approve", fields)).toMatchObject({
        status: 409,
        data: {
          sourceRef: ref,
          error: "The mapping changed or was removed. Reload before approving.",
        },
      });
      const saved = [{ targetLogin: "jsmith-gitlab", decision: "separate", status: "approved" }];
      expect(listIdentityMappings(api, "server-org")).toMatchObject(saved);
      expect(approvals.get()).toEqual({ n: 0 });

      // Approving a row that already holds a decision is refused before any GHES lookup.
      expect(await post(actions.approve, "approve", fields)).toMatchObject({ status: 409 });
      expect(lookups).toBe(1);
      expect(listIdentityMappings(api, "server-org")).toMatchObject(saved);
    } finally {
      fetchMock.mockRestore();
    }
  });

  test("an approval of a pending identity is saved and audited once", async () => {
    const api = "https://ghes.example.com/api/v3";
    const kind = "ghe-migrator:gitlab";
    const alee = "https://gitlab.example/users/alee";
    discoverIdentityMapping(api, "server-org", kind, alee);
    const fakeFetch: typeof fetch = Object.assign(async () => Response.json({ login: "alee" }), {
      preconnect: fetch.preconnect,
    });
    const fetchMock = spyOn(globalThis, "fetch").mockImplementation(fakeFetch);
    try {
      const result = await post(actions.approve, "approve", {
        target: "ghes",
        organization: "server-org",
        sourceKind: kind,
        sourceRef: sourceIdentityRef(kind, alee),
        targetLogin: "alee",
      });
      expect(result).toMatchObject({
        success: "Mapped to @alee. Restart the migration to apply it.",
      });
      expect(listIdentityMappings(api, "server-org")).toMatchObject([
        { targetLogin: "alee", decision: "map", status: "approved" },
      ]);
      const audit = getDb()
        .query(
          "SELECT COUNT(*) AS n FROM audit_events WHERE action = 'migration.identity_mapping_approved'",
        )
        .get();
      expect(audit).toEqual({ n: 1 });
    } finally {
      fetchMock.mockRestore();
    }
  });

  test("lists GHES users and teams found without a decision and maps them", async () => {
    const api = "https://ghes.example.com/api/v3";
    const team = "https://bitbucket.example/admin/groups/view?name=project_admin_access#PROF01";
    discoverIdentityMapping(
      api,
      "server-org",
      "ghe-migrator:bitbucket-server",
      "https://bitbucket.example/users/jsmith",
    );
    discoverIdentityMapping(api, "server-org", "ghe-migrator:bitbucket-server:team", team);
    // Unmapped mannequins stay on the attribution flow; they are not pending GHES decisions.
    discoverIdentityMapping(api, "server-org", "mannequin-login", "ghost");

    const page = await load({
      url: new URL("http://localhost/mannequins?target=ghes&org=server-org"),
    } as never);
    expect(page?.identityMappings).toMatchObject([
      {
        sourceKind: "ghe-migrator:bitbucket-server",
        sourceLabel: "jsmith",
        targetLogin: null,
        status: "unmapped",
      },
      {
        sourceKind: "ghe-migrator:bitbucket-server:team",
        sourceRef: sourceIdentityRef("ghe-migrator:bitbucket-server:team", team),
        sourceLabel: "PROF01 / project_admin_access",
        sourceRecognized: true,
        targetLogin: null,
        status: "unmapped",
      },
    ]);
    // Page data carries only the safe display and the opaque ref, never the source key.
    expect(JSON.stringify(page)).not.toContain("bitbucket.example");

    const save = actions.saveMappings;
    if (!save) throw new Error("Missing save action");
    const data = new FormData();
    data.set("target", "ghes");
    data.set("organization", "server-org");
    data.set("sourceKind", "ghe-migrator:bitbucket-server:team");
    data.set("sourceRef", sourceIdentityRef("ghe-migrator:bitbucket-server:team", team));
    data.set("targetLogin", "project_admin_access");
    const result = await save({
      request: new Request("http://localhost/mannequins?/saveMappings", {
        method: "POST",
        body: data,
      }),
    } as never);
    expect(result).toMatchObject({ success: "Saved 1 mapping(s)." });
    expect(listIdentityMappings(api, "server-org")).toContainEqual(
      expect.objectContaining({
        sourceIdentity: team,
        targetLogin: "project_admin_access",
        status: "approved",
      }),
    );
  });

  test("scopes pending team decisions to the selected organization and users to the instance", async () => {
    process.env.GHES_TARGET_ORG = "server-org,other-org";
    const api = "https://ghes.example.com/api/v3";
    const team = "https://bitbucket.example/admin/groups/view?name=project_admin_access#PROF01";
    for (const org of ["server-org", "other-org"])
      discoverIdentityMapping(api, org, "ghe-migrator:bitbucket-server:team", team);
    saveIdentityMappings(api, "other-org", "ghe-migrator:bitbucket-server", [
      { sourceIdentity: "https://bitbucket.example/users/alice", targetLogin: "alice" },
    ]);
    // Found while importing into the other organization; a user decision covers the instance.
    discoverIdentityMapping(
      api,
      "other-org",
      "ghe-migrator:bitbucket-server",
      "https://bitbucket.example/users/bob",
    );

    const page = await load({
      url: new URL("http://localhost/mannequins?target=ghes&org=server-org"),
    } as never);
    // The instance's users once, then only the selected organization's pending teams.
    expect(page?.identityMappings).toMatchObject([
      { targetOrg: null, organization: "server-org", sourceLabel: "alice", status: "approved" },
      { targetOrg: null, organization: "server-org", sourceLabel: "bob", status: "unmapped" },
      {
        targetOrg: "server-org",
        organization: "server-org",
        sourceLabel: "PROF01 / project_admin_access",
        status: "unmapped",
      },
    ]);
    expect(page?.identityMappings).toHaveLength(3);
    expect(page?.pendingElsewhere).toEqual([
      { target: "ghes", organization: "other-org", host: "ghes.example.com", count: 1 },
    ]);

    const save = actions.saveMappings;
    if (!save) throw new Error("Missing save action");
    const data = new FormData();
    data.set("target", "ghes");
    data.set("organization", "server-org");
    data.set("sourceKind", "ghe-migrator:bitbucket-server:team");
    data.set("sourceRef", sourceIdentityRef("ghe-migrator:bitbucket-server:team", team));
    data.set("targetLogin", "server-admins");
    await save({
      request: new Request("http://localhost/mannequins?/saveMappings", {
        method: "POST",
        body: data,
      }),
    } as never);
    const teams = (org: string) =>
      listIdentityMappings(api, org).filter((row) => row.sourceKind.endsWith(":team"));
    expect(teams("server-org")).toMatchObject([
      { sourceIdentity: team, targetLogin: "server-admins", status: "approved" },
    ]);
    expect(teams("other-org")).toMatchObject([
      { sourceIdentity: team, targetLogin: null, status: "unmapped" },
    ]);

    // The other organization lists the same pending user and its own pending team.
    const other = await load({
      url: new URL("http://localhost/mannequins?target=ghes&org=other-org"),
    } as never);
    expect(
      other?.identityMappings.map(
        (row: { sourceLabel: string; targetOrg: string | null; status: string }) => [
          row.sourceLabel,
          row.targetOrg,
          row.status,
        ],
      ),
    ).toEqual([
      ["alice", null, "approved"],
      ["bob", null, "unmapped"],
      ["PROF01 / project_admin_access", "server-org", "approved"],
      ["PROF01 / project_admin_access", "other-org", "unmapped"],
    ]);
    expect(other?.pendingElsewhere).toEqual([]);
  });

  test("counts another GHES instance's pending users once, without an organization", async () => {
    process.env.GHES_TARGET_ID = "ghes";
    const api = "https://ghes.example.com/api/v3";
    discoverIdentityMapping(
      api,
      "server-org",
      "ghe-migrator:gitlab",
      "https://gitlab.example/users/jsmith",
    );
    const page = await load({ url: new URL("http://localhost/mannequins?target=ghec") } as never);
    expect(page?.identityMappings).toEqual([]);
    expect(page?.pendingElsewhere).toEqual([
      { target: "ghes", organization: null, host: "ghes.example.com", count: 1 },
    ]);
  });

  test("keeps exact GHES source keys out of page data, form results and audit records", async () => {
    const api = "https://ghes.example.com/api/v3";
    const kind = "ghe-migrator:gitlab";
    // Inert markers stand in for provider tokens the exact key may carry.
    const plain = "https://gitlab.example/users/alice";
    const tokened = `${plain}?private_token=inert-token-1`;
    const variant = `${plain}?private_token=inert-token-2`;
    for (const key of [plain, tokened, variant])
      discoverIdentityMapping(api, "server-org", kind, key);

    const page = await load({
      url: new URL("http://localhost/mannequins?target=ghes&org=server-org"),
    } as never);
    expect(page?.identityMappings).toMatchObject([
      { sourceLabel: "alice", sourceRecognized: true, sourceRef: sourceIdentityRef(kind, plain) },
      { sourceLabel: "gitlab.example", sourceRecognized: false },
      { sourceLabel: "gitlab.example", sourceRecognized: false },
    ]);
    expect(JSON.stringify(page)).not.toMatch(/inert-token|private_token/);

    const scope = { target: "ghes", organization: "server-org", sourceKind: kind };
    const saved = await post(actions.saveMappings, "saveMappings", {
      ...scope,
      sourceRef: sourceIdentityRef(kind, tokened),
      targetLogin: "alice-one",
    });
    expect(saved).toMatchObject({ success: "Saved 1 mapping(s)." });
    // Only the exact key the ref names was approved; the query variant stays pending.
    const status = () =>
      Object.fromEntries(
        listIdentityMappings(api, "server-org").map((row) => [row.sourceIdentity, row.targetLogin]),
      );
    expect(status()).toEqual({ [plain]: null, [tokened]: "alice-one", [variant]: null });

    const edited = await post(actions.editMapping, "editMapping", {
      ...scope,
      sourceRef: sourceIdentityRef(kind, tokened),
      previousLogin: "alice-one",
      targetLogin: "alice-two",
    });
    expect(edited).toMatchObject({ success: expect.stringContaining("Mapping updated") });
    const conflict = await post(actions.saveMappings, "saveMappings", {
      ...scope,
      sourceRef: sourceIdentityRef(kind, tokened),
      targetLogin: "someone-else",
    });
    expect(conflict).toMatchObject({
      status: 400,
      data: {
        error:
          "A different target is already saved for gitlab.example (unrecognized identity URL).",
      },
    });
    const removed = await post(actions.removeMapping, "removeMapping", {
      ...scope,
      sourceRef: sourceIdentityRef(kind, variant),
    });
    expect(removed).toMatchObject({ success: expect.stringContaining("Mapping removed") });
    expect(status()).toEqual({ [plain]: null, [tokened]: "alice-two" });

    // A ref from another kind, a removed row, or a raw key never resolves.
    for (const sourceRef of [
      sourceIdentityRef(`${kind}:team`, tokened),
      sourceIdentityRef(kind, variant),
      tokened,
    ]) {
      const stale = await post(actions.editMapping, "editMapping", {
        ...scope,
        sourceRef,
        previousLogin: "alice-two",
        targetLogin: "alice-three",
      });
      expect(stale).toMatchObject({ status: 409 });
    }
    const rows = getDb().query("SELECT resource_id, metadata FROM audit_events").all();
    expect(rows).toHaveLength(3);
    expect(JSON.stringify([saved, edited, conflict, removed, rows])).not.toMatch(
      /inert-token|private_token/,
    );
  });

  test("never shows an unrecognized source URL's path in page data or form results", async () => {
    const api = "https://ghes.example.com/api/v3";
    const kind = "ghe-migrator:gitlab";
    // An opaque path segment can carry a token; the inert marker stands in for it.
    const keys = [
      "https://gitlab.example/inert-path-marker/users/alice",
      "https://gitlab.example/users/inert-path-marker/x",
    ];
    for (const key of keys) discoverIdentityMapping(api, "server-org", kind, key);

    const page = await load({
      url: new URL("http://localhost/mannequins?target=ghes&org=server-org"),
    } as never);
    expect(page?.identityMappings).toMatchObject(
      keys.map(() => ({ sourceLabel: "gitlab.example", sourceRecognized: false })),
    );

    const scope = { target: "ghes", organization: "server-org", sourceKind: kind };
    const saved = await post(actions.saveMappings, "saveMappings", {
      ...scope,
      sourceRef: sourceIdentityRef(kind, keys[0]!),
      targetLogin: "alice-one",
    });
    expect(saved).toMatchObject({ success: "Saved 1 mapping(s)." });
    const conflict = await post(actions.saveMappings, "saveMappings", {
      ...scope,
      sourceRef: sourceIdentityRef(kind, keys[0]!),
      targetLogin: "someone-else",
    });
    expect(conflict).toMatchObject({
      status: 400,
      data: {
        error:
          "A different target is already saved for gitlab.example (unrecognized identity URL).",
      },
    });
    const rows = getDb().query("SELECT resource_id, metadata FROM audit_events").all();
    expect(JSON.stringify([page, saved, conflict, rows])).not.toContain("inert-path-marker");
  });

  test("rejects unknown targets and organizations from another target", async () => {
    await expect(
      load({ url: new URL("http://localhost/mannequins?target=unknown") } as never),
    ).rejects.toMatchObject({ status: 400 });
    const data = new FormData();
    data.set("target", "ghes");
    data.set("organization", "cloud-org");
    data.set("mannequinId", "M1");
    data.set("targetLogin", "octocat");
    const invite = actions.invite;
    if (!invite) throw new Error("Missing mannequin invitation action");
    const result = await invite({
      request: new Request("http://localhost/mannequins?/invite", { method: "POST", body: data }),
    } as never);
    expect(result).toMatchObject({ status: 400 });
  });

  test("does not send a GHES token to GitHub.com and defaults to GHES", async () => {
    process.env.GH_TARGET_PAT = "server-token";
    process.env.GHES_TARGET_ORG = "";
    const fetchMock = spyOn(globalThis, "fetch");
    try {
      const cloud = await load({
        url: new URL("http://localhost/mannequins?target=ghec"),
      } as never);
      expect(cloud).toMatchObject({
        target: { id: "ghec" },
        error: expect.stringContaining("matches the GHES administrator token"),
      });
      const defaultTarget = await load({ url: new URL("http://localhost/mannequins") } as never);
      expect(defaultTarget).toMatchObject({ target: { id: "ghes" } });
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      fetchMock.mockRestore();
    }
  });

  test("submits a GHES invitation only to the selected GHES host", async () => {
    const calls: Array<{ url: string; authorization: string | null }> = [];
    const fakeFetch: typeof fetch = Object.assign(
      async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const request = new Request(input, init);
        calls.push({ url: request.url, authorization: request.headers.get("authorization") });
        if (request.url.endsWith("/graphql")) {
          return Response.json({
            data: {
              createAttributionInvitation: {
                source: { id: "M1", login: "source-user" },
                target: { id: "U1", login: "octocat" },
              },
            },
          });
        }
        if (request.url.includes("/members/")) return new Response(null, { status: 204 });
        if (request.url.includes("/users/")) {
          return Response.json({ login: "octocat", node_id: "U1" });
        }
        return Response.json({ node_id: "ORG" });
      },
      { preconnect: fetch.preconnect },
    );
    const fetchMock = spyOn(globalThis, "fetch").mockImplementation(fakeFetch);
    try {
      const data = new FormData();
      data.set("target", "ghes");
      data.set("organization", "server-org");
      data.set("mannequinId", "M1");
      data.set("targetLogin", "octocat");
      const invite = actions.invite;
      if (!invite) throw new Error("Missing mannequin invitation action");
      const result = await invite({
        request: new Request("http://localhost/mannequins?/invite", { method: "POST", body: data }),
      } as never);
      expect(result).toMatchObject({ success: "Invitation sent to @octocat." });
      expect(calls).toHaveLength(4);
      expect(calls.every((call) => call.url.startsWith("https://ghes.example.com/api/"))).toBe(
        true,
      );
      expect(calls.every((call) => call.authorization === "token server-token")).toBe(true);
      expect(listIdentityMappings("https://ghes.example.com/api/v3", "server-org")).toMatchObject([
        { sourceIdentity: "M1", targetLogin: "octocat", status: "invitation_sent" },
      ]);
    } finally {
      fetchMock.mockRestore();
    }
  });

  test.each([
    [403, "approved"],
    [400, "invitation_pending"],
  ] as const)("records invitation failure %s as %s", async (status, expectedStatus) => {
    const fakeFetch: typeof fetch = Object.assign(
      async () => Response.json({ message: "Request failed" }, { status }),
      { preconnect: fetch.preconnect },
    );
    const fetchMock = spyOn(globalThis, "fetch").mockImplementation(fakeFetch);
    try {
      const data = new FormData();
      data.set("target", "ghes");
      data.set("organization", "server-org");
      data.set("mannequinId", "M1");
      data.set("targetLogin", "octocat");
      const invite = actions.invite;
      if (!invite) throw new Error("Missing mannequin invitation action");
      const result = await invite({
        request: new Request("http://localhost/mannequins?/invite", { method: "POST", body: data }),
      } as never);
      expect(result).toMatchObject({ status: 502 });
      expect(listIdentityMappings("https://ghes.example.com/api/v3", "server-org")).toMatchObject([
        { sourceIdentity: "M1", targetLogin: "octocat", status: expectedStatus },
      ]);
    } finally {
      fetchMock.mockRestore();
    }
  });

  test("imports mappings before target accounts exist and rejects conflicting CSV atomically", async () => {
    const save = actions.saveMappings;
    if (!save) throw new Error("Missing save action");
    const upload = (csv: string) => {
      const data = new FormData();
      data.set("target", "ghes");
      data.set("organization", "server-org");
      data.set("sourceKind", "ghe-migrator:bitbucket-server");
      data.set("csv", new File([csv], "users.csv", { type: "text/csv" }));
      return new Request("http://localhost/mannequins?/saveMappings", {
        method: "POST",
        body: data,
      });
    };
    const csv = "source_identity,target_username\nhttp://source/users/a,alice\n";
    expect(await save({ request: upload(csv) } as never)).toMatchObject({
      success: expect.stringContaining("Saved 1"),
    });
    const conflicting =
      "source_identity,target_username\nhttp://source/users/b,bob\nhttp://source/users/a,other\n";
    expect(await save({ request: upload(conflicting) } as never)).toMatchObject({ status: 400 });
    expect(listIdentityMappings("https://ghes.example.com/api/v3", "server-org")).toMatchObject([
      { sourceIdentity: "http://source/users/a", targetLogin: "alice" },
    ]);
  });

  test("a Mappings CSV upload keeps exact key variants apart and refuses padded rows atomically", async () => {
    const save = actions.saveMappings;
    if (!save) throw new Error("Missing save action");
    const api = "https://ghes.example.com/api/v3";
    const kind = "ghe-migrator:gitlab";
    const upload = (csv: string) => {
      const data = new FormData();
      data.set("target", "ghes");
      data.set("organization", "server-org");
      data.set("sourceKind", kind);
      data.set("csv", new File([csv], "users.csv", { type: "text/csv" }));
      return new Request("http://localhost/mannequins?/saveMappings", {
        method: "POST",
        body: data,
      });
    };
    // Equal to a URL parser, distinct as keys: each is saved, listed and resolved by its own ref.
    const variants = [
      "https://gitlab.example/users/alice",
      "https://GitLab.example/users/alice",
      "https://gitlab.example/users/Alice",
      "https://gitlab.example:443/users/alice",
      "https://gitlab.example/users/%61lice",
    ];
    const csv = `source_identity,target_username\n${variants.map((url, i) => `${url},alice${i}`).join("\n")}\n`;
    expect(await save({ request: upload(csv) } as never)).toMatchObject({
      success: "Saved 5 mapping(s).",
    });
    const saved = () =>
      Object.fromEntries(
        listIdentityMappings(api, "server-org").map((row) => [row.sourceIdentity, row.targetLogin]),
      );
    expect(saved()).toEqual(Object.fromEntries(variants.map((url, i) => [url, `alice${i}`])));

    const edited = await post(actions.editMapping, "editMapping", {
      target: "ghes",
      organization: "server-org",
      sourceKind: kind,
      sourceRef: sourceIdentityRef(kind, variants[3]!),
      previousLogin: "alice3",
      targetLogin: "alice-port",
    });
    expect(edited).toMatchObject({
      success: expect.stringContaining("Mapping updated"),
    });
    expect(saved()).toMatchObject({
      [variants[0]!]: "alice0",
      [variants[3]!]: "alice-port",
    });

    // One padded row refuses the whole upload; nothing is trimmed and saved.
    const padded = `source_identity,target_username\nhttps://gitlab.example/users/bob,bob\n"https://gitlab.example/users/alice ",alice9\n`;
    const refused = await save({ request: upload(padded) } as never);
    expect(refused).toMatchObject({
      status: 400,
      data: {
        error: expect.stringContaining("CSV row 3: The source identity has whitespace"),
      },
    });
    expect(JSON.stringify(refused)).not.toContain("gitlab.example");
    expect(Object.keys(saved())).toEqual(
      expect.not.arrayContaining(["https://gitlab.example/users/bob"]),
    );
    expect(Object.keys(saved())).toHaveLength(5);
  });

  test("sends only unique, ready mannequin matches and tracks accepted claimants", async () => {
    saveIdentityMappings("https://api.github.com", "cloud-org", "mannequin-login", [
      { sourceIdentity: "alice", targetLogin: "target-a" },
      { sourceIdentity: "bob", targetLogin: "target-b" },
      { sourceIdentity: "dupe", targetLogin: "target-c" },
      { sourceIdentity: "waiting", targetLogin: "target-d" },
    ]);
    let mutations = 0;
    const fakeFetch: typeof fetch = Object.assign(
      async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const request = new Request(input, init);
        if (request.url.endsWith("/graphql")) {
          const body = (await request.json()) as {
            query: string;
            variables?: { after?: string | null };
          };
          if (body.query.includes("CreateAttributionInvitation")) {
            mutations++;
            return Response.json({
              data: {
                createAttributionInvitation: {
                  source: { id: "M1", login: "alice" },
                  target: { id: "U1", login: "target-a" },
                },
              },
            });
          }
          const node = (id: string, login: string, claimant: object | null = null) => ({
            id,
            login,
            claimant,
            email: null,
            createdAt: "",
          });
          return Response.json({
            data: {
              organization: {
                id: "ORG",
                login: "cloud-org",
                mannequins: body.variables?.after
                  ? {
                      totalCount: 5,
                      pageInfo: { endCursor: null, hasNextPage: false },
                      nodes: [node("M4", "dupe"), node("M5", "waiting")],
                    }
                  : {
                      totalCount: 5,
                      pageInfo: { endCursor: "next", hasNextPage: true },
                      nodes: [
                        node("M1", "alice"),
                        node("M2", "bob", { id: "U2", login: "target-b", avatarUrl: "" }),
                        node("M3", "dupe"),
                      ],
                    },
              },
            },
          });
        }
        if (request.url.includes("/memberships/")) {
          return Response.json({ state: request.url.endsWith("target-d") ? "pending" : "active" });
        }
        if (request.url.includes("/members/")) return new Response(null, { status: 204 });
        if (request.url.includes("/users/"))
          return Response.json({ login: "target-a", node_id: "U1" });
        return Response.json({ node_id: "ORG" });
      },
      { preconnect: fetch.preconnect },
    );
    const fetchMock = spyOn(globalThis, "fetch").mockImplementation(fakeFetch);
    try {
      const data = new FormData();
      data.set("target", "ghec");
      data.set("organization", "cloud-org");
      const apply = actions.applyMappings;
      if (!apply) throw new Error("Missing apply action");
      const result = await apply({
        request: new Request("http://localhost/mannequins?/applyMappings", {
          method: "POST",
          body: data,
        }),
      } as never);
      expect(result).toMatchObject({
        outcomes: [
          { sourceIdentity: "alice", outcome: "invitation sent" },
          { sourceIdentity: "bob", outcome: "accepted" },
          { sourceIdentity: "dupe", outcome: "ambiguous" },
          { sourceIdentity: "waiting", outcome: "pending" },
        ],
      });
      expect(mutations).toBe(1);
      expect(listIdentityMappings("https://api.github.com", "cloud-org")).toContainEqual(
        expect.objectContaining({
          sourceKind: "mannequin",
          sourceIdentity: "M1",
          status: "invitation_sent",
        }),
      );
    } finally {
      fetchMock.mockRestore();
    }
  });
});

describe("exact Mappings form text", () => {
  const api = "https://ghes.example.com/api/v3";
  const MESSAGE = "The form has text that is not valid UTF-8. Nothing was changed.";
  const scope = "target=ghes&organization=server-org&sourceKind=ghe-migrator%3Agitlab";

  function raw(name: string, body: BodyInit, contentType: string) {
    const action = actions[name as keyof typeof actions];
    if (!action) throw new Error(`Missing ${name} action`);
    return action({
      request: new Request(`http://localhost/mannequins?/${name}`, {
        method: "POST",
        body,
        headers: { "content-type": contentType },
      }),
      locals: { authEnabled: false },
    } as never);
  }

  const urlencoded = (name: string, body: string) =>
    raw(name, body, "application/x-www-form-urlencoded");

  test.each(Object.keys(actions))(
    "%s refuses replacement-decoded form text by name only",
    async (name) => {
      const result = await urlencoded(
        name,
        `${scope}&sourceIdentity=https%3A%2F%2Fgitlab.example%2Fusers%2Finert-marker%FF&targetLogin=alice`,
      );
      expect(result).toMatchObject({ status: 400, data: { error: MESSAGE } });
      expect(JSON.stringify(result)).not.toContain("inert-marker");
      expect(listIdentityMappings(api, "server-org")).toEqual([]);
    },
  );

  test("a URL-encoded save keeps an authentic U+FFFD and refuses malformed bytes", async () => {
    for (const bytes of ["%FF", "%C3", "%ED%A0%80", "%C0%AF", "%E2%82"])
      expect(
        await urlencoded(
          "saveMappings",
          `${scope}&sourceIdentity=https%3A%2F%2Fgitlab.example%2Fusers%2Fj${bytes}rg&targetLogin=jorg`,
        ),
      ).toMatchObject({ status: 400, data: { error: MESSAGE } });
    expect(listIdentityMappings(api, "server-org")).toEqual([]);

    expect(
      await urlencoded(
        "saveMappings",
        `${scope}&sourceIdentity=https%3A%2F%2Fgitlab.example%2Fusers%2Fj%EF%BF%BDrg&targetLogin=jorg`,
      ),
    ).toMatchObject({ success: "Saved 1 mapping(s)." });
    expect(listIdentityMappings(api, "server-org")).toMatchObject([
      { sourceIdentity: "https://gitlab.example/users/j�rg", targetLogin: "jorg" },
    ]);
  });

  function multipart(identity: Uint8Array, csv?: Uint8Array) {
    const part = (name: string, value: Uint8Array | string) =>
      Buffer.concat([
        Buffer.from(`--b0\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n`),
        Buffer.from(value),
        Buffer.from("\r\n"),
      ]);
    const file = csv
      ? Buffer.concat([
          Buffer.from(
            '--b0\r\nContent-Disposition: form-data; name="csv"; filename="m.csv"\r\nContent-Type: text/csv\r\n\r\n',
          ),
          Buffer.from(csv),
          Buffer.from("\r\n"),
        ])
      : Buffer.alloc(0);
    const body = Buffer.concat([
      part("target", "ghes"),
      part("organization", "server-org"),
      part("sourceKind", "ghe-migrator:gitlab"),
      part("sourceIdentity", identity),
      part("targetLogin", "jorg"),
      file,
      Buffer.from("--b0--\r\n"),
    ]);
    return raw("saveMappings", body, "multipart/form-data; boundary=b0");
  }

  test("a multipart save refuses malformed or BOM-stripped text and keeps exact text", async () => {
    const url = (...bytes: number[]) =>
      Buffer.concat([
        Buffer.from("https://gitlab.example/users/j"),
        Buffer.from(bytes),
        Buffer.from("rg"),
      ]);
    for (const identity of [
      url(0xff),
      url(0xed, 0xa0, 0x80),
      url(0xe2, 0x82),
      // The platform would drop this leading U+FEFF and save a different key.
      Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), url(0x6f)]),
    ])
      expect(await multipart(identity)).toMatchObject({ status: 400, data: { error: MESSAGE } });
    expect(listIdentityMappings(api, "server-org")).toEqual([]);

    expect(await multipart(url(0xef, 0xbf, 0xbd))).toMatchObject({
      success: "Saved 1 mapping(s).",
    });
    expect(listIdentityMappings(api, "server-org")).toMatchObject([
      { sourceIdentity: "https://gitlab.example/users/j�rg", targetLogin: "jorg" },
    ]);
  });

  test("a CSV file part keeps its own strict decoding", async () => {
    const csv = Buffer.concat([
      Buffer.from("source_identity,target_username\nhttps://gitlab.example/users/j"),
      Buffer.from([0xff]),
      Buffer.from("rg,jorg\n"),
    ]);
    expect(await multipart(Buffer.from("https://gitlab.example/users/a"), csv)).toMatchObject({
      status: 400,
      data: { error: "The CSV file is not valid UTF-8 text. Nothing was saved." },
    });
    expect(listIdentityMappings(api, "server-org")).toEqual([]);
  });
});

describe("GHES keep-separate decisions in Mappings", () => {
  const api = "https://ghes.example.com/api/v3";
  const scope = { target: "ghes", organization: "server-org" };

  test("suggests <name>-<source> and marks reserved logins from recognized sources only", async () => {
    discoverIdentityMapping(
      api,
      "server-org",
      "ghe-migrator:bitbucket-server",
      "https://bitbucket.example/users/admin",
    );
    discoverIdentityMapping(
      api,
      "server-org",
      "ghe-migrator:gitlab",
      "https://gitlab.example/users/jsmith?private_token=inert",
    );
    discoverIdentityMapping(
      api,
      "server-org",
      "ghe-migrator:gitlab:team",
      "https://gitlab.example/groups/platform/ops",
    );

    const page = await load({
      url: new URL("http://localhost/mannequins?target=ghes&org=server-org"),
    } as never);

    expect(page?.identityMappings).toMatchObject([
      {
        sourceLabel: "admin",
        suggestedSeparate: "admin-bitbucket",
        reservedLogin: true,
        decision: "map",
      },
      { sourceLabel: "gitlab.example", suggestedSeparate: null, reservedLogin: false },
      // A team is only merged, so nothing suggests creating one separately.
      { sourceLabel: "platform/ops", suggestedSeparate: null, reservedLogin: false },
    ]);
    expect(JSON.stringify(page)).not.toContain("inert");
  });

  test("saves a pending user kept separate and merges a team, never creating one separately", async () => {
    const user = "https://gitlab.example/users/jsmith";
    const team = "https://gitlab.example/groups/ops";
    discoverIdentityMapping(api, "server-org", "ghe-migrator:gitlab", user);
    discoverIdentityMapping(api, "server-org", "ghe-migrator:gitlab:team", team);
    const teamRow = {
      ...scope,
      sourceKind: "ghe-migrator:gitlab:team",
      sourceRef: sourceIdentityRef("ghe-migrator:gitlab:team", team),
    };

    expect(
      await post(actions.saveMappings, "saveMappings", {
        ...scope,
        sourceKind: "ghe-migrator:gitlab",
        sourceRef: sourceIdentityRef("ghe-migrator:gitlab", user),
        decision: "separate",
        targetLogin: "jsmith-gitlab",
      }),
    ).toMatchObject({ success: "Saved 1 mapping(s)." });
    // ghe-migrator documents no rename for teams, so a separate team is refused and nothing is saved.
    expect(
      await post(actions.saveMappings, "saveMappings", {
        ...teamRow,
        decision: "separate",
        targetLogin: "ops-gitlab",
      }),
    ).toMatchObject({
      status: 400,
      data: { error: "GHES teams can only be merged into an existing team." },
    });
    expect(listIdentityMappings(api, "server-org")).toContainEqual(
      expect.objectContaining({ sourceIdentity: team, targetLogin: null, status: "unmapped" }),
    );
    expect(
      await post(actions.saveMappings, "saveMappings", {
        ...teamRow,
        decision: "map",
        targetLogin: "ops",
      }),
    ).toMatchObject({ success: "Saved 1 mapping(s)." });
    // A saved merge cannot be edited into a separate team either.
    expect(
      await post(actions.editMapping, "editMapping", {
        ...teamRow,
        previousLogin: "ops",
        previousDecision: "map",
        decision: "separate",
        targetLogin: "ops-gitlab",
      }),
    ).toMatchObject({
      status: 400,
      data: { error: "GHES teams can only be merged into an existing team." },
    });
    expect(
      listIdentityMappings(api, "server-org").map((row) => [
        row.sourceIdentity,
        row.targetLogin,
        row.decision,
      ]),
    ).toEqual([
      [user, "jsmith-gitlab", "separate"],
      [team, "ops", "map"],
    ]);
    const page = await load({
      url: new URL("http://localhost/mannequins?target=ghes&org=server-org"),
    } as never);
    expect(page?.identityMappings).toMatchObject([
      { targetLogin: "jsmith-gitlab", decision: "separate", status: "approved" },
      { targetLogin: "ops", decision: "map", status: "approved" },
    ]);
  });

  test("refuses a reserved kept-separate login, an unknown decision, and keep separate for a mannequin", async () => {
    const admin = "https://bitbucket.example/users/admin";
    discoverIdentityMapping(api, "server-org", "ghe-migrator:bitbucket-server", admin);
    const pending = {
      ...scope,
      sourceKind: "ghe-migrator:bitbucket-server",
      sourceRef: sourceIdentityRef("ghe-migrator:bitbucket-server", admin),
    };

    expect(
      await post(actions.saveMappings, "saveMappings", {
        ...pending,
        decision: "separate",
        targetLogin: "admin",
      }),
    ).toMatchObject({
      status: 400,
      data: { error: "admin is reserved on GitHub. Choose another login to keep separate." },
    });
    expect(
      await post(actions.saveMappings, "saveMappings", {
        ...pending,
        decision: "rename",
        targetLogin: "admin-bitbucket",
      }),
    ).toMatchObject({ status: 400, data: { error: "Choose map or keep separate." } });
    expect(
      await post(actions.saveMappings, "saveMappings", {
        target: "ghec",
        organization: "cloud-org",
        sourceKind: "mannequin-login",
        sourceIdentity: "alice",
        decision: "separate",
        targetLogin: "alice-separate",
      }),
    ).toMatchObject({
      status: 400,
      data: { error: "Only GHES users can be kept separate." },
    });
    expect(listIdentityMappings(api, "server-org")).toMatchObject([
      { targetLogin: null, status: "unmapped" },
    ]);
    // A reserved source login can still be mapped or kept separate under another login.
    expect(
      await post(actions.saveMappings, "saveMappings", {
        ...pending,
        decision: "separate",
        targetLogin: "admin-bitbucket",
      }),
    ).toMatchObject({ success: "Saved 1 mapping(s)." });
  });

  test("edits between map and keep separate only from the decision the editor showed", async () => {
    const user = "https://gitlab.example/users/jsmith";
    saveIdentityMappings(api, "server-org", "ghe-migrator:gitlab", [
      { sourceIdentity: user, targetLogin: "jsmith" },
    ]);
    const row = {
      ...scope,
      sourceKind: "ghe-migrator:gitlab",
      sourceRef: sourceIdentityRef("ghe-migrator:gitlab", user),
      previousLogin: "jsmith",
      decision: "separate",
      targetLogin: "jsmith-gitlab",
    };

    expect(
      await post(actions.editMapping, "editMapping", { ...row, previousDecision: "separate" }),
    ).toMatchObject({
      status: 409,
    });
    expect(
      await post(actions.editMapping, "editMapping", { ...row, previousDecision: "map" }),
    ).toMatchObject({
      success: "Mapping updated. Existing GitHub invitations are unchanged.",
    });
    expect(listIdentityMappings(api, "server-org")).toMatchObject([
      { targetLogin: "jsmith-gitlab", decision: "separate" },
    ]);
    const audit = getDb()
      .query("SELECT metadata FROM audit_events WHERE action = 'migration.identity_mapping_edited'")
      .all();
    expect(JSON.stringify(audit)).toContain('\\"decision\\":\\"separate\\"');
  });
});

describe("organization-scoped Mappings", () => {
  function upload(target: string, organization: string, sourceKind: string, csv: string) {
    const body = new FormData();
    body.set("target", target);
    body.set("organization", organization);
    body.set("sourceKind", sourceKind);
    body.set("csv", new File([csv], "mappings.csv", { type: "text/csv" }));
    const save = actions.saveMappings;
    if (!save) throw new Error("Missing save action");
    return save({
      request: new Request("http://localhost/mannequins?/saveMappings", { method: "POST", body }),
      locals: { authEnabled: false },
    } as never);
  }

  test("a GHEC mannequin CSV saves map decisions for its own organization only", async () => {
    process.env.GH_TARGET_ORG = "cloud-org,cloud-two";
    expect(
      await upload(
        "ghec",
        "cloud-org",
        "mannequin-login",
        "source_identity,target_username\nghost,octocat\n",
      ),
    ).toMatchObject({ success: "Saved 1 mapping(s)." });
    expect(listIdentityMappings("https://api.github.com", "cloud-org")).toMatchObject([
      { sourceKind: "mannequin-login", sourceIdentity: "ghost", targetLogin: "octocat" },
    ]);
    expect(listIdentityMappings("https://api.github.com", "cloud-two")).toEqual([]);
  });

  test("a GHES team CSV merges into a team of one organization only", async () => {
    process.env.GHES_TARGET_ORG = "server-org,other-org";
    const api = "https://ghes.example.com/api/v3";
    const team = "https://gitlab.example/groups/ops";
    expect(
      await upload(
        "ghes",
        "server-org",
        "ghe-migrator:gitlab:team",
        `source_identity,target_team_slug\n${team},server-ops\n`,
      ),
    ).toMatchObject({ success: "Saved 1 mapping(s)." });
    expect(listIdentityMappings(api, "server-org")).toMatchObject([
      { sourceIdentity: team, targetLogin: "server-ops" },
    ]);
    expect(listIdentityMappings(api, "other-org")).toEqual([]);
  });
});

describe("evidence groups on Mappings", () => {
  const api = "https://ghes.example.com/api/v3";
  const key = "https://bitbucket.example/users/jsmith";
  type Loaded = { identityMappings: Record<string, unknown>[]; sameDirectory: unknown };
  const loadPage = async (target: string) =>
    (await load({
      url: new URL(`http://localhost/mannequins?target=${target}`),
    } as never)) as unknown as Loaded;

  test("lists who approved a decision and the group it came from, never the source key", async () => {
    recordPreflightIdentity({
      targetApiUrl: api,
      targetOrg: "server-org",
      sourceKind: "ghe-migrator:bitbucket-server",
      sourceIdentity: key,
      group: "same-email",
      proposedLogin: "jsmith",
    });
    const pending = await loadPage("ghes");
    expect(pending.identityMappings).toMatchObject([
      {
        sourceLabel: "jsmith",
        targetLogin: null,
        approvedBy: null,
        evidenceGroup: "Same login and same email",
      },
    ]);
    approveEvidenceGroup(api, "server-org", "same-email", "casey");
    applyGroupProposals(api, "server-org", "same-email", "casey");
    const decided = await loadPage("ghes");
    expect(decided.identityMappings).toMatchObject([
      {
        targetLogin: "jsmith",
        decision: "map",
        approvedBy: "casey",
        evidenceGroup: "Same login and same email",
      },
    ]);
    expect(JSON.stringify(decided)).not.toContain(key);
  });

  test("turns same directory on for the GHES instance; a GHEC target has no such statement", async () => {
    expect((await loadPage("ghes")).sameDirectory).toEqual({ enabled: false, updatedBy: null });
    expect((await loadPage("ghec")).sameDirectory).toBeNull();
    const result = await post(actions.sameDirectory, "sameDirectory", {
      target: "ghes",
      sameDirectory: "on",
    });
    expect(result).toEqual({
      success:
        "Same directory is on for ghes.example.com. Approve the group in review before it maps anyone.",
    });
    expect((await loadPage("ghes")).sameDirectory).toEqual({
      enabled: true,
      updatedBy: "an unauthenticated administrator",
    });
  });
});
