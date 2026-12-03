import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { authStore } from "$lib/server/core/auth/schema";
import { closeStore, getDb, initStore } from "$lib/server/core/db";
import {
  assignGrant,
  configuredGrantSource,
  type Grant,
  grantsForSource,
  listAdminGrants,
  listGrants,
  revokeGrant,
} from "./grants";
import { changeCatalogTarget, requireTargetConnection, targetConnections } from "./target-catalog";

const cloud: Grant = {
  sourceProvider: "github",
  sourceApiUrl: "https://api.github.com",
  namespace: "team",
  targetProfileId: "ghec",
  targetOrg: "landing",
  canMigrate: false,
};
const gitlab: Grant = {
  ...cloud,
  sourceProvider: "gitlab",
  sourceApiUrl: "https://gitlab.example/api/v4",
};
const bitbucket: Grant = {
  ...cloud,
  sourceProvider: "bitbucket-server",
  sourceApiUrl: "https://bb.example/rest/api/1.0",
};
const server: Grant = {
  ...bitbucket,
  targetProfileId: "enterprise",
  targetOrg: "on-prem",
  canMigrate: true,
};
const settings = {
  BITBUCKET_CLOUD_SOURCE_TOKEN: "",
  BITBUCKET_CLOUD_SOURCE_WORKSPACE: "team",
  GHEC_TARGET_ORGS: "landing,other",
  GHES_TARGET_URL: "https://ghes.example/api/v3",
  GHES_TARGET_ID: "enterprise",
  GHES_TARGET_ORGS: "on-prem",
  GITLAB_SOURCE_URL: "https://gitlab.example",
  GITLAB_SOURCE_TOKEN: "",
  GITLAB_CLOUD_SOURCE_TOKEN: "",
  BITBUCKET_SOURCE_URL: "https://bb.example",
};
const original = new Map(Object.keys(settings).map((key) => [key, process.env[key]]));

beforeEach(() => {
  Object.assign(process.env, settings);
  initStore(":memory:", [authStore]);
  const insert =
    getDb().query(`INSERT INTO app_users (id, username, password_hash, role, created_at, updated_at)
    VALUES (?, ?, 'hash', ?, 'now', 'now')`);
  for (const id of ["admin", "alice", "bob"])
    insert.run(id, id, id === "admin" ? "admin" : "operator");
});
afterEach(() => {
  closeStore();
  for (const [key, value] of original)
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
});

