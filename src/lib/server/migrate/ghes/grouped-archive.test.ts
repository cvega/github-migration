import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkGroupedArchive } from "./grouped-archive";

let path: string;
beforeEach(async () => {
  path = join(await mkdtemp(join(tmpdir(), "group-check-")), "archive.tgz");
});
afterEach(async () => {
  await rm(join(path, ".."), { recursive: true, force: true });
});
const base = "https://source.example";
const selection = {
  sourceProvider: "gitlab",
  sourceWebUrl: base,
  targetWebUrl: "https://ghes.example",
  repositories: [
    { path: "parent/sub/tool", visibility: "private" },
    { path: "other/tool", visibility: "public" },
  ],
} as const;
function record(group: string) {
  const bare = `${group}/tool`;
  return {
    url: `${base}/${bare}`,
    owner: `${base}/groups/${group}`,
    private: true,
    git_url: `tarball://root/repositories/${bare}.git`,
    wiki_url: `tarball://root/repositories/${bare}.wiki.git`,
  };
}
const first = record("parent-sub");
const second = { ...record("other"), private: false };
async function write(rows: unknown[], roots: string[], owners = [first.owner, second.owner]) {
  const files: Record<string, string> = {
    "organizations_1.json": JSON.stringify(owners.map((url) => ({ url }))),
    "repositories_1.json": JSON.stringify(rows.slice(0, 1)),
    "repositories_2.json": JSON.stringify(rows.slice(1)),
  };
  for (const root of roots) files[`repositories/${root}.git/HEAD`] = "ref: refs/heads/main";
  await Bun.write(path, Bun.gzipSync(await new Bun.Archive(files).bytes()));
}
const roots = ["parent-sub/tool", "other/tool"];

test("validates paged subgroup and cross-project records, Git directories and a GitLab wiki", async () => {
  await write([first, second], [...roots, "other/tool.wiki"]);
  expect(await checkGroupedArchive(path, selection)).toMatchObject({
    message: null,
    problems: new Map(),
    missing: [],
  });
});
test("matches Bitbucket project URLs and the corresponding bare clone", async () => {
  const owner = `${base}/projects/OPS`;
  await write(
    [
      {
        ...first,
        url: `${owner}/repos/tool`,
        owner,
        git_url: "tarball://root/repositories/OPS/tool.git",
      },
    ],
    ["OPS/tool"],
    [owner],
  );
  expect(
    (
      await checkGroupedArchive(path, {
        ...selection,
        sourceProvider: "bitbucket-server",
        repositories: [{ path: "OPS/tool", visibility: "private" }],
      })
    ).message,
  ).toBeNull();
});
test("names every missing member even when different halves of each export remain", async () => {
  await write([first], ["other/tool"]);
  const result = await checkGroupedArchive(path, selection);
  expect(result.missing).toEqual(selection.repositories.map((r) => r.path));
  expect(result.message).toContain("2 requested repositories");
  expect(result.problems.get("parent/sub/tool")).toContain(
    "source credential can read parent/sub/tool",
  );
});
test.each(["record", "directory"])("refuses an extra %s without its counterpart", async (kind) => {
  await write(
    kind === "record" ? [first, second, record("extra")] : [first, second],
    kind === "directory" ? [...roots, "extra/tool"] : roots,
  );
  expect((await checkGroupedArchive(path, selection)).message).toContain(
    "extra/tool, which wasn't requested",
  );
});
test.each(["record", "directory"])("refuses case-equivalent %s duplicates", async (kind) => {
  await write(
    kind === "record" ? [first, second, record("OTHER")] : [first, second],
    kind === "directory" ? [...roots, "OTHER/tool"] : roots,
  );
  await expect(checkGroupedArchive(path, selection)).rejects.toThrow("Duplicate");
});
test("refuses a selection whose nested group names flatten to the same archive identity", async () => {
  await expect(
    checkGroupedArchive(path, {
      ...selection,
      repositories: [...selection.repositories, { path: "parent-sub/tool", visibility: "private" }],
    }),
  ).rejects.toThrow("duplicate");
});
test("checks visibility and ownership for every member against its requested path", async () => {
  await write(
    [
      { ...first, private: false },
      { ...second, owner: first.owner },
    ],
    roots,
  );
  const result = await checkGroupedArchive(path, selection);
  expect(result.message).toContain("2 of its repositories");
  expect(result.problems.get("parent/sub/tool")).toContain("Public at the source");
  expect(result.problems.get("other/tool")).toContain("which organization owns it");
});
test("missing visibility and absent organization records retain member-level reasons", async () => {
  await write([{ ...first, private: null }, second], roots, []);
  const result = await checkGroupedArchive(path, selection);
  expect(result.problems.get("parent/sub/tool")).toContain("visibility");
  expect(result.problems.get("other/tool")).toContain("personal namespace");
});
test("refuses a mismatched record Git path even when the directory exists", async () => {
  await write([{ ...first, git_url: second.git_url }, second], roots);
  expect((await checkGroupedArchive(path, selection)).message).toContain(
    "parent/sub/tool was requested",
  );
});

test("refuses an unrequested Git directory at another namespace depth", async () => {
  await write([first, second], [...roots, "unrequested/nested/tool"]);
  expect((await checkGroupedArchive(path, selection)).message).toContain("unrequested/nested/tool");
});

test("a regular file named like a bare repository cannot establish directory membership", async () => {
  await Bun.write(
    path,
    Bun.gzipSync(await new Bun.Archive({ "repositories/other/tool.git": "content" }).bytes()),
  );
  await expect(checkGroupedArchive(path, selection)).rejects.toThrow("Invalid bare Git directory");
});
