import { createHash } from "node:crypto";
import { getSourceProviderAdapter } from "$lib/source-provider";

/**
 * Source identities have two forms that never mix.
 *
 * The key is the exact text a mapping is stored and matched against. For a
 * ghe-migrator identity it is the exact `source_url` GHES reports, including
 * its query and fragment, so two reported URLs that differ anywhere are two
 * identities. Keys may carry provider tokens in a query or fragment, so they
 * stay in SQLite and the CSV sent back to ghe-migrator. They never reach page
 * data, form state, events, failure reasons, audit records or logs. The only
 * deliberate exception is an administrator's Mappings CSV export, which writes
 * a key only when its exact text is a canonical provider shape built from
 * plain characters (see `exportedSourceIdentity`).
 *
 * The display is built only from recognized, validated components of known
 * Bitbucket and GitLab user and group URL shapes. Anything else shows only its
 * host with an unrecognized marker, never any part of its path. Forms refer to
 * a row by its ref, a one-way digest of the kind and key that the server
 * resolves again.
 */

export const MAX_SOURCE_IDENTITY_LENGTH = 2048;
const MAX_DISPLAY_LENGTH = 200;
export const UNRECOGNIZED_IDENTITY_URL = "unrecognized identity URL";

export interface SourceIdentityDisplay {
  /** Safe text naming the identity. */
  label: string;
  /** False when the value is not a known user or group URL shape. */
  recognized: boolean;
}

function isGhesKind(kind: string): boolean {
  return kind.startsWith("ghe-migrator:");
}

/**
 * The exact key a reported or entered GHES source URL is stored and matched
 * as, or null when it is rejected. Nothing is normalized. A URL with
 * credentials in its authority is rejected rather than stored, and so is one
 * that is not HTTP(S), is not well-formed Unicode (an unpaired surrogate, which
 * URL parsing would silently turn into U+FFFD), has control characters or
 * surrounding space, or is too long. A rejected URL still stops an import, but it cannot be recorded.
 */
export function ghesSourceKey(raw: string): string | null {
  if (raw.length === 0 || raw.length > MAX_SOURCE_IDENTITY_LENGTH) return null;
  if (!raw.isWellFormed()) return null;
  if (raw !== raw.trim() || /\p{Cc}/u.test(raw) || !URL.canParse(raw)) return null;
  const url = new URL(raw);
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.username || url.password) return null;
  return raw;
}

/** Whether a stored value of this kind is a key that may be listed and applied. */
export function isStorableSourceIdentity(kind: string, value: string): boolean {
  return !isGhesKind(kind) || ghesSourceKey(value) !== null;
}

/** The opaque handle a form posts for a stored identity; it cannot be reversed to the key. */
export function sourceIdentityRef(kind: string, identity: string): string {
  return createHash("sha256").update(`${kind}\0${identity}`).digest("hex");
}

/**
 * Where an audit record points for this identity: the ref for a GHES URL,
 * which may carry a token, and the mannequin login or ID itself otherwise.
 */
export function sourceIdentityAuditId(kind: string, identity: string): string {
  return isGhesKind(kind) ? `ref:${sourceIdentityRef(kind, identity)}` : identity;
}

function capped(text: string, limit = MAX_DISPLAY_LENGTH): string {
  const chars = Array.from(text);
  return chars.length > limit ? `${chars.slice(0, limit - 1).join("")}…` : text;
}

