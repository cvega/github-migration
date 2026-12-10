import { afterEach, beforeEach, expect, test } from "bun:test";
import { closeStore, getDb, initStore } from "$lib/server/core/db";
import { mappingKey } from "$lib/source/mapping-key";

import {
  approvePendingIdentityMapping,
  beginIdentityInvitation,
  discoverIdentityMapping,
  editIdentityMapping,
  findIdentityMapping,
  listIdentityMappings,
  listInstanceIdentityMappings,
  listOrganizationIdentityMappings,
  markIdentityInvitationSent,
  rejectIdentityInvitation,
  removeIdentityMapping,
  saveIdentityMappings,
} from "./identity-mappings";
import { migrateStore } from "./schema";

beforeEach(() => initStore(":memory:", [migrateStore]));
afterEach(closeStore);

test("keeps a GHES user decision for the whole instance and preserves it on rediscovery", () => {
  const mapping = {
    targetApiUrl: "https://ghes.example/api/v3",
    targetOrg: "target",
    sourceKind: "ghe-migrator:bitbucket-server",
    sourceIdentity: mappingKey("http://source/rest/api/1.0", "alice"),
    targetLogin: "octocat",
  };
  discoverIdentityMapping(
    mapping.targetApiUrl,
    mapping.targetOrg,
    mapping.sourceKind,
    mapping.sourceIdentity,
  );
  expect(approvePendingIdentityMapping(mapping)).toBe(true);
  discoverIdentityMapping(
    mapping.targetApiUrl,
    mapping.targetOrg,
    mapping.sourceKind,
    mapping.sourceIdentity,
  );
  expect(listIdentityMappings(mapping.targetApiUrl, mapping.targetOrg)).toMatchObject([
    { targetLogin: "octocat", status: "approved" },
  ]);
  // Rediscovery from another organization on the same instance finds the same decision.
  discoverIdentityMapping(
    mapping.targetApiUrl,
    "other",
    mapping.sourceKind,
    mapping.sourceIdentity,
  );
  expect(listIdentityMappings(mapping.targetApiUrl, "other")).toMatchObject([
    { targetOrg: null, targetLogin: "octocat", status: "approved" },
  ]);
  expect(listIdentityMappings("https://other.example/api/v3", mapping.targetOrg)).toEqual([]);
});

test("saves imports atomically without overwriting existing decisions", () => {
  const url = "https://ghes.example/api/v3";
  const kind = "ghe-migrator:bitbucket-server";
  saveIdentityMappings(url, "target", kind, [
    { sourceIdentity: mappingKey("https://source/rest/api/1.0", "a"), targetLogin: "one" },
  ]);
  expect(() =>
    saveIdentityMappings(url, "target", kind, [
      { sourceIdentity: mappingKey("https://source/rest/api/1.0", "b"), targetLogin: "two" },
      { sourceIdentity: mappingKey("https://source/rest/api/1.0", "a"), targetLogin: "other" },
    ]),
  ).toThrow("different target");
  expect(listIdentityMappings(url, "target")).toMatchObject([
    { sourceIdentity: mappingKey("https://source/rest/api/1.0", "a"), targetLogin: "one" },
  ]);
});

test("prevents duplicate or uncertain invitation submissions", () => {
  const mapping = {
    targetApiUrl: "https://api.github.com",
    targetOrg: "target",
    sourceIdentity: "M1",
    targetLogin: "octocat",
  };
  expect(beginIdentityInvitation(mapping)).toBe(true);
  expect(beginIdentityInvitation(mapping)).toBe(false);
  expect(listIdentityMappings(mapping.targetApiUrl, mapping.targetOrg)).toMatchObject([
    { status: "invitation_pending" },
  ]);
  rejectIdentityInvitation(mapping);
  expect(beginIdentityInvitation(mapping)).toBe(true);
  markIdentityInvitationSent(mapping);
  expect(beginIdentityInvitation(mapping)).toBe(false);
});

