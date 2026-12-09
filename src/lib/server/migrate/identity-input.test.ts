import { expect, test } from "bun:test";
import { mappingKey } from "$lib/source/mapping-key";
import { parseIdentityCsv, validateIdentityInput, writeIdentityCsv } from "./identity-input";

test("validates the login or slug a decision names", () => {
  const user = mappingKey("https://gitlab.example/api/v4", "jsmith");
  expect(
    validateIdentityInput("ghe-migrator:gitlab", {
      sourceIdentity: user,
      targetLogin: "jsmith-gitlab",
      decision: "separate",
    }),
  ).toEqual({ sourceIdentity: user, targetLogin: "jsmith-gitlab", decision: "separate" });
  // A reserved login can be mapped to, but GHES cannot create one for a person kept separate.
  for (const login of ["admin", "Root"]) {
    expect(() =>
      validateIdentityInput("ghe-migrator:bitbucket-server", {
        sourceIdentity: mappingKey("https://bb.example/rest/api/1.0", "admin"),
        targetLogin: login,
        decision: "separate",
      }),
    ).toThrow(`${login} is reserved on GitHub. Choose another login to keep separate.`);
  }
  expect(
    validateIdentityInput("ghe-migrator:bitbucket-server", {
      sourceIdentity: mappingKey("https://bb.example/rest/api/1.0", "admin"),
      targetLogin: "admin",
      decision: "map",
    }).decision,
  ).toBe("map");
  expect(() =>
    validateIdentityInput("ghe-migrator:gitlab", {
      sourceIdentity: user,
      targetLogin: "jsmith.gitlab",
      decision: "separate",
    }),
  ).toThrow("Enter a valid new GitHub login.");
  // ghe-migrator can only import or merge a team, so no team is created separately, whatever its slug.
  for (const [kind, sourceIdentity] of [
    ["ghe-migrator:gitlab:team", mappingKey("https://gitlab.example/api/v4", "ops")],
    ["ghe-migrator:bitbucket-server:team", mappingKey("https://bb.example/rest/api/1.0", "ops")],
  ] as const)
    for (const targetLogin of ["ops-gitlab", "Ops Team"])
      expect(() =>
        validateIdentityInput(kind, { sourceIdentity, targetLogin, decision: "separate" }),
      ).toThrow("Choose merge or create for a GHES team.");
  // Mannequins are attributed after a GHEC import; there is nothing to keep separate.
  expect(() =>
    validateIdentityInput("mannequin-login", {
      sourceIdentity: "alice",
      targetLogin: "alice-separate",
      decision: "separate",
    }),
  ).toThrow("Only GHES users can be kept separate.");
});

test("exports the scoped names accepted by CSV import", () => {
  const api = "https://gitlab.example/api/v4";
  const kind = "ghe-migrator:gitlab:team";
  const sourceIdentity = mappingKey(api, "eng/tools");
  const csv = writeIdentityCsv(
    kind,
    [{ sourceIdentity, targetLogin: "tools", decision: "map" }],
    "destination",
  );
  expect(csv).toBe(
    "source,source_group,organization,ghes_team,decision\nGitLab · gitlab.example,eng/tools,destination,tools,map\n",
  );
  expect(parseIdentityCsv(kind, csv, api, "destination").mappings).toEqual([
    { sourceIdentity, targetLogin: "tools", decision: "map" },
  ]);
  expect(() => parseIdentityCsv(kind, csv, api, "other")).toThrow("organization");
  expect(() => parseIdentityCsv(kind, csv, "https://other/api/v4", "destination")).toThrow(
    "source",
  );
  expect(
    parseIdentityCsv(kind, csv.replace(",tools,map\n", ",,\n"), api, "destination").undecided,
  ).toBe(1);
});
test("refuses duplicate mannequin logins", () => {
  expect(() =>
    parseIdentityCsv("mannequin-login", "source_identity,target_username\nAlice,one\nalice,two"),
  ).toThrow("duplicate");
});
test.each(["=formula", "+name", "@name", "'group"])(
  "round-trips the literal group %s without a spreadsheet formula",
  (name) => {
    const api = "https://source/rest/api/1.0";
    const key = mappingKey(api, name);
    const kind = "ghe-migrator:bitbucket-server:team";
    const csv = writeIdentityCsv(
      kind,
      [{ sourceIdentity: key, targetLogin: "ops", decision: "map" }],
      "acme",
    );
    expect(csv).toContain(`,'${name},`);
    expect(parseIdentityCsv(kind, csv, api, "acme").mappings[0]?.sourceIdentity).toBe(key);
  },
);

test("rejects an unrecognized decision for a filled GHES user", () => {
  const csv =
    "source,source_username,ghes_username,decision\nGitLab · gitlab.example,alice,alice,merge\n";
  expect(() =>
    parseIdentityCsv("ghe-migrator:gitlab", csv, "https://gitlab.example/api/v4"),
  ).toThrow("CSV row 2: Enter map or keep_separate as the decision.");
});

test("accepts managed organization member logins for mannequin reclaims", () => {
  const input = { sourceIdentity: "jsmith", targetLogin: "jordan-smith_acme" };
  expect(validateIdentityInput("mannequin-login", input)).toEqual(input);
  expect(() =>
    validateIdentityInput("ghe-migrator:gitlab", {
      ...input,
      sourceIdentity: mappingKey("https://gitlab.example/api/v4", "jsmith"),
    }),
  ).toThrow("Enter a valid target GitHub username.");
});
