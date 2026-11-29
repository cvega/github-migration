import ts from "typescript";

const exceptionIssue = "gh-migrate-dashboard-fwa.2";

// Temporary exceptions, matched by exact file and function name. Each one is removed by the issue
// it names; a listed function that no longer exceeds the limits fails the check so entries cannot go stale.
export const exceptions: readonly {
  file: string;
  name: string;
  issue: string;
}[] = [
  {
    file: "src/lib/server/source/bitbucket/cloud-archive.ts",
    name: "buildCloudArchive",
    issue: exceptionIssue,
  },
  {
    file: "src/lib/server/source/bitbucket/cloud-inventory.ts",
    name: "inventory",
    issue: exceptionIssue,
  },
  {
    file: "src/lib/server/migrate/database/schema.ts",
    name: "recoverInterruptedMigrations",
    issue: exceptionIssue,
  },
  {
    file: "src/lib/server/application/identity-mappings/saved.ts",
    name: "saveMappingInput",
    issue: exceptionIssue,
  },
  {
    file: "src/lib/server/application/identity-mappings/approval.ts",
    name: "inviteIdentity",
    issue: exceptionIssue,
  },
  {
    file: "src/lib/server/application/profiles/reports.ts",
    name: "readProfileReport",
    issue: exceptionIssue,
  },
  {
    file: "src/lib/server/core/auth.ts",
    name: "fetchLiveRateLimits",
    issue: exceptionIssue,
  },
  {
    file: "src/lib/server/source/gitlab/metrics/ci-variables.collector.ts",
    name: "readCount",
    issue: exceptionIssue,
  },
];

// Every production script in src is scanned. Tests, generated files and the styleguide are excluded.
const sourceGlob = "src/**/*.{ts,svelte}";
export function isScanned(file: string): boolean {
  return (
    !/\.(test|spec)\.ts$/.test(file) &&
    !/\.generated\.ts$/.test(file) &&
    !file.startsWith("src/routes/styleguide/")
  );
}

// Replace everything outside <script> blocks with blank lines so reported line numbers match the file.
export function svelteScripts(source: string): string {
  let out = "";
  let cursor = 0;
  for (const match of source.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)) {
    const bodyStart = match.index + match[0].indexOf(">") + 1;
    out += source.slice(cursor, bodyStart).replace(/[^\n]/g, "");
    const body = match[1] ?? "";
    out += body;
    cursor = bodyStart + body.length;
  }
  return out + source.slice(cursor).replace(/[^\n]/g, "");
}

const decisions = new Set([
  ts.SyntaxKind.IfStatement,
  ts.SyntaxKind.ConditionalExpression,
  ts.SyntaxKind.CaseClause,
  ts.SyntaxKind.CatchClause,
  ts.SyntaxKind.ForStatement,
  ts.SyntaxKind.ForOfStatement,
  ts.SyntaxKind.ForInStatement,
  ts.SyntaxKind.WhileStatement,
  ts.SyntaxKind.DoStatement,
  ts.SyntaxKind.AmpersandAmpersandToken,
  ts.SyntaxKind.BarBarToken,
  ts.SyntaxKind.QuestionQuestionToken,
]);

export type Violation = {
  file: string;
  name: string;
  line: number;
  text: string;
};

export function functionLimits(file: string, source: string): string[] {
  return functionViolations(file, source).map((violation) => violation.text);
}

export function functionViolations(file: string, source: string): Violation[] {
  const text = file.endsWith(".svelte") ? svelteScripts(source) : source;
  const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const violations: Violation[] = [];
  const lineAt = (position: number) => tree.getLineAndCharacterOfPosition(position).line + 1;

  function visit(node: ts.Node): number {
    let branches = decisions.has(node.kind) ? 1 : 0;
    ts.forEachChild(node, (child) => {
      branches += visit(child);
    });
    if (ts.isFunctionLike(node) && "body" in node && node.body) {
      const first = lineAt(node.getStart(tree));
      const lines = lineAt(node.end - 1) - first + 1;
      if (lines > 60 || branches > 15) {
        const name = node.name?.getText(tree) ?? "(anonymous)";
        violations.push({
          file,
          name,
          line: first,
          text: `${file}:${first} ${name} (${lines} lines, ${branches} branches)`,
        });
      }
      return 0; // A nested callback owns its decisions.
    }
    return branches;
  }

  visit(tree);
  return violations;
}

export function unexcused(violations: Violation[]): string[] {
  const used = new Set<number>();
  const failures = violations
    .filter((violation) => {
      const index = exceptions.findIndex(
        (entry) => entry.file === violation.file && entry.name === violation.name,
      );
      if (index < 0) return true;
      used.add(index);
      return false;
    })
    .map((violation) => violation.text);
  exceptions.forEach((entry, index) => {
    if (!used.has(index))
      failures.push(`${entry.file} ${entry.name}: stale exception (${entry.issue})`);
  });
  return failures;
}

if (import.meta.main) {
  const violations: Violation[] = [];
  for (const file of new Bun.Glob(sourceGlob).scanSync(".")) {
    if (isScanned(file)) violations.push(...functionViolations(file, await Bun.file(file).text()));
  }
  const failures = unexcused(violations);
  if (failures.length) {
    console.error(failures.join("\n"));
    process.exit(1);
  }
  console.log("Production functions in src meet the 60-line and 15-branch limits.");
}
