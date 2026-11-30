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
    ["ghe-migrator:bitbucket-server", "https://bb.example/ctx/users/j.smith@corp", "j.smith@corp"],
    ["ghe-migrator:bitbucket-server", "https://bb.example/users/svc_build~2-x/", "svc_build~2-x"],
    [
      "ghe-migrator:bitbucket-server:team",
      "https://bb.example/admin/groups/view?name=project_admin_access#PROF01",
      "PROF01 / project_admin_access",
    ],
    [
      "ghe-migrator:bitbucket-server:team",
      "https://bb.example/ctx/admin/groups/view?name=release-team.v2#prj_2",
      "prj_2 / release-team.v2",
    ],
    ["ghe-migrator:gitlab", "https://gitlab.example/alice", "alice"],
    ["ghe-migrator:gitlab", "https://gitlab.example/users/alice.b-c_d", "alice.b-c_d"],
    ["ghe-migrator:gitlab", "https://gitlab.example/legacy.name-1/", "legacy.name-1"],
    ["ghe-migrator:gitlab:team", "https://gitlab.example/groups/platform/ops", "platform/ops"],
    ["ghe-migrator:gitlab:team", "https://gitlab.example/groups/a/b_c/d.e-f/", "a/b_c/d.e-f"],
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

test("a recognized shape is validated on its raw text, so parameters and encoding show the host only", () => {
  const user = "ghe-migrator:bitbucket-server";
  const group = "ghe-migrator:bitbucket-server:team";
  const gitlab = "ghe-migrator:gitlab";
  const gitlabGroup = "ghe-migrator:gitlab:team";
  const view = "https://bb.example/admin/groups/view";
  const cases: Array<[string, string]> = [
    // Matrix parameters and other delimiters inside a component.
    [user, `https://bb.example/users/alice;private_token=${SECRET}`],
    [user, `https://bb.example/users/alice;${SECRET}`],
    [user, `https://bb.example/users/alice,${SECRET}`],
    [user, `https://bb.example/users/alice:${SECRET}`],
    [user, `https://bb.example/users/alice!${SECRET}`],
    [user, `https://bb.example/ctx;t=${SECRET}/users/alice`],
    [group, `${view}?name=ops;t=${SECRET}#PROJ`],
    [group, `${view};t=${SECRET}?name=ops#PROJ`],
    [group, `${view}?name=ops#PROJ;t=${SECRET}`],
    [gitlab, `https://gitlab.example/users/alice;t=${SECRET}`],
    [gitlab, `https://gitlab.example/alice;${SECRET}`],
    [gitlabGroup, `https://gitlab.example/groups/ops;t=${SECRET}/core`],
    // Percent-encoding and form encoding, which would need decoding to show.
    [user, `https://bb.example/users/%61lice${SECRET}`],
    [user, `https://bb.example/users/alice%3B${SECRET}`],
    [user, `https://bb.example/ctx%2F${SECRET}/users/alice`],
    [group, `${view}?name=ops%3B${SECRET}#PROJ`],
    [group, `${view}?name=ops+${SECRET}#PROJ`],
    [group, `${view}?name=ops#PR%4FJ`],
    [gitlab, `https://gitlab.example/users/%61lice`],
    [gitlabGroup, `https://gitlab.example/groups/ops/%63ore`],
    // Unexpected segments, queries, fragments and dot segments.
    [user, `https://bb.example/users/alice/${SECRET}`],
    [user, `https://bb.example/users/alice//`],
    [user, `https://bb.example/../users/alice`],
    [user, `https://bb.example/users/..`],
    [user, `https://bb.example/users/alice#${SECRET}`],
    [group, `${view}/?name=ops#PROJ`],
    [group, `${view}?name=ops`],
    [group, `${view}?name=ops&name=${SECRET}#PROJ`],
    [group, `${view}?name=#PROJ`],
    [group, `${view}?name=ops#~${SECRET}`],
    [gitlab, `https://gitlab.example/users/alice/${SECRET}`],
    [gitlab, `https://gitlab.example/users`],
    [gitlab, `https://gitlab.example/groups`],
    [gitlab, `https://gitlab.example/alice.git`],
    [gitlab, `https://gitlab.example/alice.`],
    [gitlab, `https://gitlab.example/-alice`],
    [gitlab, `https://gitlab.example/.alice`],
    [gitlab, `https://gitlab.example/a`],
    [gitlabGroup, `https://gitlab.example/groups/ops//core`],
    [gitlabGroup, `https://gitlab.example/groups/ops/./core`],
    [gitlabGroup, `https://gitlab.example/groups/ops/core.atom`],
    [gitlabGroup, `https://gitlab.example/groups/${"g/".repeat(21)}`],
    // Text URL parsing would trim, strip or rewrite.
    [gitlab, " https://gitlab.example/users/alice"],
    [gitlab, "https://gitlab.example/users/alice "],
    [gitlab, "https://gitlab.example/users/al\tice"],
    [gitlab, "https://gitlab.example/users/al\nice"],
    [gitlab, "https://gitlab.example/users\\alice"],
    [gitlab, "https:gitlab.example/users/alice"],
    [gitlab, "https:///gitlab.example/users/alice"],
    [user, "https://bb.example/users/jörg"],
    // Overlong components and names longer than one display line.
    [user, `https://bb.example/users/${"a".repeat(128)}`],
    [group, `${view}?name=ops#P${"K".repeat(128)}`],
    [group, `${view}?name=${"g".repeat(256)}#P`],
    [group, `${view}?name=${"g".repeat(190)}#PROJECT_KEY`],
    [gitlab, `https://gitlab.example/${"a".repeat(201)}`],
    [gitlabGroup, `https://gitlab.example/groups/${"a".repeat(256)}`],
  ];
  for (const [kind, url] of cases) {
    const host = new URL(url).host;
    expect([url, ghesSourceDisplay(kind, url)]).toEqual([url, { label: host, recognized: false }]);
    expect(ghesSourceName(kind, url)).toBeNull();
    const exported = exportedSourceIdentity(kind, url);
    expect(exported).toEqual({
      sourceIdentity: `ref:${sourceIdentityRef(kind, url)}`,
      source: `${host} (${UNRECOGNIZED_IDENTITY_URL})`,
    });
    expect(`${sourceIdentityText(kind, url)} ${JSON.stringify(exported)}`).not.toContain(SECRET);
  }
});

