import { expect, test } from "bun:test";
import type { NumericObservation } from "$lib/source/types";
import { deriveCutoverChecks } from "./cutover-checks";
import type { ProfileInventorySummary } from "./types";

const exact = (value: number) => ({ kind: "exact", value }) as const;
const lower = (value: number) => ({ kind: "at-least", value }) as const;
const unavailable = { kind: "unavailable", reason: "forbidden" } as const;
const unsupported = { kind: "unavailable", reason: "unsupported" } as const;

const storage: ProfileInventorySummary["storage"] = {
  repositorySizeBytes: exact(10),
  storageSizeBytes: exact(20),
  lfsObjectsSizeBytes: exact(0),
  packagesSizeBytes: exact(0),
  wikiSizeBytes: exact(0),
  uploadsSizeBytes: exact(0),
  jobArtifactsSizeBytes: exact(0),
  pipelineArtifactsSizeBytes: exact(0),
  snippetsSizeBytes: exact(0),
  containerRegistrySizeBytes: unsupported,
};

const summary: ProfileInventorySummary = {
  projectCount: exact(3),
  projectsCaptured: 3,
  visibility: { public: 0, private: 3, internal: 0 },
  archivedProjects: 0,
  projectsWithoutDefaultBranch: 0,
  storage,
};

const approval = (requiresApprovals: boolean | null) => ({
  requiresApprovals,
  hasRequiredProtectedBranchRules: null,
});

const protections = (observation: NumericObservation) => ({
  protectedBranches: observation,
  inheritedProtectedBranches: observation,
  protectedTags: observation,
});

test.each([
  {
    title: "Pull mirrors weren't checked",
    tone: "check",
    patch: { pullMirrorProjects: unavailable },
    id: "pull-mirrors",
    detail:
      "Mirror settings don't migrate. Find mirrored projects in GitLab and set them up again on GitHub.",
  },
  {
    title: "2 projects use pull mirrors",
    tone: "review",
    patch: { pullMirrorProjects: exact(2) },
    id: "pull-mirrors",
    detail:
      "Mirror settings don't migrate. Find mirrored projects in GitLab and set them up again on GitHub.",
  },
  {
    title: "At least 2 projects use pull mirrors",
    tone: "review",
    patch: { pullMirrorProjects: lower(2) },
    id: "pull-mirrors",
  },
  {
    title: "Approval rules weren't checked",
    tone: "check",
    patch: { approvalPolicy: approval(null) },
    id: "approval-rules",
    detail:
      "Imported reviews don't enforce approvals. Recreate required approvals as GitHub rulesets.",
  },
  {
    title: "Required approvals found",
    tone: "review",
    patch: { approvalPolicy: approval(true) },
    id: "approval-rules",
    detail:
      "Imported reviews don't enforce approvals. Recreate required approvals as GitHub rulesets.",
  },
  {
    title: "6 branch protection rules to recreate",
    tone: "review",
    patch: { metrics: protections(exact(2)) },
    id: "branch-protections",
    detail: "Protection settings don't migrate. Recreate them as rulesets after import.",
  },
  {
    title: "At least 4 branch protection rules to recreate",
    tone: "review",
    patch: { metrics: { ...protections(exact(2)), protectedTags: unavailable } },
    id: "branch-protections",
  },
  {
    title: "2 archived projects",
    tone: "review",
    patch: { archivedProjects: 2 },
    id: "archived-projects",
    detail: "Decide whether to migrate them. They arrive archived on GitHub.",
  },
  {
    title: "At least 2 archived projects",
    tone: "review",
    patch: { archivedProjects: 2, projectCount: lower(3) },
    id: "archived-projects",
  },
  {
    title: "2 projects without a default branch",
    tone: "review",
    patch: { projectsWithoutDefaultBranch: 2 },
    id: "missing-default-branch",
  },
  {
    title: "2 container repositories",
    tone: "review",
    patch: { metrics: { containerRegistry: exact(2) } },
    id: "container-registry",
  },
  {
    title: "3 deploy keys",
    tone: "review",
    patch: {
      metrics: { deployKeys: exact(3) },
      deployKeyAccess: { readOnly: exact(1), pushCapable: lower(2) },
    },
    id: "deploy-keys",
    detail:
      "Replace automation access before cutover, including at least 2 push-capable deploy keys.",
  },
  {
    title: "2 project webhooks",
    tone: "review",
    patch: { metrics: { projectWebhooks: exact(2) } },
    id: "project-webhooks",
  },
  {
    title: "2 inherited group webhook dependencies",
    tone: "review",
    patch: { metrics: { groupWebhooks: exact(2) } },
    id: "group-webhooks",
  },
  {
    title: "2 enabled push mirrors",
    tone: "review",
    patch: { metrics: { mirrors: exact(2) } },
    id: "push-mirrors",
  },
  {
    title: "2 unavailable storage metrics",
    tone: "check",
    patch: { storage: { ...storage, storageSizeBytes: unavailable, wikiSizeBytes: unavailable } },
    id: "storage",
  },
] satisfies Array<{
  title: string;
  tone: "check" | "review";
  patch: Partial<ProfileInventorySummary>;
  id: string;
  detail?: string;
}>)("derives $title", ({ title, tone, patch, id, detail }) => {
  const { attention } = deriveCutoverChecks({ ...summary, ...patch });
  expect(attention).toEqual([{ id, tone, title, detail: detail ?? expect.stringMatching(/\.$/) }]);
});

