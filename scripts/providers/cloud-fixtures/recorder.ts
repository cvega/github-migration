/**
 * Opt-in recorder for read-only GitLab.com and Bitbucket Cloud responses.
 *
 * Every request is a GET built from an allowlisted endpoint, sent with
 * `redirect: "manual"`, and refused if it redirects or answers from another
 * origin. Responses are reduced to allowlisted headers and fields, identifiers
 * and names are aliased, and the result is checked for leaked credentials and
 * recorded raw values before it can be serialized or written. Errors name the
 * endpoint and status only; they never include URLs, headers or bodies.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import {
  CLOUD_FIXTURE_POLICIES,
  type CloudFixtureProvider,
  type EndpointSpec,
  type FieldRule,
  type ProviderPolicy,
  type QueryRule,
} from "./policy";

export type Transport = (request: Request) => Promise<Response>;

export const FIXTURE_SCHEMA = "cloud-provider-fixture/v1";
const DEFAULT_MAX_BODY_BYTES = 5 * 1024 * 1024;
const MAX_PAGES = 10;

const exchangeSchema = z.object({
  endpoint: z.string(),
  request: z.object({
    method: z.literal("GET"),
    path: z.string().startsWith("/"),
    query: z.record(z.string(), z.string()),
  }),
  response: z.object({
    status: z.number().int().min(100).max(599),
    headers: z.record(z.string(), z.string()),
    body: z.unknown(),
  }),
});

const fixtureSchema = z.object({
  schema: z.literal(FIXTURE_SCHEMA),
  provider: z.enum(["gitlab-com", "bitbucket-cloud"]),
  origin: z.string(),
  synthetic: z.boolean(),
  routeVerification: z.literal("none"),
  exchanges: z.array(exchangeSchema),
});

export type CloudFixture = z.infer<typeof fixtureSchema>;
export type FixtureExchange = z.infer<typeof exchangeSchema>;

export class FixtureRecordingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FixtureRecordingError";
  }
}

/** Deterministic replacement values, assigned in order of first appearance. */
class Sanitizer {
  readonly #names = new Map<string, Map<string, string>>();
  readonly #numbers = new Map<string, Map<string, number>>();
  readonly rawValues = new Set<string>();

  alias(namespace: string, raw: string, publicValues: readonly string[] = []): string {
    if (publicValues.includes(raw)) return raw;
    this.rawValues.add(raw);
    const names = this.#map(this.#names, namespace);
    let alias = names.get(raw);
    if (!alias) {
      alias = `${namespace}-${names.size + 1}`;
      names.set(raw, alias);
    }
    return alias;
  }

  id(namespace: string, raw: string): number {
    const numbers = this.#map(this.#numbers, namespace);
    let id = numbers.get(raw);
    if (id === undefined) {
      id = numbers.size + 1;
      numbers.set(raw, id);
    }
    return id;
  }

  uuid(namespace: string, raw: string): string {
    this.rawValues.add(raw);
    const n = this.id(`uuid:${namespace}`, raw);
    return `{00000000-0000-4000-8000-${String(n).padStart(12, "0")}}`;
  }

  #map<T>(maps: Map<string, Map<string, T>>, namespace: string): Map<string, T> {
    let map = maps.get(namespace);
    if (!map) {
      map = new Map();
      maps.set(namespace, map);
    }
    return map;
  }
}

interface EndpointMatch {
  spec: EndpointSpec;
  params: Record<string, string>;
}

/**
 * Matches a URL to an endpoint only when it is canonical: same origin, no
 * credentials or fragment, every parameter passes its pattern, and rebuilding
 * the path from the parameters reproduces the URL's path exactly.
 */
function matchEndpoint(policy: ProviderPolicy, url: URL): EndpointMatch | undefined {
  if (!isSafeUrl(url, policy)) return undefined;
  const raw = url.pathname.split("/").slice(1);
  let segments: string[];
  try {
    segments = raw.map((segment) => decodeURIComponent(segment));
  } catch {
    return undefined;
  }
  const pathname = url.pathname.replace(/%[0-9a-f]{2}/gi, (hex) => hex.toUpperCase());
  for (const spec of policy.endpoints) {
    if (spec.path.length !== segments.length) continue;
    const params: Record<string, string> = {};
    const matched = spec.path.every((segment, index) => {
      const value = segments[index] ?? "";
      if (typeof segment === "string") return segment === value;
      if (!segment.pattern.test(value)) return false;
      params[segment.param] = value;
      return true;
    });
    if (matched && buildPath(spec, params) === pathname) return { spec, params };
  }
  return undefined;
}

