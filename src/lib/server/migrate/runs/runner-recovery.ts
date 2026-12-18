import { z } from "zod";
import { config } from "$lib/server/core/config";
import { getDb } from "$lib/server/core/db";
import { getGhesTargetConnectionConfig } from "$lib/server/core/ghes-target";
import { applianceIdentity, binding } from "../../../../../scripts/ghes-runner/contract";
import { RUNNER_CONTEXT_SQL } from "../database/columns";
import { runnerReceipt } from "../ghes/runner";
import { activeMigrationRuns } from "./active";

const pending = `job.runner_binding IS NOT NULL AND job.runner_release IS NULL
  AND job.runner_context = ${RUNNER_CONTEXT_SQL} AND migrations.state = 'reconciliation_required'
  AND migrations.target_platform = 'ghes' AND migrations.id = job.migration_id`;

const checkpoint = z.object({
  id: z.string(),
  runner_binding: z.string(),
  runner_context: z.string(),
});

export async function reconcileRunnerReceipt(retirement: AbortSignal) {
  const runner = config.targets.ghes.runner();
  if (!runner || retirement.aborted) return;
  const db = getDb();
  const row = db
    .query(`SELECT migrations.id, job.runner_binding, job.runner_context
    FROM ghes_import_jobs job, migrations WHERE ${pending} LIMIT 1`)
    .get();
  if (!row) return;
  const saved = checkpoint.parse(row);
  if (activeMigrationRuns.hasClaim(saved.id)) return false;
  const expected = binding.parse(JSON.parse(saved.runner_binding));
  const target = getGhesTargetConnectionConfig();
  if (runner.pairId !== expected.pairId || applianceIdentity(target) !== expected.appliance)
    return false;
  // Fence also publishes pending receipts. No submission or SSH is possible here.
  const receipt = await runnerReceipt(
    runner.unix,
    expected,
    AbortSignal.any([retirement, AbortSignal.timeout(5000)]),
  );
  const current = config.targets.ghes.runner();
  if (
    retirement.aborted ||
    activeMigrationRuns.hasClaim(saved.id) ||
    current?.pairId !== expected.pairId ||
    current.unix !== runner.unix ||
    applianceIdentity(getGhesTargetConnectionConfig()) !== expected.appliance
  )
    return false;
  return !!db
    .query(`UPDATE ghes_import_jobs AS job SET runner_release = json_array(job.runner_context, job.runner_binding),
      release_evidence = ?, released_at = ?
    FROM migrations WHERE ${pending} AND migrations.id = ? AND job.runner_binding = ? AND job.runner_context = ?`)
    .run(
      receipt.state,
      new Date().toISOString(),
      saved.id,
      saved.runner_binding,
      saved.runner_context,
    ).changes;
}

const watching = new WeakSet<AbortSignal>();

export function watchRunnerReceipts(drain: () => void, delay = 1000) {
  const retirement = activeMigrationRuns.retirementSignal;
  if (retirement.aborted || watching.has(retirement)) return;
  watching.add(retirement);
  void reconcileRunnerReceipt(retirement)
    .catch(() => false)
    .then((released) => {
      if (retirement.aborted) return;
      if (released === false) {
        setTimeout(() => {
          watching.delete(retirement);
          if (!retirement.aborted) watchRunnerReceipts(drain, Math.min(60000, delay * 2));
        }, delay).unref();
        return;
      }
      watching.delete(retirement);
      if (released) drain();
    });
}
