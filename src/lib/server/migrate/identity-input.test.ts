import { expect, test } from "bun:test";
import {
  bitbucketGroupIdentity,
  bitbucketUserIdentity,
  parseIdentityCsv,
  validateIdentityInput,
} from "./identity-input";
import { sourceIdentityDisplay } from "./source-identity";

const label = (kind: string, identity: string) => sourceIdentityDisplay(kind, identity).label;

test("Bitbucket group mappings display the group under distinct project keys", () => {
  const kind = "ghe-migrator:bitbucket-server:team";
  for (const key of ["TEST", "PROF01"]) {
    const id = bitbucketGroupIdentity("https://bb.example/context/rest/api/1.0", key, "group&a");
    expect(id).toBe(`https://bb.example/context/admin/groups/view?name=group%26a#${key}`);
    expect(sourceIdentityDisplay(kind, id)).toEqual({
      label: `${key} / group&a`,
      recognized: true,
    });
    // A group URL without its project, or under another kind, is not a known shape.
    expect(sourceIdentityDisplay(kind, id.split("#")[0]!)).toEqual({
      label: "bb.example/context/admin/groups/view",
      recognized: false,
    });
    expect(label("ghe-migrator:gitlab:team", id)).toBe("bb.example/context/admin/groups/view");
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
  expect(label(kind, identity)).toBe("source user");
  expect(label(kind, "http://bitbucket:7990/users/admin")).toBe("admin");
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

test("keeps an exact GHES source URL with its query and fragment as the key", () => {
  for (const sourceIdentity of [
    "https://gitlab.example/users/alice?view=1",
    "https://gitlab.example/users/alice#x",
    "https://bb.example/admin/groups/view?name=a&extra=1#P",
  ])
    expect(
      validateIdentityInput("ghe-migrator:gitlab", { sourceIdentity, targetLogin: "alice" }),
    ).toEqual({ sourceIdentity, targetLogin: "alice" });
  for (const sourceIdentity of ["ftp://gitlab.example/users/a", "not a url"])
    expect(() =>
      validateIdentityInput("ghe-migrator:gitlab", { sourceIdentity, targetLogin: "alice" }),
    ).toThrow("exact HTTP(S) source URLs without credentials");
});
