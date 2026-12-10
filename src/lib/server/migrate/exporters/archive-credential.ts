import { type ArchiveEntry, walkArchive } from "./archive-stream";

export class ExporterArchiveRefused extends Error {
  constructor() {
    super("Exporter archive failed the source credential check");
  }
}

export interface CheckedArchive {
  sha256: string;
  verify(index: number, chunk: Buffer): boolean;
}

function countMatches(patterns: Buffer[]) {
  const overlap = Math.max(...patterns.map((p) => p.length)) - 1;
  let tail = Buffer.alloc(0);
  let count = 0;
  return {
    add(chunk: Buffer) {
      const bytes = Buffer.concat([tail, chunk]);
      for (const pattern of patterns) {
        let index = bytes.indexOf(pattern, Math.max(0, tail.length - pattern.length + 1));
        while (index >= 0) {
          count++;
          index = bytes.indexOf(pattern, index + 1);
        }
      }
      tail = bytes.subarray(Math.max(0, bytes.length - overlap));
    },
    total: () => count,
  };
}

async function gitObjectMatches(entry: ArchiveEntry, patterns: Buffer[]) {
  const { name, type, size } = entry.header;
  if (patterns.some((pattern) => Buffer.from(name).includes(pattern)))
    throw new ExporterArchiveRefused();
  const normalized = name.replace(/^\.\//, "").replace(/\/$/, "");
  if (
    name.startsWith("/") ||
    normalized.split("/").includes("..") ||
    !(type === "file" || (type === "directory" && size === 0))
  )
    throw new ExporterArchiveRefused();
  if (
    !/^repositories\/(?:[^/]+\/)*[^/]+\.git\/objects\/(?:[a-f0-9]{2}\/[a-f0-9]{38}(?:[a-f0-9]{24})?|pack\/pack-[a-f0-9]{40}(?:[a-f0-9]{24})?\.(?:pack|idx|rev|bitmap))$/.test(
      normalized,
    )
  ) {
    entry.resume();
    return 0;
  }
  const object = countMatches(patterns);
  for await (const chunk of entry) {
    if (!Buffer.isBuffer(chunk)) throw new ExporterArchiveRefused();
    object.add(chunk);
  }
  return object.total();
}

function credentialPatterns(user: string, token: string) {
  if (!token) throw new ExporterArchiveRefused();
  return [
    ...new Set([
      token,
      encodeURIComponent(token),
      new URLSearchParams({ t: token }).toString().slice(2),
      Buffer.from(`${user}:${token}`).toString("base64"),
    ]),
  ].map((text) => Buffer.from(text));
}

// Allow setup and 60 seconds per decimal GB on the opened archive (see docs/development.md).
function scanDeadlineMs(compressedBytes: number) {
  return Math.min(2_147_483_647, 60_000 + Math.ceil((compressedBytes / 1e9) * 60_000));
}

export async function scanExporterArchive(
  path: string,
  user: string,
  token: string,
  signal?: AbortSignal,
): Promise<CheckedArchive> {
  const patterns = credentialPatterns(user, token);
  const raw = countMatches(patterns);
  const digest = new Bun.CryptoHasher("sha256");
  const blocks: string[] = [];
  let objectMatches = 0;
  let minimumLength = 0;
  let decodedSize = 0;
  let trailingZeros = 0;
  // Count the whole decoded tar, including extended headers, names and padding.
  // Only occurrences wholly inside a bare repository's Git objects are exempt.
  try {
    await walkArchive(
      path,
      signal,
      async (entry) => {
        minimumLength = entry.offset + 512 + Math.ceil(entry.header.size / 512) * 512 + 1024;
        objectMatches += await gitObjectMatches(entry, patterns);
      },
      (chunk) => {
        digest.update(chunk);
        blocks.push(Bun.CryptoHasher.hash("sha256", chunk, "hex"));
      },
      (chunk) => {
        decodedSize += chunk.length;
        // Tar terminates with two zero blocks, possibly split across gzip chunks.
        let start = chunk.length;
        while (start > 0 && chunk.length - start < 1024 && chunk[start - 1] === 0) start--;
        trailingZeros = chunk.length - start + (start === 0 ? trailingZeros : 0);
        raw.add(chunk);
      },
      scanDeadlineMs,
    );
  } catch {
    signal?.throwIfAborted();
    throw new ExporterArchiveRefused();
  }
  if (
    !minimumLength ||
    decodedSize < minimumLength ||
    trailingZeros < 1024 ||
    raw.total() !== objectMatches
  )
    throw new ExporterArchiveRefused();
  return {
    sha256: digest.digest("hex"),
    verify: (index, chunk) => blocks[index] === Bun.CryptoHasher.hash("sha256", chunk, "hex"),
  };
}
