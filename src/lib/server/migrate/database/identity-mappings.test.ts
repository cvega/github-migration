import { afterEach, beforeEach, expect, test } from "bun:test";
import { closeStore, getDb, initStore } from "$lib/server/core/db";
import { sourceIdentityRef } from "../source-identity";
import {
  approvePendingIdentityMapping,
  beginIdentityInvitation,
  discoverIdentityMapping,
  editIdentityMapping,
  findIdentityMappingByRef,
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
    sourceIdentity: "http://source/users/alice",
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
    { sourceIdentity: "https://source/users/a", targetLogin: "one" },
  ]);
  expect(() =>
    saveIdentityMappings(url, "target", kind, [
      { sourceIdentity: "https://source/users/b", targetLogin: "two" },
      { sourceIdentity: "https://source/users/a", targetLogin: "other" },
    ]),
  ).toThrow("different target");
  expect(listIdentityMappings(url, "target")).toMatchObject([
    { sourceIdentity: "https://source/users/a", targetLogin: "one" },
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
    `${"https://source/groups/a"}#x\u0007`,
    null,
    "unmapped",
  );
  insert.run(api, "", "ghe-migrator:gitlab", "https://source/users/bob", null, "unmapped");
  insert.run(api, "target", "mannequin-login", "ghost", "octocat", "approved");
  expect(listIdentityMappings(api, "target").map((mapping) => mapping.sourceIdentity)).toEqual([
    "https://source/users/bob",
    "ghost",
  ]);
});

test("stores, approves and looks up case, explicit-port and encoding variants as separate keys", () => {
  const scope = ["https://ghes.example/api/v3", "target"] as const;
  const kind = "ghe-migrator:gitlab";
  const variants = [
    "https://gitlab.example/users/alice",
    "https://GitLab.example/users/alice",
    "https://gitlab.example/users/Alice",
    "https://gitlab.example:443/users/alice",
    "https://gitlab.example/users/%61lice",
    "https://gitlab.example/users/caf%C3%A9",
    "https://gitlab.example/users/café",
    "https://gitlab.example/users/café",
  ];
  for (const identity of variants) discoverIdentityMapping(...scope, kind, identity);
  expect(
    approvePendingIdentityMapping({
      targetApiUrl: scope[0],
      targetOrg: scope[1],
      sourceKind: kind,
      sourceIdentity: variants[0]!,
      targetLogin: "alice",
    }),
  ).toBe(true);
  saveIdentityMappings(...scope, kind, [{ sourceIdentity: variants[1]!, targetLogin: "Alice2" }]);

  const listed = listIdentityMappings(...scope);
  expect(listed.map((mapping) => mapping.sourceIdentity).sort()).toEqual([...variants].sort());
  const byKey = new Map(listed.map((mapping) => [mapping.sourceIdentity, mapping]));
  expect(byKey.get(variants[0]!)).toMatchObject({
    status: "approved",
    targetLogin: "alice",
  });
  expect(byKey.get(variants[1]!)).toMatchObject({
    status: "approved",
    targetLogin: "Alice2",
  });
  for (const identity of variants.slice(2))
    expect(byKey.get(identity)).toMatchObject({
      status: "unmapped",
      targetLogin: null,
    });
  // Each ref resolves only its own exact key.
  for (const identity of variants) {
    const ref = sourceIdentityRef(kind, identity);
    expect(findIdentityMappingByRef(...scope, kind, ref)?.sourceIdentity).toBe(identity);
  }
  expect(removeIdentityMapping(...scope, kind, "https://gitlab.example/users/ALICE")).toBe(false);
  expect(removeIdentityMapping(...scope, kind, variants[2]!)).toBe(true);
  expect(listIdentityMappings(...scope)).toHaveLength(variants.length - 1);
});

