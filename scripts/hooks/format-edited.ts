#!/usr/bin/env bun

import { existsSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

const PATCH_FILE = /^\*\*\* (Add File|Update File|Move to|Delete File): (.+)$/gm;

export function editedFiles(input: unknown): string[] {
  const tool = (input as { tool_input?: Record<string, unknown> } | null)?.tool_input;
  const files = new Set<string>();
  if (typeof tool?.file_path === "string") files.add(tool.file_path);
  const patch = tool?.command;
  if (typeof patch !== "string") return [...files];

  let previous: string | undefined;
  for (const [, action, path] of patch.matchAll(PATCH_FILE)) {
    if (!path) continue;
    if (action === "Move to" && previous) files.delete(previous);
    if (action === "Delete File") files.delete(path);
    else files.add(path);
    previous = action === "Update File" ? path : undefined;
  }
  return [...files];
}

if (import.meta.main) {
  const input = await Bun.stdin.json().catch(() => null);
  const files = editedFiles(input)
    .map((path) => resolve(path))
    .filter((path) => statSync(path, { throwIfNoEntry: false })?.isFile());
  if (!files.length) process.exit(0);
  // Use the checkout's installed formatter. An edit must not trigger a package download.
  const biome = join(import.meta.dir, "../../node_modules/.bin/biome");
  if (!existsSync(biome)) {
    console.error("Formatting skipped: install dependencies with bun install --frozen-lockfile.");
    process.exit(process.argv.includes("--report") ? 2 : 0);
  }
  const result = Bun.spawnSync(
    [biome, "format", "--write", "--no-errors-on-unmatched", "--", ...files],
    { stdout: "pipe", stderr: "pipe" },
  );
  if (result.exitCode !== 0) {
    console.error(result.stderr.toString().trim().slice(-4000));
    process.exit(process.argv.includes("--report") ? 2 : 1);
  }
}
