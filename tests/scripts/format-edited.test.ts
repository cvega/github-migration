import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { editedFiles } from "../../scripts/hooks/format-edited";

test("reads a Claude file path", () => {
  expect(editedFiles({ tool_input: { file_path: "/repo/src/a.ts" } })).toEqual(["/repo/src/a.ts"]);
  expect(editedFiles(null)).toEqual([]);
});

test("formats added, edited and renamed files without touching the old path", () => {
  const root = mkdtempSync(join(import.meta.dir, "format-fixture-"));
  try {
    const source = "export const x={a:1};\n";
    for (const name of ["new.ts", "edit.ts", "old.ts", "renamed.ts"]) {
      writeFileSync(join(root, name), source);
    }
    const command = [
      "*** Begin Patch",
      "*** Add File: new.ts",
      "*** Update File: edit.ts",
      "*** Update File: old.ts",
      "*** Move to: renamed.ts",
      "*** Delete File: gone.ts",
      "*** End Patch",
    ].join("\n");
    const result = Bun.spawnSync(
      ["bun", join(import.meta.dir, "../../scripts/hooks/format-edited.ts"), "--report"],
      { cwd: root, stdin: Buffer.from(JSON.stringify({ tool_input: { command } })) },
    );
    expect(result.stderr.toString()).toBe("");
    expect(result.exitCode).toBe(0);
    for (const name of ["new.ts", "edit.ts", "renamed.ts"]) {
      expect(readFileSync(join(root, name), "utf8")).toBe("export const x = { a: 1 };\n");
    }
    expect(readFileSync(join(root, "old.ts"), "utf8")).toBe(source);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
