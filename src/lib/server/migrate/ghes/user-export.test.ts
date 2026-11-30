import { describe, expect, test } from "bun:test";
import { GhesUserExportError, parseGhesUserExport } from "./user-export";

describe("GHES user export", () => {
  test("reads logins and emails by position when the export has no header", () => {
    const csv =
      "jsmith,jsmith@corp.example,user,2,1,4,active,203.0.113.7,2024-01-01\n" +
      "ghost-user,,user,0,0,0,suspended,,2023-06-01\n";
    expect(parseGhesUserExport(csv)).toEqual([
      { login: "jsmith", email: "jsmith@corp.example" },
      { login: "ghost-user", email: null },
    ]);
  });

  test("reads the columns a header names, wherever they are", () => {
    const csv =
      "created_at,id,login,email,role\n" +
      "2024-01-01 00:00:00 UTC,7,JSmith,J.Smith@Corp.Example,admin\n";
    expect(parseGhesUserExport(csv)).toEqual([{ login: "JSmith", email: "J.Smith@Corp.Example" }]);
  });

  test("treats a cell without an address as no email, never as an email", () => {
    expect(parseGhesUserExport("jsmith,none,user\n")).toEqual([{ login: "jsmith", email: null }]);
  });

  test.each([
    ["an empty export", "", "GHES user export listed no users"],
    ["a header and nothing else", "login,email\n", "GHES user export listed no users"],
    [
      "a header without an email column",
      "login,role\njsmith,user\n",
      "GHES user export has no email column",
    ],
    [
      "a first column that is not a login",
      "2024-01-01 00:00:00 UTC,7,jsmith,jsmith@corp.example\n",
      "GHES user export row 1 has no valid login",
    ],
    ["text that is not CSV", 'jsmith,"unterminated\n', "GHES user export is not valid CSV"],
  ])("refuses %s rather than report no conflicts", (_name, csv, message) => {
    expect(() => parseGhesUserExport(csv)).toThrow(new GhesUserExportError(message));
  });

  test("a refusal names the row by number and never quotes it", () => {
    const secret = "inert-marker-value";
    let message = "";
    try {
      parseGhesUserExport(`jsmith,a@b.example\n${secret} with spaces,x@y.example\n`);
    } catch (error) {
      message = error instanceof Error ? error.message : "";
    }
    expect(message).toBe("GHES user export row 2 has no valid login");
    expect(message).not.toContain(secret);
  });
});
