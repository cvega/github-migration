import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

type ApprovalRulesResponse =
  | { status: 404 }
  | { status: 200; rules: readonly Record<string, unknown>[] };

// Synthetic fixture set v1, modeled on GitLab API v4. No provider response was captured.
export const selfManagedTiers = [
  {
    name: "CE Free",
    project: "ce-free",
    approvalRules: { status: 404 },
    extra: {},
  },
  {
    name: "EE Free",
    project: "ee-free",
    approvalRules: { status: 404 },
    extra: {},
  },
  {
    name: "EE Premium",
    project: "ee-premium",
    approvalRules: { status: 200, rules: [{ id: 1, approvals_required: 2 }] },
    extra: {},
  },
  {
    name: "EE Ultimate",
    project: "ee-ultimate",
    approvalRules: {
      status: 200,
      rules: [
        {
          id: 2,
          approvals_required: 1,
          applies_to_all_protected_branches: true,
          rule_type: "report_approver",
          report_type: "scan_finding",
        },
      ],
    },
    extra: {
      "tree/project/security_policy_approval_rules.ndjson":
        '{"id":2,"report_type":"scan_finding"}\n',
    },
  },
] as const satisfies readonly {
  name: string;
  project: string;
  approvalRules: ApprovalRulesResponse;
  extra: Record<string, string>;
}[];

export type SelfManagedTier = (typeof selfManagedTiers)[number];

export function git(directory: string, ...args: string[]): Buffer {
  const command = Bun.spawnSync(
    ["git", "-c", "protocol.allow=never", "-c", "protocol.file.allow=always", ...args],
    {
      cwd: directory,
      env: {
        PATH: process.env.PATH,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_NAME: "Fixture Author",
        GIT_AUTHOR_EMAIL: "author@example.invalid",
        GIT_COMMITTER_NAME: "Fixture Author",
        GIT_COMMITTER_EMAIL: "author@example.invalid",
        GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
        GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  if (!command.success)
    throw new Error(`Fixture git ${args[0]} failed: ${command.stderr.toString()}`);
  return command.stdout;
}

export async function makeFixtureBundle(): Promise<Buffer> {
  await using directory = await mkdtempDisposable(join(tmpdir(), "gitlab-tier-bundle-"));
  git(directory.path, "init", "--initial-branch=main", "--template=", "--object-format=sha1");
  git(directory.path, "commit", "--allow-empty", "-m", "Initial fixture commit");
  git(directory.path, "branch", "review");
  git(directory.path, "commit", "--allow-empty", "-m", "Follow-up fixture commit");
  git(directory.path, "tag", "v1.0");
  return git(directory.path, "bundle", "create", "-", "--all");
}

export async function fixtureArchive(tier: SelfManagedTier, bundle: Buffer) {
  const archive = new Bun.Archive({
    "project.bundle": bundle,
    "tree/project.json": JSON.stringify({ path: tier.project, description: tier.name }),
    "tree/project/issues.ndjson": '{"iid":1,"title":"Fixture issue"}\n',
    "tree/project/merge_requests.ndjson":
      '{"iid":2,"title":"Fixture review","source_branch":"review","target_branch":"main"}\n',
    ...tier.extra,
  });
  return Bun.gzipSync(await archive.bytes());
}
