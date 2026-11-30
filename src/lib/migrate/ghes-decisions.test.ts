import { describe, expect, test } from "bun:test";
import { isGhesDecision, isReservedGhesLogin, suggestedSeparateName } from "./ghes-decisions";

describe("GHES decisions", () => {
  test("accepts only map and separate", () => {
    expect(["map", "separate", "rename", "merge", "", null].map(isGhesDecision)).toEqual([
      true,
      true,
      false,
      false,
      false,
      false,
    ]);
  });

  test("knows reserved logins without case, including admin and root", () => {
    expect(
      ["admin", "ROOT", "Ghost", "jsmith", "admin-bitbucket"].map(isReservedGhesLogin),
    ).toEqual([true, true, true, false, false]);
  });

  test("suggests <name>-<source> for users and teams", () => {
    expect(suggestedSeparateName("jsmith", "bitbucket", "user")).toBe("jsmith-bitbucket");
    expect(suggestedSeparateName("jsmith", "gitlab", "user")).toBe("jsmith-gitlab");
    expect(suggestedSeparateName("admin", "bitbucket", "user")).toBe("admin-bitbucket");
    expect(suggestedSeparateName("project_admin_access", "gitlab", "team")).toBe(
      "project_admin_access-gitlab",
    );
  });

  test("reduces a suggestion to characters GitHub accepts and keeps the suffix", () => {
    expect(suggestedSeparateName("j.smith@corp", "gitlab", "user")).toBe("j-smith-corp-gitlab");
    expect(suggestedSeparateName("_svc__bot.", "bitbucket", "user")).toBe("svc-bot-bitbucket");
    expect(suggestedSeparateName("Release Team", "bitbucket", "team")).toBe(
      "release-team-bitbucket",
    );
    const long = suggestedSeparateName("a".repeat(60), "bitbucket", "user");
    expect(long).toBe(`${"a".repeat(29)}-bitbucket`);
    expect(long?.length).toBe(39);
    expect(suggestedSeparateName(`${"b".repeat(28)}-x`, "bitbucket", "user")).toBe(
      `${"b".repeat(28)}-bitbucket`,
    );
    expect(suggestedSeparateName("t".repeat(120), "gitlab", "team")?.length).toBe(100);
  });

  test("suggests nothing when no usable character remains", () => {
    expect(suggestedSeparateName("...", "gitlab", "user")).toBeNull();
    expect(suggestedSeparateName("日本", "bitbucket", "team")).toBeNull();
  });
});
