import { expect, test } from "bun:test";
import {
  exportedSourceIdentity,
  ghesSourceDisplay,
  ghesSourceKey,
  ghesSourceName,
  isStorableSourceIdentity,
  sourceIdentityAuditId,
  sourceIdentityDisplay,
  sourceIdentityRef,
  sourceIdentityText,
  UNRECOGNIZED_IDENTITY_URL,
} from "./source-identity";

// Inert credential markers: redaction is asserted against these, never real tokens.
const SECRET = "inert-secret-marker";

test("a reported URL is its own key, query and fragment included, with nothing normalized", () => {
  for (const raw of [
    "https://gitlab.example/users/alice",
    "https://gitlab.example/users/alice?private_token=inert-secret-marker",
    "https://gitlab.example/users/alice?b=2&a=1",
    "https://gitlab.example/users/alice/#frag",
    "https://bb.example/admin/groups/view?name=group%26a#PROF01",
    "HTTPS://GitLab.Example:443/users/Alice",
  ])
    expect(ghesSourceKey(raw)).toBe(raw);
});

test("rejects URLs that cannot be stored as a key", () => {
  for (const raw of [
    "",
    "not a url",
    "javascript:alert(1)",
    "ftp://gitlab.example/users/a",
    `https://user:${SECRET}@gitlab.example/users/a`,
    `https://${SECRET}@gitlab.example/users/a`,
    " https://gitlab.example/users/a",
    "https://gitlab.example/users/a\u0007",
    `https://gitlab.example/${"a".repeat(2048)}`,
  ])
    expect(ghesSourceKey(raw)).toBeNull();
  expect(isStorableSourceIdentity("ghe-migrator:gitlab", "https://u:p@g.example/a")).toBe(false);
  // Mannequin identities are validated on input and are not URLs.
  expect(isStorableSourceIdentity("mannequin-login", "ghost")).toBe(true);
});

test("GitLab URLs that differ only in query or fragment are distinct keys and refs", () => {
  const kind = "ghe-migrator:gitlab";
  const urls = [
    "https://gitlab.example/users/alice",
    "https://gitlab.example/users/alice?x=1",
    "https://gitlab.example/users/alice?x=2",
    "https://gitlab.example/users/alice#x",
  ];
  expect(new Set(urls.map(ghesSourceKey)).size).toBe(urls.length);
  expect(new Set(urls.map((url) => sourceIdentityRef(kind, url))).size).toBe(urls.length);
  // The same URL under another kind is another identity.
  expect(sourceIdentityRef(kind, urls[0]!)).not.toBe(sourceIdentityRef(`${kind}:team`, urls[0]!));
  for (const url of urls) expect(sourceIdentityRef(kind, url)).toMatch(/^[0-9a-f]{64}$/);
});

test("displays known Bitbucket and GitLab user and group shapes by name", () => {
  const cases: [string, string, string][] = [
    ["ghe-migrator:bitbucket-server", "https://bb.example/users/j.smith", "j.smith"],
    ["ghe-migrator:bitbucket-server", "https://bb.example/ctx/users/source%20user", "source user"],
    [
      "ghe-migrator:bitbucket-server:team",
      "https://bb.example/admin/groups/view?name=project_admin_access#PROF01",
      "PROF01 / project_admin_access",
    ],
    [
      "ghe-migrator:bitbucket-server:team",
      "https://bb.example/ctx/admin/groups/view?name=Release%20Team#PRJ",
      "PRJ / Release Team",
    ],
    ["ghe-migrator:gitlab", "https://gitlab.example/alice", "alice"],
    ["ghe-migrator:gitlab", "https://gitlab.example/users/alice.b-c_d", "alice.b-c_d"],
    ["ghe-migrator:gitlab:team", "https://gitlab.example/groups/platform/ops", "platform/ops"],
  ];
  for (const [kind, url, label] of cases)
    expect(sourceIdentityDisplay(kind, url)).toEqual({ label, recognized: true });
});