function buildPath(spec: EndpointSpec, params: Record<string, string>): string {
  return `/${spec.path
    .map((segment) => {
      if (typeof segment === "string") return segment;
      const value = params[segment.param];
      if (!value || !segment.pattern.test(value)) {
        throw new FixtureRecordingError(`${spec.key}: path parameter is not allowed`);
      }
      return encodeURIComponent(value);
    })
    .join("/")}`;
}

function sanitizedPath(
  spec: EndpointSpec,
  params: Record<string, string>,
  sanitizer: Sanitizer,
): string {
  const aliased: Record<string, string> = {};
  for (const segment of spec.path) {
    if (typeof segment === "string") continue;
    const value = params[segment.param] ?? "";
    aliased[segment.param] =
      segment.ids && /^\d+$/.test(value)
        ? String(sanitizer.id(segment.ids, value))
        : sanitizer.alias(segment.namespace, value);
  }
  return buildPath(spec, aliased);
}

function validQueryValue(rule: QueryRule, value: string): boolean {
  switch (rule.kind) {
    case "count":
      return /^\d{1,6}$/.test(value) && Number(value) <= rule.max;
    case "boolean":
      return value === "true" || value === "false";
    case "enum":
      return rule.values.includes(value);
  }
}

/** Strict query validation for requests the recorder sends. */
function allowedQuery(spec: EndpointSpec, query: URLSearchParams): Record<string, string> {
  const result: Record<string, string> = {};
  for (const key of [...new Set(query.keys())].sort()) {
    const rule = spec.query[key];
    const values = query.getAll(key);
    if (!rule || values.length !== 1 || !validQueryValue(rule, values[0] ?? "")) {
      throw new FixtureRecordingError(`${spec.key}: query parameter is not allowlisted`);
    }
    result[key] = values[0] ?? "";
  }
  return result;
}

function queryString(query: Record<string, string>): string {
  const search = new URLSearchParams(query).toString();
  return search ? `?${search}` : "";
}

interface SanitizeContext {
  policy: ProviderPolicy;
  sanitizer: Sanitizer;
  endpoint: string;
}

/**
 * Rewrites a provider pagination link. Allowlisted query parameters keep their
 * values; any other parameter (for example an opaque cursor) collapses to one
 * aliased `cursor` value so the link's presence survives without its content.
 */
function sanitizeLink(raw: string, context: SanitizeContext): string {
  const url = URL.parse(raw);
  const match = url ? matchEndpoint(context.policy, url) : undefined;
  if (!url || !match) {
    throw new FixtureRecordingError(`${context.endpoint}: pagination link is outside the policy`);
  }
  const kept: Record<string, string> = {};
  const opaque: string[] = [];
  for (const key of [...new Set(url.searchParams.keys())].sort()) {
    const rule = match.spec.query[key];
    const values = url.searchParams.getAll(key);
    if (rule && values.length === 1 && validQueryValue(rule, values[0] ?? "")) {
      kept[key] = values[0] ?? "";
    } else {
      opaque.push(`${key}=${values.join(",")}`);
    }
  }
  if (opaque.length) kept.cursor = context.sanitizer.alias("cursor", opaque.join("&"));
  const path = sanitizedPath(match.spec, match.params, context.sanitizer);
  return `${context.policy.origin}${path}${queryString(kept)}`;
}

