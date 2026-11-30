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
 * behind a plain raw authority and shown as written: nothing is trimmed,
 * decoded or rebuilt. Anything else, including percent-encoding (in the host
 * too), matrix parameters or an extra segment, shows only its parsed host with
 * an unrecognized marker, never any part of its path. Forms refer to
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
 * text a token would hide in. Null unless the raw authority is itself plain,
 * so a backslash, a missing host or anything parsing would rewrite in the
 * authority never reaches a recognizer.
 */
interface RawTarget {
  segments: string[];
  query: string | null;
  fragment: string | null;
}

/**
 * A plain raw authority: an ASCII host name of letters, digits, `.` and `-`,
 * or a bracketed IPv6 literal, then an optional numeric port. Parsing decodes
 * percent escapes (`%67itlab` is `gitlab`), maps Unicode and full-width text,
 * strips tabs and newlines and drops empty credentials, so an authority with
 * any of these, or with `@`, is not plain and its URL shows only the parsed
 * host with the unrecognized marker.
 */
const RAW_AUTHORITY = "(?:[A-Za-z0-9.-]+|\\[[0-9A-Fa-f:.]+\\])(?::[0-9]{1,5})?";
const RAW_WEB_URL = new RegExp(
  `^https?://${RAW_AUTHORITY}(/[^?#]*)?(?:\\?([^#]*))?(?:#(.*))?$`,
  "is",
);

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
 * GitLab names, from its username rules and its reserved names and slug rules
 * (docs.gitlab.com/user/profile and /user/reserved_names). Every username and
 * group or subgroup slug starts and ends with a letter or digit, contains only
 * letters, digits, `_`, `.` and `-`, has no two special characters in a row,
 * and does not end with `.git` or `.atom`. Older GitLab versions accepted
 * names outside these rules (a leading `_`, a trailing `-`, `__`); the docs
 * name no exception for them, so such a name is shown by host, and its
 * decision still applies to its exact URL.
 */
const GITLAB_SLUG = /^[A-Za-z0-9](?:[A-Za-z0-9_.-]*[A-Za-z0-9])?$/;
const GITLAB_CONSECUTIVE_SPECIALS = /[_.-]{2}/;
const GITLAB_RESERVED_SUFFIX = /\.(?:git|atom)$/i;
/**
 * GitLab documents no group or subgroup length; 255, its username limit, is
 * the bound used. It documents 20 subgroup levels without saying whether the
 * top-level group counts, so at most 19 subgroups below it are recognized.
 */
const GITLAB_MAX_NAME_LENGTH = 255;
const GITLAB_MAX_SUBGROUPS = 19;

/**
 * Names reserved for top-level groups, GitLab's `PathRegex::TOP_LEVEL_ROUTES`
 * at gitlabhq d7b9a61 (lib/gitlab/path_regex.rb), which it also excludes as
 * usernames. They are compared without letter case, as its namespace route
 * regex does. The lists are each one string, so the icon generator, which
 * collects quoted names, never mistakes a route such as `dashboard` for an icon.
 */
const GITLAB_TOP_LEVEL_ROUTES = new Set(
  `- .well-known 404.html 422.html 500.html 502.html 503.html admin api
  apple-touch-icon.png assets dashboard deploy.html explore favicon.ico favicon.png
  groups health_check help import jwt login o oauth profile projects public
  robots.txt s search sitemap sitemap.xml sitemap.xml.gz slash-command-logo.png
  snippets unsubscribes uploads users v2`.split(/\s+/),
);
/**
 * Paths reserved below the top level, GitLab's `ILLEGAL_GROUP_PATH_WORDS`
 * (`PROJECT_WILDCARD_ROUTES` and `GROUP_ROUTES`) at the same commit. Its full
 * namespace regex rejects a subgroup at which one of these paths starts,
 * without letter case, so `environments` is a subgroup unless `folders`
 * follows it. A top-level group may use any of them.
 */
const GITLAB_SUBGROUP_ROUTES = `- badges blame blob builds commits create create_dir edit
  environments/folders files find_file gitlab-lfs/objects info/lfs/objects new preview
  raw refs tree update wikis`
  .split(/\s+/)
  .map((route) => route.split("/"));
/** A username cannot start with one of these routes and `.`, compared without letter case. */
const GITLAB_USERNAME_ROUTE_PREFIX =
  /^(?:admin|dashboard|explore|groups|health_check|help|projects|public|search)\./i;
/**
 * A username cannot end with `.` and a key of Rails' `Mime::EXTENSION_LOOKUP`
 * (`User.ends_with_reserved_file_extension?`): the extensions Rails 7.2.4,
 * which GitLab pins, registers, and those its config/initializers/mime_types.rb
 * adds: `diff`, `patch`, `markdown`, `md`, `mov`, `ogv` and `ico`. Rails keys
 * registered symbols such as `gzip` as well. GitLab compares with letter case;
 * this check does not, so `jon.PNG` is shown by host rather than as a name.
 */
