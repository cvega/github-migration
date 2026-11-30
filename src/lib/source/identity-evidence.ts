/**
 * What a source reports about the users and groups one repository brings to a
 * GHES import, in one provider-neutral shape. Each provider client fills it
 * from its own API; a field the source did not report stays null and is
 * missing evidence, never a measured "no".
 */

/** Whether a source account is active, with the source's own word when it is not. */
export type SourceAccountState = { active: true } | { active: false; word: string };

export interface SourceUserEvidence {
  email: string | null;
  state: SourceAccountState | null;
  /** True for a bot or service account, false for a person. */
  bot: boolean | null;
}

/**
 * Symbols Unicode defines as drawn with no ink but gives no property for:
 * braille pattern blank, the object replacement character, and the musical
 * null notehead. Every other blank character is excluded by a property below.
 */
const BLANK_SYMBOL = /[⠀￼\u{1D159}]/u.source;

/**
 * A character there is something to read in: a letter, digit, punctuation mark
 * or symbol that a renderer draws. The rule names what can be read instead of
 * listing what cannot, so a kind of character it does not name is a missing
 * email, never an address. That leaves out whitespace, controls and format
 * characters, a mark with no letter under it, and private-use, unassigned and
 * surrogate code points. Default_Ignorable_Code_Point is excluded by name
 * because it crosses those categories: the Hangul fillers are letters.
 */
const READABLE = new RegExp(
  `(?!\\p{Default_Ignorable_Code_Point}|${BLANK_SYMBOL})[\\p{L}\\p{N}\\p{P}\\p{S}]`,
  "u",
);

/**
 * The email one side reported, exactly as given, or null when there is nothing
 * to read in it. An API or an export can return an empty, whitespace-only or
 * invisible value for an account without an email. That is a missing email,
 * not an address: two such values must never compare as the same one, and one
 * beside a real address is not a differing one. A value with anything to read
 * is returned unchanged, invisible characters included.
 */
export function reportedEmail(value: string | null | undefined): string | null {
  return value && READABLE.test(value) ? value : null;
}

export interface SourceUser extends SourceUserEvidence {
  /** The exact URL the archive reports for this user, which is its mapping key. */
  key: string;
  /** The login GHES would import the user under. */
  login: string;
  /** The provider's own ID for this account, used to read the evidence a listing leaves out. */
  sourceId: string;
}

export interface SourceGroup {
  /** The exact URL the archive reports for this group. */
  key: string;
  /** The group name GHES would turn into a team. */
  name: string;
}

export interface SourceIdentities {
  users: SourceUser[];
  groups: SourceGroup[];
  /** False when a listing was cut short or refused, so some names may be missing. */
  complete: boolean;
}

/** Reads the names one repository brings, with whatever evidence the listings carry. */
export interface SourceIdentityCollector {
  list(repository: string, signal?: AbortSignal): Promise<SourceIdentities>;
  /**
   * Evidence the listing leaves out for one user. It is asked only for a user
   * whose login already exists on GHES, so a large source costs few requests.
   */
  complete(user: SourceUser, signal?: AbortSignal): Promise<SourceUser>;
}