test("Bitbucket groups with the same name in two projects, or two names in one, display apart", () => {
  const kind = "ghe-migrator:bitbucket-server:team";
  const base = "https://bb.example/admin/groups/view";
  const labels = [`${base}?name=admins#P1`, `${base}?name=admins#P2`, `${base}?name=ops#P1`].map(
    (url) => sourceIdentityText(kind, url),
  );
  expect(labels).toEqual(["P1 / admins", "P2 / admins", "P1 / ops"]);
});

test("unrecognized or rejected URLs show the host only, with the marker", () => {
  const cases: [string, string, string][] = [
    // A query or fragment is not part of a known user shape, so it is never displayed.
    [
      "ghe-migrator:gitlab",
      `https://gitlab.example/users/alice?private_token=${SECRET}`,
      "gitlab.example",
    ],
    ["ghe-migrator:gitlab", `https://gitlab.example/users/alice#${SECRET}`, "gitlab.example"],
    ["ghe-migrator:gitlab", `https://user:${SECRET}@gitlab.example/users/alice`, "gitlab.example"],
    ["ghe-migrator:gitlab", "https://gitlab.example/a/b/c", "gitlab.example"],
    ["ghe-migrator:gitlab:team", "https://gitlab.example/groups/a?x=1", "gitlab.example"],
    [
      "ghe-migrator:bitbucket-server:team",
      `https://bb.example/admin/groups/view?name=a&token=${SECRET}#P1`,
      "bb.example",
    ],
    [
      "ghe-migrator:bitbucket-server:team",
      "https://bb.example/admin/groups/view?name=a#bad/key",
      "bb.example",
    ],
    [
      "ghe-migrator:bitbucket-server:team",
      "https://bb.example/admin/groups/view?name=a%3Ab#P1",
      "bb.example",
    ],
    ["ghe-migrator:bitbucket-server", "https://bb.example/users/%E0%A4%A", "bb.example"],
    ["ghe-migrator:bitbucket-server", "https://bb.example:7990/", "bb.example:7990"],
    // An opaque path segment can be a token: no part of an unrecognized path is shown.
    ["ghe-migrator:gitlab", `https://gitlab.example/-/${SECRET}/users/alice`, "gitlab.example"],
    ["ghe-migrator:gitlab", `https://gitlab.example/users/${SECRET}/x`, "gitlab.example"],
    [
      "ghe-migrator:gitlab:team",
      `https://gitlab.example/groups/a/../${SECRET}%2F`,
      "gitlab.example",
    ],
    ["ghe-migrator:bitbucket-server", `https://bb.example/${SECRET}/users/a%2F`, "bb.example"],
    [
      "ghe-migrator:bitbucket-server:team",
      `https://bb.example/${SECRET}/admin/groups/view?name=a/b#P1`,
      "bb.example",
    ],
    ["ghe-migrator:gitlab", `https://gitlab.example:8443/${SECRET}/x`, "gitlab.example:8443"],
    ["ghe-migrator:unknown-provider", `https://h.example/${SECRET}`, "h.example"],
  ];
  for (const [kind, url, label] of cases) {
    expect(ghesSourceDisplay(kind, url)).toEqual({ label, recognized: false });
    expect(sourceIdentityText(kind, url)).toBe(`${label} (${UNRECOGNIZED_IDENTITY_URL})`);
    expect(sourceIdentityText(kind, url)).not.toContain(SECRET);
    expect(sourceIdentityText(kind, url)).not.toContain("/");
  }
  for (const value of ["not a url", `javascript:${SECRET}`, `ftp://${SECRET}@h/x`])
    expect(sourceIdentityText("ghe-migrator:gitlab", value)).toBe(UNRECOGNIZED_IDENTITY_URL);
  const long = ghesSourceDisplay("ghe-migrator:gitlab", `https://g.example/${"a/".repeat(300)}`);
  expect(long).toEqual({ label: "g.example", recognized: false });
  const host = `${"h".repeat(60)}.${"i".repeat(60)}.${"j".repeat(60)}.${"k".repeat(60)}.example`;
  expect(
    Array.from(ghesSourceDisplay("ghe-migrator:gitlab", `https://${host}/a/b`).label).length,
  ).toBe(200);
});