describe("exact operator grants", () => {
  test("switching edition invalidates grants even for identical namespace strings", () => {
    assignGrant("admin", "alice", bitbucket);
    process.env.BITBUCKET_CLOUD_SOURCE_TOKEN = "cloud";
    const hosted = {
      ...bitbucket,
      sourceApiUrl: "https://api.bitbucket.org/2.0",
      canMigrate: true,
    };
    expect(listGrants("alice")).toEqual([]);
    assignGrant("admin", "alice", hosted);
    expect(() =>
      assignGrant("admin", "alice", { ...hosted, namespace: "TEAM", canMigrate: false }),
    ).toThrow();
    const appliance = { ...hosted, targetProfileId: "enterprise", targetOrg: "on-prem" };
    const grants = () => grantsForSource("alice", "bitbucket-server", hosted.sourceApiUrl, "team");
    expect(grants()).toMatchObject([hosted]);
    assignGrant("admin", "alice", appliance);
    expect(grants()).toHaveLength(2);
    expect(grants()).toEqual(expect.arrayContaining([expect.objectContaining(appliance)]));
    process.env.BITBUCKET_CLOUD_SOURCE_WORKSPACE = "moved";
    expect(listGrants("alice")).toEqual([]);
  });
  test("simultaneous GitLab connections retain independent grants for the same namespace", () => {
    process.env.GITLAB_SOURCE_TOKEN = "self";
    process.env.GITLAB_CLOUD_SOURCE_TOKEN = "cloud";
    const hosted = { ...gitlab, sourceApiUrl: "https://gitlab.com/api/v4", canMigrate: true };
    assignGrant("admin", "alice", gitlab);
    assignGrant("admin", "alice", hosted);
    expect(grantsForSource("alice", "gitlab", gitlab.sourceApiUrl, "team")).toMatchObject([gitlab]);
    expect(grantsForSource("alice", "gitlab", hosted.sourceApiUrl, "team")).toMatchObject([hosted]);
    delete process.env.GITLAB_SOURCE_TOKEN;
    expect(grantsForSource("alice", "gitlab", gitlab.sourceApiUrl, "team")).toEqual([]);
    expect(grantsForSource("alice", "gitlab", hosted.sourceApiUrl, "team")).toMatchObject([hosted]);
  });

  test("listed targets are independent of environment defaults, connection-specific, and never imply grants or credential scope", () => {
    const connection = targetConnections().find((c) => c.id === "enterprise")!;
    expect(() => changeCatalogTarget("admin", connection.key, "new-target", true)).toThrow(
      "configuration",
    );
    process.env.GHES_TARGET_ORGS = "";
    changeCatalogTarget("admin", connection.key, "new-target", true);
    expect(listGrants("alice")).toEqual([]);
    expect(() => changeCatalogTarget("admin", connection.key, "NEW-target", true)).toThrow(
      "already listed",
    );
    expect(() => changeCatalogTarget("admin", connection.key, "on-prem", false)).toThrow(
      "Only organizations",
    );
    expect(() => assignGrant("admin", "alice", { ...cloud, targetOrg: "new-target" })).toThrow();
    const exact = { ...server, targetOrg: "new-target" };

    assignGrant("admin", "alice", { ...exact, canMigrate: false });
    expect(() => changeCatalogTarget("admin", connection.key, "new-target", false)).toThrow(
      "Remove user mappings",
    );
    expect(listGrants("alice")).toMatchObject([
      { targetProfileId: "enterprise", targetOrg: "new-target", canMigrate: false },
    ]);
    process.env.GHES_TARGET_URL = "https://elsewhere.example";
    expect(() => requireTargetConnection(connection.key)).toThrow("changed");
    expect(targetConnections().flatMap((c) => c.entries.map((e) => e.org))).not.toContain(
      "new-target",
    );
    expect(listGrants("alice")).toEqual([]);
    process.env.GHES_TARGET_URL = settings.GHES_TARGET_URL;
    revokeGrant("admin", listAdminGrants("alice")[0]!.id);
    process.env.GHES_TARGET_ORGS = "";
    assignGrant("admin", "bob", exact);
    expect(listGrants("bob")).toMatchObject([exact]);
    revokeGrant("admin", listAdminGrants("bob")[0]!.id);
    changeCatalogTarget("admin", connection.key, "new-target", false);
    expect(requireTargetConnection(connection.key).entries).toEqual([]);
  });

  test("isolates users, provider, instance and group path across all four supported routes", () => {
    const subgroup = { ...gitlab, namespace: "team/child" };
    assignGrant("admin", "alice", gitlab);
    assignGrant("admin", "alice", bitbucket);
    assignGrant("admin", "bob", subgroup);
    assignGrant("admin", "bob", cloud);
    assignGrant("admin", "bob", { ...server, namespace: "OPS" });
    expect(listGrants("alice")).toMatchObject([bitbucket, gitlab]);
    expect(listGrants("bob")).toHaveLength(3);
    expect(grantsForSource("alice", "gitlab", gitlab.sourceApiUrl, "team/child")).toEqual([]);
    expect(grantsForSource("bob", "gitlab", gitlab.sourceApiUrl, "team")).toEqual([]);
    expect(grantsForSource("alice", "gitlab", "https://elsewhere.example/api/v4", "team")).toEqual(
      [],
    );
    expect(grantsForSource("alice", "github", cloud.sourceApiUrl, "team")).toEqual([]);
    expect(grantsForSource("bob", "bitbucket-server", server.sourceApiUrl, "OPS")).toMatchObject([
      { canMigrate: true },
    ]);
  });

  test("restricts assignments to active named operators, configured supported routes and literal namespaces", () => {
    for (const invalid of [
      { ...cloud, targetProfileId: server.targetProfileId, targetOrg: server.targetOrg },
      { ...cloud, targetOrg: "unknown" },
      { ...cloud, targetProfileId: "" },
      { ...gitlab, namespace: "team/*" },
      { ...gitlab, namespace: "team%2fother" },
      { ...gitlab, sourceApiUrl: "https://other.example/api/v4" },
    ])
      expect(() => assignGrant("admin", "bob", invalid)).toThrow();
    expect(() => assignGrant("alice", "bob", cloud)).toThrow();
    expect(() => assignGrant("admin", "admin", cloud)).toThrow();
    expect(() => assignGrant("admin", "absent", cloud)).toThrow();
    getDb().run("UPDATE app_users SET is_active = 0 WHERE id = 'bob'");
    expect(() => assignGrant("admin", "bob", cloud)).toThrow();
    expect(listAdminGrants()).toEqual([]);
  });

  test.each([
    ["GitLab.com", "https://gitlab.com", "https://gitlab.com/api/v4"],
    ["self-managed GitLab", "https://gitlab.example", "https://gitlab.example/api/v4"],
  ])(
    "a %s-to-GHES grant is exact to its source, namespace and destination",
    (_edition, configured, sourceApiUrl) => {
      process.env.GITLAB_SOURCE_URL = configured;
      const ghes: Grant = {
        ...gitlab,
        sourceApiUrl,
        targetProfileId: server.targetProfileId,
        targetOrg: server.targetOrg,
        canMigrate: true,
      };
      assignGrant("admin", "alice", ghes);
      expect(listGrants("alice")).toMatchObject([ghes]);
      const grants = (url: string, namespace: string) =>
        grantsForSource("alice", "gitlab", url, namespace);
      expect(grants(sourceApiUrl, "team")).toMatchObject([
        { targetProfileId: "enterprise", targetOrg: "on-prem", canMigrate: true },
      ]);
      // A GHES grant never implies the GHEC route, another instance or a sibling group.
      expect(grants(sourceApiUrl, "team").some((g) => g.targetProfileId === "ghec")).toBe(false);
      const otherEdition =
        sourceApiUrl === "https://gitlab.com/api/v4"
          ? "https://gitlab.example/api/v4"
          : "https://gitlab.com/api/v4";
      expect(grants(otherEdition, "team")).toEqual([]);
      expect(grants(sourceApiUrl, "team-other")).toEqual([]);
      expect(grantsForSource("bob", "gitlab", sourceApiUrl, "team")).toEqual([]);
      expect(() => assignGrant("admin", "bob", { ...ghes, sourceApiUrl: otherEdition })).toThrow();
    },
  );

  test("multiple destinations never remap a shared route; revoke only the named assignment", () => {
    assignGrant("admin", "alice", cloud);
    expect(() => assignGrant("admin", "alice", { ...cloud, canMigrate: true })).toThrow();
    assignGrant("admin", "bob", { ...cloud, canMigrate: true });
    const [first, second] = listAdminGrants();
    assignGrant("admin", "alice", { ...cloud, targetOrg: "other" });
    revokeGrant("admin", first!.id);
    expect(listGrants("alice")).toMatchObject([{ targetOrg: "other", canMigrate: false }]);
    expect(listGrants("bob")[0]?.canMigrate).toBe(true);
    revokeGrant("admin", second!.id);
    expect(
      getDb()
        .query(
          "SELECT actor_user_id, target_user_id, action, resource_id, metadata FROM audit_events ORDER BY id",
        )
        .all(),
    ).toEqual([
      expect.objectContaining({
        action: "grant.assigned",
        actor_user_id: "admin",
        target_user_id: "alice",
        resource_id: first!.id,
      }),
      expect.objectContaining({ action: "grant.assigned", target_user_id: "bob" }),
      expect.objectContaining({ action: "grant.assigned", target_user_id: "alice" }),
      expect.objectContaining({
        action: "grant.revoked",
        actor_user_id: "admin",
        target_user_id: "alice",
        resource_id: first!.id,
        metadata: expect.stringContaining("landing"),
      }),
      expect.objectContaining({ action: "grant.revoked", target_user_id: "bob" }),
    ]);
  });

  test("fails closed when source, destination, or user eligibility changes", () => {
    assignGrant("admin", "alice", server);
    for (const [key, value] of [
      ["GHES_TARGET_URL", "https://elsewhere.example/api/v3"],
      ["GHES_TARGET_ORGS", ""],
      ["BITBUCKET_SOURCE_URL", "https://replacement.example"],
    ] as const) {
      process.env[key] = value;
      expect(listGrants("alice")).toEqual([]);
      expect(
        grantsForSource("alice", server.sourceProvider, server.sourceApiUrl, server.namespace),
      ).toEqual([]);
      process.env[key] = settings[key];
    }
    expect(listGrants("alice")).toMatchObject([server]);
    for (const update of ["is_active = 0", "role = 'admin'", "must_change_password = 1"]) {
      getDb().run(`UPDATE app_users SET ${update} WHERE id = 'alice'`);
      expect(listGrants("alice")).toEqual([]);
      getDb().run(
        "UPDATE app_users SET is_active = 1, role = 'operator', must_change_password = 0 WHERE id = 'alice'",
      );
    }
  });
});

describe("configured grant source per provider", () => {
  test("each provider reads its own server-configured source URL", () => {
    const keys = ["GITHUB_SOURCE_URL", "GITLAB_SOURCE_URL", "BITBUCKET_SOURCE_URL"];
    const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
    process.env.GITHUB_SOURCE_URL = "https://ghes.example.com/api/v3";
    process.env.GITLAB_SOURCE_URL = "https://gitlab.example.com";
    process.env.BITBUCKET_SOURCE_URL = "https://bitbucket.example.com";
    try {
      expect(configuredGrantSource("github")).toBe("https://ghes.example.com/api/v3");
      expect(configuredGrantSource("gitlab")).toBe("https://gitlab.example.com/api/v4");
      expect(configuredGrantSource("bitbucket-server")).toBe(
        "https://bitbucket.example.com/rest/api/1.0",
      );
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});
