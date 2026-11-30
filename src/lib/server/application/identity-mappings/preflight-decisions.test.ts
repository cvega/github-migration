import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { listAuditEvents } from "$lib/server/core/auth/audit";
import { closeStore, getDb, initStore } from "$lib/server/core/db";
import {
  getSameDirectory,
  listGroupApprovals,
  recordPreflightIdentity,
} from "$lib/server/migrate/database/identity-groups";
import { listIdentityMappings } from "$lib/server/migrate/database/identity-mappings";
import { sourceIdentityRef } from "$lib/server/migrate/source-identity";
import { DOMAIN_STORES } from "$lib/server/schemas";
import { approveIdentityGroup, decideIdentity, saveSameDirectory } from "./preflight-decisions";

const keys = ["GHES_TARGET_API_URL", "GHES_TARGET_ORG", "GH_TARGET_ORG"] as const;
const original = new Map(keys.map((key) => [key, process.env[key]]));
const api = "https://ghes.example/api/v3";
const USER = "ghe-migrator:bitbucket-server";
const TEAM = "ghe-migrator:bitbucket-server:team";
const user = (login: string) => `https://bitbucket.example/users/${login}`;
const team = (name: string) => `https://bitbucket.example/admin/groups/view?name=${name}#PROF01`;
const casey = { authEnabled: true, user: { id: "u1", username: "casey" } } as App.Locals;
const robin = { authEnabled: true, user: { id: "u2", username: "robin" } } as App.Locals;
const scope = { targetProfileId: "ghes", targetOrg: "acme" };