test.each([
  [
    "checked",
    exact(0),
    exact(3),
    false,
    [
      "pull mirrors",
      "required approvals",
      "branch protection rules",
      "archived projects",
      "projects without a default branch",
      "container images",
      "deploy keys",
      "webhooks",
      "push mirrors",
    ],
  ],
  ["bounded", lower(0), lower(3), undefined, []],
  ["absent", undefined, lower(3), undefined, []],
  [
    "partially checked",
    exact(0),
    lower(3),
    undefined,
    ["pull mirrors", "branch protection rules", "container images", "deploy keys", "push mirrors"],
  ],
] as const)(
  "clears only checked zeros when observations are %s",
  (label, observation, projectCount, approvals, clear) => {
    const metrics = observation && {
      ...protections(observation),
      containerRegistry: observation,
      deployKeys: observation,
      projectWebhooks: observation,
      groupWebhooks: label === "partially checked" ? unavailable : observation,
      mirrors: observation,
    };

    expect(
      deriveCutoverChecks({
        ...summary,
        projectCount,
        pullMirrorProjects: observation,
        approvalPolicy: approvals === undefined ? undefined : approval(approvals),
        metrics,
      }),
    ).toEqual({ attention: [], clear: [...clear] });
  },
);

const lfsHref = "/api/profile/bb?view=lfs";
const bitbucketSummary: ProfileInventorySummary = {
  ...summary,
  lfsTracking: { found: 0, checked: 3, example: null },
  metrics: { forks: exact(0) },
};

test.each([
  {
    name: "exact Git LFS finding",
    patch: { lfsTracking: { found: 1, checked: 3, example: "PROJECT/repo" } },
    id: "git-lfs",
    title: "1 repository uses Git LFS",
    tone: "check",
    detail: "LFS objects aren't part of the export. Push them to GitHub separately after import.",
    href: lfsHref,
  },
  {
    name: "partly checked Git LFS finding",
    patch: { lfsTracking: { found: 2, checked: 2, example: "PROJECT/repo" } },
    id: "git-lfs",
    title: "At least 2 repositories use Git LFS",
    tone: "check",
    href: lfsHref,
  },
  {
    name: "fork count",
    patch: { metrics: { forks: exact(2) } },
    id: "forks",
    title: "2 forks",
    tone: "review",
    detail: "They arrive as standalone repositories. The link to their parent doesn't carry over.",
  },
  {
    name: "fork count in incomplete inventory",
    patch: { metrics: { forks: exact(2) }, projectCount: lower(3) },
    id: "forks",
    title: "At least 2 forks",
    tone: "review",
  },
  {
    name: "archived repository",
    patch: { archivedProjects: 1 },
    id: "archived-projects",
    title: "1 archived repository",
    tone: "review",
  },
  {
    name: "missing default branch",
    patch: { projectsWithoutDefaultBranch: 2 },
    id: "missing-default-branch",
    title: "2 repositories without a default branch",
    tone: "review",
  },
  {
    name: "unavailable repository size",
    patch: { storage: { ...storage, repositorySizeBytes: unavailable } },
    id: "storage",
    title: "Unknown sizes",
    tone: "check",
  },
  {
    name: "bounded attachment size",
    patch: { storage: { ...storage, uploadsSizeBytes: lower(10) } },
    id: "storage",
    title: "Unknown sizes",
    tone: "check",
  },
] satisfies Array<{
  name: string;
  patch: Partial<ProfileInventorySummary>;
  id: string;
  title: string;
  tone: "check" | "review";
  detail?: string;
  href?: string;
}>)("derives Bitbucket cutover check for $name", ({ patch, id, title, tone, detail, href }) => {
  const { attention } = deriveCutoverChecks({ ...bitbucketSummary, ...patch }, { lfsHref });
  expect(attention).toEqual([
    {
      id,
      title,
      tone,
      detail: detail ?? expect.stringMatching(/\.$/),
      ...(href && { href }),
    },
  ]);
});

const clearRepositoryChecks = [
  "archived repositories",
  "repositories without a default branch",
  "unknown sizes",
];
test.each([
  {
    name: "exact",
    patch: {},
    clear: ["Git LFS tracking rules", "forks", ...clearRepositoryChecks],
  },
  {
    name: "absent",
    patch: { lfsTracking: undefined, metrics: undefined },
    clear: clearRepositoryChecks,
  },
  {
    name: "partly checked",
    patch: { lfsTracking: { found: 0, checked: 2, example: null }, metrics: { forks: lower(0) } },
    clear: clearRepositoryChecks,
  },
  { name: "incomplete", patch: { projectCount: lower(3) }, clear: [] },
] satisfies Array<{ name: string; patch: Partial<ProfileInventorySummary>; clear: string[] }>)(
  "clears only checked Bitbucket zeros when coverage is $name",
  ({ patch, clear }) => {
    expect(deriveCutoverChecks({ ...bitbucketSummary, ...patch }, {})).toEqual({
      attention: [],
      clear,
    });
  },
);