function sanitizeValue(rule: FieldRule, value: unknown, context: SanitizeContext): unknown {
  switch (rule.kind) {
    case "boolean":
      return typeof value === "boolean" ? value : undefined;
    case "count":
      return Number.isSafeInteger(value) && (value as number) >= 0 ? value : undefined;
    case "enum":
      return typeof value === "string" && rule.values.includes(value) ? value : undefined;
    case "id":
      return typeof value === "number" || typeof value === "string"
        ? context.sanitizer.id(rule.namespace, String(value))
        : undefined;
    case "alias":
      return typeof value === "string"
        ? context.sanitizer.alias(rule.namespace, value, rule.public)
        : undefined;
    case "uuid":
      return typeof value === "string" ? context.sanitizer.uuid(rule.namespace, value) : undefined;
    case "link":
      return typeof value === "string" ? sanitizeLink(value, context) : undefined;
    case "array":
      return Array.isArray(value)
        ? value
            .map((item) => sanitizeValue(rule.items, item, context))
            .filter((item) => item !== undefined)
        : undefined;
    case "object": {
      if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
      const result: Record<string, unknown> = {};
      for (const [key, fieldRule] of Object.entries(rule.fields)) {
        if (!Object.hasOwn(value, key)) continue;
        const field = (value as Record<string, unknown>)[key];
        // A documented null stays null; it is not the same as an omitted field.
        const sanitized = field === null ? null : sanitizeValue(fieldRule, field, context);
        if (sanitized !== undefined) result[key] = sanitized;
      }
      return result;
    }
  }
}

function sanitizeHeaders(
  spec: EndpointSpec,
  headers: Headers,
  context: SanitizeContext,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const name of [...spec.headers].sort()) {
    const value = headers.get(name);
    if (value === null) continue;
    if (name === "content-type") {
      // Vendor or private media subtypes can name a project; emit only fixed values.
      const media = value.split(";")[0]?.trim().toLowerCase() ?? "";
      if (ALLOWED_CONTENT_TYPES.has(media)) result[name] = media;
    } else if (name === "link") {
      const links = parseLinkHeader(value).map(
        ({ url, rel }) => `<${sanitizeLink(url, context)}>; rel="${rel}"`,
      );
      if (links.length) result[name] = links.join(", ");
    } else if (/^\d{0,9}$/.test(value.trim())) {
      result[name] = value.trim();
    }
  }
  return result;
}

const ALLOWED_CONTENT_TYPES = new Set(["application/json"]);

const LINK_RELATIONS = new Set(["next", "prev", "first", "last"]);

function parseLinkHeader(value: string): Array<{ url: string; rel: string }> {
  const links: Array<{ url: string; rel: string }> = [];
  for (const match of value.matchAll(/<([^>]*)>\s*;\s*rel="([^"]*)"/g)) {
    const [, url = "", rel = ""] = match;
    if (LINK_RELATIONS.has(rel)) links.push({ url, rel });
  }
  return links;
}

function isSafeUrl(url: URL, policy: ProviderPolicy): boolean {
  return url.origin === policy.origin && !url.username && !url.password && !url.hash;
}

async function readBoundedText(
  response: Response,
  maxBytes: number,
  endpoint: string,
): Promise<string> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel();
    throw new FixtureRecordingError(`${endpoint}: response exceeds the size limit`);
  }
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new FixtureRecordingError(`${endpoint}: response exceeds the size limit`);
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

function nextLink(headers: Headers, body: unknown): string | undefined {
  const header = headers.get("link");
  const fromHeader = header ? parseLinkHeader(header).find((link) => link.rel === "next") : null;
  if (fromHeader) return fromHeader.url;
  if (body && typeof body === "object" && !Array.isArray(body)) {
    const next = (body as Record<string, unknown>).next;
    if (typeof next === "string") return next;
  }
  return undefined;
}

export interface RecordingRequest {
  endpoint: string;
  params: Record<string, string>;
  query?: Record<string, string>;
}

export interface RecordOptions {
  policy: ProviderPolicy;
  transport: Transport;
  /** Complete Authorization header value; never recorded. */
  authorization: string;
  /** Additional values that must never appear in the fixture, such as an account email. */
  secrets?: readonly string[];
  requests: readonly RecordingRequest[];
  /** Pages to follow per request, 1–10. Defaults to 1. */
  maxPages?: number;
  maxBodyBytes?: number;
  synthetic?: boolean;
}

