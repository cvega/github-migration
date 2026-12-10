import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { type Extract, extract } from "tar-stream";

export const archiveChunkSize = 1024 * 1024;
export type ArchiveEntry = Extract extends AsyncIterable<infer E> ? E : never;

export async function walkArchive(
  path: string,
  signal: AbortSignal | undefined,
  visit: (entry: ArchiveEntry) => Promise<void>,
  compressed?: (chunk: Buffer) => void,
  decoded?: (chunk: Buffer) => void,
  deadlineMs?: (compressedBytes: number) => number,
) {
  signal?.throwIfAborted();
  const tar = extract();
  await using file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  const stat = await file.stat();
  if (!stat.isFile()) throw new Error("Unsupported archive file");
  if (deadlineMs) {
    const timeout = AbortSignal.timeout(deadlineMs(stat.size));
    signal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  }
  const input = file.createReadStream({ highWaterMark: archiveChunkSize, autoClose: false });
  const gzip = createGunzip();
  if (compressed) input.on("data", (chunk) => compressed(chunk as Buffer));
  if (decoded) gzip.on("data", decoded);
  const parse = async () => {
    for await (const entry of tar) await visit(entry);
  };
  await Promise.all([
    pipeline(input, gzip, tar, { signal }),
    parse().catch((error) => {
      tar.destroy(error);
      throw error;
    }),
  ]);
  if (gzip.bytesWritten !== input.bytesRead) throw new Error("Incomplete gzip scan");
}