test("stores and lists only safe GHES source identities", () => {
  const api = "https://ghes.example/api/v3";
  const unsafe = "https://inert-user:inert-secret@source/users/alice?private_token=inert-token";
  expect(() => discoverIdentityMapping(api, "target", "ghe-migrator:gitlab", unsafe)).toThrow(
    "an unsafe GHES source identity",
  );
  expect(() =>
    discoverIdentityMapping(api, "target", "ghe-migrator:gitlab:team", "ftp://source/groups/a"),
  ).toThrow("an unsafe GHES source identity");
  // A value stored before this check is dropped at the read boundary, not shown or applied.
  const insert = getDb().prepare(
    `INSERT INTO migration_identity_mappings
     (target_api_url, target_org, source_kind, source_identity, target_login, status, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, '2026-01-01T00:00:00.000Z')`,
  );
  insert.run(api, "", "ghe-migrator:gitlab", unsafe, "octocat", "approved");
  insert.run(
    api,
    "target",
    "ghe-migrator:gitlab:team",
    `${mappingKey("https://source/rest/api/1.0", "a")}#x\u0007`,
    null,
    "unmapped",
  );
  insert.run(
    api,
    "",
    "ghe-migrator:gitlab",
    mappingKey("https://source/rest/api/1.0", "bob"),
    null,
    "unmapped",
  );
  insert.run(api, "target", "mannequin-login", "ghost", "octocat", "approved");
  expect(listIdentityMappings(api, "target").map((mapping) => mapping.sourceIdentity)).toEqual([
    mappingKey("https://source/rest/api/1.0", "bob"),
    "ghost",
  ]);
});

test("approves only a row that is still pending, never a decision recorded meanwhile", () => {
  const url = "https://ghes.example/api/v3";
  const kind = "ghe-migrator:gitlab";
  const pending = mappingKey("https://gitlab.example/api/v4", "pending");
  const differentLogin = mappingKey("https://gitlab.example/api/v4", "jsmith");
  const mapped = mappingKey("https://gitlab.example/api/v4", "alee");
  const removed = mappingKey("https://gitlab.example/api/v4", "gone");
  for (const key of [pending, differentLogin, mapped, removed])
    discoverIdentityMapping(url, "target", kind, key);
  // Recorded after the approver loaded the page: two maps and a removal.
  saveIdentityMappings(url, "target", kind, [
    { sourceIdentity: differentLogin, targetLogin: "jsmith-gitlab", decision: "map" },
    { sourceIdentity: mapped, targetLogin: "alee" },
  ]);
  expect(removeIdentityMapping(url, "target", kind, removed)).toBe(true);
  const approve = (sourceIdentity: string, targetLogin: string, targetOrg = "target") =>
    approvePendingIdentityMapping({
      targetApiUrl: url,
      targetOrg,
      sourceKind: kind,
      sourceIdentity,
      targetLogin,
    });
  expect(approve(differentLogin, "jsmith")).toBe(false);
  expect(approve(mapped, "alee")).toBe(false);
  // A removed row is not recreated by a stale approval.
  expect(approve(removed, "gone")).toBe(false);
  // A user decision covers the instance: approving from another organization decides the same row once.
  expect(approve(pending, "pending", "other")).toBe(true);
  expect(approve(pending, "pending")).toBe(false);
  expect(approve(pending, "someone-else")).toBe(false);
  expect(
    listIdentityMappings(url, "target").map(({ sourceIdentity, targetLogin, decision }) => ({
      sourceIdentity,
      targetLogin,
      decision,
    })),
  ).toEqual([
    { sourceIdentity: mapped, targetLogin: "alee", decision: "map" },
    { sourceIdentity: differentLogin, targetLogin: "jsmith-gitlab", decision: "map" },
    { sourceIdentity: pending, targetLogin: "pending", decision: "map" },
  ]);
  // An invitation in progress is never re-approved either.
  const invitation = { targetApiUrl: url, targetOrg: "target", sourceIdentity: "MDQ6VXNlcjE=" };
  expect(beginIdentityInvitation({ ...invitation, targetLogin: "octocat" })).toBe(true);
  expect(
    approvePendingIdentityMapping({
      ...invitation,
      sourceKind: "mannequin",
      targetLogin: "octocat",
    }),
  ).toBe(false);
});

