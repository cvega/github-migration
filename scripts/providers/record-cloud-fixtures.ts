#!/usr/bin/env bun
/**
 * Opt-in recorder for authorized, read-only GitLab.com and Bitbucket Cloud
 * fixtures. It contacts a cloud service only when `--authorized` is passed and
 * the provider credentials are exported; it never runs in tests or `verify`.
 *
 *   GITLAB_COM_FIXTURE_TOKEN=... bun scripts/providers/record-cloud-fixtures.ts \
 *     gitlab-com --authorized --group <path> [--project <path>] --out <file.json>
 *
 *   BITBUCKET_CLOUD_FIXTURE_EMAIL=... BITBUCKET_CLOUD_FIXTURE_API_TOKEN=... \
 *     bun scripts/providers/record-cloud-fixtures.ts bitbucket-cloud --authorized \
 *     --workspace <slug> [--repository <slug>] --out <file.json>
 *
 * Optional: `--pages <1-10>` (default 1) and `--force` to replace an existing file.
 * Output names only endpoint keys, sanitized paths and statuses.
 */
import { CLOUD_FIXTURE_POLICIES, type ProviderPolicy } from "./cloud-fixtures/policy";
import {
  FixtureRecordingError,
  type RecordingRequest,
  recordFixture,
  type Transport,
  writeFixture,
} from "./cloud-fixtures/recorder";

export interface RecordingPlan {
  policy: ProviderPolicy;
  authorization: string;
  secrets: string[];
  requests: RecordingRequest[];
  out: string;
  maxPages: number;
  overwrite: boolean;
}

const USAGE =
  "Usage: record-cloud-fixtures.ts <gitlab-com|bitbucket-cloud> --authorized --out <file.json> " +
  "[--group <path> [--project <path>] | --workspace <slug> [--repository <slug>]] " +
  "[--pages <1-10>] [--force]";

function parseFlags(argv: readonly string[]): Map<string, string | true> {
  const flags = new Map<string, string | true>();
  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index] ?? "";
    if (!flag.startsWith("--")) throw new FixtureRecordingError(USAGE);
    const name = flag.slice(2);
    if (name === "authorized" || name === "force") {
      flags.set(name, true);
      continue;
    }
    const value = argv[++index];
    if (!value || value.startsWith("--"))
      throw new FixtureRecordingError(`--${name} needs a value`);
    flags.set(name, value);
  }
  return flags;
}

function stringFlag(flags: Map<string, string | true>, name: string): string | undefined {
  const value = flags.get(name);
  return typeof value === "string" ? value : undefined;
}

export function planRecording(
  argv: readonly string[],
  env: Record<string, string | undefined>,
): RecordingPlan {
  const [provider, ...rest] = argv;
  const policy = Object.values(CLOUD_FIXTURE_POLICIES).find((item) => item.provider === provider);
  if (!policy) throw new FixtureRecordingError(USAGE);
  const flags = parseFlags(rest);
  const allowed =
    policy.provider === "gitlab-com"
      ? ["authorized", "force", "out", "pages", "group", "project"]
      : ["authorized", "force", "out", "pages", "workspace", "repository"];
  if ([...flags.keys()].some((name) => !allowed.includes(name))) {
    throw new FixtureRecordingError(USAGE);
  }
  if (flags.get("authorized") !== true) {
    throw new FixtureRecordingError(
      "Recording contacts a cloud service. Pass --authorized only for an account and scope you are authorized to read.",
    );
  }
  const out = stringFlag(flags, "out");
  if (!out) throw new FixtureRecordingError("--out <file.json> is required");
  const maxPages = Number(stringFlag(flags, "pages") ?? "1");

  const common = { policy, out, maxPages, overwrite: flags.get("force") === true };
  if (policy.provider === "gitlab-com") {
    const token = env.GITLAB_COM_FIXTURE_TOKEN?.trim();
    const group = stringFlag(flags, "group");
    if (!token) throw new FixtureRecordingError("GITLAB_COM_FIXTURE_TOKEN is required");
    if (!group) throw new FixtureRecordingError("--group is required");
    const project = stringFlag(flags, "project");
    const requests: RecordingRequest[] = [
      {
        endpoint: "group-projects",
        params: { group },
        query: { include_subgroups: "true", per_page: "100" },
      },
    ];
    if (project) {
      requests.push(
        { endpoint: "project", params: { project } },
        { endpoint: "project-branches", params: { project }, query: { per_page: "100" } },
        { endpoint: "project-protected-branches", params: { project }, query: { per_page: "100" } },
      );
    }
    return { ...common, authorization: `Bearer ${token}`, secrets: [token], requests };
  }

  const email = env.BITBUCKET_CLOUD_FIXTURE_EMAIL?.trim();
  const apiToken = env.BITBUCKET_CLOUD_FIXTURE_API_TOKEN?.trim();
  const workspace = stringFlag(flags, "workspace");
  if (!email || !apiToken) {
    throw new FixtureRecordingError(
      "BITBUCKET_CLOUD_FIXTURE_EMAIL and BITBUCKET_CLOUD_FIXTURE_API_TOKEN are required",
    );
  }
  if (!workspace) throw new FixtureRecordingError("--workspace is required");
  const repository = stringFlag(flags, "repository");
  const requests: RecordingRequest[] = [
    { endpoint: "workspace-repositories", params: { workspace }, query: { pagelen: "100" } },
  ];
  if (repository) {
    requests.push(
      { endpoint: "repository", params: { workspace, repository } },
      {
        endpoint: "repository-branches",
        params: { workspace, repository },
        query: { pagelen: "100" },
      },
    );
  }
  const basic = Buffer.from(`${email}:${apiToken}`).toString("base64");
  return { ...common, authorization: `Basic ${basic}`, secrets: [email, apiToken], requests };
}

export async function runRecording(plan: RecordingPlan, transport: Transport): Promise<string[]> {
  const fixture = await recordFixture({
    policy: plan.policy,
    transport,
    authorization: plan.authorization,
    secrets: plan.secrets,
    requests: plan.requests,
    maxPages: plan.maxPages,
  });
  try {
    await writeFixture(plan.out, fixture, { overwrite: plan.overwrite });
  } catch (error) {
    if (error instanceof FixtureRecordingError) throw error;
    const exists = (error as NodeJS.ErrnoException).code === "EEXIST";
    throw new FixtureRecordingError(
      exists ? `${plan.out} exists; pass --force to replace it` : `Could not write ${plan.out}`,
    );
  }
  return fixture.exchanges.map(
    (exchange) => `${exchange.endpoint} ${exchange.request.path} ${exchange.response.status}`,
  );
}

if (import.meta.main) {
  try {
    const plan = planRecording(process.argv.slice(2), process.env);
    for (const line of await runRecording(plan, (request) => fetch(request))) console.log(line);
    console.log(`Wrote sanitized fixture to ${plan.out}`);
  } catch (error) {
    // Only recorder-authored messages are printed; they never carry raw provider data.
    console.error(
      error instanceof FixtureRecordingError ? error.message : "Recording failed unexpectedly",
    );
    process.exit(1);
  }
}