test("ordinary provider names up to their documented limits are shown exactly as written", () => {
  const cases: Array<[string, string, string, string]> = [
    ["ghe-migrator:bitbucket-server", "https://bb.example/users/admin", "admin", "admin"],
    [
      "ghe-migrator:bitbucket-server",
      "https://bb.example/users/J_Smith-2",
      "J_Smith-2",
      "J_Smith-2",
    ],
    [
      "ghe-migrator:bitbucket-server",
      `https://bb.example/users/${"s".repeat(127)}`,
      "s".repeat(127),
      "s".repeat(127),
    ],
    [
      "ghe-migrator:bitbucket-server:team",
      `https://bb.example/bitbucket/admin/groups/view?name=stash-users#${"K".repeat(128)}`,
      `${"K".repeat(128)} / stash-users`,
      "stash-users",
    ],
    [
      "ghe-migrator:bitbucket-server:team",
      `https://bb.example/admin/groups/view?name=${"g".repeat(150)}#P`,
      `P / ${"g".repeat(150)}`,
      "g".repeat(150),
    ],
    [
      "ghe-migrator:gitlab",
      "https://gitlab.example/users/jane.doe_1-x",
      "jane.doe_1-x",
      "jane.doe_1-x",
    ],
    ["ghe-migrator:gitlab", "https://gitlab.example/ab", "ab", "ab"],
    [
      "ghe-migrator:gitlab",
      `https://gitlab.example/${"a".repeat(200)}`,
      "a".repeat(200),
      "a".repeat(200),
    ],
    ["ghe-migrator:gitlab", "https://gitlab.example/gitops", "gitops", "gitops"],
    ["ghe-migrator:gitlab:team", "https://gitlab.example/groups/q", "q", "q"],
    [
      "ghe-migrator:gitlab:team",
      "https://gitlab.example/groups/Org_1/sub-group.x",
      "Org_1/sub-group.x",
      "sub-group.x",
    ],
  ];
  for (const [kind, url, label, name] of cases) {
    expect(ghesSourceDisplay(kind, url)).toEqual({ label, recognized: true });
    expect(ghesSourceName(kind, url)).toBe(name);
  }
});

