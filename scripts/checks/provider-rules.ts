#!/usr/bin/env bun
/**
 * Provider rule check: code outside the provider modules reads provider rules
 * from the adapter registries (`$lib/source-provider` and
 * `application/adapters/`) instead of comparing provider names. A comparison
 * such as `provider === "gitlab"` hides a rule that a new provider or source
 * edition would silently skip.
 *
 * Provider modules are `src/lib/source/`, `src/lib/source-provider.ts`, and
 * the server modules that implement one provider (`source/<provider>/`, that
 * provider's executors and exporters), as classified by the boundary policy.
 *
 * Wired into `verify`; exits non-zero and prints each comparison it finds.
 */
import { Glob } from "bun";
import { sourceProviderOfModule } from "./boundary-policy";

const PROVIDER = String.raw`["'\`](?:github|gitlab|bitbucket-server)["'\`]`;

const PROVIDER_COMPARISONS: ReadonlyArray<[RegExp, string]> = [
  [new RegExp(String.raw`[!=]==?\s*${PROVIDER}`, "g"), "compares with a provider name"],
  [new RegExp(String.raw`${PROVIDER}\s*[!=]==?`, "g"), "compares with a provider name"],
  [new RegExp(String.raw`\bcase\s+${PROVIDER}\s*:`, "g"), "switches on a provider name"],
  [new RegExp(String.raw`\[\s*${PROVIDER}[^\]]*\]\s*\.includes\(`, "g"), "lists provider names"],
];

const SERVER_PREFIX = "src/lib/server/";

export function isProviderModule(file: string): boolean {
  if (/\.(?:test|spec)\.ts$/.test(file) || file === "src/test-setup.ts") return true;
  if (file === "src/lib/source-provider.ts" || file.startsWith("src/lib/source/")) return true;
  return file.startsWith(SERVER_PREFIX)
    ? sourceProviderOfModule(file.slice(SERVER_PREFIX.length)) !== null
    : false;
}

export function providerComparisons(source: string): Array<{ line: number; reason: string }> {
  const reasonsByLine = new Map<number, string>();
  for (const [pattern, reason] of PROVIDER_COMPARISONS) {
    for (const match of source.matchAll(pattern)) {
      const line = source.slice(0, match.index).split("\n").length;
      if (!reasonsByLine.has(line)) reasonsByLine.set(line, reason);
    }
  }
  return Array.from(reasonsByLine, ([line, reason]) => ({ line, reason })).sort(
    (a, b) => a.line - b.line,
  );
}

if (import.meta.main) {
  const violations: string[] = [];
  for await (const file of new Glob("src/**/*.{ts,svelte}").scan(".")) {
    if (isProviderModule(file)) continue;
    for (const comparison of providerComparisons(await Bun.file(file).text())) {
      violations.push(`  ${file}:${comparison.line}  ${comparison.reason}`);
    }
  }
  if (violations.length > 0) {
    console.error(
      `✗ Provider rule check: ${violations.length} provider-name comparison(s) outside the provider modules\n`,
    );
    console.error(violations.join("\n"));
    console.error(
      "\nAdd the rule to the provider adapters in src/lib/source-provider.ts or src/lib/server/application/adapters/ and read it from there.",
    );
    process.exit(1);
  }
  console.log("✓ Provider rule check passed — provider rules are read from the adapters");
}
