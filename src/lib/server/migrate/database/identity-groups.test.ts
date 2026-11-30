import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { closeStore, getDb, initStore } from "$lib/server/core/db";
import {
  applyGroupProposals,
  approveEvidenceGroup,
  getSameDirectory,
  listGroupApprovals,
  recordPreflightIdentity,
  setSameDirectory,
} from "./identity-groups";
import { listIdentityMappings, saveIdentityMappings } from "./identity-mappings";
import { migrateStore } from "./schema";

const api = "https://ghes.example/api/v3";
const USER = "ghe-migrator:bitbucket-server";
const TEAM = "ghe-migrator:bitbucket-server:team";
const user = (login: string) => `https://bitbucket.example/users/${login}`;
const team = (name: string) => `https://bitbucket.example/admin/groups/view?name=${name}#PROF01`;

beforeEach(() => initStore(":memory:", [migrateStore]));
afterEach(() => closeStore());

function record(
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
}

function rows(targetOrg = "acme") {
  return listIdentityMappings(api, targetOrg).map(
    ({
      sourceIdentity,
      targetLogin,
      decision,
      status,
      evidenceGroup,
      proposedLogin,
      approvedBy,
      targetOrg: org,
    }) => ({
      sourceIdentity,
      targetLogin,
      decision,
      status,
      evidenceGroup,
      proposedLogin,
      approvedBy,
      org,
    }),
  );
}

describe("recording a preflight", () => {
  test("records a name as pending in its group: the proposal decides nothing", () => {
    record(USER, user("jsmith"), "same-email", "jsmith");
    expect(rows()).toEqual([
      {
        sourceIdentity: user("jsmith"),
        targetLogin: null,
        decision: "map",
        status: "unmapped",
        evidenceGroup: "same-email",
        proposedLogin: "jsmith",
        approvedBy: null,
        org: null,
      },
    ]);
  });

  test("moves a pending name to the group newer evidence gives it", () => {
    record(USER, user("jsmith"), "same-email", "jsmith");
    record(USER, user("jsmith"), "needs-review", null);
    expect(rows()).toMatchObject([
      { evidenceGroup: "needs-review", proposedLogin: null, status: "unmapped" },
    ]);
  });

  test("never touches a decision someone saved, nor the group it came from", () => {
    record(USER, user("jsmith"), "needs-review", null);
    saveIdentityMappings(
      api,
      "acme",
      USER,
      [{ sourceIdentity: user("jsmith"), targetLogin: "john", decision: "map" }],
      "casey",
    );
    record(USER, user("jsmith"), "deactivated", "jsmith-bitbucket");
    expect(rows()).toMatchObject([
      {
        targetLogin: "john",
        status: "approved",
        evidenceGroup: "needs-review",
        proposedLogin: null,
        approvedBy: "casey",
      },
    ]);
  });

  test("keeps keys exact and refuses one that could not be stored", () => {
    record(USER, user("JSmith"), "needs-review", null);
    record(USER, user("jsmith"), "needs-review", null);
    expect(rows().map((row) => row.sourceIdentity)).toEqual([user("JSmith"), user("jsmith")]);
    expect(() =>
      record(USER, "https://user:inert@bitbucket.example/users/x", "needs-review", null),
    ).toThrow("Refusing to record an unsafe GHES source identity");
  });
});

