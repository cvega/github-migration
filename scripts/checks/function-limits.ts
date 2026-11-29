import ts from "typescript";

// These are the completed function extractions. Expand the scope as each deferred refactor lands.
const scopedFiles = [
  "src/lib/server/migrate/ghes/import.ts",
  "src/lib/server/core/http/**/*.ts",
  "src/lib/server/migrate/manager.ts",
  "src/lib/server/migrate/database/stats*.ts",
  "src/lib/server/migrate/identity-input.ts",
  "src/lib/server/migrate/runs/events.ts",
  "src/lib/server/migrate/runs/finish.ts",
  "src/lib/server/migrate/runs/recovery.ts",
  "src/lib/server/core/request-handler.ts",
  "src/lib/server/core/credential-scope.ts",
  "src/lib/server/application/dashboard-instance.ts",
  "src/lib/server/migrate/migration-record.ts",
  "src/lib/server/migrate/executors/**/*.ts",
  "src/lib/server/migrate/exporters/**/*.ts",
  "src/lib/server/migrate/github/**/*.ts",
  // Migration page and wizard controllers, and the client stream and form state they use.
  "src/lib/api-error.ts",
  "src/lib/confirm-action.svelte.ts",
  "src/lib/sse.ts",
  "src/lib/migrate/event-summary.ts",
  "src/lib/migrate/live.svelte.ts",
  "src/lib/migrate/migration-form.svelte.ts",
  "src/lib/migrate/report.ts",
  "src/routes/migrate/[[]id]/*.ts",
  "src/routes/migrate/batches/[[]id]/*.ts",
  "src/routes/migrate/new/*.ts",
  "src/routes/profile/[[]id]/live.svelte.ts",
  // Profile collection and analysis, and the provider inventories and metrics they collect.
  "src/lib/server/profile/runner.ts",
  "src/lib/server/profile/repository-analysis/analyze-repository.ts",
  "src/lib/server/profile/analysis/overview.ts",
  "src/lib/server/source/gitlab/{archive,ci-configuration,inventory,profile,webhooks}.ts",
  "src/lib/server/source/bitbucket/{archive,inventory}.ts",
  "src/lib/profile/{migration-plan,repository-analysis}.ts",
  "src/lib/source/{inventory,observations}.ts",
  // Validated row reads. Startup recovery joins this list when its function split lands.
  "src/lib/server/core/db.ts",
  "src/lib/server/core/retention.ts",
  "src/lib/server/core/auth/*.ts",
  "src/lib/server/application/request-body.ts",
  "src/lib/server/migrate/ghes/mapping.ts",
  "src/lib/server/migrate/database/{batches,columns,events,identity-mappings,import-jobs,metrics,migrations,remote-write-steps}.ts",
  "src/lib/server/profile/database/{inventories,namespace,queue,repos,repository-analysis-jobs,repository-analysis-runs,results,runs,schema,target-names}.ts",
];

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

export function functionLimits(file: string, source: string): string[] {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const violations: string[] = [];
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
        violations.push(
          `${file}:${first} ${node.name?.getText(tree) ?? "(anonymous)"} (${lines} lines, ${branches} branches)`,
        );
      }
      return 0; // A nested callback owns its decisions.
    }
    return branches;
  }

  visit(tree);
  return violations;
}

if (import.meta.main) {
  const violations: string[] = [];
  for (const pattern of scopedFiles) {
    for (const file of new Bun.Glob(pattern).scanSync(".")) {
      if (/\.(test|spec)\.ts$/.test(file)) continue;
      violations.push(...functionLimits(file, await Bun.file(file).text()));
    }
  }
  if (violations.length) {
    console.error(violations.join("\n"));
    process.exit(1);
  }
  console.log("Completed function refactors meet the 60-line and 15-branch limits.");
}
