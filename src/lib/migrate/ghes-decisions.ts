import { BITBUCKET_CLOUD_API_URL } from "$lib/source/editions";

/** Explicit GHES actions for people and teams. */
export const GHES_DECISIONS = ["map", "separate", "create"] as const;
export type GhesDecision = (typeof GHES_DECISIONS)[number];

/** The ASCII parameterization used in exporter team URLs and GHES team slugs. */
export function teamSlug(name: string): string {
  return name
    .replace(/[^a-z0-9_-]+/gi, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .toLowerCase();
}

/** Import uses the exported team slug; ghe-migrator cannot rename teams. */
export function exportedTeamSlug(
  sourceName: string,
  sourceKind: string,
  sourceApi: string,
): string {
  const groupPath =
    sourceKind.includes(":gitlab") ||
    URL.parse(sourceApi)?.origin === new URL(BITBUCKET_CLOUD_API_URL).origin;
  const name = groupPath ? (sourceName.split("/").at(-1) ?? "") : sourceName;
  // Only offer a destination when this ASCII rule can reproduce it exactly.
  return /^[\x20-\x7e]+$/.test(name) ? teamSlug(name) : "";
}

export function isGhesDecision(value: unknown): value is GhesDecision {
  return GHES_DECISIONS.some((decision) => decision === value);
}

/** Whether identities of this source kind may be kept separate: GHES users only, never teams. */
export function canKeepSeparate(sourceKind: string): boolean {
  return sourceKind === "ghe-migrator:bitbucket-server" || sourceKind === "ghe-migrator:gitlab";
}

/**
 * Whether a decision for this source kind applies to the whole GHES instance.
 * A person has one account per instance, so a GHES user decision covers every
 * organization on it. A team merge grants access inside one organization, and
 * GHEC mannequins belong to one organization, so those stay per organization.
 */
export function isInstanceWideDecision(sourceKind: string): boolean {
  return canKeepSeparate(sourceKind);
}

/**
 * Logins GitHub reserves, which GHES never lets an import create. A source
 * person with one of these logins can only be mapped or kept separate, and a
 * kept-separate login cannot be one. ghe-migrator also reports such a person
 * as a conflict, which is what stops an import; this list names the cause.
 */
// One string rather than a list of literals, so the icon generator, which
// collects quoted names, never mistakes a login such as dashboard for an icon.
const RESERVED_LOGINS = new Set(
  `about account admin administrator api blog contact dashboard enterprise enterprises
  explore features ghost github help join login logout marketplace new notifications
  organizations orgs root search security sessions settings setup signup site staff
  stafftools support system users`.split(/\s+/),
);

/** Whether GitHub reserves this login; logins compare without case. */
export function isReservedGhesLogin(login: string): boolean {
  return RESERVED_LOGINS.has(login.toLowerCase());
}

const MAX_LOGIN_LENGTH = 39;

/**
 * The suggested login for keeping a user separate: `<name>-<source>`, such as
 * `jsmith-bitbucket`, reduced to characters GitHub accepts and shortened so the
 * suffix always fits. Null when nothing usable remains. It is only a
 * suggestion the administrator can change; it never decides.
 */
export function suggestedSeparateLogin(
  name: string,
  source: "bitbucket" | "gitlab",
): string | null {
  const base = name
    .replace(/[^A-Za-z0-9-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^[-_]+|-+$/g, "");
  const stem = base.slice(0, MAX_LOGIN_LENGTH - source.length - 1).replace(/-+$/, "");
  return stem ? `${stem}-${source}` : null;
}
