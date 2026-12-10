import { BITBUCKET_CLOUD_API_URL } from "$lib/source/editions";

/** Explicit GHES actions for people and teams. */
export const GHES_DECISIONS = ["map", "create"] as const;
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

/**
 * Whether a decision for this source kind applies to the whole GHES instance.
 * A person has one account per instance, so a GHES user decision covers every
 * organization on it. A team merge grants access inside one organization, and
 * GHEC mannequins belong to one organization, so those stay per organization.
 */
export function isInstanceWideDecision(sourceKind: string): boolean {
  return sourceKind === "ghe-migrator:bitbucket-server" || sourceKind === "ghe-migrator:gitlab";
}

/** Logins reserved on GHES can require an explicit conflict decision. */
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