test("saving a team creation twice cannot replace it with a merge", () => {
  const api = "https://ghes.example/api/v3";
  const kind = "ghe-migrator:gitlab:team";
  const row = {
    sourceIdentity: mappingKey("https://gitlab.example/api/v4", "ops"),
    targetLogin: "ops",
    decision: "create" as const,
  };
  saveIdentityMappings(api, "target", kind, [row]);
  saveIdentityMappings(api, "target", kind, [row]);
  expect(() => saveIdentityMappings(api, "target", kind, [{ ...row, decision: "map" }])).toThrow(
    "A different decision is already saved for ops.",
  );
  expect(listIdentityMappings(api, "target")).toMatchObject([{ decision: "create" }]);
});

test("edits a decision only from the login and decision the editor showed", () => {
  const url = "https://ghes.example/api/v3";
  const kind = "ghe-migrator:gitlab";
  const jsmith = mappingKey("https://gitlab.example/api/v4", "jsmith");
  saveIdentityMappings(url, "target", kind, [{ sourceIdentity: jsmith, targetLogin: "jsmith" }]);
  const change = {
    sourceIdentity: jsmith,
    targetLogin: "jsmith-gitlab",
    decision: "map" as const,
  };
  // A stale editor that shows the previous login changes nothing.
  expect(
    editIdentityMapping(url, "target", kind, change, { login: "stale", decision: "map" }),
  ).toBe(false);
  expect(
    editIdentityMapping(url, "target", kind, change, { login: "jsmith", decision: "map" }),
  ).toBe(true);
  expect(listIdentityMappings(url, "target")).toMatchObject([
    { targetLogin: "jsmith-gitlab", decision: "map", status: "approved" },
  ]);
});

test("rejects the removed user decision in SQLite", () => {
  expect(() =>
    getDb().run(
      `INSERT INTO migration_identity_mappings
       (target_api_url, target_org, source_kind, source_identity, target_login, decision, status, updated_at)
       VALUES ('https://ghes.example/api/v3', '', 'ghe-migrator:gitlab', 'https://gitlab.example/users/a', 'a', 'separate', 'approved', '')`,
    ),
  ).toThrow("CHECK constraint failed");
});

test("team merges and GHEC mannequin mappings stay scoped to one organization", () => {
  const ghes = "https://ghes.example/api/v3";
  const team = mappingKey("https://bb.example/rest/api/1.0", "ops");
  discoverIdentityMapping(ghes, "first", "ghe-migrator:bitbucket-server:team", team);
  discoverIdentityMapping(ghes, "second", "ghe-migrator:bitbucket-server:team", team);
  saveIdentityMappings(ghes, "first", "ghe-migrator:bitbucket-server:team", [
    { sourceIdentity: team, targetLogin: "first-ops" },
  ]);
  saveIdentityMappings("https://api.github.com", "cloud", "mannequin-login", [
    { sourceIdentity: "ghost", targetLogin: "octocat" },
  ]);
  // The same group merges into a team of each organization's own choosing.
  expect(listIdentityMappings(ghes, "first")).toMatchObject([
    { sourceIdentity: team, targetLogin: "first-ops", status: "approved" },
  ]);
  expect(listIdentityMappings(ghes, "second")).toMatchObject([
    { sourceIdentity: team, targetLogin: null, status: "unmapped" },
  ]);
  expect(listIdentityMappings("https://api.github.com", "cloud")).toMatchObject([
    { sourceIdentity: "ghost", targetLogin: "octocat" },
  ]);
  expect(listIdentityMappings("https://api.github.com", "other")).toEqual([]);
  expect(removeIdentityMapping(ghes, "second", "ghe-migrator:bitbucket-server:team", team)).toBe(
    true,
  );
  expect(listIdentityMappings(ghes, "first")).toHaveLength(1);
});

