/**
 * What an administrator decides for a user or team that already exists on a
 * GHES target, shared by the Mappings page and the server. `map` attributes a
 * user to an existing account or merges a team into an existing team;
 * `separate` keeps it apart under a new login or slug, which ghe-migrator
 * applies as a `rename` (a new suspended user, or a new team).
 */
export const GHES_DECISIONS = ["map", "separate"] as const;
export type GhesDecision = (typeof GHES_DECISIONS)[number];

export function isGhesDecision(value: unknown): value is GhesDecision {
  return GHES_DECISIONS.some((decision) => decision === value);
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
const MAX_TEAM_SLUG_LENGTH = 100;

/**
 * The suggested login or slug for keeping `name` separate: `<name>-<source>`,
 * such as `jsmith-bitbucket`, reduced to characters GitHub accepts and
 * shortened so the suffix always fits. Null when nothing usable remains.
 * It is only a suggestion the administrator can change; it never decides.
 */
export function suggestedSeparateName(
  name: string,
  source: "bitbucket" | "gitlab",
  kind: "user" | "team",
): string | null {
  const allowed = kind === "user" ? /[^A-Za-z0-9-]+/g : /[^a-z0-9_-]+/g;
  const base = (kind === "user" ? name : name.toLowerCase())
    .replace(allowed, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^[-_]+|-+$/g, "");
  const limit = (kind === "user" ? MAX_LOGIN_LENGTH : MAX_TEAM_SLUG_LENGTH) - source.length - 1;
  const stem = base.slice(0, limit).replace(/-+$/, "");
  return stem ? `${stem}-${source}` : null;
}
