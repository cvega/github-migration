/**
 * Characterizes how ghe-migrator CSV records are read: required values, and the
 * audit's own column order, which approved records are written back in.
 */
import { describe, expect, test } from "bun:test";
import { parse } from "csv-parse/sync";
import type { GhesDecision } from "$lib/migrate/ghes-decisions";
import {
  approvedBitbucketRecords,
  checkGhesRows,
  countGhesAuditFailures,
  getGhesIdentityConflicts,
  MalformedGhesRow,
} from "./mapping";

/** Approved decisions for the given exact keys; `map` unless a test keeps one separate. */
function mapped(
  entries: [string, string][],
  decision: GhesDecision = "map",
): Map<string, { target: string; decision: GhesDecision }> {
  return new Map(entries.map(([key, target]) => [key, { target, decision }]));
}

describe("ghe-migrator CSV records", () => {
  test("writes approved records back verbatim in the audit's own column order", () => {
    const csv =
      "﻿source_url, notes ,model_name,target_url,state\n" +
      "https://old/org, kept ,organization,,pending\n" +
      "https://old/org/repo,,repository,,pending\n" +
      "https://old/users/amy,,user,,pending\n" +
      "https://old/users/bob,,user,,pending\n" +
      "https://old/groups/a,,team,,pending\n";
    const output = approvedBitbucketRecords(
      csv,
      mapped([["https://old/users/amy", "amy"]]),
      mapped([["https://old/groups/a", "team-a"]]),
    );
    expect(output).toBe(
      // Columns that are never compared are passed back exactly as GHES wrote them.
      "source_url, notes ,model_name,target_url,state\n" +
        "https://old/org, kept ,organization,,pending\n" +
        "https://old/org/repo,,repository,,pending\n" +
        "https://old/users/amy,,user,,pending\n" +
        "https://old/groups/a,,team,,pending\n",
    );
    expect(() => approvedBitbucketRecords(csv.split("\n")[0] ?? "", new Map(), new Map())).toThrow(
      "GHES mapping audit returned no repository",
    );
  });

  test("requires a model and source URL on every record", () => {
    const header = "model_name,source_url,target_url\n";
    expect(() => countGhesAuditFailures(`${header}repository,,x\n`)).toThrow(
      "ghe-migrator CSV is missing required mapping columns",
    );
    // The post-import failure count compares nothing, so a padded row is still counted, never trimmed away.
    expect(countGhesAuditFailures(`${header} ,a,x\n`)).toBe(1);
    expect(() => getGhesIdentityConflicts(`${header} ,a,x\n`, "user")).toThrow(
      "Malformed ghe-migrator output record 1 for unknown record type: model_name has whitespace at the start or end.",
    );
    expect(countGhesAuditFailures(`${header}repository,a,\n`)).toBe(1);
    expect(countGhesAuditFailures("  \n")).toBe(0);
    // Keys are exact reported URLs; credentials in the authority or a non-URL have none.
    const csv = `${header}user,https://s/users/u1,\nteam,https://s/groups/t1,\nuser,https://inert:x@s/users/u2,x\nuser,https://s/users/u4?t=x#f,x\nuser,u3,\n`;
    expect(getGhesIdentityConflicts(csv, "user")).toEqual([
      "https://s/users/u1",
      "https://inert:x@s/users/u2",
      "https://s/users/u4?t=x#f",
      "u3",
    ]);
    expect(getGhesIdentityConflicts(csv, "team")).toEqual(["https://s/groups/t1"]);
  });

  test("refuses output with an unpaired surrogate before csv-parse can rewrite it", () => {
    const header = "model_name,source_url,target_url\n";
    // csv-parse itself replaces a lone surrogate with U+FFFD, so the field check alone is too late.
    expect(parse(`${header}user,https://s/users/a\uD800,\n`, { columns: true })).toEqual([
      { model_name: "user", source_url: "https://s/users/a\uFFFD", target_url: "" },
    ]);
    for (const [csv, source] of [
      [`${header}user,https://s/users/inert-marker\uD800,\n`, "conflicts"],
      [`${header}user,https://s/users/u1,https://t/inert-marker\uDC00\n`, "mapping records"],
    ] as const) {
      let message = "";
      try {
        checkGhesRows(csv, source, "ghe-migrator:gitlab");
      } catch (error) {
        expect(error).toBeInstanceOf(MalformedGhesRow);
        message = (error as Error).message;
      }
      expect(message).toBe(
        `Malformed ghe-migrator ${source} output: its text has malformed Unicode.`,
      );
    }
    expect(() =>
      getGhesIdentityConflicts(`${header}user,https://s/users/a\uDE00\uD83D,\n`, "user"),
    ).toThrow("Malformed ghe-migrator output: its text has malformed Unicode.");
    // A valid pair and an authentic U+FFFD are exact text.
    expect(
      getGhesIdentityConflicts(`${header}user,https://s/users/j\uD83D\uDE00\uFFFDrg,\n`, "user"),
    ).toEqual(["https://s/users/j\uD83D\uDE00\uFFFDrg"]);
  });
});
