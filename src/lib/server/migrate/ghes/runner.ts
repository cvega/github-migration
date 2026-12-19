import { lstatSync } from "node:fs";
import { basename, dirname } from "node:path";
import { z } from "zod";
import { config } from "$lib/server/core/config";
import { getDb } from "$lib/server/core/db";
import type { GhesTargetConnectionConfig } from "$lib/server/core/ghes-target";
import {
  type Binding,
  binding,
  bindOperation,
  type Operation,
} from "../../../../../scripts/ghes-runner/contract";
import { RUNNER_CONTEXT_SQL, RUNNER_GROUP_SQL } from "../database/columns";
import { countGhesAuditFailures } from "./mapping";
import { GhesMigratorBusyError, type GhesSshClient, RejectedGhesMapRows } from "./ssh";

const result = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("failed"), exitCode: z.int() }),
  z.strictObject({ kind: z.literal("busy") }),
  z.strictObject({
    kind: z.literal("prepared"),
    guid: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9-]{7,127}$/),
  }),
  z.strictObject({ kind: z.literal("acknowledged") }),
  z.strictObject({
    kind: z.literal("rejected"),
    rows: z.array(z.int().positive()).min(1),
    exitCode: z.int(),
  }),
  z.strictObject({ kind: z.literal("audited"), failures: z.int().nonnegative() }),
]);

const receipt = z.strictObject({
  binding,
  receiptPending: z.literal(false),
  state: z.enum(["finished", "never_started", "operator_confirmed_inactive"]),
  exitCode: z.int().nullable(),
  result: result.optional(),
});

export async function runnerReceipt(
  unix: string,
  expected: Binding,
  signal: AbortSignal,
  operation?: Operation,
) {
  const parent = lstatSync(dirname(unix));
  const socket = lstatSync(unix);
  if (
    !parent.isDirectory() ||
    parent.uid !== process.geteuid?.() ||
    parent.mode & 0o077 ||
    !socket.isSocket() ||
    socket.uid !== parent.uid
  )
    throw new Error("Untrusted GHES runner socket");
  signal.throwIfAborted();
  const response = await fetch("http://localhost/", {
    unix,
    signal,
    method: "POST",
    redirect: "error",
    keepalive: false,
    body: JSON.stringify({ action: operation ? "submit" : "fence", binding: expected, operation }),
  });
  if (!response.ok) throw new Error("GHES runner unavailable");
  const row = receipt.parse(await response.json());
  signal.throwIfAborted();
  if (
    (!operation && row.result) ||
    JSON.stringify(row.binding) !== JSON.stringify(expected) ||
    (row.state === "finished") !== (row.exitCode !== null)
  )
    throw new Error("Unconfirmed GHES command");
  return row;
}

function connectedResult(row: z.infer<typeof receipt>, command: Operation["command"]) {
  const value = row.result;
  if (
    row.state === "finished" &&
    value &&
    row.exitCode === (value.kind === "rejected" ? value.exitCode : 0)
  ) {
    if (command === "prepare" && (value.kind === "prepared" || value.kind === "busy")) return value;
    if (command === "audit" && value.kind === "audited") return value;
    if (command === "map" && value.kind === "rejected") return value;
    if (["import", "unlock", "map"].includes(command) && value.kind === "acknowledged")
      return value;
  }
  throw new Error("Missing GHES command result");
}

export function applianceCommands(
  ssh: Pick<GhesSshClient, "prepare" | "map" | "import" | "auditFailures" | "unlock">,
  target: GhesTargetConnectionConfig,
  job: string,
  attempt: string,
  signal?: AbortSignal,
) {
  const runner = config.targets.ghes.runner();
  if (!runner)
    return {
      prepare: ssh.prepare.bind(ssh),
      map: ssh.map.bind(ssh),
      import: ssh.import.bind(ssh),
      unlock: ssh.unlock.bind(ssh),
      audit: async (guid: string) => countGhesAuditFailures((await ssh.auditFailures(guid)).stdout),
    };
  return runnerCommands(runner, target, job, attempt, signal);
}

function saveBinding(
  job: string,
  attempt: string,
  profile: GhesTargetConnectionConfig["profile"],
  bound: Binding,
  operation: Operation,
) {
  const raw = JSON.stringify(bound);
  const db = getDb();
  const saved = db
    .query(`UPDATE ghes_import_jobs AS job SET runner_binding = ?, runner_context = ${RUNNER_CONTEXT_SQL},
      runner_group = ${RUNNER_GROUP_SQL}
      FROM migrations WHERE migrations.id = job.migration_id AND job.id = ? AND job.slot_attempt = ?
      AND job.runner_binding IS NULL AND job.ghes_import_id IS ?
      AND migrations.target_platform = 'ghes' AND migrations.target_profile_id = ? AND migrations.target_api_url = ?`)
    .run(
      raw,
      job,
      attempt,
      "guid" in operation ? operation.guid : null,
      profile.id,
      profile.apiUrl,
    );
  if (!saved.changes) throw new Error("GHES checkpoint changed");
  return { db, raw };
}

function runnerCommands(
  runner: { unix: string; pairId: string },
  target: GhesTargetConnectionConfig,
  job: string,
  attempt: string,
  signal?: AbortSignal,
) {
  let ordinal = 0;
  async function submit(operation: Operation) {
    signal?.throwIfAborted();
    const bound = bindOperation(target, runner.pairId, ++ordinal, operation);
    const { db, raw } = saveBinding(job, attempt, target.profile, bound, operation);
    const deadline = AbortSignal.timeout(config.timeouts.ghesSshCommandMs());
    const row = await runnerReceipt(
      runner.unix,
      bound,
      signal ? AbortSignal.any([signal, deadline]) : deadline,
      operation,
    );
    signal?.throwIfAborted();
    const value = connectedResult(row, operation.command);
    // Consume connected evidence before returning control to any later operation,
    // including direct reads, SCP, grant writes and cleanup. Lost replies stay bound.
    if (
      !db
        .query(`UPDATE ghes_import_jobs AS job SET runner_binding = NULL FROM migrations
      WHERE migrations.id = job.migration_id AND job.id = ? AND job.runner_binding = ?
      AND job.runner_context = ${RUNNER_CONTEXT_SQL}`)
        .run(job, raw).changes
    )
      throw new Error("GHES checkpoint changed");
    if (value.kind === "busy") throw new GhesMigratorBusyError();
    if (value.kind === "rejected") throw new RejectedGhesMapRows(value.rows, value.exitCode);
    return value;
  }
  return {
    async prepare(path: string) {
      const value = await submit({ command: "prepare", archive: basename(path) });
      if (value.kind !== "prepared") throw new Error("Missing GHES GUID");
      return value.guid;
    },
    map: (guid: string, csv: string) => submit({ command: "map", guid, csv }),
    import: (path: string, guid: string) =>
      submit({ command: "import", archive: basename(path), guid }),
    async audit(guid: string) {
      const value = await submit({ command: "audit", guid });
      if (value.kind !== "audited") throw new Error("Missing GHES audit");
      return value.failures;
    },
    unlock: (guid: string) => submit({ command: "unlock", guid }),
  };
}
