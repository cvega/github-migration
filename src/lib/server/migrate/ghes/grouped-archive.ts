import type { Visibility } from "$lib/repository-visibility";
import { KnownFailure } from "$lib/server/core/known-failure";
import {
  getSourceProjectIdentity,
  getSourceProviderAdapter,
  groupedArchiveIdentity,
} from "$lib/source-provider";
import type { ExporterSourceProvider } from "../exporters/worker";
import { readManifests, recordOrganizationLogin } from "./archive-records";

interface Selection {
  sourceProvider: ExporterSourceProvider;
  sourceWebUrl: string;
  targetWebUrl: string;
  digest?: Bun.CryptoHasher;
  visitIdentity?: (kind: "user" | "team", url: unknown, record: unknown) => void;
  repositories: readonly { path: string; visibility: Visibility }[];
}

function expectedMembers(selection: Selection) {
  const members = selection.repositories.map((member) => {
    const { namespace, name } = getSourceProjectIdentity(selection.sourceProvider, member.path);
    return {
      ...member,
      ...groupedArchiveIdentity[selection.sourceProvider](
        selection.sourceWebUrl.replace(/\/$/, ""),
        namespace,
        name,
      ),
    };
  });
  if (
    !members.length ||
    new Set(members.map((member) => member.bare.toLowerCase())).size !== members.length
  )
    throw new Error("Empty or duplicate repository selection for shared export");
  return members;
}

type Member = ReturnType<typeof expectedMembers>[number];
type ArchiveRow = Record<string, unknown>;

function recordProblem(
  member: Member,
  row: ArchiveRow,
  owners: Map<unknown, string | null>,
  selection: Selection,
) {
  if (typeof row.private !== "boolean") return KnownFailure.archiveVisibilityUnknown(member.path);
  if (!row.private && member.visibility !== "public")
    return KnownFailure.archiveTooOpen(member.path, selection.targetWebUrl, member.visibility);
  if (row.owner !== member.owner || !owners.has(row.owner))
    return KnownFailure.archiveOwnerMissing(
      member.path,
      owners.size ? undefined : getSourceProviderAdapter(selection.sourceProvider).ghes.ownerLabel,
    );
}

function noteDirectory(
  entries: Map<string, string>,
  explicitRoots: Set<string>,
  name: string,
  type: string,
) {
  const match = /^(?:\.\/)?repositories\/([^/]+\/.+?\.[gG][iI][tT])(\/.*)?$/.exec(name);
  if (!match) return;
  const [, root, suffix] = match;
  if (!suffix || suffix === "/") {
    if (type !== "directory") throw new Error("Invalid bare Git directory");
    if (explicitRoots.has(root!)) throw new Error("Duplicate bare Git directory in shared export");
    explicitRoots.add(root!);
  }
  const bare = root!.slice(0, -4);
  const key = bare.toLowerCase();
  if (entries.has(key) && entries.get(key) !== root)
    throw new Error("Duplicate bare Git directory in shared export");
  entries.set(key, root!);
}

async function readGroup(path: string, { visitIdentity, digest }: Selection, signal?: AbortSignal) {
  const directories = new Map<string, string>();
  const explicitRoots = new Set<string>();
  const owners = new Map<unknown, string | null>();
  const records = new Map<string, ArchiveRow>();
  await readManifests(
    path,
    !visitIdentity,
    (model, rows) => {
      for (const item of rows) {
        if (!item || typeof item !== "object") throw new Error("Invalid shared export manifest");
        const row = item as ArchiveRow;
        if (model === "users" || model === "teams")
          visitIdentity?.(model === "users" ? "user" : "team", row.url, row);
        else if (model === "organizations") recordOrganizationLogin(owners, row);
        else {
          if (typeof row.url !== "string")
            throw new Error("Missing repository identity in shared export");
          const key = row.url.toLowerCase();
          if (records.has(key)) throw new Error("Duplicate repository record in shared export");
          records.set(key, row);
        }
      }
    },
    signal,
    (name, type) => noteDirectory(directories, explicitRoots, name, type),
    digest,
  );
  return { directories, owners, records };
}

function missingMessage(path: string) {
  return `${path} was requested but isn't in the export, so nothing from this import was uploaded. Check that the source credential can read ${path}, then restart the import, or restart it without ${path}.`;
}

// The real import and dry run can use the same local check before contacting GHES.
export async function checkGroupedArchive(
  path: string,
  selection: Selection,
  signal?: AbortSignal,
) {
  const members = expectedMembers(selection);
  const { directories, owners, records } = await readGroup(path, selection, signal);
  const problems = new Map<string, string>();
  const missing: string[] = [];
  for (const member of members) {
    const row = records.get(member.repository.toLowerCase());
    records.delete(member.repository.toLowerCase());
    const hasDirectory = directories.get(member.bare.toLowerCase()) === `${member.bare}.git`;
    directories.delete(member.bare.toLowerCase());
    const gitUrl = `tarball://root/repositories/${member.bare}`;
    if (row?.wiki_url === `${gitUrl}.wiki.git`)
      directories.delete(`${member.bare}.wiki`.toLowerCase());
    if (row?.url !== member.repository || !hasDirectory || row?.git_url !== `${gitUrl}.git`) {
      missing.push(member.path);
      problems.set(member.path, missingMessage(member.path));
    } else {
      const problem = recordProblem(member, row, owners, selection);
      if (problem) problems.set(member.path, problem.message);
    }
  }
  const extraRecord = records.values().next().value?.git_url;
  const extra =
    directories.values().next().value?.slice(0, -4) ??
    (typeof extraRecord === "string"
      ? /^tarball:\/\/root\/repositories\/(.+)\.git$/.exec(extraRecord)?.[1]
      : undefined);
  // Only a repository path can appear in the message, never a manifest URL.
  const label = extra && /^[\w.~-]+(?:\/[\w.~-]+)+$/.test(extra) ? extra : "a repository";
  let message: string | null = null;
  if (records.size || directories.size)
    message = `The export for this import contains ${label}, which wasn't requested, so nothing was uploaded. Restart the import. If this repeats, the export is incomplete; report it.`;
  else if (missing.length > 1)
    message = `${missing.length} requested repositories aren't in the export, so nothing from this import was uploaded. Check that the source credential can read them, then restart the import, or restart it without them.`;
  else if (missing.length) message = missingMessage(missing[0]!);
  else if (problems.size)
    message = `Nothing from this import was uploaded because ${problems.size} of its repositories can't be imported. Each one's reason is on its row.`;
  return { message, problems, missing, members, organizationLogins: owners };
}
