// bun scripts/ghes-runner/service.ts provision|serve|recover <private directory> <independent claim directory>
import { lstatSync, realpathSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  type GhesTargetConnectionConfig,
  getGhesTargetConnectionConfig,
} from "$lib/server/core/ghes-target";
import { acquireInstanceLock } from "$lib/server/core/instance-lock";
import { countGhesAuditFailures } from "$lib/server/migrate/ghes/mapping";
import {
  GhesCommandFailed,
  GhesMigratorBusyError,
  GhesSshClient,
  RejectedGhesMapRows,
} from "$lib/server/migrate/ghes/ssh";
import { commandAttempt, type Operation, requestSchema } from "./contract";
import { RunnerLedger } from "./ledger";

async function runCommand(ssh: GhesSshClient, op: Operation) {
  try {
    switch (op.command) {
      case "prepare":
        return {
          kind: "prepared",
          guid: await ssh.prepare(ssh.remoteArchivePath(op.archive)),
        } as const;
      case "map":
        await ssh.map(op.guid, op.csv);
        break;
      case "import":
        await ssh.import(ssh.remoteArchivePath(op.archive), op.guid);
        break;
      case "audit":
        return {
          kind: "audited",
          failures: countGhesAuditFailures((await ssh.auditFailures(op.guid)).stdout),
        } as const;
      case "unlock":
        await ssh.unlock(op.guid);
        break;
    }
    return { kind: "acknowledged" } as const;
  } catch (error) {
    if (op.command === "prepare" && error instanceof GhesMigratorBusyError)
      return { kind: "busy" } as const;
    if (op.command === "map" && error instanceof RejectedGhesMapRows)
      return { kind: "rejected", rows: error.rowNumbers, exitCode: error.exitCode } as const;
    if (error instanceof GhesCommandFailed)
      return { kind: "failed", exitCode: error.exitCode } as const;
    throw error;
  }
}

type Result = Awaited<ReturnType<typeof runCommand>>;

async function handleCommand(
  runner: RunnerLedger,
  target: GhesTargetConnectionConfig,
  body: unknown,
) {
  const input = requestSchema.parse(body);
  const attempt = commandAttempt(target, runner.pairId, input);
  const binding = input.binding;
  let result: Result | undefined;
  if (input.action === "fence") runner.fenceBeforeStart(attempt);

  async function submit(operation: Operation) {
    // The runner owns the channel. Request cancellation only loses the connected result.
    const ssh = new GhesSshClient(target);
    try {
      return await runner.execute(
        attempt,
        {
          async connect() {
            await ssh.connect();
            return async () => {
              result = await runCommand(ssh, operation);
              return result.exitCode ?? 0;
            };
          },
        },
        binding.claimNonce,
      );
    } finally {
      ssh.disconnect();
    }
  }

  const row =
    input.action === "submit" && runner.submit(attempt).state === "queued"
      ? await submit(input.operation)
      : await runner.publishPending(attempt);
  if (!row) return Response.json({ binding, state: "missing" });
  if (row.state === "held") return Response.json({ binding, ...row });
  if (row.claimNonce !== null && row.claimNonce !== binding.claimNonce)
    throw new Error("Wrong claim");
  // A finished receipt alone cannot supply a GUID, validate an audit or advance a migration.
  return Response.json({
    binding,
    state: row.state,
    exitCode: row.exitCode,
    receiptPending: row.receiptPending,
    result: row.state === "finished" ? result : undefined,
  });
}

function privateDirectory(path: string) {
  const directory = resolve(path);
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.uid !== process.geteuid?.() || stat.mode & 0o077)
    throw new Error("Expected an owner-only directory");
  return realpathSync(directory);
}

async function startRunner(directory: string, independent: string, mode: string, flags: string[]) {
  const root = privateDirectory(directory);
  const ledger = join(root, "attempts.sqlite");
  const claimRoot = privateDirectory(independent);
  const claims = join(claimRoot, "claims.sqlite");
  if (root === claimRoot || claimRoot.startsWith(`${root}/`) || root.startsWith(`${claimRoot}/`))
    throw new Error("Separate claims storage required");
  if (mode === "provision") {
    const runner = RunnerLedger.provision(ledger, claims);
    runner.close();
    return runner.pairId;
  }
  if (mode !== "serve" && mode !== "recover") throw new Error("Invalid runner mode");
  const target = getGhesTargetConnectionConfig();
  // Only the process holding the directory lock may replace a crashed listener.
  process.once("exit", acquireInstanceLock(root).release);
  if (mode === "recover") {
    if (flags.length !== 1 || flags[0] !== "--confirmed-inactive") throw new Error();
    const request = requestSchema.parse({
      action: "status",
      binding: JSON.parse(await Bun.stdin.text()),
    });
    const runner = new RunnerLedger(ledger, claims, 50);
    try {
      runner.confirmInactive(
        commandAttempt(target, runner.pairId, request),
        request.binding.claimNonce,
      );
      return "operator_confirmed_inactive";
    } finally {
      runner.close();
    }
  }
  const unix = join(root, "runner.sock");
  if (lstatSync(unix, { throwIfNoEntry: false })?.isSocket()) unlinkSync(unix);
  const runner = new RunnerLedger(ledger, claims, 50);
  await runner.recoverReceipts();
  Bun.serve({
    unix,
    development: false,
    async fetch(request, server) {
      server.timeout(request, 0);
      if (request.method !== "POST") return new Response(null, { status: 405 });
      return handleCommand(runner, target, await request.json());
    },
    error() {
      return new Response(null, { status: 400 });
    },
  });
  return runner.pairId;
}

if (import.meta.main) {
  const [, , mode, root, claims, ...flags] = process.argv;
  try {
    if (!mode || !root || !claims) throw new Error();
    console.log(await startRunner(root, claims, mode, flags));
  } catch {
    console.error("GHES runner operation failed");
    process.exitCode = 1;
  }
}