export async function recordFixture(options: RecordOptions): Promise<CloudFixture> {
  const { policy } = options;
  const maxPages = options.maxPages ?? 1;
  if (!Number.isInteger(maxPages) || maxPages < 1 || maxPages > MAX_PAGES) {
    throw new FixtureRecordingError(`Page limit must be between 1 and ${MAX_PAGES}`);
  }
  const sanitizer = new Sanitizer();
  const exchanges: FixtureExchange[] = [];

  for (const planned of options.requests) {
    const spec = policy.endpoints.find((endpoint) => endpoint.key === planned.endpoint);
    if (!spec) throw new FixtureRecordingError(`${planned.endpoint}: endpoint is not allowlisted`);
    const first = new URL(policy.origin + buildPath(spec, planned.params));
    first.search = queryString(allowedQuery(spec, new URLSearchParams(planned.query ?? {})));

    let url: URL | undefined = first;
    const visited = new Set<string>();
    for (let page = 1; url && page <= maxPages; page++) {
      visited.add(url.href);
      const context: SanitizeContext = { policy, sanitizer, endpoint: spec.key };
      const query = allowedQuery(spec, url.searchParams);
      const response = await send(options, spec, planned.params, url);
      const body = await readBody(response, spec, options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES);
      exchanges.push({
        endpoint: spec.key,
        request: {
          method: "GET",
          path: sanitizedPath(spec, planned.params, sanitizer),
          query,
        },
        response: {
          status: response.status,
          headers: sanitizeHeaders(spec, response.headers, context),
          body: body === null ? null : (sanitizeValue(spec.response, body, context) ?? null),
        },
      });
      url = followable(policy, spec, planned.params, nextLink(response.headers, body), visited);
    }
  }

  const fixture: CloudFixture = {
    schema: FIXTURE_SCHEMA,
    provider: policy.provider,
    origin: policy.origin,
    synthetic: options.synthetic ?? false,
    routeVerification: "none",
    exchanges,
  };
  assertNoLeaks(fixture, sanitizer.rawValues, [
    options.authorization,
    ...credentialParts(options.authorization),
    ...(options.secrets ?? []),
  ]);
  return fixture;
}

async function send(
  options: RecordOptions,
  spec: EndpointSpec,
  params: Record<string, string>,
  url: URL,
): Promise<Response> {
  // The credential is attached only to the exact canonical URL for the planned endpoint.
  const match = matchEndpoint(options.policy, url);
  if (
    match?.spec !== spec ||
    Object.keys(match.params).length !== Object.keys(params).length ||
    Object.entries(params).some(([key, value]) => match.params[key] !== value)
  ) {
    throw new FixtureRecordingError(`${spec.key}: request is not the canonical endpoint`);
  }
  let response: Response;
  try {
    response = await options.transport(
      new Request(url, {
        method: "GET",
        redirect: "manual",
        headers: { Accept: "application/json", Authorization: options.authorization },
      }),
    );
  } catch {
    throw new FixtureRecordingError(`${spec.key}: request failed`);
  }
  const answered = response.url ? URL.parse(response.url) : null;
  if (
    response.redirected ||
    response.type === "opaqueredirect" ||
    (response.status >= 300 && response.status < 400) ||
    (response.url && (!answered || !isSafeUrl(answered, options.policy)))
  ) {
    await response.body?.cancel();
    throw new FixtureRecordingError(`${spec.key}: redirect refused (status ${response.status})`);
  }
  return response;
}

/** Parsed JSON for successful responses; error bodies are discarded unread. */
async function readBody(
  response: Response,
  spec: EndpointSpec,
  maxBodyBytes: number,
): Promise<unknown> {
  if (!response.ok) {
    await response.body?.cancel();
    return null;
  }
  const text = await readBoundedText(response, maxBodyBytes, spec.key);
  try {
    return JSON.parse(text);
  } catch {
    throw new FixtureRecordingError(
      `${spec.key}: response is not JSON (status ${response.status})`,
    );
  }
}

