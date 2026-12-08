import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "csv-parse/sync";
import { bitbucketArchiveRecords, inspectRepositoryArchive } from "./archive-records";
import { bytesOf, INVALID_UTF8, utf8 } from "./ssh-bytes.fixture";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "mapping-records-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const org = "https://bitbucket.example/projects/OPS";
const repo = `${org}/repos/tools`;

async function archive(extra: Record<string, string>) {
  const path = join(dir, "export.tar.gz");
  const tar = new Bun.Archive({
    "organizations_1.json": JSON.stringify([{ url: org }]),
    "repositories_1.json": JSON.stringify([{ url: repo }]),
    ...extra,
  });
  await Bun.write(path, Bun.gzipSync(await tar.bytes()));
  return path;
}

test("reads mapping identities from root manifests without parsing repository content", async () => {
  const user = "https://bitbucket.example/users/alice";
  const team = `${org}/groups/admins`;
  const path = await archive({
    "users_2.json": JSON.stringify([{ url: user }]),
    "teams_1.json": JSON.stringify([{ url: team }]),
    "git-data/users_1.json": "not a manifest",
  });
  const rows = parse(await bitbucketArchiveRecords(path), { columns: true });
  expect(rows).toHaveLength(4);
  for (const [model, url] of Object.entries({ organization: org, repository: repo, user, team })) {
    expect(rows).toContainEqual({
      model_name: model,
      source_url: url,
      target_url: "",
      state: "exported",
    });
  }
});

test("rejects ambiguous repository identity instead of returning a partial mapping", async () => {
  const path = await archive({ "repositories_2.json": JSON.stringify([{ url: `${repo}-two` }]) });
  await expect(bitbucketArchiveRecords(path)).rejects.toThrow("Expected one Bitbucket repository");
});

test("rejects a manifest with a missing source URL", async () => {
  const path = await archive({ "users_1.json": '[{"name":"alice"}]' });
  await expect(bitbucketArchiveRecords(path)).rejects.toThrow("Missing source URL");
});

describe("manifest bytes", () => {
  // Each URL becomes an exact source key, so bytes are decoded once per
  // manifest and invalid UTF-8 is refused rather than replaced.
  async function archiveOf(users: Uint8Array) {
    const path = join(dir, "bytes.tar.gz");
    const tar = new Bun.Archive({
      "organizations_1.json": JSON.stringify([{ url: org }]),
      "repositories_1.json": JSON.stringify([{ url: repo }]),
      "users_1.json": users,
    });
    await Bun.write(path, Bun.gzipSync(await tar.bytes()));
    return path;
  }

  test("keeps multibyte URLs that span the archive's stream chunks", async () => {
    // Far larger than one gunzip or tar chunk, with two-, three- and
    // four-byte characters at every alignment, so some straddle a boundary.
    const urls = Array.from(
      { length: 6000 },
      (_, index) =>
        `https://bitbucket.example/users/${[..."ö€漢😀"].slice(0, (index % 4) + 1).join("")}${index}`,
    );
    const rows = parse(
      await bitbucketArchiveRecords(
        await archiveOf(utf8(JSON.stringify(urls.map((url) => ({ url }))))),
      ),
      { columns: true },
    ) as { model_name: string; source_url: string }[];
    expect(rows.filter((row) => row.model_name === "user").map((row) => row.source_url)).toEqual(
      urls,
    );
  });

  test.each(INVALID_UTF8)("refuses a manifest with %s by name only", async (_defect, bytes) => {
    const manifest = bytesOf('[{"url":"https://bitbucket.example/users/j', bytes, 'rg"}]');
    const error = await bitbucketArchiveRecords(await archiveOf(manifest)).catch(
      (caught: unknown) => caught,
    );
    expect((error as Error).message).toBe("Bitbucket users mapping manifest is not valid UTF-8");
  });
});

describe("manifest escapes", () => {
  // JSON escapes are decoded by JSON.parse, after the strict UTF-8 check, so a
  // lone surrogate escape must be refused at the URL itself.
  async function usersArchive(usersJson: string) {
    return archive({ "users_1.json": usersJson });
  }

  test.each([
    ["a lone high surrogate", "\\ud800"],
    ["a lone low surrogate", "\\udc00"],
    ["a reversed pair", "\\ude00\\ud83d"],
    ["a high surrogate at the end", "\\ud83d"],
  ])("refuses a source URL with %s by name only", async (_defect, escaped) => {
    const url = `https://bitbucket.example/users/secret-token${escaped}`;
    const error = await bitbucketArchiveRecords(await usersArchive(`[{"url":"${url}"}]`)).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(
      "Bitbucket users mapping manifest has a malformed Unicode source URL",
    );
    expect((error as Error).message).not.toContain("secret-token");
  });

  test.each([
    ["an escaped surrogate pair", "\\ud83d\\ude00", "😀"],
    ["an escaped U+FFFD", "\\ufffd", "�"],
    ["a literal U+FFFD", "�", "�"],
  ])("keeps %s exactly", async (_case, written, decoded) => {
    const path = await usersArchive(`[{"url":"https://bitbucket.example/users/j${written}rg"}]`);
    const rows = parse(await bitbucketArchiveRecords(path), { columns: true }) as {
      model_name: string;
      source_url: string;
    }[];
    expect(rows.find((row) => row.model_name === "user")?.source_url).toBe(
      `https://bitbucket.example/users/j${decoded}rg`,
    );
  });
});

test.each(["[]", "null", "[null]", "[{}]", '[{"private":"false"}]', '[{"private":true},'])(
  "refuses unverifiable visibility in a later manifest",
  async (records) => {
    const path = await archive({
      "repositories_1.json": '[{"private":false}]',
      "repositories_2.json": records,
    });
    await expect(inspectRepositoryArchive(path)).rejects.toThrow();
  },
);

test("requires a root repository manifest", async () => {
  const path = join(dir, "missing.tar.gz");
  await Bun.write(
    path,
    Bun.gzipSync(
      await new Bun.Archive({ "nested/repositories_1.json": '[{"private":true}]' }).bytes(),
    ),
  );
  await expect(inspectRepositoryArchive(path)).rejects.toThrow("Missing repository manifest");
});
