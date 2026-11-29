#!/usr/bin/env bun
/**
 * Architecture boundary check — enforces the server layering so the structure
 * can't quietly erode as new domains are added:
 *
 *   - `core/` is primitive: it must not import a domain or the composition root.
 *   - a domain must not import another domain — siblings stay decoupled and
 *     talk only through `core`.
 *   - `schemas.ts` is the composition root and may import every domain.
 *   - browser-capable modules must not import `$lib/server`.
 *   - source-provider clients, exporters, and executors must not import another
 *     source provider's implementation; target protocols remain shared.
 *
 * Both absolute (`$lib/server/<x>`) and relative (`../<x>/…`) imports are
 * resolved to a layer, so neither import style can sneak a violation past the
 * check. Wired into `verify`; exits non-zero (and prints each violation) on a
 * breach.
 */
import { dirname, relative, resolve } from "node:path";
import { Glob } from "bun";
import {
  checkBoundary,
  checkSourceProviderBoundary,
  isDomain,
  type Layer,
  type TargetLayer,
} from "./boundary-policy";

const SERVER_DIR = resolve("src/lib/server");

/** Map a file under src/lib/server to its layer. */
function layerOfFile(absFile: string): Layer | null {
  const rel = relative(SERVER_DIR, absFile);
  const top = rel.split("/")[0] ?? "";
  if (top === "application") return "application";
  if (top === "core") return "core";
  if (isDomain(top)) return top;
  if (top === "schemas.ts" || top === "schemas.test.ts") return "schemas";
  if (top.endsWith(".test.ts")) return "application";
  return null;
}

function serverImportPath(spec: string, fromFile: string): string | null {
  let abs: string;
  if (spec.startsWith("$lib/")) {
    abs = resolve("src/lib", spec.slice("$lib/".length));
  } else if (spec.startsWith(".")) {
    abs = resolve(dirname(fromFile), spec);
  } else {
    return null; // external package, $lib/types, $app, $env, etc.
  }
  const rel = relative(SERVER_DIR, abs);
  if (rel.startsWith("..")) return null; // outside server/
  return rel;
}

/** Map a resolved server import to its layer. */
function targetLayer(rel: string | null): TargetLayer | null {
  if (rel === null) return null;
  const top = rel.split("/")[0] ?? "";
  if (top === "application") return "application";
  if (top === "core") return "core";
  if (isDomain(top)) return top;
  if (top === "schemas" || top === "schemas.ts") return "schemas";
  return "unclassified";
}

const IMPORT_RE = /\b(?:from\s*|import\s*)['"]([^'"]+)['"]/g;
const DYN_IMPORT_RE = /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g;

interface Violation {
  file: string;
  line: number;
  spec: string;
  reason: string;
}

const violations: Violation[] = [];

for await (const file of new Glob("src/lib/server/**/*.ts").scan(".")) {
  const absFile = resolve(file);
  const from = layerOfFile(absFile);
  if (!from) {
    violations.push({
      file,
      line: 1,
      spec: "",
      reason: "server modules must live in a classified layer",
    });
    continue;
  }
  const lines = (await Bun.file(file).text()).split("\n");
  lines.forEach((text, i) => {
    const specs: string[] = [];
    for (const match of text.matchAll(IMPORT_RE)) if (match[1]) specs.push(match[1]);
    for (const dm of text.matchAll(DYN_IMPORT_RE)) if (dm[1]) specs.push(dm[1]);
    for (const spec of specs) {
      const target = serverImportPath(spec, absFile);
      const reason =
        checkBoundary(from, targetLayer(target)) ??
        checkSourceProviderBoundary(relative(SERVER_DIR, absFile), target);
      if (reason) violations.push({ file, line: i + 1, spec, reason });
    }
  });
}

// Bun's TS scanner includes value re-exports and dynamic imports and erases type-only imports.
const routeScanner = new Bun.Transpiler({ loader: "ts" });
for await (const file of new Glob("src/routes/**/*.ts").scan(".")) {
  if (!file.endsWith(".server.ts") && !file.endsWith("/+server.ts")) continue;
  const source = await Bun.file(file).text();
  for (const { path: spec } of routeScanner.scan(source).imports) {
    const layer = targetLayer(serverImportPath(spec, resolve(file)));
    if (layer === null || layer === "application" || layer === "core") continue;
    violations.push({
      file,
      spec,
      line: source.slice(0, source.indexOf(spec)).split("\n").length,
      reason: "routes may only import server values from application/ or core/",
    });
  }
}

function isBrowserCapable(file: string): boolean {
  if (file.endsWith(".svelte")) return true;
  if (!file.endsWith(".ts") || file.includes(".test.") || file.includes(".spec.")) return false;
  if (file.startsWith("src/lib/") && !file.startsWith("src/lib/server/")) return true;
  if (!file.startsWith("src/routes/")) return false;
  return !file.endsWith(".server.ts") && !file.endsWith("/+server.ts");
}

for await (const file of new Glob("src/**/*.{ts,svelte}").scan(".")) {
  if (!isBrowserCapable(file)) continue;
  const lines = (await Bun.file(file).text()).split("\n");
  lines.forEach((text, index) => {
    const specs = [
      ...Array.from(text.matchAll(IMPORT_RE), (match) => match[1]),
      ...Array.from(text.matchAll(DYN_IMPORT_RE), (match) => match[1]),
    ];
    for (const spec of specs) {
      if (spec && serverImportPath(spec, resolve(file)) !== null) {
        violations.push({
          file,
          line: index + 1,
          spec,
          reason: "browser-capable modules must not import $lib/server",
        });
      }
    }
  });
}

if (violations.length > 0) {
  console.error(`✗ Boundary check: ${violations.length} violation(s)\n`);
  for (const v of violations) {
    console.error(`  ${v.file}:${v.line}  imports "${v.spec}"\n    → ${v.reason}`);
  }
  process.exit(1);
}

console.log(
  "✓ Boundary check passed — server domains, source providers, and browser imports stay isolated",
);
