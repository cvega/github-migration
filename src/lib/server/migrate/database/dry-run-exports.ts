import { z } from "zod";
import { getDb, queryAll } from "$lib/server/core/db";

const checkpoint = z.object({
  export_id: z.uuid(),
  container_name: z.string().regex(/^gh-migrate-gl-[a-f\d-]{36}$/),
  source_api: z.url(),
  target_id: z.string().min(1),
  runtime: z.string().min(1),
  volume: z.string().min(1),
  directory: z.string().min(1),
});

export type DryRunExport = z.infer<typeof checkpoint>;

export function recordDryRunExport(input: DryRunExport) {
  const row = checkpoint.parse(input);
  getDb().run(
    `INSERT INTO dry_run_exports (export_id,container_name,source_api,target_id,runtime,volume,directory)
     VALUES (?,?,?,?,?,?,?)`,
    [
      row.export_id,
      row.container_name,
      row.source_api,
      row.target_id,
      row.runtime,
      row.volume,
      row.directory,
    ],
  );
}

export function pendingDryRunExports() {
  return queryAll(getDb().query("SELECT * FROM dry_run_exports ORDER BY export_id"), checkpoint);
}

export function forgetDryRunExport(exportId: string) {
  getDb().run("DELETE FROM dry_run_exports WHERE export_id=?", [exportId]);
}
