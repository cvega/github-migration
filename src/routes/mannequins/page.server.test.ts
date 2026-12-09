import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { closeStore, getDb, initStore } from "$lib/server/core/db";
import {
  discoverIdentityMapping,
  listIdentityMappings,
  saveIdentityMappings,
} from "$lib/server/migrate/database/identity-mappings";
import { DOMAIN_STORES } from "$lib/server/schemas";
import { mappingKey } from "$lib/source/mapping-key";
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

function refresh() {
  return post(actions.refreshStatuses, "refreshStatuses", {
    target: "ghec",
    organization: "cloud-org",
  });
}

const keys = [
  "GITLAB_SOURCE_URL",
  "BITBUCKET_SOURCE_URL",
  "GHEC_TARGET_TOKEN",
  "GHEC_TARGET_ORGS",
  "GHEC_TARGET_APP_ID",
  "GHEC_TARGET_APP_PRIVATE_KEY",
  "GHEC_TARGET_APP_INSTALLATION_ID",
  "GHES_TARGET_ID",
  "GHES_TARGET_URL",
  "GHES_TARGET_ORGS",
  "GHES_TARGET_TOKEN",
] as const;
const original = new Map(keys.map((key) => [key, process.env[key]]));

beforeEach(() => {
  initStore(":memory:", [...DOMAIN_STORES]);
  for (const key of keys) delete process.env[key];
  process.env.GHEC_TARGET_ORGS = "cloud-org";
  process.env.GITLAB_SOURCE_URL = "https://gitlab.example/api/v4";
  process.env.BITBUCKET_SOURCE_URL = "https://bitbucket.example";
  process.env.GHEC_TARGET_TOKEN = "cloud-token";
  process.env.GHES_TARGET_URL = "https://ghes.example.com";
  process.env.GHES_TARGET_ORGS = "server-org";
  process.env.GHES_TARGET_TOKEN = "server-token";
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
      mappingKey("http://bitbucket:7990/rest/api/1.0", "admin"),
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
      data.set("sourceKey", mappingKey("http://bitbucket:7990/rest/api/1.0", "admin"));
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
    const jsmith = mappingKey("https://gitlab.example/api/v4", "jsmith");
    const ref = jsmith;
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
      sourceKey: ref,
      targetLogin: "jsmith",
    };
    const approvals = getDb().query(
      "SELECT COUNT(*) AS n FROM audit_events WHERE action = 'migration.identity_mapping_approved'",
    );
    try {
      expect(await post(actions.approve, "approve", fields)).toMatchObject({
        status: 409,
        data: {
          sourceKey: ref,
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
    const alee = mappingKey("https://gitlab.example/api/v4", "alee");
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
        sourceKey: alee,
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
    const team = mappingKey("https://bitbucket.example/rest/api/1.0", "project_admin_access");
    discoverIdentityMapping(
      api,
      "server-org",
      "ghe-migrator:bitbucket-server",
      mappingKey("https://bitbucket.example/rest/api/1.0", "jsmith"),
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
        sourceKey: team,
        sourceLabel: "project_admin_access",

        targetLogin: null,
        status: "unmapped",
      },
    ]);
    // Page data carries only the safe display and the opaque ref, never the source key.
    expect(JSON.stringify(page)).toContain("Bitbucket Data Center · bitbucket.example");

    const save = actions.saveMappings;
    if (!save) throw new Error("Missing save action");
    const data = new FormData();
    data.set("target", "ghes");
    data.set("organization", "server-org");
    data.set("sourceKind", "ghe-migrator:bitbucket-server:team");
    data.set("sourceKey", team);
    data.set("targetLogin", "project_admin_access");
    data.set("decision", "create");
    const result = await save({
      request: new Request("http://localhost/mannequins?/saveMappings", {
        method: "POST",
        body: data,
      }),
    } as never);
    expect(result).toMatchObject({ success: "Saved mapping for project_admin_access." });
    expect(listIdentityMappings(api, "server-org")).toContainEqual(
      expect.objectContaining({
        sourceIdentity: team,
        targetLogin: "project_admin_access",
        status: "approved",
      }),
    );
  });

  test("scopes pending team decisions to the selected organization and users to the instance", async () => {
    process.env.GHES_TARGET_ORGS = "server-org,other-org";
    const api = "https://ghes.example.com/api/v3";
    const team = mappingKey("https://bitbucket.example/rest/api/1.0", "project_admin_access");
    for (const org of ["server-org", "other-org"])
      discoverIdentityMapping(api, org, "ghe-migrator:bitbucket-server:team", team);
    saveIdentityMappings(api, "other-org", "ghe-migrator:bitbucket-server", [
      {
        sourceIdentity: mappingKey("https://bitbucket.example/rest/api/1.0", "alice"),
        targetLogin: "alice",
      },
    ]);
    // Found while importing into the other organization; a user decision covers the instance.
    discoverIdentityMapping(
      api,
      "other-org",
      "ghe-migrator:bitbucket-server",
      mappingKey("https://bitbucket.example/rest/api/1.0", "bob"),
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
        sourceLabel: "project_admin_access",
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
    data.set("sourceKey", team);
    data.set("targetLogin", "server-admins");
    data.set("decision", "map");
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
      ["project_admin_access", "server-org", "approved"],
      ["project_admin_access", "other-org", "unmapped"],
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
      mappingKey("https://gitlab.example/api/v4", "jsmith"),
    );
    const page = await load({ url: new URL("http://localhost/mannequins?target=ghec") } as never);
    expect(page?.identityMappings).toEqual([]);
    expect(page?.pendingElsewhere).toEqual([
      { target: "ghes", organization: null, host: "ghes.example.com", count: 1 },
    ]);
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
    process.env.GHEC_TARGET_TOKEN = "server-token";
    process.env.GHES_TARGET_ORGS = "";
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
    const csv =
      "source,source_username,ghes_username,decision\nBitbucket Data Center · bitbucket.example,a,alice,map\n";
    expect(await save({ request: upload(csv) } as never)).toMatchObject({
      success: "Saved mapping for a.",
    });
    const conflicting =
      "source,source_username,ghes_username,decision\nBitbucket Data Center · bitbucket.example,b,bob,map\nBitbucket Data Center · bitbucket.example,a,other,map\n";
    expect(await save({ request: upload(conflicting) } as never)).toMatchObject({ status: 400 });
    expect(listIdentityMappings("https://ghes.example.com/api/v3", "server-org")).toMatchObject([
      {
        sourceIdentity: mappingKey("https://bitbucket.example/rest/api/1.0", "a"),
        targetLogin: "alice",
      },
    ]);
  });

  test("sends only unique, ready mannequin matches and tracks accepted claimants", async () => {
    saveIdentityMappings("https://api.github.com", "cloud-org", "mannequin-login", [
      { sourceIdentity: "alice", targetLogin: "target-a" },
      { sourceIdentity: "bob", targetLogin: "target-b" },
      { sourceIdentity: "dupe", targetLogin: "target-c" },
      { sourceIdentity: "waiting", targetLogin: "target-d" },
    ]);
    let mutations = 0;
    let editDuringCheck = false;
    let mutationStatus = 403;
    let active = true;
    let listFails = false;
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
            if (mutationStatus !== 200)
              return Response.json({ message: "fixture" }, { status: mutationStatus });
            return Response.json({
              data: {
                createAttributionInvitation: {
                  source: { id: "M1", login: "alice" },
                  target: { id: "U1", login: "target-a" },
                },
              },
            });
          }
          if (listFails) return Response.json({}, { status: 403 });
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
                      nodes: [node("M4", "dupe"), node("M5", "waiting"), node("M6", "fresh")],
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
          if (editDuringCheck && request.url.endsWith("target-e")) {
            getDb()
              .prepare(
                "UPDATE migration_identity_mappings SET target_login = 'replacement' WHERE source_kind = 'mannequin-login' AND source_identity = 'fresh'",
              )
              .run();
          }
          return Response.json({
            state: !active || request.url.endsWith("target-d") ? "pending" : "active",
          });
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
      const statuses = async () =>
        (await load({ url: new URL("http://localhost/mannequins?target=ghec") } as never))
          ?.reclaimStatuses["cloud-org"];
      const key = JSON.stringify(["", "mannequin-login", "alice"]);
      expect(await statuses()).toEqual({});
      expect(fetchMock).toHaveBeenCalledTimes(0);
      listFails = true;
      await refresh();
      expect((await statuses())?.[key]).toMatchObject({
        text: "Status unavailable right now",
        asOf: expect.any(String),
      });
      listFails = false;
      await refresh();
      const callsAfterRefresh = fetchMock.mock.calls.length;
      const observed = await statuses();
      expect(fetchMock).toHaveBeenCalledTimes(callsAfterRefresh);
      const ready = observed?.[key];
      expect(ready?.text).toBe("Ready to invite");
      if (!ready?.ready) throw new Error("Missing ready identity");
      expect(Object.keys(observed ?? {}).filter((key) => observed?.[key]?.ready)).toHaveLength(1);
      const send = () =>
        actions.applyMappings!({
          request: new Request("http://localhost/mannequins?/applyMappings", {
            method: "POST",
            body: data,
          }),
        } as never);
      expect(await send()).toMatchObject({ success: "Sent 0 invitations." });
      data.append("ready:cloud-org", ready.ready);
      active = false;
      await send();
      expect(mutations).toBe(0);
      active = true;
      expect(await send()).toMatchObject({
        success:
          "Sent 0 invitations. Couldn't send 1 invitation: GitHub rejected the invitation (HTTP 403).",
      });
      expect((await statuses())?.[key]?.text).toBe("Ready to invite");
      mutationStatus = 400;
      expect(await send()).toMatchObject({
        success: expect.stringContaining("may have been sent"),
      });
      expect((await statuses())?.[key]).toMatchObject({
        text: "Invitation may have been sent · check GitHub before sending again",
        tone: "warning",
      });
      mutationStatus = 200;
      await send();
      expect(mutations).toBe(2);
      // A later explicit send selects a different ready mannequin. The uncertain one stays reserved.
      saveIdentityMappings("https://api.github.com", "cloud-org", "mannequin-login", [
        { sourceIdentity: "fresh", targetLogin: "target-e" },
      ]);
      await refresh();
      const fresh = (await statuses())?.[JSON.stringify(["", "mannequin-login", "fresh"])]?.ready;
      if (!fresh) throw new Error("Missing fresh ready identity");
      data.set("ready:cloud-org", fresh);
      editDuringCheck = true;
      expect(await send()).toMatchObject({ success: expect.stringContaining("mapping changed") });
      expect(mutations).toBe(2);
      editDuringCheck = false;
      const replacement = (await statuses())?.[JSON.stringify(["", "mannequin-login", "fresh"])]
        ?.ready;
      if (!replacement) throw new Error("Missing replacement identity");
      data.set("ready:cloud-org", replacement);
      expect(await send()).toMatchObject({ success: "Sent 1 invitation." });
      expect(mutations).toBe(3);
    } finally {
      fetchMock.mockRestore();
    }
  }, 45000);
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
        `${scope}&sourceIdentity=inert-marker%FF&targetLogin=alice`,
      );
      expect(result).toMatchObject({ status: 400, data: { error: MESSAGE } });
      expect(JSON.stringify(result)).not.toContain("inert-marker");
      expect(listIdentityMappings(api, "server-org")).toEqual([]);
    },
  );

  test("a URL-encoded save keeps an authentic U+FFFD and refuses malformed bytes", async () => {
    for (const bytes of ["%FF", "%C3", "%ED%A0%80", "%C0%AF", "%E2%82"])
      expect(
        await urlencoded("saveMappings", `${scope}&sourceIdentity=j${bytes}rg&targetLogin=jorg`),
      ).toMatchObject({ status: 400, data: { error: MESSAGE } });
    expect(listIdentityMappings(api, "server-org")).toEqual([]);

    expect(
      await urlencoded("saveMappings", `${scope}&sourceIdentity=j%EF%BF%BDrg&targetLogin=jorg`),
    ).toMatchObject({ success: "Saved mapping for j�rg." });
    expect(listIdentityMappings(api, "server-org")).toMatchObject([
      { sourceIdentity: mappingKey("https://gitlab.example/api/v4", "j�rg"), targetLogin: "jorg" },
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
      Buffer.concat([Buffer.from("j"), Buffer.from(bytes), Buffer.from("rg")]);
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
      success: "Saved mapping for j�rg.",
    });
    expect(listIdentityMappings(api, "server-org")).toMatchObject([
      { sourceIdentity: mappingKey("https://gitlab.example/api/v4", "j�rg"), targetLogin: "jorg" },
    ]);
  });

  test("a CSV file part keeps its own strict decoding", async () => {
    const csv = Buffer.concat([
      Buffer.from("source_identity,target_username\nhttps://gitlab.example/users/j"),
      Buffer.from([0xff]),
      Buffer.from("rg,jorg\n"),
    ]);
    expect(
      await multipart(Buffer.from(mappingKey("https://gitlab.example/api/v4", "a")), csv),
    ).toMatchObject({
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
      mappingKey("https://bitbucket.example/rest/api/1.0", "admin"),
    );
    discoverIdentityMapping(
      api,
      "server-org",
      "ghe-migrator:gitlab",
      mappingKey("https://gitlab.example/api/v4", "jsmith"),
    );
    discoverIdentityMapping(
      api,
      "server-org",
      "ghe-migrator:gitlab:team",
      mappingKey("https://gitlab.example/api/v4", "platform/ops"),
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
      { sourceLabel: "jsmith", suggestedSeparate: "jsmith-gitlab", reservedLogin: false },
      // A team is only merged, so nothing suggests creating one separately.
      { sourceLabel: "platform/ops", suggestedSeparate: null, reservedLogin: false },
    ]);
    expect(JSON.stringify(page)).not.toContain("inert");
  });

  test("saves a pending user kept separate and merges a team, never creating one separately", async () => {
    const user = mappingKey("https://gitlab.example/api/v4", "jsmith");
    const team = mappingKey("https://gitlab.example/api/v4", "ops");
    discoverIdentityMapping(api, "server-org", "ghe-migrator:gitlab", user);
    discoverIdentityMapping(api, "server-org", "ghe-migrator:gitlab:team", team);
    const teamRow = {
      ...scope,
      sourceKind: "ghe-migrator:gitlab:team",
      sourceKey: team,
    };

    expect(
      await post(actions.saveMappings, "saveMappings", {
        ...scope,
        sourceKind: "ghe-migrator:gitlab",
        sourceKey: user,
        decision: "separate",
        targetLogin: "jsmith-gitlab",
      }),
    ).toMatchObject({ success: "Saved mapping for jsmith." });
    // ghe-migrator documents no rename for teams, so a separate team is refused and nothing is saved.
    expect(
      await post(actions.saveMappings, "saveMappings", {
        ...teamRow,
        decision: "separate",
        targetLogin: "ops-gitlab",
      }),
    ).toMatchObject({
      status: 400,
      data: { error: "Choose merge or create for a GHES team." },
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
    ).toMatchObject({ success: "Saved mapping for ops." });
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
      data: { error: "Choose merge or create for a GHES team." },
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
    const admin = mappingKey("https://bitbucket.example/rest/api/1.0", "admin");
    discoverIdentityMapping(api, "server-org", "ghe-migrator:bitbucket-server", admin);
    const pending = {
      ...scope,
      sourceKind: "ghe-migrator:bitbucket-server",
      sourceKey: admin,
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
    ).toMatchObject({ success: "Saved mapping for admin." });
  });

  test("edits between map and keep separate only from the decision the editor showed", async () => {
    const user = mappingKey("https://gitlab.example/api/v4", "jsmith");
    saveIdentityMappings(api, "server-org", "ghe-migrator:gitlab", [
      { sourceIdentity: user, targetLogin: "jsmith" },
    ]);
    const row = {
      ...scope,
      sourceKind: "ghe-migrator:gitlab",
      sourceKey: user,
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
    process.env.GHEC_TARGET_ORGS = "cloud-org,cloud-two";
    expect(
      await upload(
        "ghec",
        "cloud-org",
        "mannequin-login",
        "source_identity,target_username\nghost,octocat\n",
      ),
    ).toMatchObject({ success: "Saved mapping for ghost." });
    expect(listIdentityMappings("https://api.github.com", "cloud-org")).toMatchObject([
      { sourceKind: "mannequin-login", sourceIdentity: "ghost", targetLogin: "octocat" },
    ]);
    expect(listIdentityMappings("https://api.github.com", "cloud-two")).toEqual([]);
  });

  test("a GHES team CSV merges into a team of one organization only", async () => {
    process.env.GHES_TARGET_ORGS = "server-org,other-org";
    const api = "https://ghes.example.com/api/v3";
    const team = mappingKey("https://gitlab.example/api/v4", "ops");
    expect(
      await upload(
        "ghes",
        "server-org",
        "ghe-migrator:gitlab:team",
        `source,source_group,organization,ghes_team,decision\nGitLab · gitlab.example,ops,server-org,server-ops,map\n`,
      ),
    ).toMatchObject({ success: "Saved mapping for ops." });
    expect(listIdentityMappings(api, "server-org")).toMatchObject([
      { sourceIdentity: team, targetLogin: "server-ops" },
    ]);
    expect(listIdentityMappings(api, "other-org")).toEqual([]);
  });
});

