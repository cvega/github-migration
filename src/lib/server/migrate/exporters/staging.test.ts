import { expect, test } from "bun:test";
import { mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportReservation, releaseStaging, reserveStaging } from "./staging";

test("competing exporters reserve archive space and cleanup survives worker replacement", async () => {
  const dir = await mkdtemp(join(tmpdir(), "exporter-capacity-"));
  const owner = await stat(dir);
  const request = { migrationId: "one", sourceOrg: "acme", sourceRepo: "repo" };
  try {
    const reserve = (id: string) =>
      reserveStaging(dir, id, { ...request, migrationId: id }, owner, 1e9, () => 3e9);
    const [one, two] = await Promise.allSettled([reserve("one"), reserve("two")]);
    expect(one.status).toBe("fulfilled");
    expect(two.status).toBe("rejected");
    if (two.status === "rejected")
      expect(two.reason.message).toBe(
        "Not enough space to export acme/repo. It needs about 2.2 GB free on the archive volume and 0.8 GB is available. Free up space or wait for running exports to finish, then restart.",
      );
    if (one.status === "fulfilled") await writeFile(join(dir, one.value, "clone.pack"), "partial");
    expect(await readdir(dir)).toEqual(one.status === "fulfilled" ? [one.value] : []);
    await releaseStaging(dir, "one");
    expect(await readdir(dir)).toEqual([]);
    await expect(reserve("two")).resolves.toBeString();
    await expect(reserveStaging(dir, "three", request, owner, null)).rejects.toThrow(
      "acme/repo hasn't been profiled, so its export size is unknown. Profile it, then restart.",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("admission accepts the precise boundary and preserves file ownership and private mode", async () => {
  const directory = await mkdtemp(join(tmpdir(), "export-stage-mode-"));
  try {
    const owner = await stat(directory);
    const request = { migrationId: "fixture", sourceOrg: "p", sourceRepo: "r" };
    const name = await reserveStaging(directory, "exporter-fixture", request, owner, 5, () => 11);
    const staged = await stat(join(directory, name));
    expect([staged.uid, staged.gid, staged.mode & 0o777]).toEqual([owner.uid, owner.gid, 0o700]);
    await releaseStaging(directory, "fixture");
    await expect(
      reserveStaging(directory, "exporter-fixture", request, owner, 5, () => 10),
    ).rejects.toThrow("needs about 0.1 GB");
    await expect(
      reserveStaging(directory, "exporter-fixture", request, owner, 0),
    ).resolves.toBeString();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

const grouped = {
  migrationId: "group",
  sourceProvider: "gitlab" as const,
  sourceApiUrl: "https://gitlab.example/api/v4",
  sourceOrg: "parent/subgroup",
  sourceRepo: "one",
  lockSource: false,
  additionalRepositories: ["another/nested/two"],
};

test.each([
  [grouped, "parent/subgroup,one\nanother/nested,two\n"],
  [
    {
      ...grouped,
      sourceProvider: "bitbucket-server" as const,
      sourceOrg: "PROJ",
      additionalRepositories: ["ANOTHER/two"],
    },
    "PROJ,one\nANOTHER,two\n",
  ],
] as const)("stages the exact manifest and reserves every member's size", async (request, csv) => {
  const paths: string[] = [];
  const { size, manifest } = exportReservation(request, (provider, url, path) => {
    expect([provider, url]).toEqual([request.sourceProvider, request.sourceApiUrl]);
    paths.push(path);
    return paths.length;
  });
  expect(paths).toEqual([`${request.sourceOrg}/one`, ...request.additionalRepositories]);
  expect(size).toBe(3);
  const directory = await mkdtemp(join(tmpdir(), "export-manifest-"));
  try {
    const owner = await stat(directory);
    const reserve = (space: number) =>
      reserveStaging(directory, "exporter", request, owner, size, () => space, manifest);
    await expect(reserve(6)).rejects.toThrow("Not enough space");
    expect(await readdir(directory)).toEqual([]);
    const file = join(directory, await reserve(7), "repositories.csv");
    expect(await Bun.file(file).text()).toBe(csv);
    const metadata = await stat(file);
    expect([metadata.uid, metadata.gid, metadata.mode & 0o777]).toEqual([
      owner.uid,
      owner.gid,
      0o600,
    ]);
    await releaseStaging(directory, "other");
    expect(await Bun.file(file).exists()).toBe(true);
    await releaseStaging(directory, request.migrationId);
    expect(await readdir(directory)).toEqual([]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("enforces count and byte limits and names an unprofiled member", () => {
  const selection = (count: number) => ({
    ...grouped,
    additionalRepositories: Array.from({ length: count - 1 }, (_, i) => `other/repo-${i}`),
  });
  expect(exportReservation(selection(50), () => 400_000_000).size).toBe(20_000_000_000);
  expect(() => exportReservation(selection(51), () => 0)).toThrow("count");
  expect(() => exportReservation(grouped, () => 10_000_000_001)).toThrow("size limit");
  expect(() =>
    exportReservation(grouped, (_provider, _url, path) => (path.endsWith("/two") ? null : 1)),
  ).toThrow("another/nested/two hasn't been profiled");
  expect(() =>
    exportReservation({ ...grouped, additionalRepositories: ["parent/subgroup/one"] }, () => 0),
  ).toThrow("Duplicate");
});