function followable(
  policy: ProviderPolicy,
  spec: EndpointSpec,
  params: Record<string, string>,
  raw: string | undefined,
  visited: Set<string>,
): URL | undefined {
  if (!raw) return undefined;
  const url = URL.parse(raw);
  if (!url || visited.has(url.href)) return undefined;
  const match = matchEndpoint(policy, url);
  if (match?.spec !== spec) return undefined;
  if (Object.entries(params).some(([key, value]) => match.params[key] !== value)) return undefined;
  try {
    allowedQuery(spec, url.searchParams);
  } catch {
    return undefined;
  }
  return url;
}

function credentialParts(authorization: string): string[] {
  const [scheme, value = ""] = authorization.split(/\s+/, 2);
  const parts = [value];
  if (scheme?.toLowerCase() === "basic") {
    parts.push(...Buffer.from(value, "base64").toString("utf8").split(":"));
  }
  return parts.filter((part) => part.length >= 4);
}

function stringLeaves(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const item of value) stringLeaves(item, out);
  else if (value && typeof value === "object") {
    for (const item of Object.values(value)) stringLeaves(item, out);
  }
  return out;
}

/** Fixed path segments, which a recorded name may coincide with without leaking it. */
function policyLiterals(provider: CloudFixtureProvider): string[] {
  return CLOUD_FIXTURE_POLICIES[provider].endpoints.flatMap((endpoint) =>
    endpoint.path.filter((segment) => typeof segment === "string"),
  );
}

/**
 * Last check before a fixture leaves memory: no credential appears anywhere in
 * its serialization, and no recorded name, path or UUID survives as a value,
 * or URL path segment.
 */
function assertNoLeaks(
  fixture: CloudFixture,
  rawValues: ReadonlySet<string>,
  secrets: readonly string[],
): void {
  const serialized = JSON.stringify(fixture);
  for (const secret of secrets) {
    if (secret && serialized.includes(secret)) {
      throw new FixtureRecordingError("Sanitized fixture still contains a credential");
    }
  }
  const leaves = stringLeaves(fixture).flatMap((leaf) => {
    const url = URL.parse(leaf);
    const segments = (url?.pathname ?? leaf).split("/").map((segment) => {
      try {
        return decodeURIComponent(segment);
      } catch {
        return segment;
      }
    });
    return [leaf, ...segments];
  });
  const literals = new Set(policyLiterals(fixture.provider));
  if (leaves.some((leaf) => rawValues.has(leaf) && !literals.has(leaf))) {
    throw new FixtureRecordingError("Sanitized fixture still contains a recorded identifier");
  }
}

export function serializeFixture(fixture: CloudFixture): string {
  return `${JSON.stringify(fixtureSchema.parse(fixture), null, 2)}\n`;
}

export function parseFixture(text: string): CloudFixture {
  return fixtureSchema.parse(JSON.parse(text));
}

/** Writes a sanitized fixture with owner-only permissions; refuses to overwrite unless asked. */
export async function writeFixture(
  path: string,
  fixture: CloudFixture,
  { overwrite = false }: { overwrite?: boolean } = {},
): Promise<void> {
  if (!path.endsWith(".json")) throw new FixtureRecordingError("Fixture path must end in .json");
  const text = serializeFixture(fixture);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, text, { mode: 0o600, flag: overwrite ? "w" : "wx" });
}

/** Offline transport that answers only the exact sanitized requests a fixture holds. */
export function createReplayTransport(fixture: CloudFixture): Transport {
  const exchanges = new Map<string, FixtureExchange>();
  for (const exchange of fixture.exchanges) {
    exchanges.set(exchange.request.path + queryString(exchange.request.query), exchange);
  }
  return async (request) => {
    const url = URL.parse(request.url);
    if (!url || request.method !== "GET" || url.origin !== fixture.origin) {
      throw new FixtureRecordingError("Replay request is outside the fixture");
    }
    const query = Object.fromEntries(
      [...url.searchParams.keys()].sort().map((key) => [key, url.searchParams.get(key) ?? ""]),
    );
    const exchange = exchanges.get(url.pathname + queryString(query));
    if (!exchange) throw new FixtureRecordingError("Replay request is not in the fixture");
    const { status, headers, body } = exchange.response;
    return new Response(body === null ? null : JSON.stringify(body), { status, headers });
  };
}
