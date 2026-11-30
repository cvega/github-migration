import { describe, expect, test } from "bun:test";
import { reportedEmail } from "./identity-evidence";
import { BLANK_EMAILS } from "./identity-evidence.fixture";

/** Every code point with the given Unicode property, as one-character strings. */
function codePoints(property: string): string[] {
  const has = new RegExp(`^\\p{${property}}$`, "u");
  const found: string[] = [];
  for (let point = 0; point <= 0x10ffff; point++) {
    const character = String.fromCodePoint(point);
    if (has.test(character)) found.push(character);
  }
  return found;
}

describe("a reported email", () => {
  test.each([undefined, null, ...BLANK_EMAILS])("%j is not reported", (value) => {
    expect(reportedEmail(value)).toBeNull();
  });

  test.each([
    ["Default_Ignorable_Code_Point", 4000],
    ["White_Space", 25],
    ["Control", 65],
    ["Format", 150],
    ["Mark", 2000],
    ["Private_Use", 130000],
    ["Unassigned", 500000],
    ["Surrogate", 2048],
  ])("no %s character is something to read, alone or repeated", (property, atLeast) => {
    const characters = codePoints(property);
    expect(characters.length).toBeGreaterThanOrEqual(atLeast);
    const read = characters.filter(
      (character) =>
        reportedEmail(character) !== null || reportedEmail(character.repeat(3)) !== null,
    );
    expect(read.map((character) => character.codePointAt(0)?.toString(16))).toEqual([]);
  });

  test("anything with a character to read is kept exactly as the source gave it", () => {
    for (const value of [
      "amy@corp.example",
      " amy@corp.example ",
      "Amy@Corp.Example",
      "x",
      "7",
      "@",
      "+",
      // Letters and digits of other scripts, and an address written in them.
      "é",
      "李",
      "한",
      "٣",
      "\u{1d7d8}",
      "用户@例子.中国",
      // A decomposed accent rides on a letter that can be read.
      "amélie@corp.example",
    ])
      expect(reportedEmail(value)).toBe(value);
  });

  test("an invisible character inside an address is part of the value as reported", () => {
    for (const value of [
      "amy​@corp.example",
      "﻿amy@corp.example",
      "amy@corp.example͏",
      "amy️@corpㅤ.example",
      "⠀amy@corp.example",
    ])
      expect(reportedEmail(value)).toBe(value);
  });
});
