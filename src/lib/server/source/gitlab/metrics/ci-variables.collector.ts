import { z } from "zod";
import descriptor from "$lib/source/gitlab-metrics/ci-variables.metric";
import { parseProfileNumericMetric } from "$lib/source/observations";
import type { ProfileNumericObservation, SourceProjectInventory } from "$lib/source/types";
import { OBSERVATION_UNAVAILABLE_REASONS } from "$lib/source/types";
import { GitLabApiError, type GitLabClient, GitLabRequestBudgetError } from "../client";
import { defineGitLabCollector, type GitLabMetricOptions } from "./types";

/**
 * Counts CI/CD variable entries without ever receiving a variable. GitLab's
 * list endpoints return names and values and have no field selection, so this
 * collector sends only `HEAD ...?per_page=1`: the response body is never read
 * and the count comes from the pagination headers. It must not call `get`,
 * `paginate` or `count` for these endpoints. A server that refuses `HEAD` leaves
 * the metric unavailable rather than falling back to the list. Nothing here
 * logs, and no name, value or environment scope reaches the stored metric.
 */
const evidenceSchema = z.object({
  value: z.int().nonnegative(),
  reason: z.enum(OBSERVATION_UNAVAILABLE_REASONS).optional(),
});
type Evidence = z.infer<typeof evidenceSchema>;

const PROJECT_SCOPE =
  "project-local CI/CD variable entries visible to the caller, counted from pagination headers; each environment-scoped entry counts once and names, values and scopes are never requested";
const GROUP_SCOPE =
  "group-local CI/CD variable entries on the project's ancestor groups within the selected namespace, counted per project from pagination headers; ancestors outside the selected namespace are not inspected and names, values and scopes are never requested";

function integer(value: string | null): number | null {
  if (value === null || !/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function validFirstPage(headers: Headers, next: string | null): boolean {
  const page = headers.get("x-page");
  const perPage = headers.get("x-per-page");
  if (
    (page !== null && integer(page) !== 1) ||
    (perPage !== null && integer(perPage) !== 1) ||
    headers.get("x-prev-page")
  ) {
    return false;
  }

  return !next || integer(next) === 2;
}

/** A size header that was sent but is not a safe integer is malformed, unlike an absent one. */
function sizeHeader(headers: Headers, name: string): number | null | "malformed" {
  const value = headers.get(name);
  const parsed = integer(value);
  return value !== null && parsed === null ? "malformed" : parsed;
}

/** Whether the reported total, page count and next page describe one consistent list. */
function consistentSize(total: number | null, pages: number | null, next: string | null): boolean {
  // At one entry per page the page count equals the total; an empty list reports 0 or 1 page.
  if (total !== null && pages !== null && (total === 0 ? pages > 1 : pages !== total)) {
    return false;
  }
  // Whether a second page exists must agree with whichever size evidence was sent.
  const size = total ?? pages;
  return size === null || !((size > 1 && next === "") || (size <= 1 && next));
}

/** Reads a one-entry-per-page HEAD response; headers that disagree are malformed, not a count. */
function readCount(headers: Headers): Evidence {
  const malformed: Evidence = { value: 0, reason: "malformed" };
  const next = headers.get("x-next-page");
  if (!validFirstPage(headers, next)) return malformed;
  const total = sizeHeader(headers, "x-total");
  const pages = sizeHeader(headers, "x-total-pages");
  if (total === "malformed" || pages === "malformed") return malformed;
  if (!consistentSize(total, pages, next)) return malformed;
  // Without a total the entry count is unknown: a next page or page count is evidence of
  // pagination, not a count, so it stays unavailable rather than becoming a lower bound.
  return total === null ? { value: 0, reason: "not-reported" } : { value: total };
}

async function countEntries(
  client: GitLabClient,
  path: string,
  options: GitLabMetricOptions,
): Promise<Evidence> {
  try {
    const { headers } = await client.head(
      path,
      { page: 1, per_page: 1 },
      { signal: options.signal, apiCallCeiling: options.apiCallCeiling },
    );
    return readCount(headers);
  } catch (error) {
    if (options.signal?.aborted) throw error;
    if (error instanceof GitLabRequestBudgetError) return { value: 0, reason: "request-budget" };
    if (error instanceof GitLabApiError) {
      if (error.status === 401 || error.status === 403) return { value: 0, reason: "forbidden" };
      // Hidden, or an endpoint this plan does not offer: not evidence that nothing is configured.
      if (error.status === 404) return { value: 0, reason: "not-reported" };
      // The server does not answer metadata requests here; never fall back to the value list.
      if (error.status === 405 || error.status === 501) return { value: 0, reason: "unsupported" };
    }
    throw error;
  }
}

function observe(scope: string, { value, reason }: Evidence): ProfileNumericObservation {
  if (!reason) return { kind: "exact", value, basis: "reported", scope };
  if (value === 0) return { kind: "unavailable", reason, scope };
  return {
    kind: "at-least",
    value,
    reason: reason === "request-budget" ? "request-budget" : "pagination-uncertain",
    scope: `${scope}; incomplete: ${reason}`,
  };
}

async function countGroups(
  client: GitLabClient,
  project: Pick<SourceProjectInventory, "path">,
  options: GitLabMetricOptions,
): Promise<Evidence> {
  const namespace = options.namespace;
  if (!namespace || !project.path.startsWith(`${namespace}/`)) {
    return { value: 0, reason: "not-reported" };
  }
  const segments = project.path.split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) {
    return { value: 0, reason: "malformed" };
  }
  const total: Evidence = { value: 0 };
  // Only inspect admitted ancestors, never the ancestors above the selected namespace.
  for (let depth = namespace.split("/").length; depth < segments.length; depth += 1) {
    const path = `/groups/${encodeURIComponent(segments.slice(0, depth).join("/"))}/variables`;
    const load = () => countEntries(client, path, options);
    let read: Promise<Evidence>;
    if (options.shared) {
      const key = `ci-variables:${path}`;
      const cached = options.shared.get(key);
      read = cached ? cached.then((value) => evidenceSchema.parse(value)) : load();
      if (!cached) options.shared.set(key, read);
    } else {
      read = load();
    }
    const group = await read;
    total.value += group.value;
    total.reason ??= group.reason;
    if (group.reason === "request-budget") {
      total.reason = "request-budget";
      break;
    }
  }
  return total;
}

export default defineGitLabCollector(descriptor, async (client, project, options = {}) => {
  // The project count completes before any group read so a spent budget degrades groups first.
  const local = await countEntries(
    client,
    `/projects/${encodeURIComponent(project.sourceId)}/variables`,
    options,
  );
  const groups = await countGroups(client, project, options);
  return {
    ...parseProfileNumericMetric({
      provider: "gitlab",
      endpointFamily: "ci-variables",
      collectedAt: new Date(options.nowMs ?? Date.now()).toISOString(),
      observation: observe(PROJECT_SCOPE, local),
    }),
    groupLocal: observe(GROUP_SCOPE, groups),
  };
});
