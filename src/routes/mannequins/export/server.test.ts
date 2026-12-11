import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { parse } from "csv-parse/sync";
import { homeSummary } from "$lib/server/application/dashboard/home";
import { identityMappingSummary } from "$lib/server/application/identity-mappings/catalog";
import { classifyGhesPeople } from "$lib/server/application/identity-mappings/classify-people";
import { assignGrant } from "$lib/server/application/self-service/grants";
import { closeStore, getDb, initStore } from "$lib/server/core/db";
import { savePeopleWhoLeftPolicy } from "$lib/server/core/people-who-left";
import * as targets from "$lib/server/core/targets";
import {
  discoverIdentityMapping,
  listIdentityMappings,
  saveIdentityMappings,
} from "$lib/server/migrate/database/identity-mappings";
import { saveReclaimObservations } from "$lib/server/migrate/database/reclaim-observations";
import type { RepositoryIdentities } from "$lib/server/profile/collection/identity-records";
import { settleProfileInventoryRun } from "$lib/server/profile/database/inventories";
import { createProfileRun } from "$lib/server/profile/database/runs";
import { DOMAIN_STORES } from "$lib/server/schemas";
import { mappingKey } from "$lib/source/mapping-key";
import type { SourceNamespaceInventory } from "$lib/source/types";
import { actions, load } from "../+page.server";
import { GET as lookup } from "../lookup/+server";
import { GET } from "./+server";

const keys = [
  "BITBUCKET_CLOUD_SOURCE_TOKEN",
  "BITBUCKET_CLOUD_SOURCE_WORKSPACE",
  "BITBUCKET_SOURCE_PROJECTS",
  "BITBUCKET_SOURCE_URL",
  "GITLAB_SOURCE_URL",
  "GITLAB_SOURCE_TOKEN",
  "GITLAB_SOURCE_GROUPS",
  "GITLAB_CLOUD_SOURCE_TOKEN",
  "GHEC_TARGET_TOKEN",
  "GHEC_TARGET_ORGS",
  "GHES_TARGET_ID",
  "GHES_TARGET_URL",
  "GHES_TARGET_ORGS",
  "GHES_TARGET_TOKEN",
] as const;
const original = new Map(keys.map((key) => [key, process.env[key]]));
const API = "https://ghes.example.com/api/v3";

