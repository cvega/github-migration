import { createHash } from "node:crypto";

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
 * The display is built only from raw, validated components of known Bitbucket
 * and GitLab user and group URL shapes, checked against the key's exact text
 * and shown as written: nothing is trimmed, decoded or rebuilt. Anything else,
 * including percent-encoding, matrix parameters or an extra segment, shows only its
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

/**
 * A recognized source URL: the text shown for it, the plain login or group
 * name within that text, and whether its path is the provider shape at the
 * instance root (a Bitbucket Data Center context path is not).
 */
interface RecognizedShape {
  label: string;
  name: string;
  atRoot: boolean;
}

/**
 * The raw path segments, query and fragment of a URL, exactly as written,
 * split at the first `?` and `#`. A display component is always a substring
 * of this raw text, never anything URL parsing produced: parsing drops dot
 * segments (even encoded ones), tabs, newlines and an empty query, and reads
 * `\` as `/`, so the parsed path can differ from the stored key in exactly the
 * text a token would hide in. Null without a plain `http(s)://`
 * authority, so a backslash or a missing host never reaches a recognizer.
 */
interface RawTarget {
  segments: string[];
  query: string | null;
  fragment: string | null;
}

const RAW_WEB_URL = /^https?:\/\/[^/?#\\]+(\/[^?#]*)?(?:\?([^#]*))?(?:#(.*))?$/is;

/** The raw target of a URL, for recognizing a provider shape without parsing it. */
export function rawUrlTarget(value: string): RawTarget | null {
  const match = RAW_WEB_URL.exec(value);
  if (!match) return null;
  return {
    segments: match[1] === undefined ? [] : match[1].slice(1).split("/"),
    query: match[2] ?? null,
    fragment: match[3] ?? null,
  };
}

/** The segments without one trailing slash, which a user or GitLab group URL may end with. */
function withoutTrailingSlash(segments: string[]): string[] {
  return segments.length > 1 && segments.at(-1) === "" ? segments.slice(0, -1) : segments;
}

/**
 * Raw component allowlists. Each admits only characters a URL carries
 * unencoded and without meaning, so nothing is decoded to show it: percent
 * escapes, `+`, matrix parameters (`;`, `=`), `:` and other delimiters, spaces
 * and non-ASCII text make the whole URL unrecognized. A provider name outside
 * these sets is still a valid key; it is only shown by host.
 *
 * Bitbucket Data Center (`ApplicationUser`, `Project` constants): a user slug
 * is at most 127 characters and must be URL-encoded where used; a project key
 * matches `[a-zA-Z][a-zA-Z0-9_-]*` and is at most 128 characters. Bitbucket
 * documents no group-name characters, and its user directories keep names of
 * at most 255 characters.
 */
const BITBUCKET_SLUG = /^[A-Za-z0-9._~@-]{1,127}$/;
const BITBUCKET_PROJECT_KEY = /^[A-Za-z][A-Za-z0-9_-]{0,127}$/;
const BITBUCKET_GROUP = /^[A-Za-z0-9._~@-]{1,255}$/;
/** A context path segment is never shown, but must be just as plain. */
const CONTEXT_SEGMENT = /^[A-Za-z0-9._~-]{1,255}$/;
/** `.` and `..` are dot segments that parsing removes, so no plain name is only dots. */
const DOTS_ONLY = /^\.+$/;

function isPlain(pattern: RegExp, value: string | null | undefined): value is string {
  return value !== null && value !== undefined && pattern.test(value) && !DOTS_ONLY.test(value);
}

/**
 * GitLab usernames and group or subgroup paths: letters, digits, `_`, `-` and
 * `.`, at most 255 characters, not starting with `-` or `.`, and not ending
 * with `.`, `.git` or `.atom`. A username has at least 2 characters. GitLab
 * also refuses consecutive special characters in new names, but still serves
 * older ones, so that rule is not applied.
 */
const GITLAB_PATH = /^[A-Za-z0-9_](?:[A-Za-z0-9_.-]{0,253}[A-Za-z0-9_-])?$/;
const GITLAB_RESERVED_SUFFIX = /\.(?:git|atom)$/i;
const GITLAB_RESERVED = new Set(["groups", "users", "api", "-", "explore", "help", "projects"]);

function isGitlabPath(segment: string | undefined): segment is string {
  return (
    segment !== undefined &&
    GITLAB_PATH.test(segment) &&
    !GITLAB_RESERVED_SUFFIX.test(segment) &&
    !GITLAB_RESERVED.has(segment)
  );
}

/** `[/{context}…]/users/{slug}[/]`; Bitbucket Data Center may serve under a context path. */
function bitbucketUser({ segments, query, fragment }: RawTarget): RecognizedShape | null {
  if (query !== null || fragment !== null) return null;
  const path = withoutTrailingSlash(segments);
  const slug = path.at(-1);
  const context = path.slice(0, -2);
  if (path.at(-2) !== "users" || !isPlain(BITBUCKET_SLUG, slug)) return null;
  if (!context.every((segment) => isPlain(CONTEXT_SEGMENT, segment))) return null;
  return { label: slug, name: slug, atRoot: context.length === 0 };
}

/** `[/{context}…]/admin/groups/view?name={group}#{PROJECT}` → `PROJECT / group`. */
function bitbucketGroup({ segments, query, fragment }: RawTarget): RecognizedShape | null {
  const context = segments.slice(0, -3);
  if (segments.length < 3 || segments.slice(-3).join("/") !== "admin/groups/view") return null;
  if (!context.every((segment) => isPlain(CONTEXT_SEGMENT, segment))) return null;
  const group = query?.startsWith("name=") ? query.slice("name=".length) : null;
  if (!isPlain(BITBUCKET_GROUP, group) || !isPlain(BITBUCKET_PROJECT_KEY, fragment)) return null;
  return { label: `${fragment} / ${group}`, name: group, atRoot: context.length === 0 };
}

/** `/{username}[/]` or `/users/{username}[/]` at the instance root. */
function gitlabUser({ segments, query, fragment }: RawTarget): RecognizedShape | null {
  if (query !== null || fragment !== null) return null;
  const path = withoutTrailingSlash(segments);
  const login =
    path.length === 2 && path[0] === "users" ? path[1] : path.length === 1 ? path[0] : undefined;
  if (!isGitlabPath(login) || login.length < 2) return null;
  return { label: login, name: login, atRoot: true };
}

/** `/groups/{group}[/{subgroup}…][/]` at the instance root, shown as the full group path. */
function gitlabGroup({ segments, query, fragment }: RawTarget): RecognizedShape | null {
  if (query !== null || fragment !== null) return null;
  const [first, ...path] = withoutTrailingSlash(segments);
  if (first !== "groups" || path.length === 0 || path.length > 20) return null;
  if (!path.every(isGitlabPath)) return null;
  return { label: path.join("/"), name: path.at(-1)!, atRoot: true };
}

const RECOGNIZERS: Record<string, (target: RawTarget) => RecognizedShape | null> = {
  "ghe-migrator:bitbucket-server": bitbucketUser,
  "ghe-migrator:bitbucket-server:team": bitbucketGroup,
  "ghe-migrator:gitlab": gitlabUser,
  "ghe-migrator:gitlab:team": gitlabGroup,
};

/** The parsed HTTP(S) URL of a value, or null; it supplies only the host shown. */
function parsedWebUrl(value: string): URL | null {
  if (value.length > MAX_SOURCE_IDENTITY_LENGTH || !URL.canParse(value)) return null;
  const url = new URL(value);
  return url.protocol === "http:" || url.protocol === "https:" ? url : null;
}

/**
 * The recognized shape of a value for its kind, read from its raw text. A URL
 * with credentials, an unknown kind, any component outside its allowlist, an
 * unexpected segment, query or fragment, or a name longer than a display line
 * is unrecognized, rather than shown trimmed, decoded or cut short.
 */
function recognizedShape(kind: string, url: URL, value: string): RecognizedShape | null {
  if (url.username || url.password) return null;
  const target = rawUrlTarget(value);
  const shape = target ? (RECOGNIZERS[kind]?.(target) ?? null) : null;
  return shape && shape.label.length <= MAX_DISPLAY_LENGTH ? shape : null;
}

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
  const url = parsedWebUrl(value);
  if (!url) return { label: UNRECOGNIZED_IDENTITY_URL, recognized: false };
  const shape = recognizedShape(kind, url, value);
  return shape
    ? { label: shape.label, recognized: true }
    : { label: safeHost(url), recognized: false };
}

