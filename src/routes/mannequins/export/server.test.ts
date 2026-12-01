import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { parse } from "csv-parse/sync";
import { closeStore, getDb, initStore } from "$lib/server/core/db";
import * as targets from "$lib/server/core/targets";
import {
  discoverIdentityMapping,
  listIdentityMappings,
  saveIdentityMappings,
} from "$lib/server/migrate/database/identity-mappings";
import type { IdentitySourceKind } from "$lib/server/migrate/identity-input";
import { sourceIdentityRef } from "$lib/server/migrate/source-identity";
import type { RepositoryIdentities } from "$lib/server/profile/collection/identity-records";
import { settleProfileInventoryRun } from "$lib/server/profile/database/inventories";
import { createProfileRun } from "$lib/server/profile/database/runs";
import { DOMAIN_STORES } from "$lib/server/schemas";
import type { SourceNamespaceInventory } from "$lib/source/types";
import { actions } from "../+page.server";
import { GET } from "./+server";

const keys = [
  "GITLAB_SOURCE_API_URL",
  "GITLAB_SOURCE_NAMESPACE",
  "GH_TARGET_PAT",
  "GH_TARGET_ORG",
  "GHES_TARGET_ID",
  "GHES_TARGET_API_URL",
  "GHES_TARGET_ORG",
  "GHES_TARGET_ADMIN_PAT",
] as const;
const original = new Map(keys.map((key) => [key, process.env[key]]));
const API = "https://ghes.example.com/api/v3";