test("GHEC lookup confirms an active organization member and omits unobserved SSO", async () => {
  const { GET } = await import("./lookup/+server");
  const url = new URL(
    "http://localhost/mannequins/lookup?target=ghec&org=cloud-org&provider=gitlab&sourceOrigin=https://gitlab.example&sourceKind=mannequin-login&side=to&name=jordan_acme",
  );
  let active = false;
  const fake = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: Parameters<typeof fetch>[0]) => {
        const path = new URL(input instanceof Request ? input.url : input).pathname;
        if (path === "/users/jordan_acme")
          return Response.json({ login: "jordan_acme", name: "Jordan" });
        if (path === "/orgs/cloud-org/memberships/jordan_acme")
          return Response.json({ state: active ? "active" : "pending" });
        throw new Error("Unexpected GitHub request");
      },
      { preconnect: fetch.preconnect },
    ),
  );
  const lookup = async () => (await GET({ url, locals: { authEnabled: false } } as never)).json();
  try {
    expect(await lookup()).toBeNull();
    active = true;
    expect(await lookup()).toEqual({ name: "Jordan", detail: "Member of cloud-org" });
    url.searchParams.set("org", "unconfigured");
    await expect(lookup()).rejects.toMatchObject({ status: 400 });
  } finally {
    fake.mockRestore();
  }
});

