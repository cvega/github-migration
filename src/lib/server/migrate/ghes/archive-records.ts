import { createReadStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { stringify } from "csv-stringify/sync";
import { extract } from "tar-stream";

const models = {
  organizations: "organization",
  repositories: "repository",
  users: "user",
  teams: "team",
} as const;

// A leading BOM is kept, as Buffer#toString did, so JSON.parse still refuses it.
const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/**
 * The manifest text, decoded once from all of its bytes. Each item URL becomes
 * an exact source key, so invalid UTF-8 is refused rather than replaced; the
 * message names the manifest type only, never its contents.
 */
function manifestText(chunks: readonly Buffer[], name: string): string {
  try {
    return strictUtf8.decode(Buffer.concat(chunks));
  } catch {
    throw new Error(`Bitbucket ${name} mapping manifest is not valid UTF-8`);
  }
}

type Model = keyof typeof models;

class ManifestError extends Error {}
export class UnreadableArchive extends Error {}

export async function readManifests(
  path: string,
  ownershipOnly: boolean,
  visit: (name: Model, records: unknown[]) => void,
  signal?: AbortSignal,
  visitEntry?: (name: string, type: string) => void,
  digest?: Bun.CryptoHasher,
) {
  const tar = extract();
  let total = 0;
  const parse = async () => {
    for await (const entry of tar) {
      visitEntry?.(entry.header.name, entry.header.type ?? "file");
      const name = /^(?:\.\/)?(organizations|repositories|users|teams)_\d+\.json$/.exec(
        entry.header.name,
      )?.[1];
      if (!name || (ownershipOnly && name !== "repositories" && name !== "organizations")) {
        entry.resume();
        continue;
      }
      total += entry.header.size;
      if (
        entry.header.type !== "file" ||
        entry.header.size > 8 * 1024 ** 2 ||
        total > 64 * 1024 ** 2
      )
        throw new ManifestError("Unsupported Bitbucket mapping manifest size or type");
      const chunks: Buffer[] = [];
      for await (const chunk of entry) {
        if (!Buffer.isBuffer(chunk)) throw new Error("Unexpected non-binary archive data");
        chunks.push(chunk);
      }
      try {
        const manifest: unknown = JSON.parse(manifestText(chunks, name));
        if (!Array.isArray(manifest)) throw new Error("Invalid Bitbucket mapping manifest");
        visit(name as Model, manifest);
      } catch (error) {
        // The archive was readable even if its records cannot be used.
        if (error instanceof SyntaxError) throw new ManifestError("Invalid mapping manifest JSON");
        throw new ManifestError(error instanceof Error ? error.message : "Invalid manifest");
      }
    }
  };
  const input = createReadStream(path);
  if (digest) input.on("data", (chunk) => digest.update(chunk));
  await Promise.all([
    pipeline(input, createGunzip(), tar, { signal }),
    parse().catch((error) => {
      tar.destroy(error);
      throw error;
    }),
  ]);
}

function manifestUrl(row: unknown) {
  return row && typeof row === "object" && "url" in row ? row.url : null;
}

export function recordOrganizationLogin(logins: Map<unknown, string | null>, record: unknown) {
  const url = manifestUrl(record);
  const login = record && typeof record === "object" && "login" in record ? record.login : null;
  logins.set(url, !logins.has(url) && typeof login === "string" ? login : null);
}

function repositoryRecords(records: unknown[]) {
  if (!records.length) throw new Error("Empty repository manifest");
  return records.map((item) => {
    if (
      !item ||
      typeof item !== "object" ||
      !("private" in item) ||
      typeof item.private !== "boolean"
    )
      throw new Error("Missing repository visibility");
    return {
      owner: "owner" in item ? item.owner : null,
      url: "url" in item ? item.url : null,
      name: "name" in item ? item.name : null,
      private: item.private,
    };
  });
}

export async function inspectRepositoryArchive(
  path: string,
  signal?: AbortSignal,
  visitIdentity?: (kind: "user" | "team", url: unknown, record: unknown) => void,
  digest?: Bun.CryptoHasher,
) {
  const organizationLogins = new Map<unknown, string | null>();
  let organizationCount = 0;
  const repositories: { owner: unknown; url: unknown; name: unknown }[] = [];
  let allPrivate = true;
  await readManifests(
    path,
    !visitIdentity,
    (name, records) => {
      if (name === "users" || name === "teams") {
        for (const row of records) {
          const url = manifestUrl(row);
          if (typeof url !== "string" || !url.isWellFormed())
            throw new Error("Invalid archive identity");
          visitIdentity?.(models[name], url, row);
        }
        return;
      }
      if (name === "organizations") {
        organizationCount += records.length;
        for (const row of records) recordOrganizationLogin(organizationLogins, row);
        return;
      }
      const rows = repositoryRecords(records);
      repositories.push(...rows);
      if (rows.some((row) => !row.private)) allPrivate = false;
    },
    signal,
    undefined,
    digest,
  ).catch((error) => {
    signal?.throwIfAborted();
    if (error instanceof ManifestError) throw error;
    throw new UnreadableArchive("Local archive could not be read");
  });
  if (!repositories.length) throw new Error("Missing repository manifest");
  const [organization] = organizationLogins.keys();
  const [repo] = repositories;
  const repository = repo?.url;
  const owned =
    organizationCount === 1 &&
    repositories.length === 1 &&
    typeof organization === "string" &&
    URL.canParse(organization) &&
    repo?.owner === organization &&
    typeof repository === "string" &&
    URL.canParse(repository);
  return {
    allPrivate,
    noOrganization: organizationCount === 0,
    organizationLogins,
    ownership: owned ? { organization, repository, name: repo.name } : null,
  };
}

export async function bitbucketArchiveRecords(path: string, signal?: AbortSignal): Promise<string> {
  const rows: { model_name: string; source_url: string; target_url: string; state: string }[] = [];
  await readManifests(
    path,
    false,
    (name, records) => {
      for (const item of records) {
        if (!item || typeof item !== "object" || !("url" in item) || typeof item.url !== "string")
          throw new Error("Missing source URL in Bitbucket mapping manifest");
        // JSON.parse turns a "\ud800" escape into a lone surrogate, which URL
        // parsing, SQLite and the map CSV would each turn into U+FFFD. The URL
        // is the exact key, so it is refused before any parsing or matching.
        if (!item.url.isWellFormed())
          throw new Error(`Bitbucket ${name} mapping manifest has a malformed Unicode source URL`);
        if (!URL.canParse(item.url))
          throw new Error("Missing source URL in Bitbucket mapping manifest");
        rows.push({
          model_name: models[name],
          source_url: item.url,
          target_url: "",
          state: "exported",
        });
      }
    },
    signal,
  );
  for (const type of ["organization", "repository"])
    if (rows.filter((row) => row.model_name === type).length !== 1)
      throw new Error(`Expected one Bitbucket ${type} in mapping manifests`);
  return stringify(rows, { header: true });
}