test("an authority URL parsing would rewrite is unrecognized and shows only the parsed host", () => {
  const cases: Array<[string, string, string]> = [
    // Parsing decodes the escape, so the raw authority is not the host shown.
    ["ghe-migrator:gitlab", "https://%67itlab.invalid/fixture", "gitlab.invalid"],
    ["ghe-migrator:gitlab", "https://%67itlab.invalid/users/fixture", "gitlab.invalid"],
    ["ghe-migrator:gitlab:team", "https://%67itlab.invalid/groups/fixture", "gitlab.invalid"],
    ["ghe-migrator:bitbucket-server", "https://%62b.invalid/users/fixture", "bb.invalid"],
    [
      "ghe-migrator:bitbucket-server:team",
      "https://%62b.invalid/admin/groups/view?name=ops#PROJ",
      "bb.invalid",
    ],
    // Controls, full-width letters and empty credentials are rewritten or dropped too.
    ["ghe-migrator:gitlab", "https://git\tlab.invalid/fixture", "gitlab.invalid"],
    ["ghe-migrator:gitlab", "https://git\nlab.invalid/fixture", "gitlab.invalid"],
    ["ghe-migrator:gitlab", "https://\uFF47itlab.invalid/fixture", "gitlab.invalid"],
    ["ghe-migrator:gitlab", "https://:@gitlab.invalid/fixture", "gitlab.invalid"],
    ["ghe-migrator:gitlab", "https://gitlab.invalid:/fixture", "gitlab.invalid"],
  ];
  for (const [kind, url, host] of cases) {
    expect(URL.canParse(url)).toBe(true);
    expect([url, ghesSourceDisplay(kind, url)]).toEqual([url, { label: host, recognized: false }]);
    expect(ghesSourceName(kind, url)).toBeNull();
    expect(exportedSourceIdentity(kind, url)).toEqual({
      sourceIdentity: `ref:${sourceIdentityRef(kind, url)}`,
      source: `${host} (${UNRECOGNIZED_IDENTITY_URL})`,
    });
  }
  // A plain authority, with any letter case, port or IPv6 literal, is still read.
  const plain: Array<[string, string]> = [
    ["https://GitLab.invalid:8443/fixture", "fixture"],
    ["http://[::1]:8080/users/fixture", "fixture"],
  ];
  for (const [url, label] of plain)
    expect(ghesSourceDisplay("ghe-migrator:gitlab", url)).toEqual({ label, recognized: true });
});

test("GitLab usernames, top-level groups and subgroups follow their own documented rules", () => {
  const user = "ghe-migrator:gitlab";
  const group = "ghe-migrator:gitlab:team";
  const base = "https://gitlab.invalid";
  const unrecognized: Array<[string, string]> = [
    // A username cannot end with a reserved file extension.
    [user, `${base}/fixture.png`],
    [user, `${base}/users/fixture.PNG`],
    [user, `${base}/fixture.json`],
    [user, `${base}/fixture.git`],
    // Nor start with one of the listed routes and a dot, or be a top-level route.
    [user, `${base}/dashboard.fixture`],
    [user, `${base}/users/Help.fixture`],
    [user, `${base}/admin`],
    [user, `${base}/users/dashboard`],
    [user, `${base}/Explore`],
    [user, `${base}/robots.txt`],
    [user, `${base}/users/health_check`],
    // Every slug starts and ends with a letter or digit, without two specials in a row.
    [user, `${base}/_fixture`],
    [user, `${base}/fixture_`],
    [user, `${base}/fixture-`],
    [user, `${base}/fix__ture`],
    [user, `${base}/fix.-ture`],
    // A top-level group cannot be a top-level route.
    [group, `${base}/groups/dashboard/inert-fixture`],
    [group, `${base}/groups/help`],
    [group, `${base}/groups/Admin/ops`],
    [group, `${base}/groups/v2`],
    [group, `${base}/groups/_ops/core`],
    [group, `${base}/groups/ops/core_`],
    [group, `${base}/groups/ops/a..b`],
    [group, `${base}/groups/ops/core.atom`],
    [group, `${base}/groups/ops/-`],
    [group, `${base}/groups/platform/badges`],
    [user, `${base}/fixture.patch`],
    [group, `${base}/groups/`],
    [group, `${base}/groups/${"g/".repeat(20)}g`],
  ];
  for (const [kind, url] of unrecognized) {
    expect([url, ghesSourceDisplay(kind, url)]).toEqual([
      url,
      { label: "gitlab.invalid", recognized: false },
    ]);
    expect(ghesSourceName(kind, url)).toBeNull();
  }
  const recognized: Array<[string, string, string]> = [
    // The extension and route-prefix rules are the username's alone.
    [user, `${base}/fixturepng`, "fixturepng"],
    [user, `${base}/jane.doe`, "jane.doe"],
    [user, `${base}/dashboard-fixture`, "dashboard-fixture"],
    [user, `${base}/helpdesk`, "helpdesk"],
    [user, `${base}/root`, "root"],
    [group, `${base}/groups/fixture.png`, "fixture.png"],
    [group, `${base}/groups/dashboard.fixture/ops`, "dashboard.fixture/ops"],
    // Below the top level, top-level routes are subgroups.
    [group, `${base}/groups/platform/help`, "platform/help"],
    [group, `${base}/groups/platform/dashboard/users`, "platform/dashboard/users"],
    [group, `${base}/groups/platform/groups/`, "platform/groups"],
    [group, `${base}/groups/${"g/".repeat(19)}g`, `${"g/".repeat(19)}g`],
  ];
  for (const [kind, url, label] of recognized)
    expect([url, ghesSourceDisplay(kind, url)]).toEqual([url, { label, recognized: true }]);
});