/**
 * The plain source login or group name of a recognized GHES source URL: the
 * username of a user, the group name of a Bitbucket group, or the last path
 * part of a GitLab group. Null for anything unrecognized. It is one of the
 * same raw validated components as the display, so it is safe to show and
 * suggest from.
 */
export function ghesSourceName(kind: string, value: string): string | null {
  const url = parsedWebUrl(value);
  return url ? (recognizedShape(kind, url, value)?.name ?? null) : null;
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
 * prove the whole key is safe to write: it leaves out a Bitbucket context
 * path, and URL parsing lowercases the host and drops a default port, empty
 * credentials or an empty query, any of which can hide a token in text the
 * page never shows. So a GHES key is written exactly only when its raw text is
 * a recognized root provider shape and already its own canonical
 * serialization, leaving nothing in it beyond the host and the validated
 * name. Every other GHES key is written as `ref:` and the opaque ref its row
 * already has, which import resolves back to the stored key only within the
 * same target, scope and kind. The source column is the same safe text as
 * everywhere else: the recognized name, or the host and the unrecognized
 * marker. Mannequin logins and IDs are validated on input, shown anyway, and
 * written as they are.
 */
export function exportedSourceIdentity(kind: string, identity: string): ExportedSourceIdentity {
  const source = sourceIdentityText(kind, identity);
  if (!isGhesKind(kind)) return { sourceIdentity: identity, source };
  const url = parsedWebUrl(identity);
  const shape = url ? recognizedShape(kind, url, identity) : null;
  const canonical = url && `${url.origin}${url.pathname}${url.search}${url.hash}` === identity;
  const exact = shape?.atRoot === true && canonical === true;
  const sourceIdentity = exact ? identity : `ref:${sourceIdentityRef(kind, identity)}`;
  return { sourceIdentity, source };
}
