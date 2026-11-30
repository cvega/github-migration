import { expect, test } from "bun:test";
import {
  bitbucketGroupIdentity,
  bitbucketUserIdentity,
  parseIdentityCsv,
  safeGhesSourceIdentity,
  sourceIdentityLabel,
  validateIdentityInput,
} from "./identity-input";

test("Bitbucket group mappings display the group under distinct project keys", () => {
  const kind = "ghe-migrator:bitbucket-server:team";
  for (const key of ["TEST", "PROF01"]) {
    const id = bitbucketGroupIdentity("https://bb.example/context/rest/api/1.0", key, "group&a");
    expect(id).toBe(`https://bb.example/context/admin/groups/view?name=group%26a#${key}`);
    expect(sourceIdentityLabel(kind, id)).toBe(`${key}/group&a`);
    expect(sourceIdentityLabel(kind, id.split("#")[0]!)).toBe("group&a");
    expect(sourceIdentityLabel("ghe-migrator:gitlab:team", id)).toBe(id);
  }
  expect(() => bitbucketGroupIdentity("https://bb.example", "invalid/key", "group")).toThrow(
    "project key",
  );
});

test("manual Bitbucket user mappings keep the archive URL but display the source username", () => {
  const base = "https://bb.example/context/rest/api/1.0";
  const kind = "ghe-migrator:bitbucket-server";
  const identity = bitbucketUserIdentity(base, "source user");
  expect(identity).toBe("https://bb.example/context/users/source%20user");
  expect(sourceIdentityLabel(kind, identity)).toBe("source user");
  expect(sourceIdentityLabel(kind, "http://bitbucket:7990/users/admin")).toBe("admin");
  expect(() => bitbucketUserIdentity(base, "../alice")).toThrow("username");
});

test("preserves an exact project-scoped Bitbucket group URL from a team CSV", () => {
  const source = "http://bitbucket/admin/groups/view?name=project_admin_access#TEST";
  expect(
    parseIdentityCsv(
      "ghe-migrator:bitbucket-server:team",
      `source_identity,target_team_slug\n${source},project_admin_access`,
    ),
  ).toEqual([{ sourceIdentity: source, targetLogin: "project_admin_access" }]);
  expect(() =>
    validateIdentityInput("ghe-migrator:bitbucket-server:team", {
      sourceIdentity: source,
      targetLogin: "other-org/team",
    }),
  ).toThrow("slug");
});

test("parses identity CSV without requiring the target user to exist", () => {
  expect(
    parseIdentityCsv(
      "ghe-migrator:bitbucket-server",
      "source_identity,target_username\nhttp://source/users/alice,alice-target\n",
    ),
  ).toEqual([{ sourceIdentity: "http://source/users/alice", targetLogin: "alice-target" }]);
});

test("rejects malformed, ambiguous, or unsafe input", () => {
  expect(() =>
    parseIdentityCsv("mannequin-login", "source_identity,target_username\nAlice,one\nalice,two\n"),
  ).toThrow("duplicate");
  expect(() => parseIdentityCsv("mannequin-login", "source,target\nalice,one")).toThrow("headers");
  expect(() =>
    validateIdentityInput("ghe-migrator:bitbucket-server", {
      sourceIdentity: "https://user:secret@source/users/a",
      targetLogin: "alice",
    }),
  ).toThrow("without credentials");
});

test("projects a reported GHES source URL to the identity a mapping is saved against", () => {
  expect(
    safeGhesSourceIdentity(
      "ghe-migrator:gitlab",
      "https://inert:secret@gitlab.example/users/jsmith?private_token=inert#frag",
    ),
  ).toBe("https://gitlab.example/users/jsmith");
  expect(
    safeGhesSourceIdentity(
      "ghe-migrator:bitbucket-server:team",
      "https://inert:secret@bb.example/admin/groups/view?name=project_admin_access&token=inert#PROF01",
    ),
  ).toBe("https://bb.example/admin/groups/view?name=project_admin_access#PROF01");
  expect(
    safeGhesSourceIdentity("ghe-migrator:gitlab:team", "https://gitlab.example/groups/a?x=1#y"),
  ).toBe("https://gitlab.example/groups/a#y");
  for (const unsafe of [
    "ftp://gitlab.example/users/a",
    "not a url",
    "javascript:alert(1)",
    `https://gitlab.example/${"a".repeat(2048)}`,
    "https://gitlab.example/users/a\u0007",
  ])
    expect(safeGhesSourceIdentity("ghe-migrator:gitlab", unsafe)).toBeNull();
  expect(safeGhesSourceIdentity("mannequin-login", "ghost")).toBeNull();
});
