import { mkdir, mkdtempDisposable, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { git, type SelfManagedTier, selfManagedTiers } from "./self-managed-migration.fixture";

// Synthetic GHES fixture set v1. Every GitLab response, exporter archive and ghe-migrator
// output below is hand-authored; nothing was captured from GitLab.com, a self-managed
// instance, gl-exporter or a GHES appliance. The assumptions these shapes rest on are
// listed in tests/providers/gitlab/README.md next to the sources consulted.

type ApprovalRules = SelfManagedTier["approvalRules"];

export interface GhesTier {
  name: string;
  hosting: "cloud" | "self-hosted";
  origin: string;
  namespace: string;
  project: string;
  /** Fields this tier adds to the documented `GET /projects/:id` response. */
  projectFields: Record<string, unknown>;
  /** Baseline response fields this tier leaves out. */
  omittedFields: readonly string[];
  /** Approval rules the profile reads, or null where the suite does not profile. */
  approvalRules: ApprovalRules | null;
  /** Extra exporter manifests beyond the baseline models, keyed by archive path. */
  archiveExtra: Record<string, readonly Record<string, unknown>[]>;
}

const tierOf = (name: SelfManagedTier["name"]) => {
  const tier = selfManagedTiers.find((candidate) => candidate.name === name);
  if (!tier) throw new Error(`Missing self-managed tier ${name}`);
  return tier;
};

const selfManaged = (
  name: SelfManagedTier["name"],
  fields: Pick<GhesTier, "projectFields" | "omittedFields" | "archiveExtra">,
): GhesTier => ({
  name: `self-managed ${name}`,
  hosting: "self-hosted",
  origin: "https://gitlab.example.invalid",
  namespace: "fixture/subgroup",
  project: tierOf(name).project,
  approvalRules: tierOf(name).approvalRules,
  ...fields,
});

const protectedBranches = (origin: string, path: string) => [
  {
    type: "protected_branch",
    url: `${origin}/${path}/-/protected_branches/main`,
    name: "main",
    required_approving_review_count: 2,
  },
];

export const ghesTiers: readonly GhesTier[] = [
  {
    name: "GitLab.com",
    hosting: "cloud",
    origin: "https://gitlab.com",
    namespace: "fixture-enterprise/subgroup",
    project: "widget",
    projectFields: {},
    omittedFields: [],
    approvalRules: null,
    archiveExtra: {},
  },
  selfManaged("CE Free", { projectFields: {}, omittedFields: [], archiveExtra: {} }),
  selfManaged("EE Free", { projectFields: {}, omittedFields: [], archiveExtra: {} }),
  selfManaged("EE Premium", {
    // Documented as Premium and Ultimate only on the projects API.
    projectFields: { merge_requests_template: "Synthetic template", approvals_before_merge: 2 },
    omittedFields: [],
    archiveExtra: {
      "protected_branches_000001.json": protectedBranches(
        "https://gitlab.example.invalid",
        "fixture/subgroup/ee-premium",
      ),
    },
  }),
  selfManaged("EE Ultimate", {
    // An Ultimate-only field is added and the deprecated approvals field is omitted.
    projectFields: {
      merge_requests_template: "Synthetic template",
      only_allow_merge_if_all_status_checks_passed: true,
    },
    omittedFields: ["approvals_before_merge"],
    archiveExtra: {
      "protected_branches_000001.json": protectedBranches(
        "https://gitlab.example.invalid",
        "fixture/subgroup/ee-ultimate",
      ),
      // Not a ghe-migrator model; the suite never claims GHES imports it.
      "security_policy_approval_rules_000001.json": [
        {
          type: "security_policy_approval_rule",
          url: "https://gitlab.example.invalid/fixture/subgroup/ee-ultimate/-/security/policies/1",
          report_type: "scan_finding",
        },
      ],
    },
  }),
];

export function projectPath(tier: GhesTier): string {
  return `${tier.namespace}/${tier.project}`;
}

export function projectWebUrl(tier: GhesTier): string {
  return `${tier.origin}/${projectPath(tier)}`;
}

/** A documented-shape `GET /projects/:id` body for this tier. */
export function projectResponse(tier: GhesTier, archived: boolean): Record<string, unknown> {
  const body: Record<string, unknown> = {
    id: 42,
    name: tier.project,
    path: tier.project,
    path_with_namespace: projectPath(tier),
    web_url: projectWebUrl(tier),
    default_branch: "main",
    visibility: "private",
    archived,
    approvals_before_merge: 0,
    ...tier.projectFields,
  };
  for (const field of tier.omittedFields) delete body[field];
  return body;
}

async function bareRepository(bundle: Buffer): Promise<Record<string, Uint8Array>> {
  await using directory = await mkdtempDisposable(join(tmpdir(), "gitlab-ghes-bare-"));
  const bundlePath = join(directory.path, "source.bundle");
  await Bun.write(bundlePath, bundle);
  git(directory.path, "clone", "--mirror", "--template=", "--", bundlePath, "repo.git");
  const root = join(directory.path, "repo.git");
  const files: Record<string, Uint8Array> = {};
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    files[relative(root, path)] = new Uint8Array(await readFile(path));
  }
  return files;
}

