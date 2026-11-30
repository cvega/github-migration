import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { closeStore, getDb, initStore } from "$lib/server/core/db";
import {
  applyGroupProposals,
  approveEvidenceGroup,
  getSameDirectory,
  listGroupApprovals,
  recordPreflightIdentity,
  setSameDirectory,
  underSameDirectory,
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
    expect(approveEvidenceGroup(api, "acme", "same-email", "casey")).toEqual({
      approvedBy: "casey",
      applied: 0,
    });
    expect(approveEvidenceGroup(api, "acme", "same-email", "robin")).toEqual({
      approvedBy: "casey",
      applied: 0,
    });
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

    expect(approveEvidenceGroup(api, "acme", "deactivated", "casey")).toEqual({
      approvedBy: "casey",
      applied: 1,
    });
    expect(applyGroupProposals(api, "acme", "needs-review")).toBe(0);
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
    expect(approveEvidenceGroup(api, "acme", "teams", "casey")?.applied).toBe(1);
    expect(rows("acme")).toMatchObject([
      { targetLogin: "release_managers", decision: "map", org: "acme" },
    ]);
    expect(rows("other")).toMatchObject([{ targetLogin: null, status: "unmapped", org: "other" }]);
  });
});

describe("applying proposals", () => {
  test("applies nothing for a group nobody approved, and names the recorded approver", () => {
    record(USER, user("jsmith"), "same-email", "jsmith");
    expect(applyGroupProposals(api, "acme", "same-email")).toBe(0);
    expect(rows()).toMatchObject([{ targetLogin: null, status: "unmapped", approvedBy: null }]);

    approveEvidenceGroup(api, "acme", "same-email", "casey");
    record(USER, user("pkumar"), "same-email", "pkumar");
    expect(applyGroupProposals(api, "acme", "same-email")).toBe(1);
    expect(rows().map((row) => [row.targetLogin, row.approvedBy])).toEqual([
      ["jsmith", "casey"],
      ["pkumar", "casey"],
    ]);
  });

  test("a team approval in one organization never applies in another", () => {
    record(TEAM, team("release_managers"), "teams", "release_managers", "other");
    approveEvidenceGroup(api, "acme", "teams", "casey");
    expect(applyGroupProposals(api, "other", "teams")).toBe(0);
    expect(rows("other")).toMatchObject([{ targetLogin: null, status: "unmapped" }]);
  });
});

