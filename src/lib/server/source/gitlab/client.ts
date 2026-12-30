import { discardBody, parseHeaderInteger, readBoundedBody } from "$lib/server/core/http/body";
import {
  assertIntegerOption,
  type HttpClientOptions,
  type HttpSettings,
  requestSignal,
  resolveHttpSettings,
} from "$lib/server/core/http/options";
import { collectPages, readPagingQuery } from "$lib/server/core/http/paging";
import { type ApiQuery, buildApiUrl } from "$lib/server/core/http/path";
import {
  type AttemptResult,
  isRetryableStatus,
  RetryPolicy,
  retryAfterDelayMs,
} from "$lib/server/core/http/retry";
import { sourceFetch } from "$lib/server/core/source-ca";
import { normalizeGitLabApiUrl } from "$lib/server/core/source-url";
import { GitLabApiError, GitLabPullMirrorAbsentError, GitLabRequestBudgetError } from "./errors";
import { type GitLabCountObservation, observeFirstPageCount, PageTraversal } from "./pagination";

export { normalizeGitLabApiUrl } from "$lib/server/core/source-url";
export {
  GitLabApiError,
  GitLabPaginationError,
  GitLabPullMirrorAbsentError,
  GitLabRequestBudgetError,
} from "./errors";
export type { GitLabCountObservation } from "./pagination";

export interface GitLabRateLimit {
  limit: number | null;
  remaining: number | null;
  reset: string | null;
  retryAfterSeconds: number | null;
}

interface GitLabResponse<T> {
  data: T;
  headers: Headers;
}

export interface GitLabClientOptions extends HttpClientOptions {
  baseUrl: string;
  token: string;
  allowInsecureHttp?: boolean;
  reuseProfileReads?: boolean;
}

export interface GitLabRequestOptions {
  signal?: AbortSignal;
  apiCallCeiling?: number;
  maxItems?: number;
  maxItemsLabel?: string;
  onPaginationComplete?: (total: number | null, itemsRead: number) => void;
}

type GitLabExportState =
  "none" | "queued" | "started" | "finished" | "regeneration_in_progress" | "failed";

export interface GitLabExportStatus {
  state: GitLabExportState;
}

export interface GitLabArchiveDownloadOptions {
  signal?: AbortSignal;
  maxBytes: number;
  timeoutMs: number;
}

const API_LABEL = "GitLab API";
const MIRROR_PULL_PATH = /^\/projects\/[^/]+\/mirror\/pull$/;
/** The mirror endpoint's error envelope is inspected only within this many bytes. */
const MAX_MIRROR_ERROR_BYTES = 4096;

function apiAborted(): GitLabApiError {
  return new GitLabApiError(0, "GitLab API request aborted");
}

/** Cooldown a throttled response announces through its RateLimit-Reset epoch seconds. */
function rateLimitResetDelayMs(headers: Headers, status: number, nowMs: number): number | null {
  const throttled = status === 429 || parseHeaderInteger(headers.get("ratelimit-remaining")) === 0;
  const reset = throttled ? headers.get("ratelimit-reset") : null;
  if (!reset || !/^\d+$/.test(reset)) return null;
  return Math.max(0, Number(reset) * 1_000 - nowMs);
}

export function encodeGitLabPath(path: string): string {
  const normalized = path.trim();
  if (
    !normalized ||
    normalized
      .split("/")
      .some((segment) => !segment || segment === "." || segment === ".." || /\s/.test(segment))
  ) {
    throw new TypeError("GitLab path must contain non-empty namespace segments");
  }
  return encodeURIComponent(normalized);
}