test("GitLab's complete reserved extension and positional route sets show the host and export a ref", () => {
  const user = "ghe-migrator:gitlab";
  const group = "ghe-migrator:gitlab:team";
  const base = "https://gitlab.invalid";
  const host = { label: "gitlab.invalid", recognized: false };
  // Every Mime::EXTENSION_LOOKUP key at the pinned GitLab and Rails versions.
  const extensions = `aac atom bmp css csv diff gif gz gzip html ico ics jpe jpeg jpg js json m4a
    m4v markdown md mov mp1 mp2 mp3 mp4 mpe mpeg mpg mpg4 multipart_form oga ogg ogv opus otf
    patch pdf pjpeg png rss spx svg text tif tiff ttf txt url_encoded_form vcf vtt webm webp woff
    woff2 xhtml xml yaml yml zip`.split(/\s+/);
  // Every ILLEGAL_GROUP_PATH_WORDS entry, which starts no subgroup.
  const subgroupRoutes = `- badges blame blob builds commits create create_dir edit
    environments/folders files find_file gitlab-lfs/objects info/lfs/objects new preview raw
    refs tree update wikis`.split(/\s+/);
  const unrecognized: Array<[string, string]> = [
    ...extensions.flatMap(
      (ext): Array<[string, string]> => [
        [user, `${base}/fixture.${ext}`],
        [user, `${base}/users/fixture.${ext}`],
      ],
    ),
    ...subgroupRoutes.flatMap(
      (route): Array<[string, string]> => [
        [group, `${base}/groups/platform/${route}`],
        [group, `${base}/groups/platform/${route}/`],
        [group, `${base}/groups/platform/${route.toUpperCase()}/ops`],
        [group, `${base}/groups/platform/ops/${route}`],
      ],
    ),
    [user, `${base}/files?token=inert`],
    [group, `${base}/groups/%66iles`],
    // `o` scopes organizations at the top level, so it is no group or user.
    [group, `${base}/groups/o`],
    [group, `${base}/groups/O/acme`],
    [user, `${base}/o`],
    [user, `${base}/users/o`],
  ];
  for (const [kind, url] of unrecognized) {
    expect([url, ghesSourceDisplay(kind, url)]).toEqual([url, host]);
    expect([url, ghesSourceName(kind, url)]).toEqual([url, null]);
    // The export carries the exact key's ref and the host only, never the path.
    expect([url, exportedSourceIdentity(kind, url)]).toEqual([
      url,
      {
        sourceIdentity: `ref:${sourceIdentityRef(kind, url)}`,
        source: `gitlab.invalid (${UNRECOGNIZED_IDENTITY_URL})`,
      },
    ]);
    expect(sourceIdentityRef(kind, url)).not.toBe(sourceIdentityRef(kind, `${url}x`));
  }
  const recognized: Array<[string, string, string]> = [
    // An unregistered extension, or a registered one not after a dot, is a username.
    [user, `${base}/fixture.htm`, "fixture.htm"],
    [user, `${base}/fixture.rb`, "fixture.rb"],
    [user, `${base}/fixturepatch`, "fixturepatch"],
    [user, `${base}/users/md.fixture`, "md.fixture"],
    [user, `${base}/oo`, "oo"],
    [user, `${base}/files`, "files"],
    [user, `${base}/users/Files`, "Files"],
    [group, `${base}/groups/files`, "files"],
    [group, `${base}/groups/Files/ops`, "Files/ops"],
    // Subgroup-only routes are valid at the root, and root-only routes below it.
    [group, `${base}/groups/badges`, "badges"],
    [group, `${base}/groups/badges/ops`, "badges/ops"],
    [group, `${base}/groups/platform/help`, "platform/help"],
    [group, `${base}/groups/platform/o`, "platform/o"],
    [group, `${base}/groups/platform/users/ops`, "platform/users/ops"],
    // A route is reserved only as a whole segment sequence.
    [group, `${base}/groups/platform/badges-team`, "platform/badges-team"],
    [group, `${base}/groups/platform/tree.house`, "platform/tree.house"],
    [group, `${base}/groups/platform/environments`, "platform/environments"],
    [group, `${base}/groups/platform/environments/ops`, "platform/environments/ops"],
    [group, `${base}/groups/platform/folders`, "platform/folders"],
    [group, `${base}/groups/environments/folders`, "environments/folders"],
    [group, `${base}/groups/platform/info/lfs`, "platform/info/lfs"],
    [group, `${base}/groups/platform/gitlab-lfs`, "platform/gitlab-lfs"],
    [group, `${base}/groups/platform/lfs/objects`, "platform/lfs/objects"],
  ];
  for (const [kind, url, label] of recognized) {
    expect([url, ghesSourceDisplay(kind, url)]).toEqual([url, { label, recognized: true }]);
    expect(exportedSourceIdentity(kind, url)).toEqual({ sourceIdentity: url, source: label });
  }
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
      ["ghe-migrator:gitlab", "https://gitlab.example/users/support"],
      ["ghe-migrator:gitlab", "https://gitlab.example/support"],
      ["ghe-migrator:gitlab", "https://gitlab.example/users/support?private_token=inert"],
      ["ghe-migrator:gitlab:team", "https://gitlab.example/groups/platform/release-team"],
      ["ghe-migrator:gitlab:team", "https://gitlab.example/projects/release"],
    ].map(([kind, url]) => ghesSourceName(kind!, url!)),
  ).toEqual(["j.smith", null, "ops", "support", "support", null, "release-team", null]);
});

