import { describe, expect, test } from "bun:test";
import { buildGhesMigrationMap, countGhesAuditFailures, getGhesPendingDecisions } from "./mapping";

const header = "model_name,source_url,target_url,state\n";

describe("GHES migration mapping", () => {
  test("never merges an unapproved team based on a recommended target", () => {
    expect(() =>
      buildGhesMigrationMap(
        `${header}team,https://old/groups/a,https://target/orgs/org/teams/a,merge\n`,
        "",
        "https://target",
        "org",
        "repo",
      ),
    ).toThrow("add an approved team mapping");
  });
  test("maps organizations, renames repositories, and deduplicates records", () => {
    const conflicts = `${header}organization,https://old/org,https://old/org,conflict\nrepository,https://old/org/repo,https://old/org/repo,conflict\n`;
    const records = `${header}organization,https://old/org,https://old/org,pending\n`;
    const output = buildGhesMigrationMap(
      conflicts,
      records,
      "https://ghes.example",
      "target org",
      "target repo",
    );
    expect(output).toContain("https://ghes.example/target%20org,map");
    expect(output).toContain("https://ghes.example/target%20org/target%20repo,rename");
    expect(output.match(/organization/g)?.length).toBe(1);
  });

  test("counts strict audit rows and rejects malformed CSV", () => {
    expect(countGhesAuditFailures(`${header}repository,a,b,failed\n`)).toBe(1);
    expect(countGhesAuditFailures(`${header}user,a,,failed_map\n`)).toBe(1);
    expect(() => countGhesAuditFailures("model_name,source_url\nrepository,a\n")).toThrow(
      "missing required mapping columns",
    );
  });

  test("reports unresolved user conflicts without guessing their identity", () => {
    const conflicts =
      "model_name,source_url,target_url,recommended_action,notes\n" +
      "user,http://bitbucket:7990/users/admin,,rename,Invalid value in url\n";
    expect(() =>
      buildGhesMigrationMap(conflicts, "", "https://ghes.example", "target", "repo"),
    ).toThrow("GHES user conflict requires a target URL; add an approved user mapping");
  });

  test("names each unapproved user and team by the GHES name, else the safe source display", () => {
    const conflicts =
      `${header}user,https://bb/users/j%2Esmith,,rename\n` +
      `user,https://gitlab.example/users/alice,https://ghes.example/alice,map\n` +
      `team,https://bb/admin/groups/view?name=project_admin_access#PROF01,,merge\n` +
      `team,https://gitlab.example/groups/ops,https://ghes.example/orgs/org/teams/ops-team,merge\n` +
      `user,https://gitlab.example/users/approved,https://ghes.example/approved,map\n` +
      `user,https://bb/users/j%2Esmith,,rename\n` +
      `user,not a url,,rename\n` +
      `user,inert:placeholder@not a url,,rename\n` +
      `user,https://bb/users/%E0%A4%A,,rename\n` +
      `organization,https://bb/projects/P,https://ghes.example/org,map\n`;
    const records = `${header}team,https://gitlab.example/groups/approved,,exported\n`;
    const decisions = getGhesPendingDecisions(
      conflicts,
      records,
      new Map([["https://gitlab.example/users/approved", "approved"]]),
      new Map([["https://gitlab.example/groups/approved", "approved"]]),
      "ghe-migrator:bitbucket-server",
    );
    expect(decisions).toEqual([
      { kind: "user", sourceIdentity: "https://bb/users/j%2Esmith", name: "j.smith" },
      { kind: "user", sourceIdentity: "https://gitlab.example/users/alice", name: "alice" },
      {
        kind: "team",
        sourceIdentity: "https://bb/admin/groups/view?name=project_admin_access#PROF01",
        name: "PROF01 / project_admin_access",
      },
      { kind: "team", sourceIdentity: "https://gitlab.example/groups/ops", name: "ops-team" },
      { kind: "user", sourceIdentity: null, name: "unrecognized identity URL" },
      { kind: "user", sourceIdentity: null, name: "unrecognized identity URL" },
      {
        kind: "user",
        sourceIdentity: "https://bb/users/%E0%A4%A",
        name: "bb/users/%E0%A4%A (unrecognized identity URL)",
      },
    ]);
  });

  test("names never carry a source key's credentials, query or fragment", () => {
    const secret = "inert-secret-marker";
    const decisions = getGhesPendingDecisions(
      `${header}user,https://u:${secret}@gitlab.example/users/a?private_token=${secret},,map\n` +
        `user,https://gitlab.example/users/b?private_token=${secret},https://ghes.example/${secret}%07,map\n` +
        `team,https://gitlab.example/groups/g#${secret},https://ghes.example/orgs/o/teams/${"t".repeat(150)},merge\n`,
      "",
      new Map(),
      new Map(),
      "ghe-migrator:gitlab",
    );
    expect(decisions.map(({ name }) => name)).toEqual([
      "gitlab.example/users/a (unrecognized identity URL)",
      "gitlab.example/users/b (unrecognized identity URL)",
      "gitlab.example/groups/g (unrecognized identity URL)",
    ]);
    // A credential in the authority is rejected as a key; the others are kept exactly.
    expect(decisions.map(({ sourceIdentity }) => sourceIdentity)).toEqual([
      null,
      `https://gitlab.example/users/b?private_token=${secret}`,
      `https://gitlab.example/groups/g#${secret}`,
    ]);
  });

  test("applies an approval only to the exact reported URL", () => {
    const users = new Map([["https://gitlab.example/users/alice?x=1", "alice-ghes"]]);
    const teams = new Map([
      ["https://bb.example/admin/groups/view?name=admins#P1", "p1-admins"],
      ["https://bb.example/admin/groups/view?name=ops#P2", "p2-ops"],
    ]);
    const conflicts =
      `${header}user,https://gitlab.example/users/alice,,map\n` +
      `user,https://gitlab.example/users/alice?x=2,,map\n` +
      `user,https://gitlab.example/users/alice?x=1,,map\n` +
      `team,https://bb.example/admin/groups/view?name=admins#P2,,merge\n` +
      `team,https://bb.example/admin/groups/view?name=ops#P1,,merge\n` +
      `team,https://bb.example/admin/groups/view?name=admins#P1,,merge\n`;
    const pending = getGhesPendingDecisions(conflicts, "", users, teams, "ghe-migrator:gitlab");
    expect(pending.map(({ sourceIdentity }) => sourceIdentity)).toEqual([
      "https://gitlab.example/users/alice",
      "https://gitlab.example/users/alice?x=2",
      "https://bb.example/admin/groups/view?name=admins#P2",
      "https://bb.example/admin/groups/view?name=ops#P1",
    ]);
    const approved =
      `${header}user,https://gitlab.example/users/alice?x=1,,map\n` +
      `team,https://bb.example/admin/groups/view?name=admins#P1,,merge\n` +
      `team,https://bb.example/admin/groups/view?name=ops#P2,,merge\n`;
    expect(
      buildGhesMigrationMap(approved, "", "https://ghes.example", "org", "repo", users, teams),
    ).toBe(
      "model_name,source_url,target_url,recommended_action\n" +
        "user,https://gitlab.example/users/alice?x=1,https://ghes.example/alice-ghes,map\n" +
        "team,https://bb.example/admin/groups/view?name=admins#P1,https://ghes.example/orgs/org/teams/p1-admins,merge\n" +
        "team,https://bb.example/admin/groups/view?name=ops#P2,https://ghes.example/orgs/org/teams/p2-ops,merge\n",
    );
  });
});