export class GitLabClient {
  readonly apiUrl: string;
  readonly #token: string;
  readonly #settings: HttpSettings;
  readonly #retry: RetryPolicy;
  readonly #profileReads?: Map<string, GitLabResponse<unknown>>;
  #apiCalls = 0;
  #rateLimit: GitLabRateLimit = {
    limit: null,
    remaining: null,
    reset: null,
    retryAfterSeconds: null,
  };

  constructor(options: GitLabClientOptions) {
    if (!options.token.trim()) throw new TypeError("GitLab token is required");
    this.apiUrl = normalizeGitLabApiUrl(options.baseUrl, {
      allowInsecureHttp: options.allowInsecureHttp,
    });
    this.#token = options.token;
    if (options.reuseProfileReads) this.#profileReads = new Map();
    this.#settings = resolveHttpSettings({
      ...options,
      fetch: options.fetch ?? sourceFetch(this.apiUrl),
    });
    this.#retry = new RetryPolicy(this.#settings, apiAborted);
  }

  getApiCalls(): number {
    return this.#apiCalls;
  }

  getRateLimit(): GitLabRateLimit {
    return { ...this.#rateLimit };
  }

  async startProjectExport(projectPath: string, signal?: AbortSignal): Promise<void> {
    const url = this.#projectUrl(projectPath, "/export");
    let response: Response;
    try {
      if (signal?.aborted) throw apiAborted();
      this.#apiCalls += 1;
      response = await this.#settings.fetch(url, {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "PRIVATE-TOKEN": this.#token,
        },
        body: "{}",
        redirect: "manual",
        signal: requestSignal(signal, this.#settings.requestTimeoutMs),
      });
    } catch (cause) {
      if (cause instanceof GitLabApiError || signal?.aborted) {
        throw new GitLabApiError(0, "GitLab API request aborted", { cause });
      }
      throw new GitLabApiError(0, "GitLab export creation outcome is unknown", { cause });
    }
    await this.#discardAfterStatusCheck(response, "GitLab API request failed");
  }

  async unarchiveProject(projectPath: string, signal?: AbortSignal): Promise<void> {
    const url = this.#projectUrl(projectPath, "/unarchive");
    let response: Response;
    try {
      if (signal?.aborted) throw apiAborted();
      this.#apiCalls += 1;
      response = await this.#settings.fetch(url, {
        method: "POST",
        headers: { Accept: "application/json", "PRIVATE-TOKEN": this.#token },
        redirect: "manual",
        signal: requestSignal(signal, this.#settings.requestTimeoutMs),
      });
    } catch (cause) {
      throw new GitLabApiError(0, "GitLab project unlock outcome is unknown", { cause });
    }
    await this.#discardAfterStatusCheck(response, "GitLab project unlock failed");
  }

  async isProjectArchived(projectPath: string, signal?: AbortSignal): Promise<boolean> {
    const { data } = await this.get<{ archived?: unknown }>(
      `/projects/${encodeGitLabPath(projectPath)}`,
      {},
      { signal },
    );
    if (typeof data.archived !== "boolean") {
      throw new GitLabApiError(200, "GitLab project archive state was invalid");
    }
    return data.archived;
  }

  async getProjectExport(projectPath: string, signal?: AbortSignal): Promise<GitLabExportStatus> {
    const { data } = await this.get<{ export_status?: unknown }>(
      `/projects/${encodeGitLabPath(projectPath)}/export`,
      {},
      { signal },
    );
    const state = data.export_status;
    if (
      state !== "none" &&
      state !== "queued" &&
      state !== "started" &&
      state !== "finished" &&
      state !== "regeneration_in_progress" &&
      state !== "failed"
    ) {
      throw new GitLabApiError(200, "GitLab export status was invalid");
    }
    return { state };
  }

  async downloadProjectExport(
    projectPath: string,
    destinationPath: string,
    options: GitLabArchiveDownloadOptions,
  ): Promise<void> {
    assertIntegerOption("maxBytes", options.maxBytes, 1);
    assertIntegerOption("timeoutMs", options.timeoutMs, 1);
    const url = this.#projectUrl(projectPath, "/export/download");
    const signal = requestSignal(options.signal, options.timeoutMs);
    const response = await this.#openExportDownload(url, signal, options.maxBytes);
    const body = response.body;
    if (!body) throw new GitLabApiError(response.status, "GitLab export was empty");
    await writeBoundedArchive(body, destinationPath, options.maxBytes, signal, response.status);
  }

  async get<T>(
    path: string,
    query: ApiQuery = {},
    options: GitLabRequestOptions = {},
  ): Promise<GitLabResponse<T>> {
    return this.#send<T>("GET", path, query, options);
  }

  /** Metadata-only request: the body is never read, and errors match `get`. */
  async head(
    path: string,
    query: ApiQuery = {},
    options: GitLabRequestOptions = {},
  ): Promise<{ headers: Headers }> {
    const { headers } = await this.#send<undefined>("HEAD", path, query, options);
    return { headers };
  }

  async *paginatePages<T>(
    path: string,
    query: ApiQuery = {},
    options: GitLabRequestOptions = {},
  ): AsyncGenerator<T[]> {
    const { size: perPage, start } = readPagingQuery(query, {
      size: "per_page",
      start: "page",
      firstStart: 1,
    });
    const traversal = new PageTraversal(perPage, options);
    let page = start;
    for (let pagesRead = 0; pagesRead < this.#settings.maxPages; pagesRead += 1) {
      const response = await this.get<T[]>(path, { ...query, page, per_page: perPage }, options);
      const continues = traversal.accept(page, response.data, response.headers);
      yield response.data;

      if (!continues) {
        options.onPaginationComplete?.(traversal.total, traversal.itemsRead);
        return;
      }
      page += 1;
    }

    throw new GitLabApiError(0, `GitLab pagination exceeded ${this.#settings.maxPages} pages`);
  }

  async paginate<T>(
    path: string,
    query: ApiQuery = {},
    options: GitLabRequestOptions = {},
  ): Promise<T[]> {
    return collectPages(this.paginatePages<T>(path, query, options));
  }

  async count(
    path: string,
    query: ApiQuery = {},
    options: GitLabRequestOptions = {},
  ): Promise<GitLabCountObservation> {
    try {
      const response = await this.get<unknown[]>(path, { ...query, page: 1, per_page: 1 }, options);
      if (!Array.isArray(response.data)) {
        throw new GitLabApiError(200, "GitLab count response was not an array");
      }
      return observeFirstPageCount(response.data.length, response.headers);
    } catch (error) {
      if (!(error instanceof GitLabApiError)) throw error;
      if (error.status === 403) return { kind: "unavailable", reason: "forbidden" };
      if (error.status === 404) {
        return { kind: "unavailable", reason: "not-found-or-hidden" };
      }
      throw error;
    }
  }

  #projectUrl(projectPath: string, suffix: string): URL {
    const path = `/projects/${encodeGitLabPath(projectPath)}${suffix}`;
    return buildApiUrl(this.apiUrl, path, {}, API_LABEL);
  }

  /** Accept any 2xx without reading it; otherwise fail with the status and `failure` context. */
  async #discardAfterStatusCheck(response: Response, failure: string): Promise<void> {
    this.#captureRateLimit(response.headers);
    await discardBody(response);
    if (!response.ok) {
      throw new GitLabApiError(response.status, `${failure} with HTTP ${response.status}`);
    }
  }

  async #openExportDownload(url: URL, signal: AbortSignal, maxBytes: number): Promise<Response> {
    let response: Response;
    try {
      signal.throwIfAborted();
      this.#apiCalls += 1;
      response = await this.#settings.fetch(url, {
        method: "GET",
        headers: {
          Accept: "application/gzip, application/octet-stream",
          "PRIVATE-TOKEN": this.#token,
        },
        redirect: "manual",
        signal,
      });
    } catch (cause) {
      throw new GitLabApiError(0, "GitLab export download failed", { cause });
    }

    this.#captureRateLimit(response.headers);
    if (!response.ok) {
      await discardBody(response);
      throw new GitLabApiError(
        response.status,
        `GitLab export download failed with HTTP ${response.status}`,
      );
    }
    const declaredLength = parseHeaderInteger(response.headers.get("content-length"));
    if (declaredLength !== null && declaredLength > maxBytes) {
      await discardBody(response);
      throw new GitLabApiError(response.status, `GitLab export archive exceeds ${maxBytes} bytes`);
    }
    return response;
  }

  async #send<T>(
    method: "GET" | "HEAD",
    path: string,
    query: ApiQuery,
    options: GitLabRequestOptions,
  ): Promise<GitLabResponse<T>> {
    const url = buildApiUrl(this.apiUrl, path, query, API_LABEL);
    // A profile uses its own client. Reuse successful reads of project metadata
    // and inherited member pages across collection stages.
    const cache =
      method === "GET" && /^\/(?:projects\/[^/]+|groups\/[^/]+\/members\/all)$/.test(path)
        ? this.#profileReads
        : undefined;
    const key = url.href;
    const saved = cache?.get(key);
    if (saved && !options.signal?.aborted) {
      const data: unknown = structuredClone(saved.data);
      return { data: data as T, headers: new Headers(saved.headers) };
    }
    const response = await this.#retry.run(options.signal, (attempt) =>
      this.#attempt<T>(method, path, url, options, attempt),
    );
    if (cache) {
      cache.set(key, {
        data: structuredClone(response.data),
        headers: new Headers(response.headers),
      });
    }
    return response;
  }

  async #attempt<T>(
    method: "GET" | "HEAD",
    path: string,
    url: URL,
    options: GitLabRequestOptions,
    attempt: number,
  ): Promise<AttemptResult<GitLabResponse<T>>> {
    this.#assertBudget(options);
    let response: Response;
    try {
      response = await this.#dispatch(method, url, options.signal);
    } catch (cause) {
      return this.#recoverFromTransportFailure(cause, options, attempt);
    }

    this.#captureRateLimit(response.headers);
    if (isRetryableStatus(response.status) && this.#retry.canRetry(attempt)) {
      return this.#cooldownBeforeRetry(response, options, attempt);
    }
    if (!response.ok) throw await this.#failureFor(method, path, response);
    if (method === "HEAD") {
      await discardBody(response);
      return { value: { data: undefined as T, headers: response.headers } };
    }
    return this.#readJson<T>(response, options, attempt);
  }

  async #dispatch(
    method: "GET" | "HEAD",
    url: URL,
    signal: AbortSignal | undefined,
  ): Promise<Response> {
    if (signal?.aborted) throw apiAborted();
    const combined = requestSignal(signal, this.#settings.requestTimeoutMs);
    this.#apiCalls += 1;
    return this.#settings.fetch(url, {
      method,
      headers: { Accept: "application/json", "PRIVATE-TOKEN": this.#token },
      redirect: "manual",
      signal: combined,
    });
  }

  #assertBudget(options: GitLabRequestOptions): void {
    if (options.apiCallCeiling !== undefined && this.#apiCalls >= options.apiCallCeiling) {
      throw new GitLabRequestBudgetError();
    }
  }

  /** A failed transport is retried unless the caller cancelled or retries ran out. */
  #recoverFromTransportFailure<T>(
    cause: unknown,
    options: GitLabRequestOptions,
    attempt: number,
  ): AttemptResult<T> {
    if (cause instanceof GitLabApiError || options.signal?.aborted) {
      throw new GitLabApiError(0, "GitLab API request aborted", { cause });
    }
    if (!this.#retry.canRetry(attempt)) {
      throw new GitLabApiError(0, "GitLab API request failed", { cause });
    }
    this.#assertBudget(options);
    return { retryAfterMs: this.#retry.backoffDelayMs(attempt) };
  }

  async #cooldownBeforeRetry<T>(
    response: Response,
    options: GitLabRequestOptions,
    attempt: number,
  ): Promise<AttemptResult<T>> {
    await discardBody(response);
    if (options.signal?.aborted) throw apiAborted();
    this.#assertBudget(options);
    const { delayMs, withinBudget } = this.#retry.cooldown(response.headers, attempt, (nowMs) =>
      rateLimitResetDelayMs(response.headers, response.status, nowMs),
    );
    if (!withinBudget) {
      throw new GitLabApiError(
        response.status,
        `GitLab API returned HTTP ${response.status} with a cooldown beyond the retry delay budget`,
      );
    }
    return { retryAfterMs: delayMs };
  }

  async #failureFor(
    method: "GET" | "HEAD",
    path: string,
    response: Response,
  ): Promise<GitLabApiError> {
    if (method === "GET" && response.status === 400 && MIRROR_PULL_PATH.test(path)) {
      // Inspect only the bounded error envelope for this endpoint.
      const envelope = await readBoundedBody(
        response,
        Math.min(this.#settings.maxResponseBytes, MAX_MIRROR_ERROR_BYTES),
        () => new GitLabApiError(response.status, "GitLab API response exceeds the error limit"),
      )
        .then((text) => JSON.parse(text) as { message?: unknown })
        .catch(() => null);
      if (envelope?.message === "The project is not mirrored") {
        return new GitLabPullMirrorAbsentError();
      }
    } else {
      await discardBody(response);
    }
    return new GitLabApiError(
      response.status,
      `GitLab API request failed with HTTP ${response.status}`,
    );
  }

  async #readJson<T>(
    response: Response,
    options: GitLabRequestOptions,
    attempt: number,
  ): Promise<AttemptResult<GitLabResponse<T>>> {
    try {
      const text = await readBoundedBody(
        response,
        this.#settings.maxResponseBytes,
        () =>
          new GitLabApiError(
            response.status,
            `GitLab API response exceeds ${this.#settings.maxResponseBytes} bytes`,
          ),
      );
      return { value: { data: JSON.parse(text) as T, headers: response.headers } };
    } catch (cause) {
      if (cause instanceof GitLabApiError) throw cause;
      if (options.signal?.aborted) throw apiAborted();
      if (!(cause instanceof SyntaxError) && this.#retry.canRetry(attempt)) {
        this.#assertBudget(options);
        return { retryAfterMs: this.#retry.backoffDelayMs(attempt) };
      }
      if (cause instanceof SyntaxError) {
        throw new GitLabApiError(response.status, "GitLab API returned invalid JSON");
      }
      throw new GitLabApiError(0, "GitLab API response body could not be read");
    }
  }

  #captureRateLimit(headers: Headers): void {
    this.#rateLimit = {
      limit: parseHeaderInteger(headers.get("ratelimit-limit")) ?? this.#rateLimit.limit,
      remaining:
        parseHeaderInteger(headers.get("ratelimit-remaining")) ?? this.#rateLimit.remaining,
      reset: headers.get("ratelimit-reset") ?? this.#rateLimit.reset,
      retryAfterSeconds: this.#retryAfterSeconds(headers),
    };
  }

  #retryAfterSeconds(headers: Headers): number | null {
    const delayMs = retryAfterDelayMs(headers.get("retry-after"), this.#settings.now());
    const seconds = delayMs === null ? null : Math.ceil(delayMs / 1_000);
    return Number.isSafeInteger(seconds) ? seconds : null;
  }
}

/** Stream an archive to disk, stopping the moment it exceeds `maxBytes` or the signal aborts. */
async function writeBoundedArchive(
  body: ReadableStream<Uint8Array>,
  destinationPath: string,
  maxBytes: number,
  signal: AbortSignal,
  status: number,
): Promise<void> {
  const writer = Bun.file(destinationPath).writer();
  let bytesWritten = 0;
  try {
    const reader = body.getReader();
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      bytesWritten += value.byteLength;
      if (bytesWritten > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new GitLabApiError(status, `GitLab export archive exceeds ${maxBytes} bytes`);
      }
      writer.write(value);
    }
    await writer.flush();
  } catch (cause) {
    if (cause instanceof GitLabApiError) throw cause;
    throw new GitLabApiError(0, "GitLab export download failed", { cause });
  } finally {
    writer.end();
  }
}