const GITLAB_USERNAME_FILE_EXTENSIONS = `aac atom bmp css csv diff gif gz gzip html ico ics jpe
  jpeg jpg js json m4a m4v markdown md mov mp1 mp2 mp3 mp4 mpe mpeg mpg mpg4 multipart_form
  oga ogg ogv opus otf patch pdf pjpeg png rss spx svg text tif tiff ttf txt url_encoded_form
  vcf vtt webm webp woff woff2 xhtml xml yaml yml zip`.split(/\s+/);
const GITLAB_USERNAME_FILE_EXTENSION = new RegExp(
  `\\.(?:${GITLAB_USERNAME_FILE_EXTENSIONS.join("|")})$`,
  "i",
);

function isGitlabSlug(segment: string | undefined): segment is string {
  return (
    segment !== undefined &&
    segment.length <= GITLAB_MAX_NAME_LENGTH &&
    GITLAB_SLUG.test(segment) &&
    !GITLAB_CONSECUTIVE_SPECIALS.test(segment) &&
    !GITLAB_RESERVED_SUFFIX.test(segment)
  );
}

function isTopLevelRoute(segment: string): boolean {
  return GITLAB_TOP_LEVEL_ROUTES.has(segment.toLowerCase());
}

/** A username: a slug of at least 2 characters that is no top-level route or file name. */
function isGitlabUsername(segment: string | undefined): segment is string {
  return (
    isGitlabSlug(segment) &&
    segment.length >= 2 &&
    !isTopLevelRoute(segment) &&
    !GITLAB_USERNAME_ROUTE_PREFIX.test(segment) &&
    !GITLAB_USERNAME_FILE_EXTENSION.test(segment)
  );
}

/** A top-level group: a slug that is no top-level route. */
function isGitlabRootGroup(segment: string | undefined): segment is string {
  return isGitlabSlug(segment) && !isTopLevelRoute(segment);
}

/** Whether a reserved subgroup path starts at `index`, compared without letter case. */
function startsSubgroupRoute(subgroups: string[], index: number): boolean {
  return GITLAB_SUBGROUP_ROUTES.some((route) =>
    route.every((part, offset) => subgroups[index + offset]?.toLowerCase() === part),
  );
}

/** Subgroups: slugs, none of which starts a path reserved below the top level. */
function areGitlabSubgroups(subgroups: string[]): boolean {
  return subgroups.every(
    (segment, index) => isGitlabSlug(segment) && !startsSubgroupRoute(subgroups, index),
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
  if (!isGitlabUsername(login)) return null;
  return { label: login, name: login, atRoot: true };
}

/** `/groups/{group}[/{subgroup}…][/]` at the instance root, shown as the full group path. */
function gitlabGroup({ segments, query, fragment }: RawTarget): RecognizedShape | null {
  if (query !== null || fragment !== null) return null;
  const [first, root, ...subgroups] = withoutTrailingSlash(segments);
  if (first !== "groups" || subgroups.length > GITLAB_MAX_SUBGROUPS) return null;
  if (!isGitlabRootGroup(root) || !areGitlabSubgroups(subgroups)) return null;
  return { label: [root, ...subgroups].join("/"), name: subgroups.at(-1) ?? root, atRoot: true };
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

/**
 * Other exporter spellings for a decision entered on the admitted instance.
 * Compare the instance prefix as written, including port and context. BBS
 * builds team URLs (and its fallback user URL) at the root of the same origin.
 * Only plain recognized components may identify an alias.
 */
export function ghesExporterAliases(
  kind: string,
  sourceApiUrl: string,
  identity: string,
): string[] {
  const base = sourceApiUrl.replace(/\/(?:rest\/api\/1\.0|api\/v4)\/?$/, "").replace(/\/$/, "");
  if (!base || !identity.startsWith(`${base}/`)) return [];
  const origin = /^https?:\/\/[^/]+/.exec(base)?.[0];
  if (!origin) return [];
  const relative = identity.slice(base.length);
  const rootKey = origin + relative;
  const url = parsedWebUrl(identity);
  const shape = url && recognizedShape(kind, url, rootKey);
  if (!url || !shape?.atRoot || !recognizedShape(kind, url, identity)) return [];
  if (kind === "ghe-migrator:gitlab")
    return [`${base}/${shape.name}`, `${base}/users/${shape.name}`].flatMap((user) => [
      user,
      `${user}/`,
    ]);
  if (kind === "ghe-migrator:bitbucket-server:team") return [rootKey];
  if (kind === "ghe-migrator:bitbucket-server")
    return [base, origin].flatMap((prefix) => [
      `${prefix}/users/${shape.name}`,
      `${prefix}/users/${shape.name}/`,
    ]);
  const group = `${base}/groups/${shape.label}`;
  return [group, `${group}/`];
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
