import { discardBody, readBoundedBody } from "$lib/server/core/http/body";
import {
  type HttpClientOptions,
  type HttpSettings,
  requestSignal,
  resolveHttpSettings,
} from "$lib/server/core/http/options";
import { collectPages, readPagingQuery } from "$lib/server/core/http/paging";
import { type ApiQuery, buildApiUrl } from "$lib/server/core/http/path";
import { type AttemptResult, isRetryableStatus, RetryPolicy } from "$lib/server/core/http/retry";
import { sourceFetch } from "$lib/server/core/source-ca";
import { normalizeBitbucketServerApiUrl } from "$lib/server/core/source-url";

export { normalizeBitbucketServerApiUrl } from "$lib/server/core/source-url";

export interface BitbucketServerClientOptions extends HttpClientOptions {
  baseUrl: string;
  username: string;
  password: string;
  allowInsecureHttp?: boolean;
}

export interface BitbucketRequestOptions {
  distinguishMissingFile?: boolean;
  distinguishMissingCommit?: boolean;
  signal?: AbortSignal;
  maxItems?: number;
  maxItemsLabel?: string;
}

interface BitbucketPage<T> {
  values: T[];
  isLastPage: boolean;
  nextPageStart?: number;
  size?: number;
  limit?: number;
  start?: number;
}

export interface BitbucketExportStatus {
  id: string;
  state: string;
  message: string;
  percentage: number;
}

export class BitbucketServerApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "BitbucketServerApiError";
  }
}

export class BitbucketFileNotFoundError extends BitbucketServerApiError {}
export class BitbucketCommitNotFoundError extends BitbucketServerApiError {}

const API_LABEL = "Bitbucket Server API";
/** A 404 envelope is inspected only within this many bytes. */
const MAX_NOT_FOUND_ERROR_BYTES = 16_384;
const NO_SUCH_PATH = "com.atlassian.bitbucket.content.NoSuchPathException";
const NO_SUCH_COMMIT = "com.atlassian.bitbucket.commit.NoSuchCommitException";

function apiAborted(): BitbucketServerApiError {
  return new BitbucketServerApiError(0, "Bitbucket Server API request aborted");
}

export function encodeBitbucketSegment(value: string, label: string): string {
  const normalized = value.trim();
  if (!normalized || normalized !== value || normalized === "." || normalized === "..") {
    throw new TypeError(`${label} must be a non-empty path segment`);
  }
  return encodeURIComponent(normalized);
}

export class BitbucketServerClient {
  readonly apiUrl: string;
  readonly username: string;
  readonly #authorization: string;
  readonly #settings: HttpSettings;
  readonly #retry: RetryPolicy;
  #apiCalls = 0;

