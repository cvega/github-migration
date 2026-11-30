import { describe, expect, test } from "bun:test";
import {
  canKeepSeparate,
  isGhesDecision,
  isReservedGhesLogin,
  suggestedSeparateLogin,
} from "./ghes-decisions";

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

  test("lets only GHES users be kept separate, never teams or mannequins", () => {
    expect(
      [
        "ghe-migrator:bitbucket-server",
        "ghe-migrator:gitlab",
        "ghe-migrator:bitbucket-server:team",
        "ghe-migrator:gitlab:team",
        "mannequin-login",
        "mannequin-id",
      ].map(canKeepSeparate),
    ).toEqual([true, true, false, false, false, false]);
  });

  test("suggests <name>-<source> for a user", () => {
    expect(suggestedSeparateLogin("jsmith", "bitbucket")).toBe("jsmith-bitbucket");
    expect(suggestedSeparateLogin("jsmith", "gitlab")).toBe("jsmith-gitlab");
    expect(suggestedSeparateLogin("admin", "bitbucket")).toBe("admin-bitbucket");
  });

  test("reduces a suggestion to characters GitHub accepts and keeps the suffix", () => {
    expect(suggestedSeparateLogin("j.smith@corp", "gitlab")).toBe("j-smith-corp-gitlab");
    expect(suggestedSeparateLogin("_svc__bot.", "bitbucket")).toBe("svc-bot-bitbucket");
    const long = suggestedSeparateLogin("a".repeat(60), "bitbucket");
    expect(long).toBe(`${"a".repeat(29)}-bitbucket`);
    expect(long?.length).toBe(39);
    expect(suggestedSeparateLogin(`${"b".repeat(28)}-x`, "bitbucket")).toBe(
      `${"b".repeat(28)}-bitbucket`,
    );
  });

  test("suggests nothing when no usable character remains", () => {
    expect(suggestedSeparateLogin("...", "gitlab")).toBeNull();
    expect(suggestedSeparateLogin("日本", "bitbucket")).toBeNull();
  });
});