test("a GHES user decision saved, edited or removed in one organization applies to every one", () => {
  const ghes = "https://ghes.example/api/v3";
  const kind = "ghe-migrator:gitlab";
  const jsmith = mappingKey("https://gitlab.example/api/v4", "jsmith");
  saveIdentityMappings(ghes, "first", kind, [{ sourceIdentity: jsmith, targetLogin: "jsmith" }]);
  for (const org of ["first", "second"])
    expect(listIdentityMappings(ghes, org)).toMatchObject([
      { targetOrg: null, sourceIdentity: jsmith, targetLogin: "jsmith" },
    ]);
  // Another organization saving a different decision is the same row, so it is refused.
  expect(() =>
    saveIdentityMappings(ghes, "second", kind, [
      { sourceIdentity: jsmith, targetLogin: "jsmith-gitlab", decision: "map" },
    ]),
  ).toThrow("A different target is already saved for jsmith.");
  expect(
    editIdentityMapping(
      ghes,
      "second",
      kind,
      { sourceIdentity: jsmith, targetLogin: "jsmith-gitlab", decision: "map" },
      { login: "jsmith", decision: "map" },
    ),
  ).toBe(true);
  expect(listIdentityMappings(ghes, "first")).toMatchObject([
    { targetLogin: "jsmith-gitlab", decision: "map" },
  ]);
  expect(findIdentityMapping(ghes, "first", kind, jsmith)).toMatchObject({
    sourceIdentity: jsmith,
    targetOrg: null,
  });
  expect(listInstanceIdentityMappings(ghes)).toHaveLength(1);
  expect(listOrganizationIdentityMappings(ghes, "first")).toEqual([]);
  expect(listInstanceIdentityMappings("https://other.example/api/v3")).toEqual([]);
  expect(removeIdentityMapping(ghes, "first", kind, jsmith)).toBe(true);
  expect(listIdentityMappings(ghes, "second")).toEqual([]);
});

test("storage keeps GHES user decisions instance-wide and every other mapping per organization", () => {
  const insert = (org: string, kind: string, identity: string) =>
    getDb().run(
      `INSERT INTO migration_identity_mappings
       (target_api_url, target_org, source_kind, source_identity, target_login, status, updated_at)
       VALUES ('https://ghes.example/api/v3', ?, ?, ?, 'a', 'approved', '')`,
      [org, kind, identity],
    );
  for (const kind of ["ghe-migrator:gitlab", "ghe-migrator:bitbucket-server"])
    expect(() => insert("target", kind, mappingKey("https://source/rest/api/1.0", "a"))).toThrow(
      "CHECK constraint failed",
    );
  for (const kind of ["ghe-migrator:gitlab:team", "mannequin-login", "mannequin-id"])
    expect(() => insert("", kind, mappingKey("https://source/rest/api/1.0", "a"))).toThrow(
      "CHECK constraint failed",
    );
  expect(listOrganizationIdentityMappings("https://ghes.example/api/v3", "")).toEqual([]);
});

test.each(["mannequin-login", "mannequin-id"] as const)(
  "keeps one approved %s across source origins and target-only scope",
  (kind) => {
    const target = "https://api.github.com";
    const identity = kind === "mannequin-login" ? "ghost" : "MDQ6VXNlcjE=";
    const save = (org: string, api: string, key: string = identity, targetLogin = "one") =>
      saveIdentityMappings(target, org, kind, [{ sourceIdentity: key, targetLogin }], null, api);
    save("org", "https://first.example/api");
    save("org", "https://first.example/other");
    expect(() => save("org", "https://second.example")).toThrow("already approved");
    const key = kind === "mannequin-login" ? identity.toUpperCase() : identity;
    expect(() => save("ORG", "", key, "other")).toThrow("already approved");
    save("other-org", "");
    expect(listOrganizationIdentityMappings(target, "org")).toMatchObject([
      { sourceIdentity: identity, sourceOrigin: "https://first.example", targetLogin: "one" },
    ]);
    expect(removeIdentityMapping(target, "org", kind, identity, "https://second.example")).toBe(
      false,
    );
    expect(findIdentityMapping(target, "org", kind, identity, "")).toBeNull();
  },
);

test("the same source username on two GHES migration sources keeps independent decisions", () => {
  const target = "https://ghes.example/api/v3";
  const kind = "ghe-migrator:gitlab";
  const first = mappingKey("https://first.example/api/v4", "alice");
  const second = mappingKey("https://second.example/api/v4", "alice");
  saveIdentityMappings(target, "org", kind, [
    { sourceIdentity: first, targetLogin: "one" },
    { sourceIdentity: second, targetLogin: "two" },
  ]);
  expect(removeIdentityMapping(target, "org", kind, first)).toBe(true);
  expect(findIdentityMapping(target, "org", kind, second)).toMatchObject({
    sourceOrigin: "https://second.example",
    targetLogin: "two",
  });
});
