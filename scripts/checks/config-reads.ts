#!/usr/bin/env bun
/**
 * Configuration read check: application code reads environment variables only
 * through `src/lib/server/core/config/`, so every setting has one definition,
 * one parser and one documented name. Tests and the test preload may set the
 * environment; everything else must take settings from the config module.
 *
 * Wired into `verify`; exits non-zero and prints each read outside the module.
 */
import { Glob } from "bun";

const CONFIG_DIRECTORY = "src/lib/server/core/config/";

const ENVIRONMENT_READS: ReadonlyArray<[RegExp, string]> = [
  [/\bprocess\s*(?:\.\s*env\b|\[\s*["'`]env["'`]\s*\])/, "reads process.env"],
  [/\bBun\s*\.\s*env\b/, "reads Bun.env"],
  [/\bimport\.meta\.env\b/, "reads import.meta.env"],
  [/\bfrom\s*["']\$env\//, "imports a SvelteKit $env module"],
];

/** Patterns whose braces may span lines, so they run over the whole source. */
const MULTILINE_ENVIRONMENT_READS: ReadonlyArray<[RegExp, string]> = [
  [
    /\bimport\s*\{[^}]*\benv\b[^}]*\}\s*from\s*["'](?:node:)?process["']/g,
    "imports env from process",
  ],
  [/\{[^}]*\benv\b[^}]*\}\s*=\s*(?:globalThis\s*\.\s*)?process\b/g, "destructures process.env"],
];

export function isExempt(file: string): boolean {
  return (
    file.startsWith(CONFIG_DIRECTORY) ||
    file === "src/test-setup.ts" ||
    /\.(?:test|spec)\.ts$/.test(file)
  );
}

export function environmentReads(source: string): Array<{ line: number; reason: string }> {
  const reads: Array<{ line: number; reason: string }> = [];
  source.split("\n").forEach((text, index) => {
    for (const [pattern, reason] of ENVIRONMENT_READS) {
      if (pattern.test(text)) reads.push({ line: index + 1, reason });
    }
  });
  for (const [pattern, reason] of MULTILINE_ENVIRONMENT_READS) {
    for (const match of source.matchAll(pattern)) {
      // Report the line of the `env` binding, not the start of the statement.
      const offset = match.index + match[0].search(/\benv\b/);
      reads.push({ line: source.slice(0, offset).split("\n").length, reason });
    }
  }
  return reads.sort((a, b) => a.line - b.line);
}

if (import.meta.main) {
  const violations: string[] = [];
  for await (const file of new Glob("src/**/*.{ts,svelte}").scan(".")) {
    if (isExempt(file)) continue;
    for (const read of environmentReads(await Bun.file(file).text())) {
      violations.push(`  ${file}:${read.line}  ${read.reason}`);
    }
  }
  if (violations.length > 0) {
    console.error(
      `✗ Configuration read check: ${violations.length} read(s) outside ${CONFIG_DIRECTORY}\n`,
    );
    console.error(violations.join("\n"));
    console.error(
      `\nAdd the setting to ${CONFIG_DIRECTORY}catalog.ts and read it through a config section.`,
    );
    process.exit(1);
  }
  console.log(`✓ Configuration read check passed — only ${CONFIG_DIRECTORY} reads the environment`);
}
