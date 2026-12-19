import type { Database } from "bun:sqlite";
import { RUNNER_CONTEXT_SQL, RUNNER_GROUP_SQL } from "./columns";

export const longDestination = `engineering/${"shared-infrastructure-and-developer-productivity-".repeat(2)}tools`;

export function seedRunnerRelease(db: Database, batch: string, number = 1, grouped = true) {
  const leader = `${batch}-${number}-leader`;
  const sibling = `${batch}-${number}-sibling`;
  const now = new Date().toISOString();
  db.transaction(() => {
    db.run("INSERT OR IGNORE INTO ghes_batch_grouping VALUES (?, ?)", [batch, Number(grouped)]);
    for (const [position, id] of (grouped ? [leader, sibling] : [leader]).entries()) {
      const target = position ? "billing-renamed" : longDestination.split("/")[1]!;
      db.run(
        `INSERT INTO migrations (id, batch_id, source_provider, source_api_url, source_org,
        source_repo, target_org, target_repo, target_platform, target_profile_id, target_api_url,
        state, started_at, completed_at, request_options)
        VALUES (?, ?, 'bitbucket-server', 'https://bitbucket.invalid', 'PAY', ?, 'engineering', ?,
          'ghes', 'enterprise', 'https://ghes.example/api/v3', 'reconciliation_required', ?, ?, '{}')`,
        [id, batch, id, target, now, now],
      );
      db.run(
        `INSERT INTO migration_batch_items (batch_id, source_org, source_repo, target_repo,
        migration_id, import_number, import_position) VALUES (?, 'PAY', ?, ?, ?, ?, ?)`,
        [batch, id, target, id, grouped ? number : null, grouped ? position : null],
      );
    }
    const runnerBinding = JSON.stringify({
      pairId: crypto.randomUUID(),
      id: crypto.randomUUID(),
      claimNonce: crypto.randomUUID(),
      ordinal: 1,
      command: "import",
      appliance: "0".repeat(64),
      inputHash: "1".repeat(64),
    });
    db.run(
      `INSERT INTO ghes_import_jobs (id, migration_id, phase, slot_attempt, ghes_import_id,
      runner_binding, source_was_archived, created_at, updated_at)
      VALUES (?, ?, 'importing', ?, 'import-guid', ?, 0, ?, ?)`,
      [`job-${leader}`, leader, crypto.randomUUID(), runnerBinding, now, now],
    );
    db.run(
      `UPDATE ghes_import_jobs AS job SET runner_context = ${RUNNER_CONTEXT_SQL},
      runner_group = ${RUNNER_GROUP_SQL} FROM migrations
      WHERE migrations.id = job.migration_id AND migrations.id = ?`,
      [leader],
    );
    db.run(
      `UPDATE ghes_import_jobs SET runner_release = json_array(runner_context, runner_binding),
      release_evidence = 'finished', released_at = ? WHERE migration_id = ?`,
      [now, leader],
    );
  }).immediate();
  return { leader, sibling };
}
