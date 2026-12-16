import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";

export function seedOperators(ownedImport: false | "owned-import" | "stopped-import" | "review-import" | "unmapped-import" | "archive-import" | "archive-team" = false) {
  const suffix = randomBytes(4).toString("hex").toUpperCase();
  const password = randomBytes(16).toString("hex");
  const fixture = fileURLToPath(new URL("./portal-users.ts", import.meta.url));
  execFileSync("bun", [fixture, suffix, ...(ownedImport ? [ownedImport] : [])], { env: {
    ...process.env, GHES_TARGET_ID: "enterprise", GHES_TARGET_URL: "https://ghes.example/api/v3", GHES_TARGET_ORGS: "", BITBUCKET_SOURCE_URL: "https://bitbucket.invalid",
    BITBUCKET_SOURCE_PROJECTS: "", GHEC_TARGET_ORGS: "test-target-org", PORTAL_TEST_PASSWORD: password,
  } });
  return {suffix,password};
}