beforeEach(() => {
  initStore(":memory:", [...DOMAIN_STORES]);
  for (const key of keys) delete process.env[key];
  process.env.GH_TARGET_ORG = "cloud-org";
  process.env.GH_TARGET_PAT = "cloud-token";
  process.env.GHES_TARGET_API_URL = "https://ghes.example.com";
  process.env.GHES_TARGET_ORG = "server-org,other-org";
  process.env.GHES_TARGET_ADMIN_PAT = "server-token";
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
): Promise<Response> {
  const url = new URL("http://localhost/mannequins/export");
  url.search = new URLSearchParams({ target, org, sourceKind }).toString();
  if (draft) url.searchParams.set("draft", draft);
  return GET({ url, locals: { authEnabled: false } } as never);
}

function upload(target: string, organization: string, sourceKind: string, csv: string) {
  const body = new FormData();
  body.set("target", target);
  body.set("organization", organization);
  body.set("sourceKind", sourceKind);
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

describe("Mappings CSV export and import", () => {
  const kind = "ghe-migrator:gitlab";
  // Inert markers stand in for provider tokens an exact key may carry.
  const alice = "https://gitlab.example/users/alice";
  const jsmith = "https://gitlab.example/users/jsmith";
  const pending = "https://gitlab.example/users/pending";
  const tokened = `${alice}?private_token=inert-token-1`;
  const tokenedPending = `${jsmith}?private_token=inert-token-2`;

  function seed() {
    saveIdentityMappings(API, "server-org", kind, [
      { sourceIdentity: alice, targetLogin: "alice" },
      { sourceIdentity: jsmith, targetLogin: "jsmith-gitlab", decision: "separate" },
      { sourceIdentity: tokened, targetLogin: "alice-two" },
    ]);
    for (const key of [pending, tokenedPending])
      discoverIdentityMapping(API, "server-org", kind, key);
  }

  test("writes exact recognized keys, refs for the rest, and never a token", async () => {
    seed();
    const response = await download("ghes", "server-org", kind);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/csv; charset=utf-8");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("content-disposition")).toBe(
      'attachment; filename="mappings-ghes.example.com-server-org-gitlab.csv"',
    );
    const text = await response.text();
    expect(text).not.toMatch(/inert-token|private_token/);
    expect(parse(text)).toEqual([
      ["source_identity", "target_username", "decision", "source"],
      [alice, "alice", "map", "alice"],
      [
        `ref:${sourceIdentityRef(kind, tokened)}`,
        "alice-two",
        "map",
        "gitlab.example (unrecognized identity URL)",
      ],
      [jsmith, "jsmith-gitlab", "keep_separate", "jsmith"],
      [
        `ref:${sourceIdentityRef(kind, tokenedPending)}`,
        "",
        "",
        "gitlab.example (unrecognized identity URL)",
      ],
      [pending, "", "", "pending"],
    ]);
    const audit = getDb()
      .query("SELECT action, resource_id, metadata FROM audit_events")
      .all() as Array<{ action: string; resource_id: string; metadata: string }>;
    expect(audit).toMatchObject([
      { action: "migration.identity_mappings_exported", resource_id: "server-org" },
    ]);
    expect(JSON.parse(audit[0]!.metadata)).toEqual({
      targetProfileId: "ghes",
      organization: "server-org",
      sourceKind: kind,
      count: 5,
      pending: 2,
      byRef: 2,
    });
  });

  test("importing the export unchanged saves the same decisions on the same exact keys", async () => {
    seed();
    const before = decisions("server-org", kind);
    const csv = await (await download("ghes", "server-org", kind)).text();

    const result = await upload("ghes", "server-org", kind, csv);

    expect(result).toEqual({ success: "Saved 3 mapping(s). 2 left undecided." });
    expect(decisions("server-org", kind)).toEqual(before);
  });

  test("decisions filled into the export are saved on the keys and refs it names", async () => {
    seed();
    const csv = await (await download("ghes", "server-org", kind)).text();
    const filled = csv
      .replace(
        `ref:${sourceIdentityRef(kind, tokenedPending)},,,`,
        `ref:${sourceIdentityRef(kind, tokenedPending)},jsmith-two,keep_separate,`,
      )
      .replace(`${pending},,,`, `${pending},pending-ghes,map,`);

    // A user decision covers the instance, so the file imports from another organization too.
    const result = await upload("ghes", "other-org", kind, filled);

    expect(result).toEqual({ success: "Saved 5 mapping(s)." });
    expect(decisions("server-org", kind)).toMatchObject({
      [pending]: ["pending-ghes", "map", "approved"],
      [tokenedPending]: ["jsmith-two", "separate", "approved"],
      [tokened]: ["alice-two", "map", "approved"],
    });
    const audit = JSON.stringify(
      getDb().query("SELECT resource_id, metadata FROM audit_events").all(),
    );
    expect(audit).not.toMatch(/inert-token|private_token|gitlab\.example/);
  });

  test("refuses the whole file for an unknown ref, a changed decision or a missing decision", async () => {
    seed();
    const header = "source_identity,target_username,decision,source\n";
    const cases: Array<[string, string]> = [
      [
        `ref:${"0".repeat(64)},bob,map,\n`,
        "CSV row 2: No listed identity matches this ref; export the CSV again.",
      ],
      // A ref is bound to its identity type: a team ref never names a user.
      [
        `ref:${sourceIdentityRef(`${kind}:team`, tokened)},bob,map,\n`,
        "CSV row 2: No listed identity matches this ref; export the CSV again.",
      ],
      [`${pending},pending-ghes,,\n`, "CSV row 2: Enter map or keep_separate as the decision."],
      [
        `${pending},pending-ghes,rename,\n`,
        "CSV row 2: Enter map or keep_separate as the decision.",
      ],
      [`${pending},,map,\n`, "CSV row 2: Enter a valid target GitHub username."],
      [`${alice},alice,keep_separate,\n`, "A different decision is already saved for alice."],
      [`${pending},,,\n`, "The CSV has no decisions to save. Fill in target_username for a row."],
      [`${pending},a,map,\n${pending},b,map,\n`, "CSV row 3: duplicate source identity."],
    ];
    const before = decisions("server-org", kind);
    for (const [rows, error] of cases) {
      const result = await upload("ghes", "server-org", kind, `${header}${rows}`);
      expect(result).toMatchObject({ status: 400, data: { error } });
      expect(JSON.stringify(result)).not.toMatch(/inert-token|gitlab\.example/);
    }
    expect(decisions("server-org", kind)).toEqual(before);
  });

  test("a recognized pending key's ref resolves too, so a ref and its key are the same identity", async () => {
    seed();
    const header = "source_identity,target_username,decision,source\n";
    const ref = `ref:${sourceIdentityRef(kind, pending)}`;
    expect(
      await upload(
        "ghes",
        "server-org",
        kind,
        `${header}${ref},pending-ghes,map,\n${pending},x,map,\n`,
      ),
    ).toMatchObject({
      status: 400,
      data: { error: "CSV row 3: duplicate source identity." },
    });
    expect(await upload("ghes", "server-org", kind, `${header}${ref},pending-ghes,map,\n`)).toEqual(
      {
        success: "Saved 1 mapping(s).",
      },
    );
    expect(decisions("server-org", kind)[pending]).toEqual(["pending-ghes", "map", "approved"]);
  });

  test("keeps the CSV text exact: refs for quoted or formula keys, and inert formula displays", async () => {
    const user = "ghe-migrator:bitbucket-server";
    const team = "ghe-migrator:bitbucket-server:team";
    const dash = "https://bb.example/users/-cmd";
    const formula = "https://bb.example/users/=SUM(1)";
    const quoted = 'https://bb.example/admin/groups/view?name=ops,"core"#PROF01';
    saveIdentityMappings(API, "server-org", user, [
      { sourceIdentity: dash, targetLogin: "cmd" },
      { sourceIdentity: formula, targetLogin: "sum" },
    ]);
    saveIdentityMappings(API, "server-org", team, [{ sourceIdentity: quoted, targetLogin: "ops" }]);

    // Only plain slug characters are written raw; the display column is still made inert.
    const users = await (await download("ghes", "server-org", user)).text();
    expect(parse(users)).toEqual([
      ["source_identity", "target_username", "decision", "source"],
      [dash, "cmd", "map", "'-cmd"],
      [
        `ref:${sourceIdentityRef(user, formula)}`,
        "sum",
        "map",
        "bb.example (unrecognized identity URL)",
      ],
    ]);
    // A group name with CSV syntax is not a plain name, so it leaves the file only as a ref.
    const teams = await (await download("ghes", "server-org", team)).text();
    expect(parse(teams)).toEqual([
      ["source_identity", "target_team_slug", "source"],
      [`ref:${sourceIdentityRef(team, quoted)}`, "ops", "bb.example (unrecognized identity URL)"],
    ]);
    for (const [kindOf, csv, saved] of [
      [user, users, 2],
      [team, teams, 1],
    ] as const)
      expect(await upload("ghes", "server-org", kindOf, csv)).toEqual({
        success: `Saved ${saved} mapping(s).`,
      });
    expect(decisions("server-org", team)).toEqual({ [quoted]: ["ops", "map", "approved"] });
    // An administrator may still type a quoted exact key into a file.
    const typed = `source_identity,target_team_slug\n"${quoted.replaceAll('"', '""')}",ops\n`;
    expect(await upload("ghes", "server-org", team, typed)).toEqual({
      success: "Saved 1 mapping(s).",
    });
  });
});

describe("Mappings CSV export of keys whose raw text is not safe", () => {
  // Each key displays as a recognized name, or carries text the display drops,
  // yet its exact text holds an inert token marker in a component the export
  // cannot vouch for: a dot segment, a context path, or a name with separators.
  // Dot segments and encoding are never parsed away to recognize a name.
  const GITLAB_HOST = "gitlab.example (unrecognized identity URL)";
  const hostile: Array<[IdentitySourceKind, string, string]> = [
    ["ghe-migrator:gitlab", "https://gitlab.example/inert-token-a/../users/alice", GITLAB_HOST],
    ["ghe-migrator:gitlab", "https://gitlab.example/inert-token-b/%2E%2E/bob", GITLAB_HOST],
    ["ghe-migrator:gitlab:team", "https://gitlab.example/groups/inert-token-c/../ops", GITLAB_HOST],
    ["ghe-migrator:bitbucket-server", "https://bb.example/inert-token-d/users/dave", "dave"],
    [
      "ghe-migrator:bitbucket-server",
      "https://bb.example/users/erin;private_token=inert-token-e",
      "bb.example (unrecognized identity URL)",
    ],
    [
      "ghe-migrator:bitbucket-server:team",
      "https://bb.example/inert-token-f/admin/groups/view?name=ops#PROJ",
      "PROJ / ops",
    ],
    [
      "ghe-migrator:bitbucket-server:team",
      "https://bb.example/admin/groups/view?name=ops;private_token=inert-token-g#PROJ",
      "bb.example (unrecognized identity URL)",
    ],
    [
      "ghe-migrator:gitlab",
      "https://gitlab.example/-/inert-token-h/users/alice?x=1",
      "gitlab.example (unrecognized identity URL)",
    ],
  ];

  test("writes a ref and a name built from validated parts, never the raw text", async () => {
    for (const [kind, key] of hostile)
      saveIdentityMappings(API, "server-org", kind, [
        { sourceIdentity: key, targetLogin: "someone" },
      ]);
    for (const kind of new Set(hostile.map(([kind]) => kind))) {
      const before = decisions("server-org", kind);
      const csv = await (await download("ghes", "server-org", kind)).text();
      expect(csv).not.toMatch(/inert-token|private_token/);
      const rows = parse(csv).slice(1) as string[][];
      const expected = hostile
        .filter(([kindOf]) => kindOf === kind)
        .map(([, key, source]) => [`ref:${sourceIdentityRef(kind, key)}`, source]);
      expect(rows.map((row) => [row[0], row.at(-1)]).sort()).toEqual(expected.sort());
      // The refs import back to the same exact keys in the same scope.
      expect(await upload("ghes", "server-org", kind, csv)).toEqual({
        success: `Saved ${expected.length} mapping(s).`,
      });
      expect(decisions("server-org", kind)).toEqual(before);
    }
    const audit = JSON.stringify(
      getDb().query("SELECT resource_id, metadata FROM audit_events").all(),
    );
    expect(audit).not.toMatch(/inert-token|private_token|example/);
  });

  test("still writes canonical provider URLs exactly", async () => {
    const team = "ghe-migrator:bitbucket-server:team";
    const user = "ghe-migrator:bitbucket-server";
    const group = "https://bb.example/admin/groups/view?name=dev-team#PROJ";
    const slug = "https://bb.example/users/j.smith_corp.com";
    saveIdentityMappings(API, "server-org", team, [{ sourceIdentity: group, targetLogin: "dev" }]);
    saveIdentityMappings(API, "server-org", user, [
      { sourceIdentity: slug, targetLogin: "jsmith" },
    ]);
    expect(parse(await (await download("ghes", "server-org", team)).text())).toEqual([
      ["source_identity", "target_team_slug", "source"],
      [group, "dev", "PROJ / dev-team"],
    ]);
    expect(parse(await (await download("ghes", "server-org", user)).text())).toEqual([
      ["source_identity", "target_username", "decision", "source"],
      [slug, "jsmith", "map", "j.smith_corp.com"],
    ]);
  });
});

describe("Mappings CSV size limits", () => {
  const kind = "ghe-migrator:gitlab";

  test("5000 mappings round-trip and a 5001st pending row refuses the whole download", async () => {
    saveIdentityMappings(
      API,
      "server-org",
      kind,
      Array.from({ length: 5000 }, (_, i) => ({
        sourceIdentity: `https://gitlab.example/users/u${i}`,
        targetLogin: "mapped",
      })),
    );
    const csv = await (await download("ghes", "server-org", kind)).text();
    expect(await upload("ghes", "server-org", kind, csv)).toEqual({
      success: "Saved 5000 mapping(s).",
    });
    discoverIdentityMapping(API, "server-org", kind, "https://gitlab.example/users/pending");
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
    const header = "source_identity,target_username,decision,source\n";
    // Vary the host length so the complete serialized file lands exactly on the byte limit.
    let remaining = 2560 * 1024 - header.length;
    const mappings = Array.from({ length: 5000 }, (_, i) => {
      const bytes = Math.floor(remaining / (5000 - i));
      remaining -= bytes;
      const name = `u${i}`;
      const prefix = "https://";
      const suffix = `.example/users/${name}`;
      const tail = `,mapped,map,${name}\n`;
      const host = "a".repeat(bytes - prefix.length - suffix.length - tail.length);
      return { sourceIdentity: prefix + host + suffix, targetLogin: "mapped" };
    });
    saveIdentityMappings(API, "server-org", kind, mappings);
    const csv = await (await download("ghes", "server-org", kind)).text();
    expect(new Blob([csv]).size).toBe(2560 * 1024);
    expect(await upload("ghes", "server-org", kind, csv)).toEqual({
      success: "Saved 5000 mapping(s).",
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
  test("team exports belong to one organization and carry no decision column", async () => {
    const kind = "ghe-migrator:gitlab:team";
    const ops = "https://gitlab.example/groups/ops";
    saveIdentityMappings(API, "server-org", kind, [
      { sourceIdentity: ops, targetLogin: "server-ops" },
    ]);
    discoverIdentityMapping(API, "other-org", kind, ops);

    expect(parse(await (await download("ghes", "server-org", kind)).text())).toEqual([
      ["source_identity", "target_team_slug", "source"],
      [ops, "server-ops", "ops"],
    ]);
    const other = await (await download("ghes", "other-org", kind)).text();
    expect(parse(other)).toEqual([
      ["source_identity", "target_team_slug", "source"],
      [ops, "", "ops"],
    ]);
    // GHES can only merge a team, so a team file never takes a decision column.
    expect(
      await upload(
        "ghes",
        "other-org",
        kind,
        `source_identity,target_team_slug,decision\n${ops},ops,map\n`,
      ),
    ).toMatchObject({ status: 400, data: { error: expect.stringContaining("headers") } });
    expect(
      await upload("ghes", "other-org", kind, other.replace(`${ops},,`, `${ops},other-ops,`)),
    ).toEqual({
      success: "Saved 1 mapping(s).",
    });
    expect(listIdentityMappings(API, "server-org")).toMatchObject([{ targetLogin: "server-ops" }]);
    expect(listIdentityMappings(API, "other-org")).toMatchObject([{ targetLogin: "other-ops" }]);
  });

  test("a GHEC mannequin export round-trips its own organization's approved mappings", async () => {
    process.env.GH_TARGET_ORG = "cloud-org,cloud-two";
    saveIdentityMappings("https://api.github.com", "cloud-org", "mannequin-login", [
      { sourceIdentity: "ghost", targetLogin: "octocat" },
    ]);
    const csv = await (await download("ghec", "cloud-org", "mannequin-login")).text();
    expect(csv).toBe("source_identity,target_username\nghost,octocat\n");
    expect(await (await download("ghec", "cloud-two", "mannequin-login")).text()).toBe(
      "source_identity,target_username\n",
    );
    expect(await upload("ghec", "cloud-org", "mannequin-login", csv)).toEqual({
      success: "Saved 1 mapping(s).",
    });
    // A mannequin file has no decision column; keep separate is for GHES users only.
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
  function seedProfile(paths: string[], records: RepositoryIdentities[]) {
    process.env.GITLAB_SOURCE_API_URL = api;
    process.env.GITLAB_SOURCE_NAMESPACE = "platform/allowed";
    createProfileRun({
      id: "sample",
      sourceProvider: "gitlab",
      sourceApiUrl: api,
      org: "platform",
    });
    const inventory: SourceNamespaceInventory = {
      version: 1,
      provider: "gitlab",
      namespace: "platform",
      sourceApiUrl: api,
      projectCount: { kind: "exact", value: paths.length },
      projects: paths.map((path, index) => ({
        provider: "gitlab",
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
      "sample",
      inventory,
      1,
      undefined,
      undefined,
      new Map(records.map((row, index) => [String(index), row])),
    );
  }
  const person = (login: string, sourceIdentity = `https://gitlab.example/users/${login}`) => ({
    sourceIdentity,
    login,
    displayName: login,
    email: `${login}@example.com`,
  });
  test("downloads only undecided identities in authorized nested namespaces and imports partial opaque references in scope", async () => {
    const opaque = person("hidden", "https://gitlab.example/context/users/hidden");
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
              { sourceIdentity: "https://gitlab.example/groups/tools", displayName: "Tools" },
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
          list: async (args: unknown) => {
            requests.push(args);
            return {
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
      expect(rows[1]).toEqual([alice.sourceIdentity, "Alice", "alice"]);
      expect(rows[2]![0]).toMatch(/^ref:[a-f0-9]{64}$/);
      expect(rows[3]![1]).toBe("");
      const edited = csv.replace(`${rows[2]![0]},,`, `${rows[2]![0]},new-login,`);
      expect(await upload("ghes", "other-org", kind, edited)).toMatchObject({ status: 400 });
      expect(await upload("ghes", "server-org", kind, edited)).toEqual({
        success: "Saved 2 mapping(s). 1 left undecided.",
      });
      expect(decisions("server-org", kind)[opaque.sourceIdentity]).toEqual([
        "new-login",
        "map",
        "approved",
      ]);
      expect(decisions("server-org", kind)[admin.sourceIdentity]).toBeUndefined();
      const teamCsv = await (await download("ghes", "server-org", `${kind}:team`, "csv")).text();
      expect(parse(teamCsv)[1]).toEqual(["https://gitlab.example/groups/tools", "tools", "tools"]);
      expect(requests).toEqual([{ per_page: 100 }, { org: "server-org", per_page: 100 }]);
    } finally {
      client.mockRestore();
    }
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