describe("group approvals", () => {
  test("an approval names who gave it, and the first approval stands", () => {
    expect(approveEvidenceGroup(api, "acme", "same-email", "casey")).toBe("casey");
    expect(approveEvidenceGroup(api, "acme", "same-email", "robin")).toBe("casey");
    expect([...listGroupApprovals(api, "acme")]).toEqual([["same-email", "casey"]]);
  });

  test("a user group covers the instance; the team group belongs to one organization", () => {
    approveEvidenceGroup(api, "acme", "deactivated", "casey");
    approveEvidenceGroup(api, "acme", "teams", "casey");
    expect(new Set(listGroupApprovals(api, "other").keys())).toEqual(new Set(["deactivated"]));
    expect(new Set(listGroupApprovals(api, "acme").keys())).toEqual(
      new Set(["deactivated", "teams"]),
    );
    expect([...listGroupApprovals("https://other.example/api/v3", "acme")]).toEqual([]);
  });

  test("storage refuses a group approval for needs review and a mis-scoped approval", () => {
    const insert = (org: string, group: string) =>
      getDb()
        .prepare(
          `INSERT INTO ghes_identity_group_approvals
           (target_api_url, target_org, evidence_group, approved_by, approved_at) VALUES (?, ?, ?, 'x', 'now')`,
        )
        .run(api, org, group);
    expect(() => insert("", "needs-review")).toThrow();
    expect(() => insert("acme", "same-email")).toThrow();
    expect(() => insert("", "teams")).toThrow();
  });

  test("applies each pending proposal of the approved group, and nothing else", () => {
    record(USER, user("alee"), "deactivated", "alee-bitbucket");
    record(USER, user("uuid"), "deactivated", null);
    record(USER, user("jsmith"), "same-email", "jsmith");
    record(USER, user("review"), "needs-review", null);
    saveIdentityMappings(
      api,
      "acme",
      USER,
      [{ sourceIdentity: user("decided"), targetLogin: "someone" }],
      "robin",
    );
    record(USER, user("decided"), "deactivated", "decided-bitbucket");

    expect(applyGroupProposals(api, "acme", "deactivated", "casey")).toBe(1);
    expect(applyGroupProposals(api, "acme", "needs-review", "casey")).toBe(0);
    expect(
      rows().map(({ sourceIdentity, targetLogin, decision, status, approvedBy }) => ({
        sourceIdentity,
        targetLogin,
        decision,
        status,
        approvedBy,
      })),
    ).toEqual([
      {
        sourceIdentity: user("alee"),
        targetLogin: "alee-bitbucket",
        decision: "separate",
        status: "approved",
        approvedBy: "casey",
      },
      {
        sourceIdentity: user("decided"),
        targetLogin: "someone",
        decision: "map",
        status: "approved",
        approvedBy: "robin",
      },
      {
        sourceIdentity: user("jsmith"),
        targetLogin: null,
        decision: "map",
        status: "unmapped",
        approvedBy: null,
      },
      {
        sourceIdentity: user("review"),
        targetLogin: null,
        decision: "map",
        status: "unmapped",
        approvedBy: null,
      },
      // No login could be proposed, so the approval leaves this one for a person.
      {
        sourceIdentity: user("uuid"),
        targetLogin: null,
        decision: "map",
        status: "unmapped",
        approvedBy: null,
      },
    ]);
  });

  test("merges teams only in the organization whose group was approved", () => {
    record(TEAM, team("release_managers"), "teams", "release_managers", "acme");
    record(TEAM, team("release_managers"), "teams", "release_managers", "other");
    expect(applyGroupProposals(api, "acme", "teams", "casey")).toBe(1);
    expect(rows("acme")).toMatchObject([
      { targetLogin: "release_managers", decision: "map", org: "acme" },
    ]);
    expect(rows("other")).toMatchObject([{ targetLogin: null, status: "unmapped", org: "other" }]);
  });
});

describe("same directory", () => {
  test("is off until an administrator turns it on, and records who did", () => {
    expect(getSameDirectory(api)).toEqual({ enabled: false, updatedBy: null });
    setSameDirectory(api, true, "casey");
    expect(getSameDirectory(api)).toEqual({ enabled: true, updatedBy: "casey" });
    expect(getSameDirectory("https://other.example/api/v3")).toEqual({
      enabled: false,
      updatedBy: null,
    });
  });

  test("turning it off withdraws the group approval and returns pending members to review", () => {
    setSameDirectory(api, true, "casey");
    approveEvidenceGroup(api, "acme", "same-directory", "casey");
    approveEvidenceGroup(api, "acme", "same-email", "casey");
    record(USER, user("decided"), "same-directory", "decided");
    applyGroupProposals(api, "acme", "same-directory", "casey");
    record(USER, user("pending"), "same-directory", "pending");

    setSameDirectory(api, false, "robin");
    expect(getSameDirectory(api)).toEqual({ enabled: false, updatedBy: "robin" });
    expect([...listGroupApprovals(api, "acme").keys()]).toEqual(["same-email"]);
    expect(rows()).toMatchObject([
      // A decision already saved stays, with the group it came from.
      {
        sourceIdentity: user("decided"),
        targetLogin: "decided",
        evidenceGroup: "same-directory",
        approvedBy: "casey",
      },
      {
        sourceIdentity: user("pending"),
        targetLogin: null,
        evidenceGroup: "needs-review",
        proposedLogin: null,
      },
    ]);
    // Turning it on again proposes nothing until the group is approved afresh.
    setSameDirectory(api, true, "robin");
    expect(listGroupApprovals(api, "acme").has("same-directory")).toBe(false);
  });
});
