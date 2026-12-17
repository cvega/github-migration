import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GhesMigratorBusyError, GhesSshClient } from "./ssh";

import { byteConnection, utf8 } from "./ssh-bytes.fixture";

const config = {
  remoteDirectory: "/data/user/tmp",
} as ConstructorParameters<typeof GhesSshClient>[0];

describe("GHES SSH client", () => {
  test("derives only safe remote archive paths", () => {
    const client = new GhesSshClient(config);
    expect(client.remoteArchivePath("/tmp/export-1.tar.gz")).toBe("/data/user/tmp/export-1.tar.gz");
    expect(() => client.remoteArchivePath("/tmp/export.tar")).toThrow(
      "Invalid GHES archive filename",
    );
  });

  test("rejects commands before a pinned SSH connection is established", async () => {
    const client = new GhesSshClient(config);
    await expect(client.conflicts("migration-guid-123")).rejects.toThrow("not connected");
    expect(() => client.conflicts("bad")).toThrow("Invalid ghe-migrator GUID");
  });

  test.each(["before dispatch", "opening channel", "retained map", "conflicts"])(
    "interrupts immediately outside a submitted fresh map (%s)",
    async (scenario) => {
      const controller = new AbortController();
      const connection = byteConnection(() => ({ stdout: [] }));
      let sent = false;
      let destroyed = false;
      let opened = false;
      connection.destroy = () => {
        destroyed = true;
      };
      connection.exec = (_, callback) => {
        opened = true;
        if (scenario === "opening channel") controller.abort();
        callback(
          null,
          Object.assign(new EventEmitter(), {
            stderr: new EventEmitter(),
            end() {
              sent = true;
              setTimeout(() => controller.abort(), 1);
            },
          }),
        );
      };
      const client = new GhesSshClient(config, connection as never);
      await client.connect(controller.signal);
      if (scenario === "before dispatch") controller.abort();
      const guid = "migration-guid-123";
      const grace = scenario === "retained map" ? undefined : () => new AbortController().signal;
      const result =
        scenario === "conflicts" ? client.conflicts(guid) : client.map(guid, "csv", grace);
      await expect(result).rejects.toThrow();
      expect(opened).toBe(scenario !== "before dispatch");
      expect(sent).toBe(scenario === "retained map" || scenario === "conflicts");
      expect(destroyed).toBe(opened);
      client.disconnect();
    },
  );

  test.each([
    ["ack", "abort"],
    ["ack", "deadline"],
    ["backpressure", "abort"],
    ["backpressure", "deadline"],
  ] as const)("interrupts SCP at %s on %s", async (stall, interruption) => {
    const dir = await mkdtemp(join(tmpdir(), "ghes-scp-"));
    const archive = join(dir, "fixture.tar.gz");
    const controller = new AbortController();
    const connection = new EventEmitter();
    let dataWrites = 0;
    let stalled = false;
    let destroyed = 0;
    function reachStall() {
      stalled = true;
      if (interruption === "abort") queueMicrotask(() => controller.abort());
    }
    const channel = Object.assign(new EventEmitter(), {
      write(chunk: string | Buffer) {
        if (typeof chunk === "string") {
          if (stall === "ack") reachStall();
          else queueMicrotask(() => channel.emit("data", Buffer.from([0])));
          return true;
        }
        dataWrites++;
        reachStall();
        return false;
      },
    });
    Object.assign(connection, {
      connect() {
        queueMicrotask(() => connection.emit("ready"));
      },
      exec(_command: string, callback: (error: null, stream: EventEmitter) => void) {
        callback(null, channel);
        channel.once("newListener", () =>
          queueMicrotask(() => channel.emit("data", Buffer.from([0]))),
        );
      },
      destroy() {
        destroyed++;
        channel.emit("close");
      },
      end() {},
    });
    const client = new GhesSshClient(
      config,
      connection as never,
      interruption === "abort" ? 5000 : 350,
    );
    try {
      await writeFile(archive, "offline archive fixture");
      await client.connect(controller.signal);
      await expect(client.uploadArchive(archive)).rejects.toThrow("interrupted");
      expect(stalled).toBe(true);
      expect(dataWrites).toBe(stall === "ack" ? 0 : 1);
      expect(destroyed).toBe(1);
      await Bun.sleep(0);
      for (const event of ["drain", "data", "error", "close"])
        expect(channel.listenerCount(event)).toBe(0);
    } finally {
      client.disconnect();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

test.each([
  ["       Avail\n  123456789\n", 0, 123456789],
  ["Avail\n0\n", 0, 0],
  ["Avail\n", 0, null],
  ["Avail\n123 bad", 0, null],
  ["Avail\n123", 1, null],
] as const)(
  "reads only a successful df byte count from the configured filesystem (%s)",
  async (output, exit, available) => {
    const commands: string[] = [];
    const client = new GhesSshClient(
      config,
      byteConnection(() => ({ stdout: [utf8(output)], exit }), commands) as never,
    );
    await client.connect();
    if (available === null) await expect(client.availableUploadBytes()).rejects.toThrow();
    else expect(await client.availableUploadBytes()).toBe(available);
    expect(commands).toEqual(["LC_ALL=C df -B1 --output=avail -- '/data/user/tmp'"]);
  },
);

// GHES 3.22.5 native lock rejection, captured over a non-PTY exec channel.
const guard =
  "unable to lock /tmp/migrator-lockfile\n\nghe-migrator already running, please wait for it to complete before continuing\n";
const short = "ghe-migrator already running, please wait\n";
const guid = "Migration GUID: migration-guid-123\n";
test.each([
  ["missing exit", guard, "", null],
  ["wrong exit", guard, "", 1],
  ["unrelated exit", guard, "", 127],
  ["wrong stream", "", guard, 0],
  ["short stdout", short, "", 0],
  ["short stderr", "", short, 1],
  ["prefix", "Error: " + guard, "", 0],
  ["partial", guard.slice(0, -1), "", 0],
  ["missing lock line", guard.split("\n\n")[1]!, "", 0],
  ["other error", guard, "fatal", 0],
  ["duplicate", guard, guard, 0],
  ["GUID", guid, guard, 0],
  ["mixed", guard + guid, "", 0],
  ["lock line and GUID", guard.split("\n")[0] + "\n" + guid, "", 0],
] as const)(
  "ambiguous prepare cannot confirm rejection or success (%s)",
  async (_, out, err, exit) => {
    const client = new GhesSshClient(
      config,
      byteConnection(() => ({
        stdout: [utf8(out)],
        stderr: [utf8(err)],
        exit,
      })) as never,
    );
    await client.connect();
    const result = await client.prepare("/remote/archive").catch((error: unknown) => error);
    expect(result).toBeInstanceOf(Error);
    expect(result).not.toBeInstanceOf(GhesMigratorBusyError);
  },
);

test("accepts the complete GHES 3.22.5 guard split across stdout chunks", async () => {
  expect(utf8(guard)).toHaveLength(118);
  const client = new GhesSshClient(
    config,
    byteConnection(() => ({
      stdout: [utf8(guard.slice(0, 4)), utf8(guard.slice(4))],
    })) as never,
  );
  await client.connect();
  await expect(client.prepare("/remote/archive")).rejects.toThrow(GhesMigratorBusyError);
});

test("a connection lost after exit cannot confirm a prepare rejection during channel cleanup", async () => {
  const connection = byteConnection(() => ({ stdout: [] }));
  connection.exec = (_, callback) => {
    const channel = Object.assign(new EventEmitter(), {
      stderr: new EventEmitter(),
      end() {
        channel.emit("data", Buffer.from(guard));
        channel.emit("exit", 0);
        connection.emit("close");
        channel.emit("close");
      },
    });
    callback(null, channel);
  };
  const client = new GhesSshClient(config, connection as never);
  await client.connect();
  const result = await client.prepare("/remote/archive").catch((error: unknown) => error);
  expect(result).toBeInstanceOf(Error);
  expect(result).not.toBeInstanceOf(GhesMigratorBusyError);
});

test("checks the remote upload against the saved SHA-256", async () => {
  const commands: string[] = [];
  const digest = "a".repeat(64);
  const client = new GhesSshClient(
    config,
    byteConnection(() => ({ stdout: [utf8(digest + "  -\n")] }), commands) as never,
  );
  await client.connect();
  expect(await client.matchesArchive("/remote/archive", digest)).toBe(true);
  expect(await client.matchesArchive("/remote/archive", "b".repeat(64))).toBe(false);
  expect(commands[0]).toBe("sha256sum < '/remote/archive'");
});