beforeEach(() => {
  initStore(":memory:", [...DOMAIN_STORES]);
  for (const key of keys) delete process.env[key];
  process.env.GITLAB_SOURCE_URL = "https://gitlab.example/api/v4";
  process.env.GHEC_TARGET_ORGS = "cloud-org";
  process.env.GHEC_TARGET_TOKEN = "cloud-token";
  process.env.GHES_TARGET_URL = "https://ghes.example.com";
  process.env.GHES_TARGET_ORGS = "server-org,other-org";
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

async function download(
  target: string,
  org: string,
  sourceKind: string,
  draft?: string,
  sourceOrigin?: string,
): Promise<Response> {
  const url = new URL("http://localhost/mannequins/export");
  url.search = new URLSearchParams({ target, org, sourceKind }).toString();
  if (sourceOrigin) url.searchParams.set("sourceOrigin", sourceOrigin);
  if (draft) url.searchParams.set("draft", draft);
  return GET({ url, locals: { authEnabled: false } } as never);
}

function upload(
  target: string,
  organization: string,
  sourceKind: string,
  csv: string,
  origin = "",
) {
  const body = new FormData();
  body.set("target", target);
  body.set("organization", organization);
  body.set("sourceKind", sourceKind);
  if (origin)
    body.set(sourceKind.startsWith("ghe-migrator:") ? "sourceOrigin" : "csvOrigin", origin);
  body.set("csv", new File([csv], "mappings.csv", { type: "text/csv" }));
  const save = actions.saveMappings;
  if (!save) throw new Error("Missing save action");
  return save({
    request: new Request("http://localhost/mannequins?/saveMappings", { method: "POST", body }),
    locals: { authEnabled: false },
  } as never);
}

/** Every stored decision of one kind, by exact key. */
function decisions(org: string, kind: string) {
  return Object.fromEntries(
    listIdentityMappings(API, org)
      .filter((row) => row.sourceKind === kind)
      .map((row) => [row.sourceIdentity, [row.targetLogin, row.decision, row.status]]),
  );
}

describe("Mappings CSV size limits", () => {
  const kind = "ghe-migrator:gitlab";

  test("5000 mappings round-trip and a 5001st pending row refuses the whole download", async () => {
    saveIdentityMappings(
      API,
      "server-org",
      kind,
      Array.from({ length: 5000 }, (_, i) => ({
        sourceIdentity: mappingKey("https://gitlab.example/api/v4", `u${i}`),
        targetLogin: "mapped",
      })),
    );
    const csv = await (await download("ghes", "server-org", kind)).text();
    expect(await upload("ghes", "server-org", kind, csv)).toEqual({
      success: "Saved 5000 mappings.",
    });
    discoverIdentityMapping(
      API,
      "server-org",
      kind,
      mappingKey("https://gitlab.example/api/v4", "pending"),
    );
    await expect(download("ghes", "server-org", kind)).rejects.toMatchObject({ status: 413 });
    expect(
      getDb()
        .query(
          "SELECT count(*) AS n FROM audit_events WHERE action = 'migration.identity_mappings_exported'",
        )
        .get(),
    ).toEqual({ n: 1 });
  });

  test("a 2560 KiB export round-trips and one additional byte refuses the whole download", async () => {
    const header = "source,source_username,ghes_username,decision\n";
    // Vary the host length so the complete serialized file lands exactly on the byte limit.
    let remaining = 2560 * 1024 - header.length;
    const mappings = Array.from({ length: 5000 }, (_, i) => {
      const bytes = Math.floor(remaining / (5000 - i));
      remaining -= bytes;
      const name = `u${i}`;
      const prefix = "GitLab · gitlab.example,";
      const tail = ",mapped,map\n";
      return {
        sourceIdentity: mappingKey(
          "https://gitlab.example/api/v4",
          name + "a".repeat(bytes - Buffer.byteLength(prefix + tail + name)),
        ),
        targetLogin: "mapped",
      };
    });
    saveIdentityMappings(API, "server-org", kind, mappings);
    const csv = await (await download("ghes", "server-org", kind)).text();
    expect(new Blob([csv]).size).toBe(2560 * 1024);
    expect(await upload("ghes", "server-org", kind, csv)).toEqual({
      success: "Saved 5000 mappings.",
    });
    getDb()
      .query(
        "UPDATE migration_identity_mappings SET target_login = 'mapped2' WHERE source_identity = ?",
      )
      .run(mappings[0]!.sourceIdentity);
    await expect(download("ghes", "server-org", kind)).rejects.toMatchObject({ status: 413 });
  });
});

describe("Mappings CSV scope", () => {
  test("team exports belong to one organization and round-trip create decisions", async () => {
    const kind = "ghe-migrator:gitlab:team";
    const ops = mappingKey("https://gitlab.example/api/v4", "ops");
    saveIdentityMappings(API, "server-org", kind, [
      { sourceIdentity: ops, targetLogin: "server-ops" },
    ]);
    discoverIdentityMapping(API, "other-org", kind, ops);
    discoverIdentityMapping(
      API,
      "server-org",
      kind,
      mappingKey("https://previous.example/api/v4", "ops"),
    );

    expect(parse(await (await download("ghes", "server-org", kind)).text())).toEqual([
      ["source", "source_group", "organization", "ghes_team", "decision"],
      ["GitLab · gitlab.example", "ops", "server-org", "server-ops", "map"],
    ]);
    const other = await (await download("ghes", "other-org", kind)).text();
    expect(parse(other)).toEqual([
      ["source", "source_group", "organization", "ghes_team", "decision"],
      ["GitLab · gitlab.example", "ops", "other-org", "", ""],
    ]);
    expect(
      await upload(
        "ghes",
        "other-org",
        kind,
        `source_identity,target_team_slug,decision\n${ops},ops,map\n`,
      ),
    ).toMatchObject({ status: 400, data: { error: expect.stringContaining("header") } });
    expect(
      await upload(
        "ghes",
        "other-org",
        kind,
        other.replace("other-org,,\n", "other-org,ops,create\n"),
      ),
    ).toEqual({
      success: "Saved mapping for ops.",
    });
    expect(
      listIdentityMappings(API, "server-org").filter((row) => row.status === "approved"),
    ).toMatchObject([{ targetLogin: "server-ops" }]);
    expect(listIdentityMappings(API, "other-org")).toMatchObject([
      { targetLogin: "ops", decision: "create" },
    ]);
  });

  test("a GHEC mannequin export round-trips its own organization's approved mappings", async () => {
    process.env.GITLAB_SOURCE_URL = "https://gitlab.example/api/v4";
    process.env.GHEC_TARGET_ORGS = "cloud-org,cloud-two";
    saveIdentityMappings("https://api.github.com", "cloud-org", "mannequin-login", [
      { sourceIdentity: "ghost", targetLogin: "octocat" },
    ]);
    const csv = await (await download("ghec", "cloud-org", "mannequin-login")).text();
    expect(csv).toBe("source_identity,target_username\nghost,octocat\n");
    expect(await (await download("ghec", "cloud-two", "mannequin-login")).text()).toBe(
      "source_identity,target_username\n",
    );
    expect(await upload("ghec", "cloud-org", "mannequin-login", csv)).toEqual({
      success: "Saved mapping for ghost.",
    });
    // A mannequin file has no decision column; its target is an organization member.
    expect(
      await upload(
        "ghec",
        "cloud-org",
        "mannequin-login",
        "source_identity,target_username,decision\nghost,octocat,map\n",
      ),
    ).toMatchObject({ status: 400 });
  });

  test("refuses a target, organization or identity type outside the configured scopes", async () => {
    for (const [target, org, kind] of [
      ["unknown", "server-org", "ghe-migrator:gitlab"],
      ["ghes", "elsewhere", "ghe-migrator:gitlab"],
      ["ghes", "server-org", "ghe-migrator:unknown"],
      ["ghec", "cloud-org", "ghe-migrator:gitlab"],
    ] as const)
      await expect(download(target, org, kind)).rejects.toMatchObject({ status: 400 });
    expect(getDb().query("SELECT COUNT(*) AS n FROM audit_events").get()).toEqual({ n: 0 });
  });
});

describe("profile mapping drafts", () => {
  const api = "https://gitlab.example/api/v4";
  const kind = "ghe-migrator:gitlab";
  const missing = { kind: "unavailable", reason: "not-reported" } as const;
  function seedProfile(
    paths: string[],
    records: RepositoryIdentities[],
    provider: "gitlab" | "bitbucket-server" = "gitlab",
    sourceApiUrl = api,
    namespace = "platform",
    id = "sample",
  ) {
    process.env.GITLAB_SOURCE_URL = api;
    process.env.GITLAB_SOURCE_GROUPS = "platform/allowed";
    createProfileRun({
      id,
      sourceProvider: provider,
      sourceApiUrl,
      org: namespace,
    });
    const inventory: SourceNamespaceInventory = {
      version: 1,
      provider,
      namespace,
      sourceApiUrl,
      projectCount: { kind: "exact", value: paths.length },
      projects: paths.map((path, index) => ({
        provider,
        sourceId: String(index),
        path,
        name: "repo",
        visibility: "private",
        archived: false,
        defaultBranch: "main",
        lastActivityAt: null,
        repositorySizeBytes: missing,
        storageSizeBytes: missing,
        lfsObjectsSizeBytes: missing,
        packagesSizeBytes: missing,
        wikiSizeBytes: missing,
        uploadsSizeBytes: missing,
        jobArtifactsSizeBytes: missing,
        pipelineArtifactsSizeBytes: missing,
        snippetsSizeBytes: missing,
        containerRegistrySizeBytes: missing,
      })),
    };
    settleProfileInventoryRun(
      id,
      inventory,
      1,
      undefined,
      undefined,
      new Map(records.map((row, index) => [String(index), row])),
    );
  }
  const person = (login: string, sourceIdentity = mappingKey(api, login)) => ({
    sourceIdentity,
    login,
    displayName: login,
    email: `${login}@example.com`,
  });
  test("bulk approval rechecks the reviewed ghost decision before saving", async () => {
    const repo = "platform/allowed/a";
    seedProfile(
      [repo],
      [
        {
          people: {
            kind: "exact",
            records: [
              { ...person("former"), sourceState: "left" },
              { ...person("unknown"), sourceState: "unknown" },
            ],
          },
          teams: {
            kind: "exact",
            records: ["Platform", "Ops", "Private"].map((name) => ({
              sourceIdentity: mappingKey(api, name),
              displayName: name,
            })),
          },
        },
      ],
    );
    const target = targets.requireMigrationTargetProfile("ghes");
    savePeopleWhoLeftPolicy(target, "ghost");
    const url = new URL(
      "http://localhost/mannequins?target=ghes&org=server-org&provider=gitlab&sourceOrigin=https://gitlab.example",
    );
    url.searchParams.append("repo", repo);
    const locals = { authEnabled: false };
    const client = spyOn(targets, "getMigrationTargetClient").mockImplementation(
      () =>
        ({
          users: { list: async () => ({ data: [], headers: {} }) },
          teams: {
            getByName: async ({ team_slug }: { team_slug: string }) => {
              if (team_slug === "ops") return { data: { slug: "ops" } };
              throw Object.assign(new Error(), { status: team_slug === "private" ? 503 : 404 });
            },
          },
        }) as never,
    );
    try {
      const review = (await load({ url, locals } as never)).review;
      expect(review?.rows.map((r) => [r.group, r.targetLogin])).toEqual([
        ["Left the company", "ghost"],
        ["Needs your choice", null],
        ["Teams", "platform"],
        ["Teams", "ops"],
        ["Teams", null],
      ]);
      const post = (intent: string) => {
        const body = new FormData();
        body.set("intent", intent);
        return actions.approveSuggestions!({
          url,
          locals,
          request: new Request(url, { method: "POST", body }),
        } as never);
      };
      url.searchParams.append("repo", "other/repo");
      await expect(post(review!.intent)).rejects.toThrow();
      url.searchParams.set("repo", repo);
      savePeopleWhoLeftPolicy(target, "suspended");
      expect(await post(review!.intent)).toMatchObject({ status: 409 });
      expect(decisions("server-org", kind)).toEqual({});
      savePeopleWhoLeftPolicy(target, "ghost");
      expect(await post(review!.intent)).toEqual({ success: "Approved 3 suggestions." });
      expect(decisions("server-org", kind)).toEqual({
        [person("former").sourceIdentity]: ["ghost", "map", "approved"],
      });
      expect(decisions("server-org", kind + ":team")).toEqual({
        [mappingKey(api, "Platform")]: ["platform", "create", "approved"],
        [mappingKey(api, "Ops")]: ["ops", "map", "approved"],
      });
    } finally {
      client.mockRestore();
    }
  });
  test.each(["active", "left"] as const)(
    "classifies only selected people and preserves contradictory %s evidence",
    async (first) => {
      const paths = ["platform/allowed/a", "platform/allowed/b", "platform/allowed/unselected"];
      const row = (login: string, sourceState: "active" | "left" | "unknown" = "left") => ({
        ...person(login),
        sourceState,
      });
      const evidence = (records: ReturnType<typeof row>[]) => ({
        people: { kind: "exact" as const, records },
        teams: missing,
      });
      seedProfile(paths.slice(0, 1), [
        evidence([
          row("conflict", first),
          row("former"),
          row("manual"),
          row("absent"),
          row("unknown", "unknown"),
          row("failed"),
        ]),
      ]);
      seedProfile(
        paths.slice(1),
        [
          evidence([row("conflict", first === "left" ? "active" : "left")]),
          evidence([row("other"), row("absent", "active")]),
        ],
        "gitlab",
        api,
        "platform/allowed",
        "nested",
      );
      const target = targets.requireMigrationTargetProfile("ghes");
      saveIdentityMappings(API, "server-org", kind, [
        { sourceIdentity: person("manual").sourceIdentity, targetLogin: "override" },
      ]);
      const spy = spyOn(targets, "getMigrationTargetClient").mockImplementation(
        () =>
          ({
            users: {
              list: async () => ({
                data: ["Former", "failed"].map((login) => ({ login, type: "User" })),
                headers: {},
              }),
              getByUsername: async ({ username }: { username: string }) => {
                if (username === "failed") throw new Error("unavailable");
                return { data: { login: "Former", type: "User", suspended_at: "2026-01-01" } };
              },
            },
          }) as never,
      );
      const classify = () =>
        classifyGhesPeople(
          target.id,
          "server-org",
          { provider: "gitlab", apiUrl: api },
          new Set(paths.slice(0, 2)),
        );
      try {
        for (const [policy, absent] of [
          [null, "choose-policy"],
          ["suspended", "needs-suspended-account"],
          ["ghost", "ghost"],
        ] as const) {
          if (policy) savePeopleWhoLeftPolicy(target, policy);
          const { people, status } = await classify();
          expect(status).toBe("exact");
          expect(people.map((p) => [p.login, p.result]).sort()).toEqual(
            Object.entries({
              absent,
              conflict: "needs-choice",
              former: "same-login",
              manual: "approved",
              failed: "unavailable",
              unknown: "needs-choice",
            }).sort(),
          );
          expect(people.find((p) => p.login === "former")).toMatchObject({
            targetLogin: "Former",
            suspended: true,
          });
        }
      } finally {
        spy.mockRestore();
      }
    },
  );
  test("withholds policy for incomplete source coverage or a failed target directory read", async () => {
    const selected = "platform/allowed/a";
    seedProfile(
      [selected],
      [
        {
          people: { kind: "exact", records: [{ ...person("former"), sourceState: "left" }] },
          teams: missing,
        },
      ],
    );
    const target = targets.requireMigrationTargetProfile("ghes");
    savePeopleWhoLeftPolicy(target, "ghost");
    const source = { provider: "gitlab", apiUrl: api } as const;
    let failed = false;
    const spy = spyOn(targets, "getMigrationTargetClient").mockImplementation(
      () =>
        ({
          users: {
            list: async () => {
              if (failed) throw new Error("unavailable");
              return { data: [], headers: {} };
            },
          },
        }) as never,
    );
    try {
      expect(
        await classifyGhesPeople("ghes", "server-org", source, new Set([selected]), "different"),
      ).toEqual({ people: [], status: "unavailable" });
      await expect(
        classifyGhesPeople("ghes", "other", source, new Set([selected])),
      ).rejects.toThrow();
      expect(spy).not.toHaveBeenCalled();
      expect(
        await classifyGhesPeople(
          "ghes",
          "server-org",
          source,
          new Set([selected, "platform/allowed/missing"]),
        ),
      ).toMatchObject({ people: [{ result: "needs-choice" }], status: "at-least" });
      failed = true;
      expect(
        await classifyGhesPeople("ghes", "server-org", source, new Set([selected])),
      ).toMatchObject({ people: [{ result: "unavailable" }], status: "exact" });
    } finally {
      spy.mockRestore();
    }
  });
  async function checkName(
    name: string,
    side = "from",
    sourceKind: string = kind,
    org = "server-org",
    decision = "map",
  ) {
    const url = new URL("http://localhost/mannequins/lookup");
    url.search = new URLSearchParams({
      name,
      side,
      sourceKind,
      org,
      target: "ghes",
      decision,
    }).toString();
    const response = await lookup({ url, locals: { authEnabled: false } } as never);
    return response.json();
  }

  test("both GitLab connections draft and import their own profiled users", async () => {
    process.env.GITLAB_CLOUD_SOURCE_TOKEN = "cloud";
    const self = "https://gitlab.example";
    const cloud = "https://gitlab.com";
    for (const [origin, login] of [
      [self, "self-user"],
      [cloud, "cloud-user"],
    ] as const) {
      const endpoint = `${origin}/api/v4`;
      seedProfile(
        ["platform/allowed/repo"],
        [
          {
            people: { kind: "exact", records: [person(login, mappingKey(endpoint, login))] },
            teams: missing,
          },
        ],
        "gitlab",
        endpoint,
        "platform/allowed",
        login,
      );
    }
    const url = new URL("http://localhost/mannequins?target=ghes");
    const catalog = await identityMappingSummary(url);
    expect(
      catalog?.mappingSources
        .filter((s) => s.provider === "gitlab")
        .map((s) => s.origin)
        .sort(),
    ).toEqual([cloud, self].sort());
    for (const [origin, login, other] of [
      [self, "self-user", cloud],
      [cloud, "cloud-user", self],
    ] as const) {
      const csv = await (await download("ghes", "server-org", kind, "stored-csv", origin)).text();
      const rows = parse(csv, { columns: true });
      expect(rows).toMatchObject([{ source_username: login }]);
      const approved = csv.replace(`${login},,`, `${login},chosen,map`);
      expect(await upload("ghes", "server-org", kind, approved, other)).toMatchObject({
        status: 400,
      });
      expect(await upload("ghes", "server-org", kind, approved, origin)).toHaveProperty("success");
      expect(listIdentityMappings(API, "server-org", origin)).toMatchObject([
        {
          sourceOrigin: origin,
          sourceIdentity: mappingKey(`${origin}/api/v4`, login),
          targetLogin: "chosen",
        },
      ]);
      expect(
        await (await download("ghes", "server-org", kind, "summary", origin)).json(),
      ).toMatchObject({ count: 0 });
    }
    await expect(download("ghes", "server-org", kind)).rejects.toMatchObject({ status: 400 });
    await expect(
      download("ghes", "server-org", kind, "summary", "https://other.example"),
    ).rejects.toMatchObject({ status: 400 });
  });

  test("Cloud searches scoped names, nicknames and account IDs and counts distinct repositories in the profile", async () => {
    const cloud = "https://api.bitbucket.org/2.0";
    const cloudKind = "ghe-migrator:bitbucket-server";
    process.env.BITBUCKET_CLOUD_SOURCE_TOKEN = "cloud";
    process.env.BITBUCKET_CLOUD_SOURCE_WORKSPACE = "platform";
    const row = {
      sourceIdentity: mappingKey(cloud, "uuid"),
      displayName: "Maria Lopez",
      nickname: "mlo",
      accountId: "557058:c0b72ad0-1cb5-4018-9cdc-0cde8492c443",
    };
    seedProfile(
      ["platform/one", "platform/two"],
      [1, 2].map(() => ({
        people: { kind: "exact", records: [row] },
        teams: missing,
      })),
      "bitbucket-server",
      cloud,
    );
    for (const query of ["MARIA", "mLo", row.accountId])
      expect(await checkName(query, "people", cloudKind)).toEqual([
        { identity: row.accountId, name: "Maria Lopez", detail: "mlo · seen in 2 repositories" },
      ]);
    delete process.env.BITBUCKET_CLOUD_SOURCE_WORKSPACE;
    expect(await checkName("mlo", "people", cloudKind)).toEqual([
      {
        identity: row.accountId,
        name: "Maria Lopez",
        detail: "mlo · platform · seen in 2 repositories",
      },
    ]);
    process.env.BITBUCKET_CLOUD_SOURCE_WORKSPACE = "other";
    expect(await checkName("mlo", "people", cloudKind)).toEqual([]);
  });

  test("confirms observed names and counts only authorized repositories", async () => {
    const alice = { ...person("alice"), displayName: "Alice Example" };
    const team = { sourceIdentity: mappingKey(api, "review"), displayName: "Reviewers" };
    const repo = {
      people: { kind: "at-least", records: [alice] },
      teams: { kind: "exact", records: [team] },
    } as const;
    seedProfile(
      ["platform/allowed/a", "platform/allowed/b", "platform/other/c"],
      Array.from({ length: 3 }, () => ({
        people: { ...repo.people, records: [alice] },
        teams: { ...repo.teams, records: [team] },
      })),
    );
    expect(await checkName("alice")).toEqual({
      name: "Alice Example",
      detail: "Found in profile · active in at least 2 repositories",
    });
    expect(await checkName("review", "from", `${kind}:team`)).toEqual({
      name: "Reviewers",
      detail: "Found in profile · in platform/allowed",
    });
    expect(await checkName("unknown")).toBeNull();
    await expect(checkName("alice", "from", kind, "other")).rejects.toMatchObject({ status: 400 });
  });

  test("checks the exact GHES account or organization team, distinguishing missing from lookup failure", async () => {
    const fake = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async (input: Parameters<typeof fetch>[0]) => {
          const path = new URL(input instanceof Request ? input.url : input).pathname;
          if (path.endsWith("/orgs/server-org/teams/review"))
            return Response.json({ name: "Reviewers", members_count: 4 });
          if (path.endsWith("/users/engineering"))
            return Response.json({ login: "engineering", type: "Organization" });
          if (path.endsWith("/users/former"))
            return Response.json({ name: "Former", suspended_at: "2020-01-01T00:00:00Z" });
          if (path.endsWith("/users/alice"))
            return Response.json({ name: "Alice", site_admin: true });
          return Response.json({}, { status: path.endsWith("denied") ? 403 : 404 });
        },
        { preconnect: fetch.preconnect },
      ),
    );
    try {
      expect(await checkName("review", "to", `${kind}:team`)).toEqual({
        name: "Reviewers",
        detail: "Exists in server-org · 4 members",
      });
      expect(await checkName("alice", "to")).toEqual({
        name: "Alice",
        detail: "Exists on GHES · site administrator",
      });
      expect(await checkName("engineering", "to")).toBeNull();
      expect(await checkName("former", "to")).toMatchObject({ name: "Former (suspended)" });
      expect(await checkName("unknown", "to")).toBeNull();
      await expect(checkName("denied", "to")).rejects.toMatchObject({ status: 502 });
    } finally {
      fake.mockRestore();
    }
  });

  test("drafts a page-two suspended account and leaves unverified matches undecided", async () => {
    const logins = ["former", "missing-state", "denied", "renamed", "email-only"];
    seedProfile(
      ["platform/allowed/a"],
      [
        {
          people: { kind: "exact", records: logins.map((login) => person(login)) },
          teams: missing,
        },
      ],
    );
    const requests: string[] = [];
    const fake = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async (input: Parameters<typeof fetch>[0]) => {
          const url = new URL(input instanceof Request ? input.url : input);
          requests.push(url.href);
          if (url.pathname.endsWith("/users") && !url.searchParams.has("since"))
            return Response.json(
              Array.from({ length: 100 }, (_, i) => ({
                id: i + 1,
                type: "User",
                login: `first-${i}`,
              })),
              {
                headers: { link: `<${API}/users?since=100&per_page=100>; rel="next"` },
              },
            );
          if (url.pathname.endsWith("/users") && url.searchParams.get("since") === "100")
            return Response.json(
              ["Former", "missing-state", "denied", "renamed", "other"].map((login, i) => ({
                id: 101 + i,
                login,
                type: "User",
                email: "email-only@example.com",
              })),
            );
          if (url.pathname.endsWith("/Former"))
            return Response.json({
              login: "Former",
              type: "User",
              suspended_at: "2026-01-01T00:00:00Z",
            });
          if (url.pathname.endsWith("/missing-state"))
            return Response.json({ login: "missing-state", type: "User" });
          if (url.pathname.endsWith("/renamed"))
            return Response.json({ login: "replacement", type: "User", suspended_at: null });
          return Response.json({}, { status: 403 });
        },
        { preconnect: fetch.preconnect },
      ),
    );
    try {
      const csv = await (await download("ghes", "server-org", kind, "csv")).text();
      const rows = parse(csv, { columns: true });
      expect(rows[0]).toMatchObject({
        ghes_username: "Former",
        decision: "map",
        suggestion: "Map to @Former (suspended)",
      });
      expect(rows).toHaveLength(logins.length);
      for (const row of rows.slice(1))
        expect(row).toMatchObject({ ghes_username: "", decision: "" });
      expect(requests.every((url) => url.startsWith(`${API}/users`))).toBe(true);
      expect(requests).toHaveLength(6);
      expect(listIdentityMappings(API, "server-org")).toEqual([]);
      expect(await upload("ghes", "server-org", kind, csv)).toHaveProperty("success");
    } finally {
      fake.mockRestore();
    }
  });

  test.each([
    "https://other.example/api/v3/users?since=1",
    `${API}/orgs?since=1`,
    `${API}/users?since=0`,
  ])("refuses an out-of-scope or stalled user cursor %s", async (next) => {
    seedProfile(
      ["platform/allowed/a"],
      [{ people: { kind: "exact", records: [person("alice")] }, teams: missing }],
    );
    const requests: string[] = [];
    const fake = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async (input: Parameters<typeof fetch>[0]) => {
          requests.push(String(input));
          return Response.json([{ id: 1, login: "other", type: "User" }], {
            headers: { link: `<${next}>; rel="next"` },
          });
        },
        { preconnect: fetch.preconnect },
      ),
    );
    try {
      const rows = parse(await (await download("ghes", "server-org", kind, "csv")).text(), {
        columns: true,
      });
      expect(rows[0]).toMatchObject({ ghes_username: "" });
      expect(requests).toHaveLength(1);
    } finally {
      fake.mockRestore();
    }
  });

  test("downloads only undecided identities in authorized nested namespaces and imports partial opaque references in scope", async () => {
    const opaque = person("hidden");
    const alice = person("alice");
    const admin = person("admin");
    const decided = person("decided");
    seedProfile(
      ["platform/allowed/child/repo", "platform/elsewhere/repo"],
      [
        {
          people: { kind: "at-least", records: [alice, opaque, admin, decided] },
          teams: {
            kind: "exact",
            records: [
              {
                sourceIdentity: mappingKey("https://gitlab.example/api/v4", "tools"),
                displayName: "Tools",
              },
            ],
          },
        },
        { people: { kind: "exact", records: [person("denied")] }, teams: missing },
      ],
    );
    saveIdentityMappings(API, "other-org", kind, [
      { sourceIdentity: decided.sourceIdentity, targetLogin: "approved" },
    ]);
    const requests: unknown[] = [];
    const client = spyOn(targets, "getMigrationTargetClient").mockImplementation((target) => {
      expect(target.apiUrl).toBe(API);
      return {
        users: {
          getByUsername: async ({ username }: { username: string }) => ({
            data: { login: username, type: "User", suspended_at: null },
          }),
          list: async (args: unknown) => {
            requests.push(args);
            return {
              headers: {},
              data: [
                { login: "Alice", type: "User" },
                { login: "admin", type: "User" },
                { login: "hidden", type: "Organization" },
              ],
            };
          },
        },
        teams: {
          list: async (args: unknown) => {
            requests.push(args);
            return { data: [{ slug: "tools" }] };
          },
        },
      } as never;
    });
    try {
      expect(await (await download("ghes", "server-org", kind, "summary")).json()).toEqual({
        status: "at-least",
        count: 3,
        reserved: 1,
      });
      const response = await download("ghes", "server-org", kind, "csv");
      expect(response.headers.get("content-disposition")).toBe(
        'attachment; filename="draft-mappings-ghes.example.com-server-org-gitlab.csv"',
      );
      const csv = await response.text();
      expect(csv).not.toMatch(/elsewhere|denied|context|example\.com|decided/);
      const rows = parse(csv);
      expect(rows[1]).toEqual(["GitLab · gitlab.example", "alice", "Alice", "map"]);
      expect(rows[2]).toEqual(["GitLab · gitlab.example", "hidden", "", ""]);
      expect(rows[3]![2]).toBe("");
      const edited = csv.replace("hidden,,", "hidden,new-login,");
      expect(await upload("ghes", "server-org", kind, edited)).toEqual({
        success: "Saved 2 mappings. 1 left undecided.",
      });
      expect(decisions("server-org", kind)[opaque.sourceIdentity]).toEqual([
        "new-login",
        "map",
        "approved",
      ]);
      expect(decisions("server-org", kind)[admin.sourceIdentity]).toBeUndefined();
      const teamCsv = await (await download("ghes", "server-org", `${kind}:team`, "csv")).text();
      expect(parse(teamCsv)[1]).toEqual([
        "GitLab · gitlab.example",
        "tools",
        "server-org",
        "tools",
        "map",
      ]);
      expect(requests).toEqual([{ per_page: 100 }, { org: "server-org", per_page: 100 }]);
    } finally {
      client.mockRestore();
    }
  });
  test("home counts GHES decisions per instance and downloads the same scoped draft offline", async () => {
    seedProfile(
      ["platform/allowed/a", "platform/allowed/b", "platform/outside/c"],
      [
        {
          people: { kind: "exact", records: [person("shared"), person("missing")] },
          teams: missing,
        },
        { people: { kind: "exact", records: [person("shared")] }, teams: missing },
        { people: { kind: "exact", records: [person("outside")] }, teams: missing },
      ],
    );
    saveIdentityMappings(API, "server-org", kind, [
      { sourceIdentity: mappingKey(api, "shared"), targetLogin: "mapped" },
    ]);
    const client = spyOn(targets, "getMigrationTargetClient").mockImplementation(() => {
      throw new Error("Unexpected provider client");
    });
    try {
      const summary = homeSummary({ authEnabled: false } as App.Locals);
      expect(summary.profile).toEqual({ sources: 1, people: 3, status: "exact" });
      expect(summary.mapping).toMatchObject({ mapped: 1, missing: 1, teams: 0 });
      expect(summary.mapping?.exports).toHaveLength(2);
      for (const { href } of summary.mapping?.exports ?? []) {
        const url = new URL(href, "http://localhost");
        const response = await GET({ url, locals: { authEnabled: false } } as never);
        expect(parse(await response.text())).toEqual([
          ["source", "source_username", "ghes_username", "decision"],
          ["GitLab · gitlab.example", "missing", "", ""],
        ]);
        expect(() =>
          GET({ url, locals: { authEnabled: true, user: { role: "operator" } } } as never),
        ).toThrow(expect.objectContaining({ status: 403 }));
      }
      expect(client).not.toHaveBeenCalled();
      saveIdentityMappings(API, "server-org", kind, [
        { sourceIdentity: mappingKey(api, "missing"), targetLogin: "mapped" },
      ]);
      saveIdentityMappings(API, "server-org", `${kind}:team`, [
        { sourceIdentity: mappingKey(api, "ops"), targetLogin: "ops" },
      ]);
      expect(homeSummary({ authEnabled: false } as App.Locals).mapping).toEqual({
        mapped: 2,
        status: "exact",
        missing: 0,
        teams: 1,
        exports: [],
      });
    } finally {
      client.mockRestore();
    }
  });

  test("home shows only the operator's granted counts and omits export links", () => {
    seedProfile(
      ["platform/allowed/direct", "platform/allowed/child/private"],
      [
        { people: { kind: "exact", records: [person("direct")] }, teams: missing },
        { people: { kind: "exact", records: [person("private")] }, teams: missing },
      ],
      "gitlab",
      api,
      "platform/allowed",
    );
    process.env.GITLAB_SOURCE_TOKEN = "self";
    process.env.GITLAB_CLOUD_SOURCE_TOKEN = "cloud";
    const cloudApi = "https://gitlab.com/api/v4";
    seedProfile(
      ["platform/allowed/direct"],
      [
        {
          people: {
            kind: "exact",
            records: [person("cloud-only", mappingKey(cloudApi, "cloud-only"))],
          },
          teams: missing,
        },
      ],
      "gitlab",
      cloudApi,
      "platform/allowed",
      "cloud-report",
    );
    const db = getDb();
    const user =
      db.query(`INSERT INTO app_users (id, username, password_hash, role, created_at, updated_at)
      VALUES (?, ?, 'hash', ?, 'now', 'now')`);
    user.run("admin", "admin", "admin");
    user.run("operator", "operator", "operator");
    assignGrant("admin", "operator", {
      sourceProvider: "gitlab",
      sourceApiUrl: api,
      namespace: "platform/allowed",
      targetProfileId: "ghes",
      targetOrg: "server-org",
      canMigrate: false,
    });
    const job = db.query(`INSERT INTO migrations
      (id, state, source_provider, source_api_url, source_org, source_repo,
       target_profile_id, target_platform, target_api_url, target_org, target_repo, started_at)
      VALUES (?, ?, 'gitlab', ?, ?, 'direct', 'ghes', 'ghes', ?, 'server-org', 'direct', '2026-01-01')`);
    job.run("queued", "queued", api, "platform/allowed", API);
    job.run("running", "running", api, "platform/allowed", API);
    job.run("outside", "cancelling", api, "platform/outside", API);
    expect(homeSummary({ authEnabled: false } as App.Locals).activeMigrations).toBe(2);
    expect(
      homeSummary({ authEnabled: true, user: { id: "operator", role: "operator" } } as App.Locals),
    ).toMatchObject({
      profile: { sources: 1, people: 1 },
      mapping: { mapped: 0, missing: 1, teams: 0, exports: [] },
      canExport: false,
      activeMigrations: 1,
    });
  });

  test.each([
    ["unavailable", [{ people: missing, teams: missing }], 0],
    ["at-least", [{ people: { kind: "at-least", records: [person("known")] }, teams: missing }], 1],
    ["exact", [{ people: { kind: "exact", records: [] }, teams: missing }], 0],
  ] as const)("home preserves %s identity evidence", (status, rows, count) => {
    seedProfile(
      ["platform/allowed/repo"],
      rows.map(({ people, teams }) => ({
        people:
          people.kind === "unavailable" ? people : { ...people, records: [...people.records] },
        teams,
      })),
    );
    const summary = homeSummary({ authEnabled: false } as App.Locals);
    expect(summary.profile).toMatchObject({ status, people: count });
    expect(summary.mapping).toMatchObject({ status, missing: count });
    expect(summary.mapping?.exports.length).toBe(count ? 2 : 0);
    if (count) {
      saveIdentityMappings(API, "server-org", kind, [
        { sourceIdentity: mappingKey(api, "known"), targetLogin: "mapped" },
      ]);
      expect(homeSummary({ authEnabled: false } as App.Locals).mapping).toMatchObject({
        status: "at-least",
        mapped: 1,
        missing: 0,
      });
    }
  });

  test("home uses saved ready-to-invite statuses without a GHES destination", () => {
    delete process.env.GHES_TARGET_URL;
    const cloud = "https://api.github.com";
    saveIdentityMappings(cloud, "cloud-org", "mannequin-login", [
      { sourceIdentity: "alice", targetLogin: "alice" },
      { sourceIdentity: "bob", targetLogin: "bob" },
    ]);
    saveReclaimObservations(
      new Map(
        listIdentityMappings(cloud, "cloud-org").map((mapping) => [
          mapping,
          mapping.sourceIdentity === "alice"
            ? { text: "Ready to invite", ready: "alice" }
            : { text: "Mapped · ready to invite after import" },
        ]),
      ),
      new Date().toISOString(),
    );
    expect(homeSummary({ authEnabled: false } as App.Locals)).toMatchObject({
      mapping: null,
      readyToInvite: 1,
      activeMigrations: 0,
    });
  });

  test("unavailable evidence differs from measured empty evidence", async () => {
    seedProfile(
      ["platform/allowed/repo"],
      [{ people: missing, teams: { kind: "exact", records: [] } }],
    );
    const summary = async (sourceKind: string) =>
      (await download("ghes", "server-org", sourceKind, "summary")).json();
    expect(await summary(kind)).toEqual({ status: "unavailable", count: null, reserved: null });
    expect(await summary(`${kind}:team`)).toEqual({ status: "exact", count: 0, reserved: 0 });
  });
});

