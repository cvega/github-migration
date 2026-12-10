import { describe, expect, test } from "bun:test";
import { isGhesDecision, isInstanceWideDecision, isReservedGhesLogin } from "./ghes-decisions";

describe("GHES decisions", () => {
  test("accepts only map and create", () => {
    expect(["map", "create", "separate", "rename", "merge", "", null].map(isGhesDecision)).toEqual([
      true,
      true,
      false,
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

  test("scopes only GHES user decisions to the instance", () => {
    expect(
      [
        "ghe-migrator:bitbucket-server",
        "ghe-migrator:gitlab",
        "ghe-migrator:bitbucket-server:team",
        "ghe-migrator:gitlab:team",
        "mannequin-login",
        "mannequin-id",
      ].map(isInstanceWideDecision),
    ).toEqual([true, true, false, false, false, false]);
  });
});
