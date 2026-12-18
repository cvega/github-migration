import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Connection, Server, type ServerChannel, utils } from "ssh2";
import type { GhesTargetConnectionConfig } from "$lib/server/core/ghes-target";
import { runnerReceipt } from "$lib/server/migrate/ghes/runner";
import { type Binding, bindOperation, type Operation } from "./contract";

const service = join(import.meta.dir, "service.ts");
const keys = utils.generateKeyPairSync("ecdsa", { bits: 256 });
const publicKey = utils.parseKey(keys.public);
if (publicKey instanceof Error) throw new Error("Unable to generate host key");
const pin = createHash("sha256")
  .update(publicKey.getPublicSSH())
  .digest("base64")
  .replace(/=+$/, "");
const guid = "migration-guid";
const archive = "archive.tar.gz";
const prepare = { command: "prepare", archive } as const;
const webUrl = "https://fixture.example";
const marker = crypto.randomUUID();
let target: GhesTargetConnectionConfig;
let root: string;
let independent: string;
let unix: string;
let env: Record<string, string>;
let pairId: string;
let commands: string[];
let appliance: Server;
let runner: ReturnType<typeof launch>;
let respond: (channel: ServerChannel, client: Connection) => void;

function launch(mode: string) {
  return Bun.spawn([process.execPath, "--no-env-file", service, mode, root, independent], {
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
}

async function start() {
  runner = launch("serve");
  const line = await runner.stdout.getReader().read();
  expect(new TextDecoder().decode(line.value).trim()).toBe(pairId);
}

async function stop() {
  runner.kill();
  await runner.exited;
  expect(await new Response(runner.stderr).text()).toBe("");
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "runner-"));
  independent = mkdtempSync(join(tmpdir(), "claims-"));
  unix = join(root, "runner.sock");
  commands = [];
  respond = (channel) => channel.close();
  appliance = new Server({ hostKeys: [keys.private] }, (client) => {
    client.on("error", () => {});
    client.on("authentication", (ctx) => ctx.accept());
    client.on("session", (accept) => {
      accept().on("exec", (open, _reject, { command }) => {
        const channel = open();
        channel.on("error", () => {});
        commands.push(command.split(" ")[1] ?? "unknown");
        channel.resume();
        channel.once("end", () => respond(channel, client));
      });
    });
  });
  await new Promise<void>((ready) => appliance.listen(0, "127.0.0.1", ready));
  const address = appliance.address();
  if (!address || typeof address === "string") throw new Error("Failed to listen");
  target = {
    profile: {
      id: "ghes",
      platform: "ghes",
      displayName: "fixture",
      apiUrl: `${webUrl}/api/v3`,
      webUrl,
      organizations: [],
    },
    sshHost: "127.0.0.1",
    sshPort: address.port,
    sshUsername: "admin",
    sshHostFingerprint: pin,
    remoteDirectory: "/home/admin",
    siteAdminUsername: "operator",
    siteAdminToken: marker,
    sshPrivateKey: keys.private,
  };
  env = {
    GHES_TARGET_URL: webUrl,
    GHES_TARGET_USERNAME: target.siteAdminUsername,
    GHES_TARGET_TOKEN: marker,
    GHES_TARGET_SSH_HOST: target.sshHost,
    GHES_TARGET_SSH_PORT: String(address.port),
    GHES_TARGET_SSH_HOST_KEY_SHA256: pin,
    GHES_TARGET_SSH_PRIVATE_KEY: keys.private,
    GHES_TARGET_SSH_TIMEOUT_MS: "3000",
  };
  const provision = launch("provision");
  expect(await provision.exited).toBe(0);
  pairId = (await new Response(provision.stdout).text()).trim();
  await start();
});