test("downloads one origin and refuses to import its logins into target-only scope", async () => {
  const origin = "https://gitlab.example";
  const target = "https://api.github.com";
  const kind = "mannequin-login";
  for (const [api, targetLogin] of [
    [origin, "alice"],
    ["", "other"],
  ] as const)
    saveIdentityMappings(
      target,
      "cloud-org",
      kind,
      [{ sourceIdentity: api ? "ghost" : "other-ghost", targetLogin }],
      null,
      api,
    );
  const url = new URL(
    "http://localhost/mannequins/export?target=ghec&org=cloud-org&sourceKind=mannequin-login",
  );
  url.searchParams.set("csvOrigin", origin);
  const csv = await (await GET({ url, locals: { authEnabled: false } } as never)).text();
  expect(csv).toBe(
    "source_identity,target_username,source_origin\nghost,alice,https://gitlab.example\n",
  );
  expect(await upload("ghec", "cloud-org", kind, csv)).toMatchObject({ status: 400 });
  expect(await upload("ghec", "cloud-org", kind, csv, origin)).toMatchObject({
    success: "Saved mapping for ghost.",
  });
  expect(await (await download("ghec", "cloud-org", kind)).text()).toBe(
    "source_identity,target_username\nother-ghost,other\n",
  );
});

test.each([
  [
    "GITLAB_SOURCE_URL",
    "https://gitlab.example/api/v4",
    "https://gitlab.example",
    "GitLab Self-Managed",
  ],
  ["GITLAB_CLOUD_SOURCE_TOKEN", "cloud", "https://gitlab.com", "GitLab.com"],
  [
    "BITBUCKET_SOURCE_URL",
    "https://bitbucket.example",
    "https://bitbucket.example",
    "Bitbucket Data Center",
  ],
  ["BITBUCKET_CLOUD_SOURCE_TOKEN", "cloud", "https://api.bitbucket.org", "Bitbucket Cloud"],
] as const)("labels CSV imports from %s at %s", async (setting, api, origin, edition) => {
  process.env[setting] = api;
  const csv = `source_identity,target_username,source_origin\nghost,alice,${origin}\n`;
  expect(await upload("ghec", "cloud-org", "mannequin-login", csv, origin)).toEqual({
    success: "Saved mapping for ghost.",
  });
  expect(listIdentityMappings("https://api.github.com", "cloud-org")).toMatchObject([
    { sourceOrigin: origin, sourceLabel: `${edition} · ${new URL(origin).host}` },
  ]);
  const summary = await load({
    url: new URL("http://localhost/mannequins?target=ghec"),
    locals: { authEnabled: false },
  } as never);
  expect(summary).toMatchObject({
    identityMappings: [
      { sourceOrigin: origin, sourceOriginLabel: `${edition} · ${new URL(origin).host}` },
    ],
  });
  expect(await upload("ghec", "cloud-org", "mannequin-login", csv)).toMatchObject({ status: 400 });
});

test("target-only CSV mappings remain unlabelled", async () => {
  const csv = "source_identity,target_username\nM_1,alice\n";
  expect(await upload("ghec", "cloud-org", "mannequin-id", csv)).toEqual({
    success: "Saved mapping for M_1.",
  });
  const [mapping] = listIdentityMappings("https://api.github.com", "cloud-org");
  expect(mapping).toMatchObject({ sourceOrigin: "", sourceIdentity: "M_1" });
  expect(mapping?.sourceLabel).toBeUndefined();
  const summary = await load({
    url: new URL("http://localhost/mannequins?target=ghec"),
    locals: { authEnabled: false },
  } as never);
  expect(summary).toMatchObject({
    identityMappings: [{ sourceOrigin: "", sourceOriginLabel: null }],
  });
});
