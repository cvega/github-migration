import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { listAuditEvents } from "$lib/server/core/auth/audit";
import { closeStore, initStore } from "$lib/server/core/db";
import { listIdentityMappings } from "$lib/server/migrate/database/identity-mappings";
import {
  bytesOf,
  INVALID_UTF8,
  MULTIBYTE_SPLITS,
  splitAt,
  utf8,
} from "$lib/server/migrate/ghes/ssh-bytes.fixture";
import { writeIdentityCsv } from "$lib/server/migrate/identity-input";
import { DOMAIN_STORES } from "$lib/server/schemas";
import { GitLabClient } from "$lib/server/source/gitlab/client";
import { collectGitLabIdentities } from "$lib/server/source/gitlab/identities";
import { mappingKey } from "$lib/source/mapping-key";
import { identityMappingSummary } from "./catalog";
import { saveMappingInput } from "./saved";

const keys = [
  "GITLAB_SOURCE_URL",
  "GITLAB_CLOUD_SOURCE_TOKEN",
  "GITHUB_CLOUD_SOURCE_TOKEN",
  "GITHUB_SOURCE_URL",
  "GHEC_TARGET_TOKEN",
  "GHEC_TARGET_ORGS",
  "GHES_TARGET_URL",
  "GHES_TARGET_ORGS",
  "GHES_TARGET_TOKEN",
  "BITBUCKET_CLOUD_SOURCE_TOKEN",
  "BITBUCKET_SOURCE_URL",
] as const;
const original = new Map(keys.map((key) => [key, process.env[key]]));
const GHES_API = "https://ghes.example.com/api/v3";
const locals = { authEnabled: false } as App.Locals;

beforeEach(() => {
  initStore(":memory:", [...DOMAIN_STORES]);
  for (const key of keys) delete process.env[key];
  process.env.GHEC_TARGET_ORGS = "cloud-org";
  process.env.GHEC_TARGET_TOKEN = "cloud-token";
  process.env.GHES_TARGET_URL = "https://ghes.example.com";
  process.env.GHES_TARGET_ORGS = "server-org";
  process.env.GHES_TARGET_TOKEN = "server-token";
  process.env.BITBUCKET_SOURCE_URL = "https://bitbucket.example.com";
});

