/**
 * Characterizes the GHES SSH command deadline: GHES_SSH_COMMAND_TIMEOUT_MS is
 * read when a client is constructed, an explicit deadline wins, and an unusable
 * value keeps the six-hour default rather than failing.
 */
import { afterEach, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { GhesSshClient } from "./ssh";

const KEY = "GHES_SSH_COMMAND_TIMEOUT_MS";
const saved = process.env[KEY];
const GUID = "migration-guid-123";
const config = { remoteDirectory: "/data/user/tmp" } as ConstructorParameters<
  typeof GhesSshClient
>[0];

afterEach(() => {
  if (saved === undefined) delete process.env[KEY];
  else process.env[KEY] = saved;
});

/** A connection that becomes ready but never opens a command channel. */
function stalledConnection() {
  const connection = new EventEmitter();
  Object.assign(connection, {
    connect() {
      queueMicrotask(() => connection.emit("ready"));
      return connection;
    },
    exec() {},
    destroy() {},
    end() {},
  });
  return connection as never;
}

async function interruptedWithin(client: GhesSshClient, ms: number): Promise<boolean> {
  await client.connect();
  const outcome = client.conflicts(GUID).then(
    () => "completed",
    (error: Error) => error.message,
  );
  const result = await Promise.race([outcome, Bun.sleep(ms).then(() => "pending")]);
  client.disconnect();
  return result === "GHES SSH command interrupted";
}

test("a configured command deadline interrupts a stalled command", async () => {
  process.env[KEY] = "30";
  expect(await interruptedWithin(new GhesSshClient(config, stalledConnection()), 500)).toBe(true);
});

test("the deadline is read when the client is constructed", async () => {
  process.env[KEY] = "30";
  const client = new GhesSshClient(config, stalledConnection());
  process.env[KEY] = "abc";
  expect(await interruptedWithin(client, 500)).toBe(true);
});

test("an explicit deadline takes precedence over the environment", async () => {
  process.env[KEY] = "30";
  const client = new GhesSshClient(config, stalledConnection(), 60 * 60 * 1000);
  expect(await interruptedWithin(client, 150)).toBe(false);
});

test.each(["", "0", "-1", "1.5", "abc", "2147483648"])(
  "an unusable deadline %p keeps the long default",
  async (value) => {
    process.env[KEY] = value;
    expect(await interruptedWithin(new GhesSshClient(config, stalledConnection()), 120)).toBe(
      false,
    );
  },
);