test("audit records point at a GHES identity by ref and at a mannequin login directly", () => {
  const url = `https://gitlab.example/users/a?t=${SECRET}`;
  expect(sourceIdentityAuditId("ghe-migrator:gitlab", url)).toBe(
    `ref:${sourceIdentityRef("ghe-migrator:gitlab", url)}`,
  );
  expect(sourceIdentityAuditId("mannequin-login", "ghost")).toBe("ghost");
  expect(sourceIdentityDisplay("mannequin-login", "ghost")).toEqual({
    label: "ghost",
    recognized: true,
  });
});

test("an unpaired surrogate is not a key, while valid pairs and an authentic U+FFFD are kept", () => {
  // URL parsing would accept each of these by rewriting the surrogate as U+FFFD.
  for (const raw of [
    "https://gitlab.example/users/a\uD800",
    "https://gitlab.example/users/a\uDC00b",
    "https://gitlab.example/users/a\uDE00\uD83D",
    "https://gitlab.example/users/a?t=\uD83D",
  ]) {
    expect(URL.canParse(raw)).toBe(true);
    expect(ghesSourceKey(raw)).toBeNull();
    expect(isStorableSourceIdentity("ghe-migrator:gitlab", raw)).toBe(false);
  }
  for (const raw of [
    "https://gitlab.example/users/a😀",
    "https://gitlab.example/users/a�",
    "https://gitlab.example/users/a%EF%BF%BD",
  ])
    expect(ghesSourceKey(raw)).toBe(raw);
});

test("names only recognized source users and groups, for suggestions and reserved logins", () => {
  expect(
    [
      ["ghe-migrator:bitbucket-server", "https://bitbucket.example/users/j.smith"],
      ["ghe-migrator:bitbucket-server", "https://bitbucket.org/1f2e3d4c"],
      ["ghe-migrator:bitbucket-server:team", "https://bb.example/admin/groups/view?name=ops#P1"],
      ["ghe-migrator:gitlab", "https://gitlab.example/users/admin"],
      ["ghe-migrator:gitlab", "https://gitlab.example/admin"],
      ["ghe-migrator:gitlab", "https://gitlab.example/users/admin?private_token=inert"],
      ["ghe-migrator:gitlab:team", "https://gitlab.example/groups/platform/release-team"],
      ["ghe-migrator:gitlab:team", "https://gitlab.example/projects/release"],
    ].map(([kind, url]) => ghesSourceName(kind!, url!)),
  ).toEqual(["j.smith", null, "ops", "admin", "admin", null, "release-team", null]);
});

test("a CSV export writes a key raw only when its exact text is a canonical root provider shape", () => {
  const raw: Array<[string, string, string]> = [
    ["ghe-migrator:gitlab", "https://gitlab.example/users/alice", "alice"],
    ["ghe-migrator:gitlab", "https://gitlab.example/alice/", "alice"],
    ["ghe-migrator:gitlab:team", "https://gitlab.example/groups/ops/core", "ops/core"],
    ["ghe-migrator:bitbucket-server", "http://bb.example:7990/users/j.smith@corp", "j.smith@corp"],
    [
      "ghe-migrator:bitbucket-server:team",
      "https://bb.example/admin/groups/view?name=dev%20team#P_1",
      "P_1 / dev team",
    ],
  ];
  for (const [kind, key, source] of raw)
    expect(exportedSourceIdentity(kind, key)).toEqual({ sourceIdentity: key, source });
});

