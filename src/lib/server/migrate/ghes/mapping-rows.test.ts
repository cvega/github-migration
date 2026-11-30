/**
 * Characterizes how ghe-migrator CSV records are read: required values, and the
 * audit's own column order, which approved records are written back in.
 */
import { describe, expect, test } from "bun:test";
import {
  approvedBitbucketRecords,
  countGhesAuditFailures,
  getGhesIdentityConflicts,
} from "./mapping";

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
      new Map([["https://old/users/amy", "amy"]]),
      new Map([["https://old/groups/a", "team-a"]]),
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
      "https://s/users/u4?t=x#f",
    ]);
    expect(getGhesIdentityConflicts(csv, "team")).toEqual(["https://s/groups/t1"]);
  });
});
