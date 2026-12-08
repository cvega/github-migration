import { expect, test } from "bun:test";
import { mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { releaseStaging, reserveStaging } from "./staging";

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
