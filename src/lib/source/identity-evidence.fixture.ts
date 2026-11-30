/**
 * Test fixture: email values with nothing to read in them. An API or an export
 * that returns one has reported no email. The classifier, the collectors and
 * the edition tests all read this one list, so a value is never blank to one
 * layer and an address to another.
 */

/** Empty, or only whitespace. */
const WHITESPACE = ["", " ", "   ", "\t", " \r\n ", " ", "　"];

/** Invisible format characters: soft hyphen, Arabic letter mark, zero widths, byte order mark, tags. */
const FORMAT = ["­", "؜", "​", "﻿", "​ ⁠", "\u{1d173}", "\u{e0001}"];

/**
 * Characters Unicode marks Default_Ignorable_Code_Point that are neither
 * whitespace nor format characters. A renderer draws nothing for them, yet
 * their general categories are a mark, a letter, or not assigned at all.
 */
const DEFAULT_IGNORABLE = [
  "͏", // combining grapheme joiner, a mark
  "឴", // Khmer inherent vowel, a mark
  "᠋", // Mongolian free variation selector, a mark
  "️", // variation selector 16, a mark
  "\u{e0100}", // variation selector 17, a mark outside the basic plane
  "ᅟ", // Hangul choseong filler, a letter
  "ᅠ", // Hangul jungseong filler, a letter
  "ㅤ", // Hangul filler, a letter
  "ﾠ", // halfwidth Hangul filler, a letter
  "⁥", // reserved, not assigned
  "￰", // reserved, not assigned
  "\u{e0fff}", // reserved, not assigned, outside the basic plane
];

/** Symbols Unicode defines as drawn with no ink, though no property says so. */
const BLANK_SYMBOLS = ["⠀", "\u{1d159}", "￼"];

/** Several kinds together are still nothing to read. */
const MIXED = ["͏️", " ㅤ\t", "​͏\u{e0100}", "⠀ ﾠ"];

export const BLANK_EMAILS = [
  ...WHITESPACE,
  ...FORMAT,
  ...DEFAULT_IGNORABLE,
  ...BLANK_SYMBOLS,
  ...MIXED,
];