afterEach(async () => {
  try {
    await stop();
    for (const dir of [root, independent])
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isFile())
          expect(readFileSync(join(dir, entry.name)).includes(marker)).toBe(false);
      }
  } finally {
    appliance.close();
    rmSync(independent, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

function post(body: unknown) {
  return fetch("http://localhost/", {
    unix,
    method: "POST",
    body: JSON.stringify(body),
    keepalive: false,
  });
}

async function call(
  binding: Binding,
  action: "status" | "submit" | "fence",
  operation?: Operation,
) {
  const response = await post({ action, binding, operation });
  expect(response.status).toBe(200);
  const text = await response.text();
  expect(text.includes(marker)).toBe(false);
  const value = JSON.parse(text);
  expect(value.binding).toEqual(binding);
  return value;
}

function finish(channel: ServerChannel, stdout = "", exit = 0) {
  channel.write(stdout);
  channel.exit(exit);
  channel.close();
}

test("dashboard process exits during SSH, one execution survives and remains queryable on restart", async () => {
  const binding = bindOperation(target, pairId, 1, prepare);
  const sent = Promise.withResolvers<ServerChannel>();
  respond = (channel) => sent.resolve(channel);
  const dashboard = Bun.spawn([
    process.execPath,
    "--no-env-file",
    "-e",
    `
    import { runnerReceipt } from "$lib/server/migrate/ghes/runner";
    await runnerReceipt(${JSON.stringify(unix)}, ${JSON.stringify(binding)},
      AbortSignal.timeout(5000), ${JSON.stringify(prepare)});
  `,
  ]);
  try {
    const channel = await Promise.race([
      sent.promise,
      dashboard.exited.then(() => {
        throw new Error("Dashboard returned before dispatch");
      }),
    ]);
    dashboard.kill("SIGKILL");
    await dashboard.exited;
    expect((await call(binding, "status")).state).toBe("dispatched");
    expect((await call(binding, "submit", prepare)).state).toBe("dispatched");
    expect((await call(binding, "fence")).state).toBe("dispatched");
    finish(channel, `Migration GUID: ${guid}`);
    for (let i = 0; i < 100 && (await call(binding, "status")).state === "dispatched"; i++)
      await Bun.sleep(10);
    expect(await call(binding, "status")).toMatchObject({ state: "finished", exitCode: 0 });
    await stop();
    await start();
    expect(await runnerReceipt(unix, binding, AbortSignal.timeout(1000))).toEqual({
      binding,
      state: "finished",
      exitCode: 0,
      receiptPending: false,
    });
    const duplicate = await call(binding, "submit", prepare);
    expect(duplicate.state).toBe("finished");
    expect(duplicate.result).toBeUndefined();
    expect(commands).toEqual(["prepare"]);
  } finally {
    dashboard.kill();
  }
});

test.each(["lost", "missing", "timeout", "invalid", "nonzero", "partial guard", "lost nonzero"])(
  "keeps the appliance held after %s",
  async (failure) => {
    if (failure === "timeout") {
      await stop();
      env.GHES_TARGET_SSH_TIMEOUT_MS = "200";
      await start();
    }
    respond = (channel, client) => {
      channel.stderr.write(marker);
      if (failure === "timeout") return;
      if (failure === "partial guard") channel.write("ghe-migrator already running");
      else if (failure !== "invalid" && failure !== "lost nonzero")
        channel.write(`Migration GUID: ${guid}`);
      if (failure !== "missing")
        channel.exit(failure.includes("nonzero") || failure === "partial guard" ? 1 : 0);
      if (failure.startsWith("lost")) client.end();
      else channel.close();
    };
    const binding = bindOperation(target, pairId, 1, prepare);
    expect(await call(binding, "submit", prepare)).toMatchObject({
      state: "unconfirmed",
      exitCode: null,
    });
    expect((await call(binding, "fence")).state).toBe("unconfirmed");
    expect((await call(binding, "submit", prepare)).state).toBe("unconfirmed");
    expect((await call(bindOperation(target, pairId, 2, prepare), "submit", prepare)).state).toBe(
      "queued",
    );
    expect(commands).toEqual(["prepare"]);
  },
);

test("connected callers get typed results without command logs or saved payloads", async () => {
  const cases: [Operation, string, string, number, unknown][] = [
    [prepare, `Migration GUID: ${guid}`, marker, 0, { kind: "prepared", guid }],
    [
      prepare,
      "unable to lock /tmp/migrator-lockfile\n\nghe-migrator already running, please wait for it to complete before continuing\n",
      "",
      0,
      { kind: "busy" },
    ],
    [
      { command: "map", guid, csv: marker },
      "",
      `couldn't map row 2: ${marker}`,
      1,
      { kind: "rejected", rows: [2], exitCode: 1 },
    ],
    [{ command: "map", guid, csv: marker }, marker, "", 0, { kind: "acknowledged" }],
    [{ command: "import", guid, archive }, marker, marker, 0, { kind: "acknowledged" }],
    [
      { command: "audit", guid },
      "model_name,source_url,target_url\nuser,example,\n",
      marker,
      0,
      { kind: "audited", failures: 1 },
    ],
    [{ command: "unlock", guid }, marker, marker, 0, { kind: "acknowledged" }],
  ];
  for (const [i, [op, stdout, stderr, exitCode, result]] of cases.entries()) {
    respond = (channel) => {
      channel.stderr.write(stderr);
      finish(channel, stdout, exitCode);
    };
    const binding = bindOperation(target, pairId, i + 1, op);
    expect(await call(binding, "submit", op)).toMatchObject({
      state: "finished",
      exitCode,
      result,
    });
    expect((await call(binding, "status")).result).toBeUndefined();
  }
  expect(commands).toEqual(cases.map(([op]) => op.command));
});

test("rejects an unsafe directory and a second listener", async () => {
  expect(await launch("serve").exited).toBe(1);
  chmodSync(independent, 0o755);
  expect(await launch("serve").exited).toBe(1);
  const binding = bindOperation(target, pairId, 1, prepare);
  expect((await call(binding, "status")).state).toBe("missing");
});

test("strict operations, exact receipt lookup and pre-send fencing", async () => {
  const binding = bindOperation(target, pairId, 3, prepare);
  for (const operation of [
    { ...prepare, token: marker },
    { ...prepare, archive: "../file.tar.gz" },
    { ...prepare, archive: "other.tar.gz" },
    { command: "unlock", guid: "bad;echo" },
    { command: "exec", shell: marker },
  ])
    expect((await post({ action: "submit", binding, operation })).status).toBe(400);
  expect((await call(binding, "fence")).state).toBe("never_started");
  expect((await call(binding, "submit", prepare)).state).toBe("never_started");
  expect(commands).toHaveLength(0);
  const current = bindOperation(target, pairId, 4, prepare);
  respond = (channel) => finish(channel, `Migration GUID: ${guid}`);
  expect((await call(current, "submit", prepare)).state).toBe("finished");
  for (const change of [
    { pairId: crypto.randomUUID() },
    { appliance: "0".repeat(64) },
    { claimNonce: crypto.randomUUID() },
    { ordinal: 3 },
    { inputHash: "a".repeat(64) },
    { command: "map" },
  ])
    for (const action of ["status", "fence", "submit"]) {
      const response = await post({
        action,
        binding: { ...current, ...change },
        operation: action === "submit" ? prepare : undefined,
      });
      expect(response.status).toBe(400);
      expect(await response.text()).toBe("");
    }
  expect((await call({ ...current, id: crypto.randomUUID() }, "status")).state).toBe("missing");
  expect(
    (
      await post({
        action: "submit",
        binding: { ...current, id: crypto.randomUUID() },
        operation: prepare,
      })
    ).status,
  ).toBe(400);
  expect(commands).toEqual(["prepare"]);
});

test("connection rejection fences the command before send", async () => {
  appliance.close();
  const binding = bindOperation(target, pairId, 1, prepare);
  expect((await call(binding, "submit", prepare)).state).toBe("never_started");
  expect((await call(binding, "submit", prepare)).state).toBe("never_started");
  expect(commands).toHaveLength(0);
});

test("startup publishes a pending journal entry without executing again", async () => {
  const binding = bindOperation(target, pairId, 1, prepare);
  const writer = new Database(join(independent, "claims.sqlite"));
  try {
    respond = (channel) => {
      writer.exec("BEGIN IMMEDIATE");
      finish(channel, `Migration GUID: ${guid}`);
    };
    expect(await call(binding, "submit", prepare)).toMatchObject({
      state: "dispatched",
      receiptPending: true,
    });
    await stop();
  } finally {
    writer.close();
  }
  await start();
  // A different attempt can run before any status request for the previous one.
  respond = (channel) => finish(channel, `Migration GUID: ${guid}`);
  expect((await call(bindOperation(target, pairId, 2, prepare), "submit", prepare)).state).toBe(
    "finished",
  );
  expect((await call(binding, "submit", prepare)).state).toBe("finished");
  expect(commands).toEqual(["prepare", "prepare"]);
});

test("a mismatched appliance in the claim witness cannot confirm an otherwise valid receipt", async () => {
  const binding = bindOperation(target, pairId, 1, prepare);
  respond = (channel) => finish(channel, `Migration GUID: ${guid}`);
  expect((await call(binding, "submit", prepare)).state).toBe("finished");
  const claims = new Database(join(independent, "claims.sqlite"));
  try {
    claims.exec("UPDATE claims SET appliance='other'");
  } finally {
    claims.close();
  }
  expect((await call(binding, "status")).state).toBe("held");
  expect((await call(binding, "submit", prepare)).state).toBe("held");
  expect(commands).toEqual(["prepare"]);
});

test("a connected failure frees capacity without replay or an inferred result", async () => {
  respond = (channel) => {
    channel.stderr.write(marker);
    finish(channel, marker, 23);
  };
  for (const operation of [prepare, { command: "import", archive, guid }] as const) {
    const binding = bindOperation(target, pairId, 1, operation);
    const receipt = { binding, state: "finished", exitCode: 23, receiptPending: false };
    expect(await call(binding, "submit", operation)).toEqual({
      ...receipt,
      result: { kind: "failed", exitCode: 23 },
    });
    expect(await call(binding, "submit", operation)).toEqual(receipt);
    expect(await call(binding, "status")).toEqual(receipt);
  }
  expect(commands).toEqual(["prepare", "import"]);
});

function recover(binding: Binding, flag = "--confirmed-inactive") {
  const child = Bun.spawn(
    [process.execPath, "--no-env-file", service, "recover", root, independent, flag],
    {
      env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  child.stdin.write(JSON.stringify(binding));
  child.stdin.end();
  return child.exited;
}

test("only an offline administrator can attest to the exact inactive command", async () => {
  const binding = bindOperation(target, pairId, 1, prepare);
  expect((await call(binding, "submit", prepare)).state).toBe("unconfirmed");
  expect(await recover(binding)).toBe(1);
  expect((await post({ action: "recover", binding })).status).toBe(400);
  await stop();
  expect(await recover(binding, "--force")).toBe(1);
  for (const change of [
    { pairId: crypto.randomUUID() },
    { id: crypto.randomUUID() },
    { claimNonce: crypto.randomUUID() },
    { ordinal: 2 },
    { inputHash: "0".repeat(64) },
  ])
    expect(await recover({ ...binding, ...change })).toBe(1);
  await start();
  expect((await call(binding, "status")).state).toBe("unconfirmed");
  await stop();
  expect(await recover(binding)).toBe(0);
  await start();
  const receipt = {
    binding,
    state: "operator_confirmed_inactive",
    exitCode: null,
    receiptPending: false,
  };
  expect(await call(binding, "status")).toEqual(receipt);
  expect(await call(binding, "submit", prepare)).toEqual(receipt);
  expect(await call(binding, "fence")).toEqual(receipt);
  respond = (channel) => finish(channel, `Migration GUID: ${guid}`);
  expect((await call(bindOperation(target, pairId, 2, prepare), "submit", prepare)).state).toBe(
    "finished",
  );
  expect(commands).toEqual(["prepare", "prepare"]);
});

test("rejects nested claims before provisioning", async () => {
  const dir = join(root, "fresh");
  const nested = join(dir, "nested");
  mkdirSync(nested, { recursive: true, mode: 0o700 });
  const child = Bun.spawn([process.execPath, "--no-env-file", service, "provision", dir, nested], {
    env,
    stderr: "pipe",
    stdout: "pipe",
  });
  expect(await child.exited).toBe(1);
  expect(readdirSync(nested)).toEqual([]);
});