test("a CSV export writes a key raw only when its exact text is a canonical root provider shape", () => {
  const raw: Array<[string, string, string]> = [
    ["ghe-migrator:gitlab", "https://gitlab.example/users/alice", "alice"],
    ["ghe-migrator:gitlab", "https://gitlab.example/alice/", "alice"],
    ["ghe-migrator:gitlab:team", "https://gitlab.example/groups/ops/core", "ops/core"],
    ["ghe-migrator:bitbucket-server", "http://bb.example:7990/users/j.smith@corp", "j.smith@corp"],
    [
      "ghe-migrator:bitbucket-server:team",
      "https://bb.example/admin/groups/view?name=dev-team#P_1",
      "P_1 / dev-team",
    ],
  ];
  for (const [kind, key, source] of raw)
    expect(exportedSourceIdentity(kind, key)).toEqual({ sourceIdentity: key, source });
});

test("a CSV export writes a ref and no unvalidated text for every other GHES key", () => {
  // Each key holds the inert marker where URL parsing or the display would hide or tolerate it.
  const refs: Array<[string, string, string]> = [
    // A context path or an unshown prefix is not part of the name.
    ["ghe-migrator:bitbucket-server", `https://bb.example/${SECRET}/users/dave`, "dave"],
    [
      "ghe-migrator:bitbucket-server:team",
      `https://bb.example/${SECRET}/admin/groups/view?name=ops#PROJ`,
      "PROJ / ops",
    ],
    // Authority text a parser normalizes: letter case, a default port.
    ["ghe-migrator:gitlab", "https://GitLab.example/users/alice", "alice"],
    ["ghe-migrator:gitlab", "https://gitlab.example:443/users/alice", "alice"],
  ];
  const unrecognized: Array<[string, string]> = [
    // Parsing removes dot segments, so the raw path is not a provider shape.
    ["ghe-migrator:gitlab", `https://gitlab.example/${SECRET}/../users/alice`],
    ["ghe-migrator:gitlab", `https://gitlab.example/${SECRET}/%2e%2e/alice`],
    ["ghe-migrator:gitlab:team", `https://gitlab.example/groups/${SECRET}/../ops`],
    ["ghe-migrator:bitbucket-server", `https://bb.example/${SECRET}/./../users/dave`],
    // Empty userinfo is authority text parsing drops, so the authority is not plain.
    ["ghe-migrator:gitlab", "https://@gitlab.example/users/alice"],
    // An empty query, a backslash and encoded text are not plain components.
    ["ghe-migrator:gitlab", "https://gitlab.example/users/alice?"],
    ["ghe-migrator:gitlab", "https://gitlab.example\\users\\alice"],
    [
      "ghe-migrator:bitbucket-server:team",
      "https://bb.example/admin/groups/view?name=dev%20team#P",
    ],
    ["ghe-migrator:bitbucket-server:team", "https://bb.example/admin/groups/view?name=dev+team#P"],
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
