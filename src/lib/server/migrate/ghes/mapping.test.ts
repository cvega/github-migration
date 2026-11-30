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
    ).toThrow("GHES user conflict requires a target URL for http://bitbucket:7990/users/admin");
  });

  test("names each unapproved user and team by the GHES name it collides with", () => {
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
    );
    expect(decisions).toEqual([
      { kind: "user", sourceIdentity: "https://bb/users/j%2Esmith", name: "j.smith" },
      { kind: "user", sourceIdentity: "https://gitlab.example/users/alice", name: "alice" },
      {
        kind: "team",
        sourceIdentity: "https://bb/admin/groups/view?name=project_admin_access#PROF01",
        name: "project_admin_access",
      },
      { kind: "team", sourceIdentity: "https://gitlab.example/groups/ops", name: "ops-team" },
      { kind: "user", sourceIdentity: "not a url", name: "not a url" },
      { kind: "user", sourceIdentity: "inert:placeholder@not a url", name: "not a url" },
      { kind: "user", sourceIdentity: "https://bb/users/%E0%A4%A", name: "%E0%A4%A" },
    ]);
  });

  test("bounds names and removes control characters before they reach operators", () => {
    const long = "a".repeat(150);
    const [decision] = getGhesPendingDecisions(
      `${header}user,"https://bb/users/x",https://ghes.example/${long}%07,map\n`,
      "",
      new Map(),
      new Map(),
    );
    expect(decision?.name).toBe("a".repeat(100));
    const [control] = getGhesPendingDecisions(
      `${header}user,"x\u0007y",,map\n`,
      "",
      new Map(),
      new Map(),
    );
    expect(control?.name).toBe("xy");
  });
});
