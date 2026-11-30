// ghe-migrator conflicts and audit output carry the exact source URL keys of
// users and teams. These byte-level tests pin how the SSH transport turns
// bytes into that text: a character split across SSH data events stays
// intact, and invalid UTF-8 is refused by name instead of being replaced.
// Every connection is an in-process fake.
import { describe, expect, test } from "bun:test";
import { GhesOutputEncodingError, GhesSshClient } from "./ssh";
import {
  type ByteOutput,
  byteConnection,
  bytesOf,
  INVALID_UTF8,
  MULTIBYTE_SPLITS,
  splitAt,
  utf8,
} from "./ssh-bytes.fixture";

const GUID = "migration-guid-123";
const HEADER = "model_name,source_url,target_url,recommended_action\n";
// Inert placeholders: the connection is a fake, so nothing authenticates.
const config = {
  remoteDirectory: "/data/user/tmp",
  siteAdminUsername: "inert-admin",
  siteAdminToken: "inert-placeholder",
} as ConstructorParameters<typeof GhesSshClient>[0];

async function clientAnswering(output: ByteOutput, commands: string[] = []) {
  const client = new GhesSshClient(config, byteConnection(() => output, commands) as never);
  await client.connect();
  return client;
}

const exactReads = [
  ["conflicts", (client: GhesSshClient) => client.conflicts(GUID)],
  ["mapping records", (client: GhesSshClient) => client.mappingRecords(GUID, true)],
] as const;

describe("GHES SSH output decoding", () => {
  test.each(
    exactReads.flatMap(([name, read]) =>
      MULTIBYTE_SPLITS.map(([char, offset]) => [name, char, offset, read] as const),
    ),
  )("%s keeps %s split after byte %i of it", async (_name, char, offset, read) => {
    const prefix = `${HEADER}user,https://gitlab.example/users/j`;
    const text = `${prefix}${char}rg,,map\n`;
    const client = await clientAnswering({
      stdout: splitAt(utf8(text), utf8(prefix).length + offset),
    });
    expect((await read(client)).stdout).toBe(text);
  });

  test.each(exactReads)(
    "%s keeps a BOM and every character one byte per event",
    async (_n, read) => {
      const text = `﻿${HEADER}user,https://gitlab.example/users/jörg€漢😀,,map\n`;
      const bytes = utf8(text);
      const client = await clientAnswering({
        stdout: splitAt(bytes, ...Array.from({ length: bytes.length - 1 }, (_, i) => i + 1)),
      });
      expect((await read(client)).stdout).toBe(text);
    },
  );

  test.each(
    exactReads.flatMap(([name, read]) =>
      INVALID_UTF8.map(([defect, bytes]) => [name, defect, bytes, read] as const),
    ),
  )("%s refuses %s by name without its contents", async (name, _defect, bytes, read) => {
    const client = await clientAnswering({
      stdout: [bytesOf(`${HEADER}user,https://gitlab.example/users/j`, bytes, "rg,,map\n")],
    });
    const error = await read(client).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(GhesOutputEncodingError);
    expect((error as Error).message).toBe(`ghe-migrator ${name} output is not valid UTF-8`);
    expect((error as Error).message).not.toContain("gitlab");
  });

  test("conflicts refuses output that ends inside a character", async () => {
    const client = await clientAnswering({
      stdout: [utf8(`${HEADER}user,https://gitlab.example/users/j`), Uint8Array.of(0xf0, 0x9f)],
    });
    await expect(client.conflicts(GUID)).rejects.toBeInstanceOf(GhesOutputEncodingError);
  });

  test("a failed exact read reports its exit, not its encoding", async () => {
    const client = await clientAnswering({
      stdout: [Uint8Array.of(0xff)],
      stderr: [utf8("no such migration\n")],
      exit: 1,
    });
    const error = await client.conflicts(GUID).catch((caught: unknown) => caught);
    expect(error).not.toBeInstanceOf(GhesOutputEncodingError);
    expect((error as Error).message).toBe("no such migration");
  });

  test("log output keeps split characters and replaces invalid bytes without failing", async () => {
    // Only conflicts and audit -m output feed keys; an import's result must
    // never turn into a new error because of its log text.
    const log = bytesOf("Migration GUID: ", GUID, "\nfür ", [0xff], " done\n");
    const commands: string[] = [];
    const client = await clientAnswering({ stdout: splitAt(log, log.indexOf(0xc3) + 1) }, commands);
    expect(await client.prepare("/data/user/tmp/export.tar.gz")).toBe(GUID);
    expect((await client.import("/data/user/tmp/export.tar.gz", GUID)).stdout).toBe(
      `Migration GUID: ${GUID}\nfür � done\n`,
    );
    expect(commands.map((command) => command.split(" ").slice(0, 2).join(" "))).toEqual([
      "ghe-migrator prepare",
      "ghe-migrator import",
    ]);
  });

  test("a busy appliance is still recognized across a split stderr", async () => {
    const message = utf8("ghe-migrator already running, please wait\n");
    const client = await clientAnswering({ stdout: [], stderr: splitAt(message, 7), exit: 1 });
    await expect(client.conflicts(GUID)).rejects.toThrow("already running on GHES");
  });
});
