import { describe, expect, test } from "bun:test";
import { reportedEmail } from "./identity-evidence";

describe("a reported email", () => {
  test.each([undefined, null, "", " ", "\t", " \r\n ", " ", "　", "​", "﻿"])(
    "%j is not reported",
    (value) => {
      expect(reportedEmail(value)).toBeNull();
    },
  );

  test("anything with a character to read is kept exactly as the source gave it", () => {
    for (const value of ["amy@corp.example", " amy@corp.example ", "Amy@Corp.Example", "x"])
      expect(reportedEmail(value)).toBe(value);
  });
});