test("a CSV export writes a ref and no unvalidated text for every other GHES key", () => {
  // Each key holds the inert marker where URL parsing or the display would hide or tolerate it.
  const refs: Array<[string, string, string]> = [
    // Parsing removes dot segments, so the path shown is not the text stored.
    ["ghe-migrator:gitlab", `https://gitlab.example/${SECRET}/../users/alice`, "alice"],
    ["ghe-migrator:gitlab", `https://gitlab.example/${SECRET}/%2e%2e/alice`, "alice"],
    ["ghe-migrator:gitlab:team", `https://gitlab.example/groups/${SECRET}/../ops`, "ops"],
    ["ghe-migrator:bitbucket-server", `https://bb.example/${SECRET}/./../users/dave`, "dave"],
    // A context path or an unshown prefix is not part of the name.
    ["ghe-migrator:bitbucket-server", `https://bb.example/${SECRET}/users/dave`, "dave"],
    [
      "ghe-migrator:bitbucket-server:team",
      `https://bb.example/${SECRET}/admin/groups/view?name=ops#PROJ`,
      "PROJ / ops",
    ],
    // Text a parser normalizes: letter case, a default port, empty userinfo or query, backslashes.
    ["ghe-migrator:gitlab", "https://GitLab.example/users/alice", "alice"],
    ["ghe-migrator:gitlab", "https://gitlab.example:443/users/alice", "alice"],
    ["ghe-migrator:gitlab", "https://@gitlab.example/users/alice", "alice"],
    ["ghe-migrator:gitlab", "https://gitlab.example/users/alice?", "alice"],
    ["ghe-migrator:gitlab", "https://gitlab.example\\users\\alice", "alice"],
  ];
  const unrecognized: Array<[string, string]> = [
    ["ghe-migrator:bitbucket-server", `https://bb.example/users/a;private_token=${SECRET}`],
    ["ghe-migrator:bitbucket-server", `https://bb.example/users/%61${SECRET}`],
    ["ghe-migrator:bitbucket-server", `https://bb.example/users/dave?private_token=${SECRET}`],
    [
      "ghe-migrator:bitbucket-server:team",
      `https://bb.example/admin/groups/view?name=a;t=${SECRET}#PROJ`,
    ],
    [
      "ghe-migrator:bitbucket-server:team",
      `https://bb.example/admin/groups/view?name=ops&t=${SECRET}#PROJ`,
    ],
    [
      "ghe-migrator:bitbucket-server:team",
      `https://bb.example/admin/groups/view?name=ops#PROJ%3B${SECRET}`,
    ],
    ["ghe-migrator:bitbucket-server:team", `https://bb.example/admin/groups/view?name=+ops#PROJ`],
    ["ghe-migrator:gitlab", `https://gitlab.example/-/${SECRET}/users/alice`],
    ["ghe-migrator:gitlab:team", `https://gitlab.example/groups/ops#${SECRET}`],
    ["ghe-migrator:gitlab:unknown", `https://gitlab.example/users/${SECRET}`],
  ];
  for (const [kind, key, source] of [
    ...refs,
    ...unrecognized.map(([kind, key]): [string, string, string] => [
      kind,
      key,
      `${new URL(key).host} (${UNRECOGNIZED_IDENTITY_URL})`,
    ]),
  ]) {
    const exported = exportedSourceIdentity(kind, key);
    expect(exported).toEqual({ sourceIdentity: `ref:${sourceIdentityRef(kind, key)}`, source });
    expect(JSON.stringify(exported)).not.toContain(SECRET);
  }
  expect(exportedSourceIdentity("ghe-migrator:gitlab", "not a url")).toEqual({
    sourceIdentity: `ref:${sourceIdentityRef("ghe-migrator:gitlab", "not a url")}`,
    source: UNRECOGNIZED_IDENTITY_URL,
  });
});

test("a CSV export writes validated mannequin logins and IDs as they are", () => {
  expect(exportedSourceIdentity("mannequin-login", "ghost")).toEqual({
    sourceIdentity: "ghost",
    source: "ghost",
  });
  expect(exportedSourceIdentity("mannequin-id", "MDQ6VXNlcjE=")).toEqual({
    sourceIdentity: "MDQ6VXNlcjE=",
    source: "MDQ6VXNlcjE=",
  });
});