beforeEach(() => {
  initStore(":memory:", [...DOMAIN_STORES]);
  getDb().run(`INSERT INTO app_users (id, username, password_hash, role, created_at, updated_at)
    VALUES ('u1', 'casey', 'inert', 'admin', '2026-01-01', '2026-01-01'),
           ('u2', 'robin', 'inert', 'admin', '2026-01-01', '2026-01-01')`);
  process.env.GHES_TARGET_API_URL = "https://ghes.example";
  process.env.GHES_TARGET_ORG = "acme,other";
  process.env.GH_TARGET_ORG = "cloud-org";
});
afterEach(() => {
  closeStore();
  for (const key of keys) {
    const value = original.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function pending(
  sourceKind: string,
  sourceIdentity: string,
  group: Parameters<typeof recordPreflightIdentity>[0]["group"],
  proposedLogin: string | null,
  targetOrg = "acme",
) {
  recordPreflightIdentity({
    targetApiUrl: api,
    targetOrg,
    sourceKind,
    sourceIdentity,
    group,
    proposedLogin,
  });
  return sourceIdentityRef(sourceKind, sourceIdentity);
}

function saved(targetOrg = "acme") {
  return listIdentityMappings(api, targetOrg).map(
    ({ sourceIdentity, targetLogin, decision, approvedBy }) => ({
      sourceIdentity,
      targetLogin,
      decision,
      approvedBy,
    }),
  );
}

describe("approving a group", () => {
  test("records who approved it and applies only that group's pending proposals", () => {
    const alee = pending(USER, user("alee"), "deactivated", "alee-bitbucket");
    pending(USER, user("jsmith"), "same-email", "jsmith");
    const { data, init } = approveIdentityGroup(casey, { ...scope, group: "deactivated" });
    expect(init).toBeUndefined();
    expect(data).toEqual({
      group: "deactivated",
      approvedBy: "casey",
      decided: [
        {
          ref: alee,
          decision: { decision: "separate", target: "alee-bitbucket", approvedBy: "casey" },
        },
      ],
    });
    expect(saved()).toEqual([
      {
        sourceIdentity: user("alee"),
        targetLogin: "alee-bitbucket",
        decision: "separate",
        approvedBy: "casey",
      },
      { sourceIdentity: user("jsmith"), targetLogin: null, decision: "map", approvedBy: null },
    ]);
    const [event] = listAuditEvents();
    expect(event).toMatchObject({
      action: "migration.identity_group_approved",
      resourceId: "deactivated",
      actorUsername: "casey",
    });
    expect(JSON.stringify(event)).not.toContain("alee");
  });

  test("a second approval changes nothing: the record keeps the first administrator", () => {
    pending(USER, user("jsmith"), "same-email", "jsmith");
    approveIdentityGroup(casey, { ...scope, group: "same-email" });
    pending(USER, user("pkumar"), "same-email", "pkumar");
    const { data } = approveIdentityGroup(robin, { ...scope, group: "same-email" });
    expect(data).toMatchObject({ approvedBy: "casey" });
    expect(saved().map((row) => row.approvedBy)).toEqual(["casey", "casey"]);
  });

  test("a user group covers every organization; the team group only its own", () => {
    pending(USER, user("jsmith"), "same-email", "jsmith");
    pending(TEAM, team("release_managers"), "teams", "release_managers", "acme");
    pending(TEAM, team("release_managers"), "teams", "release_managers", "other");
    approveIdentityGroup(casey, { ...scope, group: "same-email" });
    approveIdentityGroup(casey, { ...scope, group: "teams" });
    expect(new Set(listGroupApprovals(api, "other").keys())).toEqual(new Set(["same-email"]));
    expect(saved("other")).toContainEqual({
      sourceIdentity: team("release_managers"),
      targetLogin: null,
      decision: "map",
      approvedBy: null,
    });
    expect(saved("acme")).toContainEqual({
      sourceIdentity: team("release_managers"),
      targetLogin: "release_managers",
      decision: "map",
      approvedBy: "casey",
    });
  });

  test.each([
    [
      "needs review, which proposes nothing",
      { ...scope, group: "needs-review" },
      "Choose a group that proposes a decision.",
    ],
    [
      "an unknown group",
      { ...scope, group: "everyone" },
      "Choose a group that proposes a decision.",
    ],
    [
      "a GHEC target",
      { targetProfileId: "ghec", targetOrg: "cloud-org", group: "same-email" },
      "Choose a configured GHES target and organization.",
    ],
    [
      "an organization that is not configured",
      { targetProfileId: "ghes", targetOrg: "elsewhere", group: "same-email" },
      "Choose a configured GHES target and organization.",
    ],
  ])("refuses %s", (_name, input, error) => {
    pending(USER, user("review"), "needs-review", null);
    const { data, init } = approveIdentityGroup(casey, input);
    expect(init?.status).toBe(400);
    expect(data).toEqual({ error });
    expect([...listGroupApprovals(api, "acme")]).toEqual([]);
    expect(listAuditEvents()).toEqual([]);
  });

  test("without dashboard sign-in the approval says so rather than naming nobody", () => {
    pending(USER, user("jsmith"), "same-email", "jsmith");
    const { data } = approveIdentityGroup({ authEnabled: false } as App.Locals, {
      ...scope,
      group: "same-email",
    });
    expect(data).toMatchObject({ approvedBy: "an unauthenticated administrator" });
  });
});

describe("deciding one name", () => {
  const decide = (locals: App.Locals, input: Record<string, unknown>) =>
    decideIdentity(locals, { ...scope, sourceKind: USER, ...input });

  test("saves the decision under the row's exact key and records who decided", () => {
    const ref = pending(USER, user("mlopez"), "needs-review", null);
    const { data } = decide(casey, {
      sourceRef: ref,
      decision: "separate",
      targetLogin: "mlopez-bitbucket",
    });
    expect(data).toEqual({
      ref,
      decision: { decision: "separate", target: "mlopez-bitbucket", approvedBy: "casey" },
    });
    expect(saved()).toEqual([
      {
        sourceIdentity: user("mlopez"),
        targetLogin: "mlopez-bitbucket",
        decision: "separate",
        approvedBy: "casey",
      },
    ]);
    // The decision keeps the group it came from.
    expect(listIdentityMappings(api, "acme")[0]?.evidenceGroup).toBe("needs-review");
    expect(listAuditEvents()).toMatchObject([{ action: "migration.identity_mappings_saved" }]);
  });

  test("overrides a group's decision only from the decision the page showed", () => {
    const ref = pending(USER, user("jsmith"), "same-email", "jsmith");
    approveIdentityGroup(casey, { ...scope, group: "same-email" });
    const stale = decide(robin, {
      sourceRef: ref,
      decision: "separate",
      targetLogin: "jsmith-bitbucket",
      previous: { login: "someone-else", decision: "map" },
    });
    expect(stale.data).toEqual({
      error: "The decision changed or was removed. Check the names again.",
    });
    const { data } = decide(robin, {
      sourceRef: ref,
      decision: "separate",
      targetLogin: "jsmith-bitbucket",
      previous: { login: "jsmith", decision: "map" },
    });
    expect(data).toMatchObject({ decision: { target: "jsmith-bitbucket", approvedBy: "robin" } });
    expect(saved()).toEqual([
      {
        sourceIdentity: user("jsmith"),
        targetLogin: "jsmith-bitbucket",
        decision: "separate",
        approvedBy: "robin",
      },
    ]);
    expect(listAuditEvents()[0]).toMatchObject({ action: "migration.identity_mapping_edited" });
  });

  test("saving never replaces a different decision someone saved meanwhile", () => {
    const ref = pending(USER, user("mlopez"), "needs-review", null);
    decide(casey, { sourceRef: ref, decision: "map", targetLogin: "mlopez" });
    const { data, init } = decide(robin, {
      sourceRef: ref,
      decision: "map",
      targetLogin: "someone",
    });
    expect(init?.status).toBe(400);
    expect(data).toEqual({ error: "A different target is already saved for mlopez." });
    expect(saved()[0]).toMatchObject({ targetLogin: "mlopez", approvedBy: "casey" });
  });

  test("a team is merged into an existing team and can never be kept separate", () => {
    const ref = pending(TEAM, team("release_managers"), "teams", "release_managers");
    const refused = decide(casey, {
      sourceKind: TEAM,
      sourceRef: ref,
      decision: "separate",
      targetLogin: "rm",
    });
    expect(refused.data).toEqual({ error: "GHES teams can only be merged into an existing team." });
    const merged = decide(casey, {
      sourceKind: TEAM,
      sourceRef: ref,
      decision: "map",
      targetLogin: "release-managers",
    });
    expect(merged.data).toMatchObject({
      decision: { decision: "map", target: "release-managers" },
    });
  });

  test.each([
    [
      "a reserved login to keep separate",
      { decision: "separate", targetLogin: "root" },
      400,
      "root is reserved on GitHub. Choose another login to keep separate.",
    ],
    ["a padded login", { decision: "map", targetLogin: " jsmith" }, 400, /whitespace/],
    [
      "a decision outside map and separate",
      { decision: "rename", targetLogin: "jsmith" },
      400,
      "Choose a listed name and a decision.",
    ],
    [
      "a mannequin kind",
      { sourceKind: "mannequin-login", decision: "map", targetLogin: "jsmith" },
      400,
      "Choose a listed name and a decision.",
    ],
    [
      "a malformed previous decision",
      { decision: "map", targetLogin: "jsmith", previous: { login: 1 } },
      400,
      "Choose a listed name and a decision.",
    ],
    [
      "a previous decision that is not an object",
      { decision: "map", targetLogin: "jsmith", previous: "map" },
      400,
      "Choose a listed name and a decision.",
    ],
    ["a missing login", { decision: "map" }, 400, "Choose a listed name and a decision."],
  ])("refuses %s and saves nothing", (_name, input, status, error) => {
    const ref = pending(USER, user("jsmith"), "needs-review", null);
    const { data, init } = decide(casey, { sourceRef: ref, ...input });
    expect(init?.status).toBe(status);
    expect("error" in data ? data.error : "").toMatch(error);
    expect(saved()).toEqual([
      { sourceIdentity: user("jsmith"), targetLogin: null, decision: "map", approvedBy: null },
    ]);
  });

  test("a ref that names no listed row in this scope is refused, never resolved elsewhere", () => {
    const ref = pending(TEAM, team("release_managers"), "teams", "release_managers", "other");
    const { data, init } = decide(casey, {
      sourceKind: TEAM,
      sourceRef: ref,
      decision: "map",
      targetLogin: "rm",
    });
    expect(init?.status).toBe(409);
    expect(data).toEqual({ error: "The name is no longer listed. Check the names again." });
    const outside = decideIdentity(casey, {
      targetProfileId: "ghec",
      targetOrg: "cloud-org",
      sourceKind: USER,
      sourceRef: ref,
      decision: "map",
      targetLogin: "rm",
    });
    expect(outside.data).toEqual({ error: "Choose a listed name and a decision." });
  });
});

describe("same directory form", () => {
  const form = (fields: Record<string, string>) => {
    const data = new FormData();
    for (const [key, value] of Object.entries(fields)) data.set(key, value);
    return data;
  };

  test("turns the statement on and off for one GHES instance and records who did", () => {
    expect(saveSameDirectory(form({ target: "ghes", sameDirectory: "on" }), casey)).toEqual({
      success:
        "Same directory is on for ghes.example. Approve the group in review before it maps anyone.",
    });
    expect(getSameDirectory(api)).toEqual({ enabled: true, updatedBy: "casey" });
    expect(saveSameDirectory(form({ target: "ghes", sameDirectory: "off" }), robin)).toEqual({
      success: "Same directory is off for ghes.example. Its pending names need review again.",
    });
    expect(getSameDirectory(api)).toEqual({ enabled: false, updatedBy: "robin" });
    expect(listAuditEvents().map((event) => event.action)).toEqual([
      "migration.identity_same_directory_set",
      "migration.identity_same_directory_set",
    ]);
  });

  test.each([
    ["a GHEC target", { target: "ghec", sameDirectory: "on" }],
    ["an unknown target", { target: "nope", sameDirectory: "on" }],
    ["a value that is neither on nor off", { target: "ghes", sameDirectory: "yes" }],
  ])("refuses %s", (_name, fields) => {
    expect(saveSameDirectory(form(fields), casey)).toMatchObject({
      status: 400,
      data: { error: "Choose a configured GHES target." },
    });
    expect(getSameDirectory(api).enabled).toBe(false);
  });
});