/**
 * A gl-exporter-shaped migration archive: model manifests at the root and a bare
 * repository under `repositories/`. The layout follows the ghe-migrator archive
 * convention this toolkit already reads for Bitbucket; it is not a gl-exporter capture.
 */
export async function ghesArchive(tier: GhesTier, bundle: Buffer): Promise<Uint8Array<ArrayBuffer>> {
  const web = projectWebUrl(tier);
  const group = `${tier.origin}/${tier.namespace}`;
  const json = (value: unknown) => JSON.stringify(value);
  const entries: Record<string, string | Uint8Array> = {
    "schema.json": json({ version: "1.0.1" }),
    "organizations_000001.json": json([{ type: "organization", url: group, login: "subgroup" }]),
    "users_000001.json": json([
      { type: "user", url: `${tier.origin}/fixture-author`, login: "fixture-author" },
    ]),
    "repositories_000001.json": json([
      { private: true, type: "repository", url: web, owner: group, name: tier.project, default_branch: "main" },
    ]),
    "issues_000001.json": json([
      { type: "issue", url: `${web}/-/issues/1`, repository: web, title: "Fixture issue" },
    ]),
    "pull_requests_000001.json": json([
      {
        type: "pull_request",
        url: `${web}/-/merge_requests/2`,
        repository: web,
        title: "Fixture review",
        head: { ref: "review" },
        base: { ref: "main" },
      },
    ]),
  };
  for (const [path, manifest] of Object.entries(tier.archiveExtra)) entries[path] = json(manifest);
  for (const [path, bytes] of Object.entries(await bareRepository(bundle))) {
    entries[`repositories/${tier.namespace}/${tier.project}.git/${path}`] = bytes;
  }
  return Bun.gzipSync(await new Bun.Archive(entries).bytes());
}

/** Refs of the bare repository inside an archive, as `ref:subject` lines. */
export async function archivedRefs(archive: Uint8Array, tier: GhesTier): Promise<string[]> {
  await using directory = await mkdtempDisposable(join(tmpdir(), "gitlab-ghes-refs-"));
  const prefix = `repositories/${tier.namespace}/${tier.project}.git/`;
  for (const [path, file] of await new Bun.Archive(archive).files()) {
    if (path.startsWith(prefix)) await Bun.write(join(directory.path, path), file);
  }
  const repository = join(directory.path, prefix);
  // Archives carry no empty directories; Git needs these to recognize the bare repository.
  for (const path of ["refs", "objects"]) await mkdir(join(repository, path), { recursive: true });
  return git(repository, "for-each-ref", "--format=%(refname):%(subject)")
    .toString()
    .trim()
    .split("\n");
}