test("approves only a row that is still pending, never a decision recorded meanwhile", () => {
  const url = "https://ghes.example/api/v3";
  const kind = "ghe-migrator:gitlab";
  const pending = "https://gitlab.example/users/pending";
  const separate = "https://gitlab.example/users/jsmith";
  const mapped = "https://gitlab.example/users/alee";
  const removed = "https://gitlab.example/users/gone";
  for (const key of [pending, separate, mapped, removed])
    discoverIdentityMapping(url, "target", kind, key);
  // Recorded after the approver loaded the page: a separate decision, a map and a removal.
  saveIdentityMappings(url, "target", kind, [
    { sourceIdentity: separate, targetLogin: "jsmith-gitlab", decision: "separate" },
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
  expect(approve(separate, "jsmith")).toBe(false);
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
    { sourceIdentity: separate, targetLogin: "jsmith-gitlab", decision: "separate" },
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

test("records keep separate as its own decision and never replaces one by saving", () => {
  const url = "https://ghes.example/api/v3";
  const kind = "ghe-migrator:gitlab";
  const jsmith = "https://gitlab.example/users/jsmith";
  discoverIdentityMapping(url, "target", kind, jsmith);
  expect(listIdentityMappings(url, "target")).toMatchObject([
    { targetLogin: null, decision: "map", status: "unmapped" },
  ]);
  saveIdentityMappings(url, "target", kind, [
    { sourceIdentity: jsmith, targetLogin: "jsmith-gitlab", decision: "separate" },
  ]);
  expect(listIdentityMappings(url, "target")).toMatchObject([
    { targetLogin: "jsmith-gitlab", decision: "separate", status: "approved" },
  ]);
  // Saving the same decision again is idempotent; a different one is refused, never applied.
  saveIdentityMappings(url, "target", kind, [
    { sourceIdentity: jsmith, targetLogin: "jsmith-gitlab", decision: "separate" },
  ]);
  expect(() =>
    saveIdentityMappings(url, "target", kind, [
      { sourceIdentity: jsmith, targetLogin: "jsmith-gitlab" },
    ]),
  ).toThrow("A different decision is already saved for jsmith.");
  expect(listIdentityMappings(url, "target")).toMatchObject([{ decision: "separate" }]);
});

test("edits a decision only from the login and decision the editor showed", () => {
  const url = "https://ghes.example/api/v3";
  const kind = "ghe-migrator:gitlab";
  const jsmith = "https://gitlab.example/users/jsmith";
  saveIdentityMappings(url, "target", kind, [{ sourceIdentity: jsmith, targetLogin: "jsmith" }]);
  const change = {
    sourceIdentity: jsmith,
    targetLogin: "jsmith-gitlab",
    decision: "separate" as const,
  };
  // A stale editor that still shows a separate decision changes nothing.
  expect(
    editIdentityMapping(url, "target", kind, change, { login: "jsmith", decision: "separate" }),
  ).toBe(false);
  expect(
    editIdentityMapping(url, "target", kind, change, { login: "jsmith", decision: "map" }),
  ).toBe(true);
  expect(listIdentityMappings(url, "target")).toMatchObject([
    { targetLogin: "jsmith-gitlab", decision: "separate", status: "approved" },
  ]);
});

test("stores a separate decision only for a GHES user, never a team or mannequin", () => {
  const url = "https://ghes.example/api/v3";
  // ghe-migrator has no supported action that creates a conflicting team under a new slug.
  for (const [kind, identity] of [
    ["ghe-migrator:gitlab:team", "https://gitlab.example/groups/ops"],
    ["ghe-migrator:bitbucket-server:team", "https://bb.example/admin/groups/view?name=ops"],
    ["mannequin-login", "alice"],
  ] as const) {
    expect(() =>
      saveIdentityMappings(url, "target", kind, [
        { sourceIdentity: identity, targetLogin: "ops-gitlab", decision: "separate" },
      ]),
    ).toThrow("CHECK constraint failed");
    saveIdentityMappings(url, "target", kind, [{ sourceIdentity: identity, targetLogin: "ops" }]);
    // An edit cannot turn a merge into a separate team either.
    expect(() =>
      editIdentityMapping(
        url,
        "target",
        kind,
        { sourceIdentity: identity, targetLogin: "ops-gitlab", decision: "separate" },
        { login: "ops", decision: "map" },
      ),
    ).toThrow("CHECK constraint failed");
  }
  expect(listIdentityMappings(url, "target").map((row) => row.decision)).toEqual([
    "map",
    "map",
    "map",
  ]);
});

test("refuses a stored decision outside map and separate", () => {
  expect(() =>
    getDb().run(
      `INSERT INTO migration_identity_mappings
       (target_api_url, target_org, source_kind, source_identity, target_login, decision, status, updated_at)
       VALUES ('https://ghes.example/api/v3', 'target', 'ghe-migrator:gitlab', 'https://gitlab.example/users/a', 'a', 'rename', 'approved', '')`,
    ),
  ).toThrow("CHECK constraint failed");
});

test("team merges and GHEC mannequin mappings stay scoped to one organization", () => {
  const ghes = "https://ghes.example/api/v3";
  const team = "https://bb.example/admin/groups/view?name=ops#PROF01";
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
  const jsmith = "https://gitlab.example/users/jsmith";
  saveIdentityMappings(ghes, "first", kind, [{ sourceIdentity: jsmith, targetLogin: "jsmith" }]);
  for (const org of ["first", "second"])
    expect(listIdentityMappings(ghes, org)).toMatchObject([
      { targetOrg: null, sourceIdentity: jsmith, targetLogin: "jsmith" },
    ]);
  // Another organization saving a different decision is the same row, so it is refused.
  expect(() =>
    saveIdentityMappings(ghes, "second", kind, [
      { sourceIdentity: jsmith, targetLogin: "jsmith-gitlab", decision: "separate" },
    ]),
  ).toThrow("A different target is already saved for jsmith.");
  expect(
    editIdentityMapping(
      ghes,
      "second",
      kind,
      { sourceIdentity: jsmith, targetLogin: "jsmith-gitlab", decision: "separate" },
      { login: "jsmith", decision: "map" },
    ),
  ).toBe(true);
  expect(listIdentityMappings(ghes, "first")).toMatchObject([
    { targetLogin: "jsmith-gitlab", decision: "separate" },
  ]);
  expect(
    findIdentityMappingByRef(ghes, "first", kind, sourceIdentityRef(kind, jsmith)),
  ).toMatchObject({ sourceIdentity: jsmith, targetOrg: null });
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
    expect(() => insert("target", kind, "https://source/users/a")).toThrow(
      "CHECK constraint failed",
    );
  for (const kind of ["ghe-migrator:gitlab:team", "mannequin-login", "mannequin-id"])
    expect(() => insert("", kind, "https://source/groups/a")).toThrow("CHECK constraint failed");
  expect(listOrganizationIdentityMappings("https://ghes.example/api/v3", "")).toEqual([]);
});