afterEach(() => {
  closeStore();
  for (const key of keys) {
    const value = original.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function form(fields: Record<string, string | File>): FormData {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) data.set(key, value);
  return data;
}

const ghes = { target: "ghes", organization: " server-org " };

describe("saving identity mappings", () => {
  test.each([
    [
      "an unknown target",
      { target: "unknown", organization: "server-org", sourceKind: "mannequin-id" },
    ],
    ["no target", { organization: "server-org", sourceKind: "mannequin-id" }],
    [
      "another target's organization",
      { target: "ghes", organization: "cloud-org", sourceKind: "mannequin-id" },
    ],
    ["an unknown identity type", { ...ghes, sourceKind: "email" }],
    [
      "a GHES identity type on a GHEC target",
      { target: "ghec", organization: "cloud-org", sourceKind: "ghe-migrator:gitlab" },
    ],
  ])("rejects %s before reading any mapping", async (_name, fields) => {
    const result = await saveMappingInput(
      form({ ...fields, sourceIdentity: "M1", targetLogin: "octocat" }),
      locals,
    );
    expect(result).toMatchObject({
      status: 400,
      data: { error: "Choose a configured target, organization, and identity type." },
    });
  });

  test("saves one form mapping and records the audit event", async () => {
    const result = await saveMappingInput(
      form({
        target: "ghec",
        organization: "cloud-org",
        sourceKind: "mannequin-id",
        sourceIdentity: "M_1",
        targetLogin: "octocat",
      }),
      { authEnabled: true } as App.Locals,
    );

    expect(result).toEqual({ success: "Saved mapping for M_1." });
    expect(listIdentityMappings("https://api.github.com", "cloud-org")).toMatchObject([
      { sourceKind: "mannequin-id", sourceIdentity: "M_1", targetLogin: "octocat" },
    ]);
    expect(listAuditEvents()).toMatchObject([
      { action: "migration.identity_mappings_saved", resourceId: "cloud-org" },
    ]);
  });

  test("only an Atlassian account ID can be saved as an unprofiled Cloud person", async () => {
    process.env.BITBUCKET_CLOUD_SOURCE_TOKEN = "cloud";
    const fields = {
      ...ghes,
      sourceKind: "ghe-migrator:bitbucket-server",
      sourceOrigin: "https://api.bitbucket.org",
      targetLogin: "maria",
    };
    for (const sourceIdentity of [
      "maria",
      "712020:maria",
      "aaaaaaaa-bbbb-cccc-dddd-111111111111",
    ]) {
      expect(await saveMappingInput(form({ ...fields, sourceIdentity }), locals)).toMatchObject({
        status: 400,
      });
    }
    for (const sourceIdentity of [
      "5b10ac8d82e05b22cc7d4ef5",
      "712020:aaaaaaaa-bbbb-cccc-dddd-111111111111",
    ]) {
      expect(await saveMappingInput(form({ ...fields, sourceIdentity }), locals)).toMatchObject({
        success: expect.any(String),
      });
      expect(
        listIdentityMappings(GHES_API, "server-org").map((row) => row.sourceIdentity),
      ).toContain(mappingKey("https://api.bitbucket.org/2.0", sourceIdentity));
    }
  });

  test("builds a Bitbucket user identity from a username", async () => {
    const result = await saveMappingInput(
      form({
        ...ghes,
        sourceKind: "ghe-migrator:bitbucket-server",
        sourceIdentity: "jane.doe",
        targetLogin: "jane",
      }),
      locals,
    );

    expect(result).toEqual({ success: "Saved mapping for jane.doe." });
    expect(listIdentityMappings(GHES_API, "server-org")).toMatchObject([
      {
        sourceIdentity: mappingKey("https://bitbucket.example.com/rest/api/1.0", "jane.doe"),
        targetLogin: "jane",
      },
    ]);
  });

  test("builds a Bitbucket group identity from its configured source and group name", async () => {
    const result = await saveMappingInput(
      form({
        ...ghes,
        sourceKind: "ghe-migrator:bitbucket-server:team",
        sourceIdentity: "Release Team",
        decision: "create",
        targetLogin: "release-team",
      }),
      locals,
    );

    expect(result).toEqual({ success: "Saved mapping for Release Team." });
    expect(listIdentityMappings(GHES_API, "server-org")).toMatchObject([
      {
        sourceIdentity: mappingKey("https://bitbucket.example.com/rest/api/1.0", "Release Team"),
        targetLogin: "release-team",
      },
    ]);
  });

  // Keys are stored exactly as entered, so a padded value is refused instead of trimmed.
  test.each([
    ["a padded mannequin ID", { sourceKind: "mannequin-id", sourceIdentity: " M_1 " }],
    [
      "a padded target login",
      {
        sourceKind: "mannequin-id",
        sourceIdentity: "M_1",
        targetLogin: "octocat ",
      },
    ],
    [
      "a padded GHES source URL",
      {
        sourceKind: "ghe-migrator:gitlab",
        sourceIdentity: "https://gitlab.example.com/kim ",
      },
    ],
    [
      "a padded Bitbucket username",
      {
        sourceKind: "ghe-migrator:bitbucket-server",
        sourceIdentity: " jane.doe",
      },
    ],
    [
      "a padded Bitbucket group name",
      {
        sourceKind: "ghe-migrator:bitbucket-server:team",
        sourceIdentity: "Release Team ",
      },
    ],
  ])("refuses %s and saves nothing", async (_name, fields) => {
    const result = await saveMappingInput(
      form({ ...ghes, targetLogin: "octocat", ...fields }),
      locals,
    );
    expect(result).toMatchObject({ status: 400 });
    expect(JSON.stringify(result)).not.toContain("M_1");
    expect(listIdentityMappings(GHES_API, "server-org")).toEqual([]);
    expect(listIdentityMappings("https://api.github.com", "cloud-org")).toEqual([]);
  });

  test("reports why a Bitbucket identity cannot be built", async () => {
    delete process.env.BITBUCKET_SOURCE_URL;
    const result = await saveMappingInput(
      form({
        ...ghes,
        sourceKind: "ghe-migrator:bitbucket-server",
        sourceIdentity: "jane",
        targetLogin: "jane",
      }),
      locals,
    );

    expect(result).toMatchObject({
      status: 400,
      data: { error: "Choose a configured source." },
    });
    expect(listIdentityMappings(GHES_API, "server-org")).toEqual([]);
  });

  test("reports an invalid form mapping", async () => {
    const result = await saveMappingInput(
      form({ ...ghes, sourceKind: "mannequin-id", sourceIdentity: "M1", targetLogin: "-bad" }),
      locals,
    );
    expect(result).toMatchObject({
      status: 400,
      data: { error: "Enter a valid target GitHub username." },
    });
  });

  test("imports a CSV file instead of the form fields", async () => {
    const csv = "source_identity,target_username\nM1,alice\nM2,bob\n";
    const result = await saveMappingInput(
      form({
        ...ghes,
        sourceKind: "mannequin-id",
        sourceIdentity: "ignored",
        targetLogin: "ignored",
        csv: new File([csv], "users.csv", { type: "text/csv" }),
      }),
      locals,
    );

    expect(result).toEqual({ success: "Saved 2 mappings." });
    expect(listIdentityMappings(GHES_API, "server-org").map((m) => m.targetLogin)).toEqual([
      "alice",
      "bob",
    ]);
  });

  test("treats an empty CSV file as absent", async () => {
    const result = await saveMappingInput(
      form({
        ...ghes,
        sourceKind: "mannequin-id",
        sourceIdentity: "M3",
        targetLogin: "carol",
        csv: new File([], "empty.csv"),
      }),
      locals,
    );
    expect(result).toEqual({ success: "Saved mapping for M3." });
  });

  test("rejects a CSV file over 2560 KiB", async () => {
    const result = await saveMappingInput(
      form({
        ...ghes,
        sourceKind: "mannequin-id",
        csv: new File(["x".repeat(2560 * 1024 + 1)], "big.csv"),
      }),
      locals,
    );
    expect(result).toMatchObject({
      status: 400,
      data: { error: "CSV files must be 2560 KiB or smaller." },
    });
  });

  describe("uploaded CSV bytes", () => {
    // Uploaded fields become exact keys, so the file is decoded once from all
    // of its bytes and invalid UTF-8 is refused instead of replaced.
    const header = "source,source_username,ghes_username,decision\n";
    const upload = (parts: Uint8Array<ArrayBuffer>[]) =>
      saveMappingInput(
        form({
          ...ghes,
          sourceKind: "ghe-migrator:bitbucket-server",
          csv: new File(parts, "users.csv"),
        }),
        locals,
      );

    test.each(MULTIBYTE_SPLITS)(
      "saves a URL with %s split after byte %i of it as the exact key",
      async (char, offset) => {
        const prefix = `\uFEFF${header}Bitbucket Data Center · bitbucket.example.com,j`;
        const user = `j${char}rg`;
        const bytes = utf8(
          `\uFEFF${header}Bitbucket Data Center · bitbucket.example.com,${user},alice,map\n`,
        );

        expect(await upload(splitAt(bytes, utf8(prefix).length + offset))).toEqual({
          success: `Saved mapping for ${user}.`,
        });
        // The leading BOM is dropped, as before; nothing else changes.
        expect(listIdentityMappings(GHES_API, "server-org").map((m) => m.sourceIdentity)).toEqual([
          mappingKey("https://bitbucket.example.com/rest/api/1.0", user),
        ]);
      },
    );

    test.each(INVALID_UTF8)("refuses a file with %s, saving nothing", async (_defect, bytes) => {
      const result = await upload([
        bytesOf(`${header}Bitbucket Data Center · bitbucket.example.com,j`, bytes, "rg,alice\n"),
      ]);

      expect(result).toMatchObject({
        status: 400,
        data: { error: "The CSV file is not valid UTF-8 text. Nothing was saved." },
      });
      expect(listIdentityMappings(GHES_API, "server-org")).toEqual([]);
      expect(listAuditEvents()).toEqual([]);
    });
  });
});

test("typed and profiled GitLab identities round-trip through CSV to the same approval", async () => {
  process.env.GITLAB_SOURCE_URL = "https://gitlab.example/api/v4";
  const client = new GitLabClient({
    baseUrl: process.env.GITLAB_SOURCE_URL,
    token: "fixture",
    fetch: async (url) => {
      const path = new URL(url.toString()).pathname;
      if (path.endsWith("/user")) return Response.json({ username: "exporter", is_admin: false });
      if (path.endsWith("/projects/1"))
        return Response.json({
          namespace: { kind: "user", full_path: "owner" },
          issues_enabled: false,
          merge_requests_enabled: false,
        });
      if (path.endsWith("/repository/commits")) return new Response(null, { status: 403 });
      return Response.json(
        path.endsWith("/members")
          ? [{ username: "jsmith", name: "J Smith", access_level: 30 }]
          : [],
      );
    },
  });
  const report = await collectGitLabIdentities(
    client,
    { projects: [{ sourceId: "1" }] },
    { apiCallCeiling: 4 },
  );
  const observed = report.get("1")?.people;
  if (observed?.kind !== "at-least") throw new Error("Expected partial identity coverage");
  const form = new FormData();
  const kind = "ghe-migrator:gitlab";
  for (const [field, value] of Object.entries({
    target: "ghes",
    organization: "server-org",
    sourceKind: kind,
    sourceIdentity: "jsmith",
    targetLogin: "chosen",
  }))
    form.set(field, value);
  const locals = { authEnabled: false } as App.Locals;
  expect(await saveMappingInput(form, locals)).toEqual({ success: "Saved mapping for jsmith." });
  const person = observed.records.find((record) => record.login === "jsmith");
  if (!person) throw new Error("Missing profiled identity");
  const csv = writeIdentityCsv(
    kind,
    [{ sourceIdentity: person.sourceIdentity, targetLogin: "chosen", decision: "map" }],
    "server-org",
  );
  form.set("csv", new File([csv], "people.csv"));
  expect(await saveMappingInput(form, locals)).toEqual({ success: "Saved mapping for jsmith." });
  expect(listIdentityMappings(GHES_API, "server-org").map((row) => row.sourceIdentity)).toEqual([
    person.sourceIdentity,
  ]);
});

test("a form opened before a source change cannot write to the replacement source", async () => {
  const result = await saveMappingInput(
    form({
      ...ghes,
      sourceKind: "ghe-migrator:bitbucket-server",
      source: "Bitbucket Data Center · previous.example.com",
      sourceIdentity: "jsmith",
      targetLogin: "chosen",
    }),
    locals,
  );
  expect(result).toMatchObject({ status: 400 });
  expect(listIdentityMappings(GHES_API, "server-org")).toEqual([]);
});

test("a target-only or replacement source cannot claim an approved mannequin login", async () => {
  const common = {
    target: "ghec",
    organization: "cloud-org",
    sourceKind: "mannequin-login",
    sourceIdentity: "jsmith",
    targetLogin: "jordan-smith_acme",
  };
  const source = {
    reclaimProvider: "bitbucket-server",
    sourceOrigin: "https://bitbucket.example.com",
    reclaimSource: "Bitbucket Data Center · bitbucket.example.com",
  };
  expect(await saveMappingInput(form({ ...common, ...source }), locals)).toEqual({
    success: "Saved mapping for jsmith.",
  });
  expect(await saveMappingInput(form(common), locals)).toMatchObject({
    status: 400,
    data: { error: expect.stringContaining("already approved") },
  });
  process.env.BITBUCKET_SOURCE_URL = "https://replacement.example";
  expect(await saveMappingInput(form({ ...common, ...source }), locals)).toMatchObject({
    status: 400,
  });
  expect(
    await saveMappingInput(
      form({
        ...common,
        ...source,
        sourceOrigin: "https://replacement.example",
        reclaimSource: "Bitbucket Data Center · replacement.example",
      }),
      locals,
    ),
  ).toMatchObject({ status: 400, data: { error: expect.stringContaining("already approved") } });
  expect(listIdentityMappings("https://api.github.com", "cloud-org")).toMatchObject([
    {
      sourceOrigin: "https://bitbucket.example.com",
      sourceLabel: source.reclaimSource,
      targetLogin: common.targetLogin,
    },
  ]);
});

test("both configured GitHub editions save reclaims under their own origin and label", async () => {
  process.env.GITHUB_CLOUD_SOURCE_TOKEN = "cloud-source";
  process.env.GITHUB_SOURCE_URL = "https://enterprise.example";
  const { reclaimSources } = await identityMappingSummary(
    new URL("http://localhost/mannequins?target=ghec"),
  );
  const github = reclaimSources.filter((source) => source.provider === "github");
  expect(github.map(({ origin, label }) => [origin, label]).sort()).toEqual([
    ["https://api.github.com", "GitHub.com · api.github.com"],
    ["https://enterprise.example", "GitHub Enterprise Server · enterprise.example"],
  ]);
  for (const [i, { origin, label }] of github.entries()) {
    const sourceIdentity = `person-${i}`;
    const fields = {
      target: "ghec",
      organization: "cloud-org",
      sourceKind: "mannequin-login",
      sourceIdentity,
      targetLogin: "chosen",
      reclaimProvider: "github",
      reclaimSource: label,
      sourceOrigin: origin,
    };
    expect(await saveMappingInput(form(fields), locals)).toHaveProperty("success");
    expect(listIdentityMappings("https://api.github.com", "cloud-org", origin)).toMatchObject([
      { sourceIdentity, sourceOrigin: origin, sourceLabel: label },
    ]);
  }
});

test("manual GHES mappings keep the same login distinct across GitLab connections", async () => {
  process.env.GITLAB_SOURCE_URL = "https://gitlab.example";
  process.env.GITLAB_CLOUD_SOURCE_TOKEN = "cloud";
  const fields = { ...ghes, sourceKind: "ghe-migrator:gitlab", sourceIdentity: "jsmith" };
  for (const [host, targetLogin] of [
    ["gitlab.com", "cloud-user"],
    ["gitlab.example", "self-user"],
  ] as const) {
    const origin = `https://${host}`;
    const source = `GitLab · ${host}`;
    expect(
      await saveMappingInput(
        form({ ...fields, source, sourceOrigin: origin, targetLogin }),
        locals,
      ),
    ).toHaveProperty("success");
    expect(listIdentityMappings(GHES_API, "server-org", origin)).toMatchObject([
      {
        sourceIdentity: mappingKey(`${origin}/api/v4`, "jsmith"),
        sourceOrigin: origin,
        targetLogin,
      },
    ]);
  }
  expect(
    await saveMappingInput(
      form({
        ...fields,
        source: "GitLab · gitlab.example",
        sourceOrigin: "https://gitlab.com",
        targetLogin: "wrong",
      }),
      locals,
    ),
  ).toMatchObject({ status: 400 });
});