function decoded(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

/**
 * A recognized name component: printable, bounded, and free of URL syntax, so
 * it cannot smuggle a credential, another URL, or layout-breaking text.
 */
function safeComponent(value: string | null): string | null {
  if (value === null || value.length === 0 || value !== value.trim()) return null;
  if (Array.from(value).length > 100) return null;
  return /[\p{C}/\\?#:%]/u.test(value) ? null : value;
}

const GITLAB_PATH = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,254}$/;
const GITLAB_RESERVED = new Set(["groups", "users", "api", "-", "explore", "help", "projects"]);

function gitlabSegment(segment: string | undefined): string | null {
  return segment && GITLAB_PATH.test(segment) && !GITLAB_RESERVED.has(segment) ? segment : null;
}

function pathSegments(url: URL): string[] {
  return url.pathname.replace(/\/$/, "").split("/").slice(1);
}

/** `…/users/{slug}`; Bitbucket Data Center may serve under a context path. */
function bitbucketUserName(url: URL): string | null {
  if (url.search || url.hash) return null;
  const match = /\/users\/([^/]+)\/?$/.exec(url.pathname);
  return match ? safeComponent(decoded(match[1]!)) : null;
}

/** `…/admin/groups/view?name={group}#{PROJECT}` → `PROJECT / group`. */
function bitbucketGroupName(url: URL): string | null {
  if (!/\/admin\/groups\/view$/.test(url.pathname)) return null;
  const params = [...url.searchParams.keys()];
  if (params.length !== 1 || params[0] !== "name") return null;
  const group = safeComponent(url.searchParams.get("name"));
  const project = decoded(url.hash.slice(1));
  if (!group || !project || !getSourceProviderAdapter("bitbucket-server").isValidNamespace(project))
    return null;
  return `${project} / ${group}`;
}

/** `/{username}` or `/users/{username}` at the instance root. */
function gitlabUserName(url: URL): string | null {
  if (url.search || url.hash) return null;
  const segments = pathSegments(url);
  if (segments.length === 1) return gitlabSegment(segments[0]);
  return segments.length === 2 && segments[0] === "users" ? gitlabSegment(segments[1]) : null;
}

/** `/groups/{group}[/{subgroup}…]` at the instance root, shown as the full group path. */
function gitlabGroupName(url: URL): string | null {
  if (url.search || url.hash) return null;
  const [first, ...path] = pathSegments(url);
  if (first !== "groups" || path.length === 0 || path.length > 20) return null;
  const names = path.map(gitlabSegment);
  return names.every((name) => name !== null) ? names.join("/") : null;
}

const RECOGNIZERS: Record<string, (url: URL) => string | null> = {
  "ghe-migrator:bitbucket-server": bitbucketUserName,
  "ghe-migrator:bitbucket-server:team": bitbucketGroupName,
  "ghe-migrator:gitlab": gitlabUserName,
  "ghe-migrator:gitlab:team": gitlabGroupName,
};

/**
 * The parsed host and port only. An unrecognized path is never shown, even in
 * part: any segment can be an opaque token, and parsing has already decoded or
 * dropped text (dot segments, percent-encoding) that the raw key still carries.
 */
function safeHost(url: URL): string {
  return capped(url.host.replace(/\p{C}/gu, ""));
}

/**
 * The safe display of a GHES source URL, whether stored, reported or rejected.
 * A URL without a recognized shape for its kind shows only its host.
 */
export function ghesSourceDisplay(kind: string, value: string): SourceIdentityDisplay {
  const url =
    value.length <= MAX_SOURCE_IDENTITY_LENGTH && URL.canParse(value) ? new URL(value) : null;
  if (!url || (url.protocol !== "http:" && url.protocol !== "https:"))
    return { label: UNRECOGNIZED_IDENTITY_URL, recognized: false };
  const name = url.username || url.password ? null : (RECOGNIZERS[kind]?.(url) ?? null);
  return name
    ? { label: capped(name), recognized: true }
    : { label: safeHost(url), recognized: false };
}

/**
 * The plain source login or group name of a recognized GHES source URL: the
 * username of a user, the group name of a Bitbucket group, or the last path
 * part of a GitLab group. Null for anything unrecognized. Built from the same
 * validated parts as the display, so it is safe to show and suggest from.
 */
export function ghesSourceName(kind: string, value: string): string | null {
  const display = ghesSourceDisplay(kind, value);
  if (!display.recognized) return null;
  if (kind === "ghe-migrator:bitbucket-server:team")
    return display.label.split(" / ").slice(1).join(" / ") || null;
  if (kind === "ghe-migrator:gitlab:team") return display.label.split("/").at(-1) ?? null;
  return display.label;
}

/** The safe display of any stored identity; mannequin logins and IDs are validated on input. */
export function sourceIdentityDisplay(kind: string, identity: string): SourceIdentityDisplay {
  if (isGhesKind(kind)) return ghesSourceDisplay(kind, identity);
  return { label: capped(identity.replace(/\p{C}/gu, "")), recognized: true };
}

/** One line of safe text, with the marker inline, for failure reasons, events and logs. */
export function sourceIdentityText(kind: string, identity: string): string {
  const { label, recognized } = sourceIdentityDisplay(kind, identity);
  return recognized || label === UNRECOGNIZED_IDENTITY_URL
    ? label
    : `${label} (${UNRECOGNIZED_IDENTITY_URL})`;
}

/**
 * A key's export shape: a name from strictly validated raw components, and
 * whether the URL path is the provider shape at the instance root and nothing
 * else. Unlike the display, it reads the raw serialized path, query and
 * fragment, so percent-encoding and separators the display would decode or
 * tolerate make it unrecognized.
 */
interface ExportShape {
  name: string;
  atRoot: boolean;
}

const BITBUCKET_EXPORT_SLUG = /^[A-Za-z0-9._~@-]{1,100}$/;
const BITBUCKET_EXPORT_GROUP = /^\?name=((?:[A-Za-z0-9._~+-]|%20){1,300})$/;

/** `/users/{slug}`; a Data Center context path is not shown, so it is not vouched for. */
function bitbucketUserExport(url: URL): ExportShape | null {
  if (url.search || url.hash) return null;
  const match = /^(.*)\/users\/([^/]+)\/?$/.exec(url.pathname);
  if (!match || !BITBUCKET_EXPORT_SLUG.test(match[2]!)) return null;
  return { name: match[2]!, atRoot: match[1] === "" };
}

/** `/admin/groups/view?name={group}#{PROJECT}` with a plain group name; `+` and `%20` are spaces. */
function bitbucketGroupExport(url: URL): ExportShape | null {
  const match = /^(.*)\/admin\/groups\/view$/.exec(url.pathname);
  const group = BITBUCKET_EXPORT_GROUP.exec(url.search)?.[1]?.replace(/\+|%20/g, " ");
  const project = url.hash.slice(1);
  if (!match || !group || group !== group.trim() || group.length > 100) return null;
  if (!getSourceProviderAdapter("bitbucket-server").isValidNamespace(project)) return null;
  return { name: `${project} / ${group}`, atRoot: match[1] === "" };
}

/** GitLab recognizers already require the root, plain ASCII segments, and no query or fragment. */
function rootShape(name: string | null): ExportShape | null {
  return name === null ? null : { name, atRoot: true };
}

const EXPORT_SHAPES: Record<string, (url: URL) => ExportShape | null> = {
  "ghe-migrator:bitbucket-server": bitbucketUserExport,
  "ghe-migrator:bitbucket-server:team": bitbucketGroupExport,
  "ghe-migrator:gitlab": (url) => rootShape(gitlabUserName(url)),
  "ghe-migrator:gitlab:team": (url) => rootShape(gitlabGroupName(url)),
};

/** The parsed HTTP(S) URL of a key, or null; credentials before the host never parse here. */
function parsedGhesUrl(identity: string): URL | null {
  if (identity.length > MAX_SOURCE_IDENTITY_LENGTH || !URL.canParse(identity)) return null;
  const url = new URL(identity);
  const web = url.protocol === "http:" || url.protocol === "https:";
  return web && !url.username && !url.password ? url : null;
}

/** One row's source columns in a Mappings CSV export. */
export interface ExportedSourceIdentity {
  /** The exact key, or `ref:` and the row's opaque ref. */
  sourceIdentity: string;
  /** The name for people reading the file. */
  source: string;
}

/**
 * What a Mappings CSV export writes for a stored key, the one place a key is
 * deliberately handed to an administrator. A recognized display does not
 * prove the raw text is safe: URL parsing drops dot segments, decodes
 * percent-encoding and ignores an unshown context path, any of which can hide
 * a token. So a GHES key is written exactly only when its raw text is already
 * the canonical serialization of a root provider shape built from plain
 * characters, leaving nothing in it beyond the host and the validated name.
 * Every other GHES key is written as `ref:` and the opaque ref its row already
 * has, which import resolves back to the stored key only within the same
 * target, scope and kind. The source column is the strictly validated name,
 * or the host and the unrecognized marker; no other path, query or fragment
 * text is written. Mannequin logins and IDs are validated on input, shown
 * anyway, and written as they are.
 */
export function exportedSourceIdentity(kind: string, identity: string): ExportedSourceIdentity {
  if (!isGhesKind(kind))
    return { sourceIdentity: identity, source: sourceIdentityText(kind, identity) };
  const url = parsedGhesUrl(identity);
  const shape = url ? (EXPORT_SHAPES[kind]?.(url) ?? null) : null;
  const canonical = url && `${url.origin}${url.pathname}${url.search}${url.hash}` === identity;
  const source = shape
    ? capped(shape.name)
    : url
      ? `${safeHost(url)} (${UNRECOGNIZED_IDENTITY_URL})`
      : UNRECOGNIZED_IDENTITY_URL;
  const exact = shape?.atRoot === true && canonical === true;
  return { sourceIdentity: exact ? identity : `ref:${sourceIdentityRef(kind, identity)}`, source };
}
