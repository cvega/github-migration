import descriptor, {
  type GitLabMembershipScope,
  gitLabMembershipScopeSchema,
} from "$lib/source/gitlab-metrics/members.metric";
import type { ProfileNumericMetric, ProfileNumericObservation } from "$lib/source/types";
import { GitLabApiError, type GitLabClient, GitLabPaginationError } from "../client";
import { budgetObservation, classifyCollectorFailure, metric } from "./counts";
import {
  defineGitLabCollector,
  type GitLabMetricCollector,
  type GitLabMetricOptions,
} from "./types";

/** Pages counted from any one optional member list; one more may be probed to prove it continues. */
export const GITLAB_MEMBER_PAGE_LIMIT = 5;
const MEMBER_PAGE_SIZE = 100;
const SCOPE =
  "Membership counts are non-additive across scopes; mannequins are not target access grants";
type MembershipMetric = ProfileNumericMetric & { scopes: GitLabMembershipScope[] };

function recordMemberIds(ids: Set<number>, page: unknown[]) {
  for (const member of page) {
    if (
      typeof member !== "object" ||
      member === null ||
      !("id" in member) ||
      typeof member.id !== "number" ||
      !Number.isSafeInteger(member.id) ||
      member.id <= 0 ||
      ids.has(member.id)
    ) {
      throw new GitLabPaginationError("GitLab member identity evidence is malformed");
    }
    ids.add(member.id);
  }
}

function memberRequestOptions(options: GitLabMetricOptions) {
  // Optional evidence stops at the lower of the shared ceiling and its reserved share.
  const apiCallCeiling = Math.min(
    options.apiCallCeiling ?? Number.POSITIVE_INFINITY,
    options.optionalApiCallCeiling ?? Number.POSITIVE_INFINITY,
  );
  return {
    signal: options.signal,
    apiCallCeiling: Number.isFinite(apiCallCeiling) ? apiCallCeiling : undefined,
  };
}

async function countMembers(
  client: GitLabClient,
  path: string,
  kind: GitLabMembershipScope["kind"],
  effective: boolean,
  options: GitLabMetricOptions,
): Promise<GitLabMembershipScope["direct"]> {
  const scope = `${effective ? "Effective" : "Direct"} visible ${kind} members${effective ? ", including inherited and shared access" : " only"}; hidden invited members may be omitted; not a total audience or target access grant count`;
  const endpointFamily = `${kind}-members${effective ? "-all" : ""}`;
  const ids = new Set<number>();
  let observation: ProfileNumericObservation;
  let pagesRead = 0;
  let capped = false;
  try {
    for await (const page of client.paginatePages<unknown>(
      path,
      { per_page: MEMBER_PAGE_SIZE },
      memberRequestOptions(options),
    )) {
      if (pagesRead >= GITLAB_MEMBER_PAGE_LIMIT) {
        // The client only requests this page when the list continued. An empty
        // probe (headerless full final page) proves the list ended; a nonempty
        // one is uncounted, so the total stays a lower bound.
        if (page.length > 0) capped = true;
        break;
      }
      pagesRead += 1;
      recordMemberIds(ids, page);
    }
    observation = capped
      ? {
          kind: "at-least",
          value: ids.size,
          reason: "page-cap",
          scope: `${scope}; stopped after ${GITLAB_MEMBER_PAGE_LIMIT} pages`,
        }
      : { kind: "exact", value: ids.size, basis: "enumerated", scope };
  } catch (error) {
    if (options.signal?.aborted) throw error;
    // Only pagination errors establish malformed member identity evidence.
    if (
      error instanceof GitLabApiError &&
      error.status === 200 &&
      !(error instanceof GitLabPaginationError)
    )
      throw error;
    observation = classifyCollectorFailure(error, scope, ids.size);
  }
  return {
    ...metric(endpointFamily, observation, options.nowMs ?? Date.now()),
    provider: "gitlab",
  };
}

async function collectScope(
  client: GitLabClient,
  kind: GitLabMembershipScope["kind"],
  path: string,
  id: string,
  options: GitLabMetricOptions,
): Promise<GitLabMembershipScope> {
  const endpoint = `/${kind}s/${encodeURIComponent(id)}/members`;
  const direct = await countMembers(client, endpoint, kind, false, options);
  const effective = await countMembers(client, `${endpoint}/all`, kind, true, options);
  return { kind, path, direct, effective };
}

export async function collectGitLabMembers(
  client: GitLabClient,
  project: Parameters<GitLabMetricCollector>[1],
  options: GitLabMetricOptions = {},
): Promise<MembershipMetric> {
  const segments = project.path.split("/");
  const admitted = options.namespace && project.path.startsWith(`${options.namespace}/`);
  const malformed = segments.some((segment) => !segment || segment === "." || segment === "..");
  const observation: ProfileNumericObservation = {
    kind: "unavailable",
    reason: malformed ? "malformed" : admitted ? "unsupported" : "not-reported",
    scope: SCOPE,
  };
  const result: MembershipMetric = {
    ...metric("scoped-members", observation, options.nowMs ?? Date.now()),
    scopes: [],
  };
  if (!admitted || malformed) return result;

  result.scopes.push(
    await collectScope(client, "project", project.path, project.sourceId, options),
  );
  // The immediate parent is within the admitted namespace; its effective list includes inherited access.
  const parent = segments.slice(0, -1).join("/");
  const key = `members:group:${parent}`;
  let read = options.shared?.get(key);
  if (!read) {
    read = collectScope(client, "group", parent, parent, options);
    options.shared?.set(key, read);
  }
  result.scopes.push(gitLabMembershipScopeSchema.parse(await read));
  if (
    result.scopes.every(({ direct, effective }) =>
      [direct, effective].every(
        ({ observation }) =>
          observation.kind === "unavailable" && observation.reason === "request-budget",
      ),
    )
  ) {
    result.observation = budgetObservation(SCOPE);
  }
  return result;
}

export default defineGitLabCollector(descriptor, collectGitLabMembers);