  constructor(options: BitbucketServerClientOptions) {
    if (!options.username.trim()) throw new TypeError("Bitbucket Server username is required");
    if (!options.password) throw new TypeError("Bitbucket Server password is required");
    this.apiUrl = normalizeBitbucketServerApiUrl(options.baseUrl, {
      allowInsecureHttp: options.allowInsecureHttp,
    });
    this.username = options.username;
    this.#authorization = `Basic ${Buffer.from(`${options.username}:${options.password}`).toString("base64")}`;
    this.#settings = resolveHttpSettings({
      ...options,
      fetch: options.fetch ?? sourceFetch(this.apiUrl),
    });
    this.#retry = new RetryPolicy(this.#settings, apiAborted);
  }

  getApiCalls(): number {
    return this.#apiCalls;
  }

  async startRepositoryExport(
    projectKey: string,
    repositorySlug: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const response = await this.post<{ id?: unknown }>(
      "/migration/exports",
      {
        repositoriesRequest: {
          includes: [
            {
              projectKey,
              slug: repositorySlug,
            },
          ],
        },
      },
      { signal },
    );
    const id = response.id;
    if (
      (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1) &&
      (typeof id !== "string" || !/^[1-9]\d*$/.test(id))
    ) {
      throw new BitbucketServerApiError(200, "Bitbucket Server export ID was invalid");
    }
    return String(id);
  }

  async getRepositoryExport(
    exportId: string,
    signal?: AbortSignal,
  ): Promise<BitbucketExportStatus> {
    if (!/^[1-9]\d*$/.test(exportId)) {
      throw new TypeError("Bitbucket Server export ID must be a positive integer");
    }
    const response = await this.get<{
      id?: unknown;
      state?: unknown;
      progress?: { message?: unknown; percentage?: unknown };
    }>(`/migration/exports/${exportId}`, {}, { signal });
    if (typeof response.state !== "string" || !response.state) {
      throw new BitbucketServerApiError(200, "Bitbucket Server export state was invalid");
    }
    const message = response.progress?.message;
    const percentage = response.progress?.percentage;
    if (message !== undefined && message !== null && typeof message !== "string") {
      throw new BitbucketServerApiError(200, "Bitbucket Server export message was invalid");
    }
    if (
      percentage !== undefined &&
      percentage !== null &&
      (typeof percentage !== "number" ||
        !Number.isInteger(percentage) ||
        percentage < 0 ||
        percentage > 100)
    ) {
      throw new BitbucketServerApiError(200, "Bitbucket Server export percentage was invalid");
    }
    return {
      id: exportId,
      state: response.state,
      message: typeof message === "string" ? message : "",
      percentage: typeof percentage === "number" ? percentage : 0,
    };
  }

  async get<T>(
    path: string,
    query: ApiQuery = {},
    options: BitbucketRequestOptions = {},
  ): Promise<T> {
    return this.#request<T>("GET", path, query, undefined, options, true);
  }

  async post<T>(path: string, body: unknown, options: BitbucketRequestOptions = {}): Promise<T> {
    return this.#request<T>("POST", path, {}, body, options, false);
  }

  getRepositorySizes(project: string, slug: string, signal?: AbortSignal): Promise<unknown> {
    // Repository settings exposes sizes under the web context, not the REST API root.
    const path = `/projects/${encodeBitbucketSegment(project, "project key")}/repos/${encodeBitbucketSegment(slug, "repository slug")}/sizes`;
    return this.#request(
      "GET",
      path,
      {},
      undefined,
      { signal },
      false,
      this.apiUrl.replace(/\/rest\/api\/1\.0$/, ""),
    );
  }

  paginatePages<T>(
    path: string,
    query: ApiQuery = {},
    options: BitbucketRequestOptions = {},
  ): AsyncGenerator<T[]> {
    return this.#paginatePages<T>(path, query, options, this.apiUrl);
  }

  paginateBranchRestrictions(path: string, options: BitbucketRequestOptions) {
    const base = this.apiUrl.replace(/\/rest\/api\/1\.0$/, "/rest/branch-permissions/2.0");
    return this.#paginatePages<unknown>(`${path}/restrictions`, {}, options, base);
  }

  async *#paginatePages<T>(
    path: string,
    query: ApiQuery,
    options: BitbucketRequestOptions,
    base: string,
  ): AsyncGenerator<T[]> {
    const { size: limit, start: initialStart } = readPagingQuery(query, {
      size: "limit",
      start: "start",
      firstStart: 0,
    });
    let start = initialStart;
    let itemsRead = 0;
    const cursors = new Set<number>();

    for (let pagesRead = 0; pagesRead < this.#settings.maxPages; pagesRead += 1) {
      if (cursors.has(start)) {
        // Always follow the server cursor: repeated or non-forward positions
        // would loop or duplicate data because Bitbucket IDs are not contiguous.
        throw new BitbucketServerApiError(200, "Bitbucket Server pagination repeated a cursor");
      }
      cursors.add(start);
      const page = await this.#request<BitbucketPage<T>>(
        "GET",
        path,
        { ...query, start, limit },
        undefined,
        options,
        true,
        base,
      );
      assertPageShape(page, limit);
      if (options.maxItems !== undefined && itemsRead + page.values.length > options.maxItems) {
        throw new BitbucketServerApiError(
          200,
          `Bitbucket Server pagination exceeds the ${options.maxItems}-${options.maxItemsLabel ?? "item"} collection limit`,
        );
      }
      itemsRead += page.values.length;
      yield page.values;
      if (page.isLastPage) return;
      start = nextPageStart(page, start);
    }
    throw new BitbucketServerApiError(
      0,
      `Bitbucket Server pagination exceeded ${this.#settings.maxPages} pages`,
    );
  }

  async paginate<T>(
    path: string,
    query: ApiQuery = {},
    options: BitbucketRequestOptions = {},
  ): Promise<T[]> {
    return collectPages(this.paginatePages<T>(path, query, options));
  }

  async #request<T>(
    method: "GET" | "POST",
    path: string,
    query: ApiQuery,
    body: unknown,
    options: BitbucketRequestOptions,
    retryable: boolean,
    baseUrl = this.apiUrl,
  ): Promise<T> {
    const url = buildApiUrl(baseUrl, path, query, API_LABEL);
    return this.#retry.run(options.signal, (attempt) =>
      this.#attempt<T>({ method, url, body, options, retryable }, attempt),
    );
  }

  async #attempt<T>(request: SentRequest, attempt: number): Promise<AttemptResult<T>> {
    const { options, retryable } = request;
    let response: Response;
    try {
      response = await this.#dispatch(request);
    } catch (cause) {
      return this.#recoverFromTransportFailure(cause, request, attempt);
    }

    if (retryable && isRetryableStatus(response.status) && this.#retry.canRetry(attempt)) {
      return this.#cooldownBeforeRetry(response, options, attempt);
    }
    if (!response.ok) throw await this.#failureFor(response, options);
    return this.#readJson<T>(response, request, attempt);
  }

  async #dispatch({ method, url, body, options }: SentRequest): Promise<Response> {
    if (options.signal?.aborted) throw new BitbucketServerApiError(0, "aborted");
    const signal = requestSignal(options.signal, this.#settings.requestTimeoutMs);
    this.#apiCalls += 1;
    return this.#settings.fetch(url, {
      method,
      headers: {
        Accept: "application/json",
        Authorization: this.#authorization,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "manual",
      signal,
    });
  }

  /** A failed transport is retried only for reads; a failed write may have been applied. */
  #recoverFromTransportFailure<T>(
    cause: unknown,
    { options, retryable }: SentRequest,
    attempt: number,
  ): AttemptResult<T> {
    if (options.signal?.aborted) {
      throw new BitbucketServerApiError(0, "Bitbucket Server API request aborted", { cause });
    }
    if (retryable && this.#retry.canRetry(attempt)) {
      return { retryAfterMs: this.#retry.backoffDelayMs(attempt) };
    }
    throw new BitbucketServerApiError(
      0,
      retryable
        ? "Bitbucket Server API request failed"
        : "Bitbucket Server API write outcome is unknown",
      { cause },
    );
  }

  async #cooldownBeforeRetry<T>(
    response: Response,
    options: BitbucketRequestOptions,
    attempt: number,
  ): Promise<AttemptResult<T>> {
    await discardBody(response);
    if (options.signal?.aborted) throw apiAborted();
    const { delayMs, withinBudget } = this.#retry.cooldown(response.headers, attempt);
    if (!withinBudget) {
      throw new BitbucketServerApiError(
        response.status,
        `Bitbucket Server API returned HTTP ${response.status} with a cooldown beyond the retry delay budget`,
      );
    }
    return { retryAfterMs: delayMs };
  }

  async #failureFor(
    response: Response,
    options: BitbucketRequestOptions,
  ): Promise<BitbucketServerApiError> {
    if (
      response.status === 404 &&
      (options.distinguishMissingFile || options.distinguishMissingCommit)
    ) {
      const error = await readBoundedBody(
        response,
        MAX_NOT_FOUND_ERROR_BYTES,
        () => new BitbucketServerApiError(response.status, "error response too large"),
      )
        .then((text) => JSON.parse(text) as { errors?: Array<{ exceptionName?: string }> })
        .catch(() => null);
      if (options.signal?.aborted) throw apiAborted();
      const exception = error?.errors?.[0]?.exceptionName;
      if (options.distinguishMissingFile && exception === NO_SUCH_PATH) {
        return new BitbucketFileNotFoundError(404, "File not found at revision");
      }
      if (options.distinguishMissingCommit && exception === NO_SUCH_COMMIT) {
        return new BitbucketCommitNotFoundError(404, "Commit not found at revision");
      }
    }
    await discardBody(response);
    return new BitbucketServerApiError(
      response.status,
      `Bitbucket Server API request failed with HTTP ${response.status}`,
    );
  }

  async #readJson<T>(
    response: Response,
    { options, retryable }: SentRequest,
    attempt: number,
  ): Promise<AttemptResult<T>> {
    let text: string;
    try {
      text = await readBoundedBody(
        response,
        this.#settings.maxResponseBytes,
        () =>
          new BitbucketServerApiError(
            response.status,
            `Bitbucket Server API response exceeds ${this.#settings.maxResponseBytes} bytes`,
          ),
      );
    } catch (cause) {
      if (cause instanceof BitbucketServerApiError) throw cause;
      if (options.signal?.aborted) throw apiAborted();
      if (retryable && this.#retry.canRetry(attempt)) {
        return { retryAfterMs: this.#retry.backoffDelayMs(attempt) };
      }
      throw new BitbucketServerApiError(0, "Bitbucket Server API response body could not be read");
    }
    try {
      return { value: JSON.parse(text) as T };
    } catch {
      throw new BitbucketServerApiError(
        response.status,
        "Bitbucket Server API returned invalid JSON",
      );
    }
  }
}

interface SentRequest {
  method: "GET" | "POST";
  url: URL;
  body: unknown;
  options: BitbucketRequestOptions;
  retryable: boolean;
}

function assertPageShape(page: unknown, limit: number): asserts page is BitbucketPage<unknown> {
  if (!page || typeof page !== "object" || !("values" in page) || !Array.isArray(page.values)) {
    throw new BitbucketServerApiError(200, "Bitbucket Server API page was invalid");
  }
  if (!("isLastPage" in page) || typeof page.isLastPage !== "boolean") {
    throw new BitbucketServerApiError(200, "Bitbucket Server API page omitted isLastPage");
  }
  if (page.values.length > limit) {
    throw new BitbucketServerApiError(200, "Bitbucket Server API page exceeded its limit");
  }
}

/** The cursor must move strictly forward, or the traversal could loop or duplicate data. */
function nextPageStart(page: BitbucketPage<unknown>, start: number): number {
  const next = page.nextPageStart;
  if (next === undefined || !Number.isSafeInteger(next) || next <= start) {
    throw new BitbucketServerApiError(
      200,
      "Bitbucket Server API returned an invalid nextPageStart",
    );
  }
  return next;
}