describe("same directory", () => {
  const revision = () => getSameDirectory(api).revision;
  /** A same-directory approval row written past every guard, as a stale request once left one. */
  const plantApproval = () =>
    getDb()
      .prepare(
        `INSERT INTO ghes_identity_group_approvals
         (target_api_url, target_org, evidence_group, approved_by, approved_at)
         VALUES (?, '', 'same-directory', 'stale', 'then')`,
      )
      .run(api);
  /** A pending same-directory row written past every guard. */
  const plantPending = (login: string) =>
    getDb()
      .prepare(
        `INSERT INTO migration_identity_mappings
         (target_api_url, target_org, source_kind, source_identity, target_login, status,
          evidence_group, proposed_login, updated_at)
         VALUES (?, '', ?, ?, NULL, 'unmapped', 'same-directory', ?, 'then')`,
      )
      .run(api, USER, user(login), login);

  test("is off until an administrator turns it on, and records who did", () => {
    expect(getSameDirectory(api)).toEqual({ enabled: false, updatedBy: null, revision: 0 });
    setSameDirectory(api, true, "casey");
    expect(getSameDirectory(api)).toEqual({ enabled: true, updatedBy: "casey", revision: 1 });
    expect(getSameDirectory("https://other.example/api/v3")).toEqual({
      enabled: false,
      updatedBy: null,
      revision: 0,
    });
  });

  test("each change is a new revision; repeating the statement in force changes nothing", () => {
    setSameDirectory(api, false, "robin");
    expect(getSameDirectory(api)).toEqual({ enabled: false, updatedBy: null, revision: 0 });
    setSameDirectory(api, true, "casey");
    record(USER, user("pending"), "same-directory", "pending");
    approveEvidenceGroup(api, "acme", "same-directory", "casey", revision());
    setSameDirectory(api, true, "robin");
    // Robin repeated Casey's statement: it, its revision and its approval stand.
    expect(getSameDirectory(api)).toEqual({ enabled: true, updatedBy: "casey", revision: 1 });
    expect(listGroupApprovals(api, "acme").get("same-directory")).toBe("casey");
    setSameDirectory(api, false, "robin");
    setSameDirectory(api, true, "robin");
    expect(getSameDirectory(api)).toEqual({ enabled: true, updatedBy: "robin", revision: 3 });
  });

  test("turning it off withdraws the group approval and returns pending members to review", () => {
    setSameDirectory(api, true, "casey");
    approveEvidenceGroup(api, "acme", "same-email", "casey");
    record(USER, user("decided"), "same-directory", "decided");
    expect(approveEvidenceGroup(api, "acme", "same-directory", "casey", revision())).toEqual({
      approvedBy: "casey",
      applied: 1,
    });
    record(USER, user("pending"), "same-directory", "pending");

    setSameDirectory(api, false, "robin");
    expect(getSameDirectory(api)).toEqual({ enabled: false, updatedBy: "robin", revision: 2 });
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

  test("the group is approved only while the statement is on, at the revision the review saw", () => {
    record(USER, user("review"), "needs-review", null);
    // Off, with or without a revision, and even with nobody pending in the group.
    for (const seen of [undefined, 0, 1])
      expect(approveEvidenceGroup(api, "acme", "same-directory", "casey", seen)).toBeNull();
    setSameDirectory(api, true, "casey");
    const seen = revision();
    setSameDirectory(api, false, "robin");
    expect(approveEvidenceGroup(api, "acme", "same-directory", "casey", seen)).toBeNull();
    setSameDirectory(api, true, "robin");
    // On again, but not the statement the open review saw.
    expect(approveEvidenceGroup(api, "acme", "same-directory", "casey", seen)).toBeNull();
    expect(approveEvidenceGroup(api, "acme", "same-directory", "casey")).toBeNull();
    expect(getDb().prepare("SELECT 1 FROM ghes_identity_group_approvals").all()).toEqual([]);

    expect(approveEvidenceGroup(api, "acme", "same-directory", "casey", revision())).toEqual({
      approvedBy: "casey",
      applied: 0,
    });
    // The first approval stands, and a stale second request is still refused.
    expect(approveEvidenceGroup(api, "acme", "same-directory", "robin", seen)).toBeNull();
    expect(listGroupApprovals(api, "acme").get("same-directory")).toBe("casey");
  });

  test("a same-directory name is recorded only while the statement is on", () => {
    expect(() => record(USER, user("pending"), "same-directory", "pending")).toThrow(
      "Refusing to record a same-directory proposal while the statement is off",
    );
    expect(rows()).toEqual([]);
    setSameDirectory(api, true, "casey");
    record(USER, user("pending"), "same-directory", "pending");
    expect(rows()).toMatchObject([{ evidenceGroup: "same-directory", proposedLogin: "pending" }]);
  });

  test("an approval left behind while the statement is off is not in force and applies nothing", () => {
    plantApproval();
    plantPending("pending");
    expect(listGroupApprovals(api, "acme").has("same-directory")).toBe(false);
    expect(applyGroupProposals(api, "acme", "same-directory")).toBe(0);
    expect(rows()).toMatchObject([{ targetLogin: null, status: "unmapped", approvedBy: null }]);
  });

  test("turning it on starts clean: nothing approved or proposed under an earlier statement survives", () => {
    plantApproval();
    plantPending("pending");
    setSameDirectory(api, true, "casey");
    expect(listGroupApprovals(api, "acme").has("same-directory")).toBe(false);
    expect(applyGroupProposals(api, "acme", "same-directory")).toBe(0);
    expect(rows()).toMatchObject([
      { targetLogin: null, evidenceGroup: "needs-review", proposedLogin: null },
    ]);
  });

  test("classification and its writes see one statement", () => {
    setSameDirectory(api, true, "casey");
    const seen = underSameDirectory(api, (setting) => {
      record(USER, user("pending"), "same-directory", "pending");
      return setting;
    });
    expect(seen).toEqual({ enabled: true, updatedBy: "casey", revision: 1 });
    // A failure while recording leaves nothing behind.
    expect(() =>
      underSameDirectory(api, () => {
        record(USER, user("second"), "same-directory", "second");
        throw new Error("interrupted");
      }),
    ).toThrow("interrupted");
    expect(rows().map((row) => row.sourceIdentity)).toEqual([user("pending")]);
  });
});
