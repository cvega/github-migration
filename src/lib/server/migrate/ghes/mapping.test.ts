import { describe, expect, test } from "bun:test";
import { parse } from "csv-parse/sync";
import type { GhesDecision } from "$lib/migrate/ghes-decisions";
import { mappingKey } from "$lib/source/mapping-key";
import {
  archiveMappingRecords,
  buildGhesMigrationMap,
  checkGhesRows,
  countGhesAuditFailures,
  getGhesIdentityConflicts,
  getGhesPendingDecisions,
  MalformedGhesRow,
  unconfirmedMappings,
} from "./mapping";

/** Approved decisions for the given exact keys; defaults to `map`. */
function mapped(
  entries: [string, string][],
  decision: GhesDecision = "map",
): Map<string, { target: string; decision: GhesDecision }> {
  return new Map(entries.map(([key, target]) => [key, { target, decision }]));
}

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
      mapped([["https://gitlab.example/users/approved", "approved"]]),
      mapped([["https://gitlab.example/groups/approved", "approved"]]),
      "ghe-migrator:bitbucket-server",
      "https://bb/rest/api/1.0",
    );
    expect(decisions).toEqual([
      // Percent-encoding is never decoded to show a name.
      {
        kind: "user",
        sourceIdentity: mappingKey("https://bb/rest/api/1.0", "j.smith"),
        name: "j.smith",
      },
      { kind: "user", sourceIdentity: null, name: "alice" },
      {
        kind: "team",
        sourceIdentity: mappingKey("https://bb/rest/api/1.0", "project_admin_access"),
        name: "project_admin_access",
      },
      { kind: "team", sourceIdentity: null, name: "ops-team" },
      { kind: "user", sourceIdentity: null, name: "unrecognized identity" },
      { kind: "user", sourceIdentity: null, name: "unrecognized identity" },
      {
        kind: "user",
        sourceIdentity: null,
        name: "unrecognized identity",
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
      "https://gitlab.example/api/v4",
    );
    expect(decisions.map(({ name }) => name)).toEqual([
      "unrecognized identity",
      "unrecognized identity",
      "unrecognized identity",
    ]);
    // A credential in the authority is rejected as a key; the others are kept exactly.
    expect(decisions.map(({ sourceIdentity }) => sourceIdentity)).toEqual([null, null, null]);
  });

  test("names a GHES user or team only from an exact raw target shape", () => {
    const secret = "inert-target-marker";
    const unrecognized = "unrecognized identity";
    const targets: Array<["user" | "team", string, string]> = [
      ["user", "https://ghes.example/jsmith", "jsmith"],
      ["team", "https://ghes.example/orgs/acme/teams/release_team.v2", "release_team.v2"],
      // Parsing would drop the dot segment and show a segment it hid.
      ["user", `https://ghes.example/${secret}/x/..`, unrecognized],
      ["user", `https://ghes.example/${secret}/jsmith`, unrecognized],
      ["user", `https://ghes.example/jsmith?t=${secret}`, unrecognized],
      ["user", `https://ghes.example\\${secret}`, unrecognized],
      ["team", `https://ghes.example/orgs/acme/teams/${secret}/..`, unrecognized],
      ["team", `https://ghes.example/${secret}/orgs/acme/teams/ops`, unrecognized],
      ["team", `https://ghes.example/orgs/acme/teams/ops#${secret}`, unrecognized],
      // An authority parsing would rewrite is not plain, so its path is never read.
      ["user", "https://%67hes.invalid/octocat", unrecognized],
      ["user", "https://\uFF47hes.invalid/octocat", unrecognized],
      ["user", "https://@ghes.invalid/octocat", unrecognized],
      ["team", "https://%67hes.invalid/orgs/acme/teams/ops", unrecognized],
    ];
    // Each source is encoded, so an unnamed target falls back to the host-only display.
    const csv = targets
      .map(([kind, target], index) => {
        const source = kind === "user" ? `users/u${index}%2F` : `groups/g${index}%2F`;
        const action = kind === "user" ? "map" : "merge";
        return `${kind},https://gitlab.example/${source},${target},${action}\n`;
      })
      .join("");
    const decisions = getGhesPendingDecisions(
      `${header}${csv}`,
      "",
      new Map(),
      new Map(),
      "ghe-migrator:gitlab",
      "https://gitlab.example/api/v4",
    );
    expect(decisions.map(({ name }) => name)).toEqual(targets.map(([, , name]) => name));
    expect(JSON.stringify(decisions)).not.toContain(secret);
  });

  test("applies an approval only to the exact reported URL", () => {
    const users = mapped([["https://gitlab.example/users/alice?x=1", "alice-ghes"]]);
    const teams = mapped([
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
    const pending = getGhesPendingDecisions(
      conflicts,
      "",
      users,
      teams,
      "ghe-migrator:gitlab",
      "https://gitlab.example/api/v4",
    );
    expect(pending.map(({ sourceIdentity }) => sourceIdentity)).toEqual([
      mappingKey("https://gitlab.example/api/v4", "alice"),
      null,
      null,
      null,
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

describe("GHES user decisions in the map", () => {
  test("uses plain map for both users and merge for a team", () => {
    const conflicts =
      `${header}user,https://gitlab.example/users/jsmith,https://ghes.example/jsmith,map_or_rename\n` +
      `user,https://gitlab.example/users/alee,https://ghes.example/alee,map\n` +
      `team,https://gitlab.example/groups/qa,https://ghes.example/orgs/org/teams/qa,merge\n`;
    const users = new Map([
      [
        "https://gitlab.example/users/jsmith",
        { target: "jsmith-gitlab", decision: "map" as const },
      ],
      ["https://gitlab.example/users/alee", { target: "alee", decision: "map" as const }],
    ]);
    const teams = mapped([["https://gitlab.example/groups/qa", "qa"]]);
    expect(
      buildGhesMigrationMap(conflicts, "", "https://ghes.example", "org", "repo", users, teams),
    ).toBe(
      "model_name,source_url,target_url,recommended_action\n" +
        "user,https://gitlab.example/users/jsmith,https://ghes.example/jsmith-gitlab,map\n" +
        "user,https://gitlab.example/users/alee,https://ghes.example/alee,map\n" +
        "team,https://gitlab.example/groups/qa,https://ghes.example/orgs/org/teams/qa,merge\n",
    );
  });

  test("an approved user mapping counts as decided and keeps the Bitbucket record", () => {
    const users = mapped([["https://bb/users/jsmith", "jsmith-bitbucket"]], "map");
    const records = `${header}repository,https://bb/projects/P/repos/r,,exported\nuser,https://bb/users/jsmith,,exported\n`;
    expect(
      getGhesPendingDecisions(
        records,
        "",
        users,
        new Map(),
        "ghe-migrator:bitbucket-server",
        "https://bb/rest/api/1.0",
      ),
    ).toEqual([]);
    expect(archiveMappingRecords(records, new Map())).toContain("user,https://bb/users/jsmith");
  });

  test("marks an undecided user whose source or GHES login is reserved", () => {
    const conflicts =
      `${header}user,http://bitbucket:7990/users/admin,,rename\n` +
      `user,http://bitbucket:7990/users/ROOT,,rename\n` +
      `user,https://bitbucket.org/1f2e3d4c,https://ghes.example/ghost,map\n` +
      `user,http://bitbucket:7990/users/jsmith,https://ghes.example/jsmith,map_or_rename\n` +
      `team,http://bitbucket:7990/admin/groups/view?name=admin#P,,merge\n`;
    expect(
      getGhesPendingDecisions(
        conflicts,
        "",
        new Map(),
        new Map(),
        "ghe-migrator:bitbucket-server",
        "http://bitbucket:7990/rest/api/1.0",
      ),
    ).toEqual([
      {
        kind: "user",
        sourceIdentity: mappingKey("http://bitbucket:7990/rest/api/1.0", "admin"),
        name: "admin",
        reserved: true,
      },
      {
        kind: "user",
        sourceIdentity: mappingKey("http://bitbucket:7990/rest/api/1.0", "ROOT"),
        name: "ROOT",
        reserved: true,
      },
      {
        kind: "user",
        sourceIdentity: null,
        name: "ghost",
        reserved: true,
      },
      {
        kind: "user",
        sourceIdentity: mappingKey("http://bitbucket:7990/rest/api/1.0", "jsmith"),
        name: "jsmith",
      },
      {
        kind: "team",
        sourceIdentity: mappingKey("http://bitbucket:7990/rest/api/1.0", "admin"),
        name: "admin",
      },
    ]);
  });
});

describe("exact ghe-migrator source keys", () => {
  const conflictsHeader = "model_name,source_url,target_url,recommended_action\n";
  const approved = "https://gitlab.example/users/alice";
  const variants = [
    "https://GitLab.example/users/alice",
    "https://gitlab.example/users/Alice",
    "HTTPS://gitlab.example/users/alice",
    "https://gitlab.example:443/users/alice",
    "https://gitlab.example/users/%61lice",
  ];

  test("an approval matches only its exact URL, never a case, port or encoding variant", () => {
    const csv = `${conflictsHeader}${[approved, ...variants].map((url) => `user,${url},,map\n`).join("")}`;
    const users = mapped([[approved, "alice"]]);
    expect(
      getGhesPendingDecisions(
        csv,
        "",
        users,
        new Map(),
        "ghe-migrator:gitlab",
        "https://gitlab.example/api/v4",
      ).map((decision) => decision.sourceIdentity),
    ).toEqual([null, mappingKey("https://gitlab.example/api/v4", "Alice"), null, null, null]);
    expect(getGhesIdentityConflicts(csv, "user")).toEqual([approved, ...variants]);
  });

  test("the map CSV sends each approved key back byte for byte, CSV quoting included", () => {
    const quoted = 'https://gitlab.example/users/alice?a=1,2&b="x"';
    const users = mapped([
      [approved, "alice"],
      [variants[3]!, "alice-port"],
      [quoted, "alice-quoted"],
    ]);
    const csv =
      conflictsHeader +
      `user,${approved},,map\nuser,${variants[3]},,map\nuser,"${quoted.replaceAll('"', '""')}",,map\n`;
    const output = buildGhesMigrationMap(csv, "", "https://ghes.example", "org", "repo", users);
    const sent = parse(output, { columns: true }) as Record<string, string>[];
    expect(sent.map((row) => [row.source_url, row.target_url])).toEqual([
      [approved, "https://ghes.example/alice"],
      [variants[3], "https://ghes.example/alice-port"],
      [quoted, "https://ghes.example/alice-quoted"],
    ]);
  });

  test("Bitbucket Cloud upfront records retain all users and only exact approved teams", () => {
    const records =
      "model_name,source_url,target_url,state\n" +
      "repository,https://bb.example/projects/P/repos/r,,exported\n" +
      "user,https://bb.example/users/jane,,exported\n" +
      "user,https://bb.example/users/Jane,,exported\n" +
      "team,https://bb.example/admin/groups/view?name=Release%20Team#P,,exported\n" +
      "team,https://bb.example/admin/groups/view?name=Release+Team#P,,exported\n";
    const output = archiveMappingRecords(
      records,
      mapped([["https://bb.example/admin/groups/view?name=Release%20Team#P", "release-team"]]),
    );
    expect(output).toContain("user,https://bb.example/users/jane,");
    expect(output).toContain("users/Jane");
    expect(output).toContain("name=Release%20Team#P");
    expect(output).not.toContain("Release+Team");
  });

  test.each([
    ["a leading space", "user, https://gitlab.example/users/alice,,map"],
    ["a trailing space", 'user,"https://gitlab.example/users/alice ",,map'],
    ["a no-break space", "user,https://gitlab.example/users/alice ,,map"],
    ["a control character", 'user,"https://gitlab.example/users/al\u0007ice",,map'],
  ])("refuses a source URL with %s instead of trimming it", (_name, row) => {
    const csv = `${conflictsHeader}${row}\n`;
    const users = mapped([[approved, "alice"]]);
    for (const read of [
      () => getGhesIdentityConflicts(csv, "user"),
      () =>
        getGhesPendingDecisions(
          csv,
          "",
          users,
          new Map(),
          "ghe-migrator:gitlab",
          "https://gitlab.example/api/v4",
        ),
      () => buildGhesMigrationMap(csv, "", "https://ghes.example", "org", "repo", users),
    ])
      expect(read).toThrow(MalformedGhesRow);
    expect(() => checkGhesRows(csv, "conflicts", "ghe-migrator:gitlab")).toThrow(
      /^Malformed ghe-migrator conflicts record 1 for user .+: source_url has (whitespace at the start or end|control characters)\.$/,
    );
  });
});

describe("prepared GUID audit", () => {
  const repo = "repository,https://old/org/project,https://new/org/project,rename";
  const user = "user,https://old/users/sam,https://new/ghost,map";
  const merge = "team,https://old/teams/admin,https://new/orgs/org/teams/admin,merge";
  const create = "team,https://old/teams/dev,https://new/orgs/org/teams/new-dev,import";
  const approved = new Set([
    header.replace("state", "recommended_action") + [repo, user, merge, create].join("\n"),
  ]);
  const archive = {
    user: new Set(["https://old/users/sam"]),
    team: new Set(["https://old/teams/admin", "https://old/teams/dev"]),
  };
  const check = (rows: string[], archived = archive) =>
    unconfirmedMappings(
      header + [repo, ...rows].join("\n"),
      approved,
      archived,
      (row) => row.source_url,
    );

  test("accepts map to ghost, merge to an existing team and import to the decided new slug", () => {
    expect(check([user, merge, create])).toEqual([]);
  });
  test("names mismatched, missing and unexpected records", () => {
    const extra = user.replace("users/sam", "users/pat");
    expect(
      check([extra, user.replace("/ghost,", "/other,"), merge.replace(/merge$/, "merged")]),
    ).toEqual([
      "https://old/users/pat",
      "https://old/users/sam",
      "https://old/teams/admin",
      "https://old/teams/dev",
    ]);
  });
  test("a user missing from both appliance reads still belongs to the archive", () => {
    expect(
      check([user, merge, create], {
        ...archive,
        user: new Set([...archive.user, "https://old/users/pat"]),
      }),
    ).toEqual(["https://old/users/pat"]);
  });
});
