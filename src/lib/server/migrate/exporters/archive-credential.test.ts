import { expect, spyOn, test } from "bun:test";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scanExporterArchive } from "./archive-credential";

const marker = "synthetic/marker+42";
async function archive(files: Record<string, string>, check: (path: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "credential-check-"));
  try {
    const path = join(dir, "export.tar.gz");
    await Bun.write(path, Bun.gzipSync(await new Bun.Archive(files).bytes()));
    await check(path);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
const scan = (path: string, signal?: AbortSignal) =>
  scanExporterArchive(path, "operator", marker, signal);

test.each([
  ["export.log", marker],
  ["db.sql-wal", "\0".repeat(65536 - 512 - 4) + marker],
  ["db.sql-shm", encodeURIComponent(marker)],
  ["attachments/a", Buffer.from(`operator:${marker}`).toString("base64")],
  [`attachments/${marker}`, ""],
  ["assets/demo.git/log", marker],
  ["repositories/org/proj.git/objects/info/log", marker],
])("refuses credential in %s", async (name, body) => {
  await archive({ [name]: body }, async (path) => {
    await expect(scan(path)).rejects.toThrow("Exporter archive failed the source credential check");
  });
});

test("allows Git object bytes and binds the scan to the uploaded bytes", async () => {
  await archive(
    {
      [`repositories/org/proj.git/objects/pack/pack-${"a".repeat(40)}.pack`]: marker,
      "export.log": "finished",
    },
    async (path) => {
      const checked = await scan(path);
      const bytes = await Bun.file(path).bytes();
      expect(checked.verify(0, Buffer.from(bytes))).toBe(true);
      bytes[0] = 0;
      expect(checked.verify(0, Buffer.from(bytes))).toBe(false);
      await Bun.write(path, bytes);
      await expect(scan(path)).rejects.toThrow(
        "Exporter archive failed the source credential check",
      );
      await expect(scan(path, AbortSignal.abort())).rejects.toThrow();
    },
  );
});

test("refuses a valid gzip with unscanned trailing bytes or a missing tar terminator", async () => {
  await archive({ "export.log": "ok" }, async (path) => {
    const bytes = await Bun.file(path).bytes();
    await Bun.write(path, Buffer.concat([bytes, Buffer.from([0]), Buffer.from(marker)]));
    await expect(scan(path)).rejects.toThrow("source credential check");
    await Bun.write(path, Bun.gzipSync(Bun.gunzipSync(bytes).subarray(0, 1024)));
    await expect(scan(path)).rejects.toThrow("source credential check");
  });
});

test("refuses a symlink to a retained archive", async () => {
  await archive({ "export.log": "complete" }, async (path) => {
    await symlink(path, path + ".link");
    await expect(scan(path + ".link")).rejects.toThrow("source credential check");
  });
});

test("the credential scan sizes its deadline from the compressed file and refuses a timeout", async () => {
  await archive({ "export.log": "finished" }, async (path) => {
    const timeout = spyOn(AbortSignal, "timeout").mockReturnValue(AbortSignal.abort());
    try {
      await expect(scan(path)).rejects.toThrow("source credential check");
      expect(timeout).toHaveBeenCalledWith(
        60_000 + Math.ceil((Bun.file(path).size * 60_000) / 1e9),
      );
    } finally {
      timeout.mockRestore();
    }
  });
});