test("saved reclaim status requires matching claimant or confirmed invitation in the same organization", async () => {
  const api = "https://api.github.com";
  const org = "cloud-org";
  for (const login of [
    "claimed",
    "sent",
    "before-import",
    "uncertain",
    "other-claimant",
    "edited",
  ]) {
    saveIdentityMappings(api, org, "mannequin-login", [
      { sourceIdentity: login, targetLogin: "jordan_acme" },
    ]);
  }
  const { beginIdentityInvitation, markIdentityInvitationSent } = await import(
    "$lib/server/migrate/database/identity-mappings"
  );
  for (const id of ["sent", "uncertain", "edited"]) {
    const invitation = {
      targetApiUrl: api,
      targetOrg: org,
      sourceIdentity: id,
      targetLogin: id === "edited" ? "previous-user" : "jordan_acme",
    };
    beginIdentityInvitation(invitation);
    if (id !== "uncertain") markIdentityInvitationSent(invitation);
  }
  const nodes = ["claimed", "sent", "uncertain", "other-claimant", "edited"].map((login) => ({
    id: login,
    login,
    claimant:
      login === "claimed"
        ? { login: "Jordan_ACME" }
        : login === "other-claimant"
          ? { login: "someone-else" }
          : null,
  }));
  const fake = spyOn(globalThis, "fetch").mockResolvedValue(
    Response.json({
      data: {
        organization: {
          mannequins: { nodes, pageInfo: { hasNextPage: false } },
        },
      },
    }),
  );
  try {
    await refresh();
    const page = await load({ url: new URL("http://localhost/mannequins?target=ghec") } as never);
    expect(page?.reclaimStatuses[org]).toMatchObject({
      [JSON.stringify(["", "mannequin-login", "claimed"])]: {
        text: "Claimed their history",
        tone: "success",
      },
      [JSON.stringify(["", "mannequin-login", "sent"])]: {
        text: "Invitation sent · waiting for them to accept",
      },
      [JSON.stringify(["", "mannequin-login", "edited"])]: { text: "" },
      [JSON.stringify(["", "mannequin-login", "uncertain"])]: {
        text: "Invitation may have been sent · check GitHub before sending again",
        tone: "warning",
      },
      [JSON.stringify(["", "mannequin-login", "other-claimant"])]: {
        text: "Claimed by @someone-else",
        tone: "danger",
      },
      [JSON.stringify(["", "mannequin-login", "before-import"])]: {
        text: "Mapped · ready to invite after import",
      },
    });
  } finally {
    fake.mockRestore();
  }
});
