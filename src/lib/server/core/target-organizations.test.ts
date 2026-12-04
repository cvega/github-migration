import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import {
  credentialAdministrationError,
  pickerTarget,
  targetAdministrationError,
  targetOrganizationPage,
} from "./target-organizations";
import { requireMigrationTargetProfile } from "./targets";

const settings = {
  GHEC_TARGET_URL: "https://api.fixture.ghe.com",
  GHEC_TARGET_TOKEN: "unit-target",
  GHEC_TARGET_ORGS: "",
  GHEC_TARGET_APP_ID: "",
  GHEC_TARGET_APP_PRIVATE_KEY: "",
  GHEC_TARGET_APP_INSTALLATION_ID: "",
  GHES_TARGET_URL: "https://server.invalid",
  GHES_TARGET_TOKEN: "unit-server",
  GHES_TARGET_ID: "server",
  GHES_TARGET_ORGS: "",
};
let saved: NodeJS.ProcessEnv;
beforeEach(() => {
  saved = { ...process.env };
  Object.assign(process.env, settings);
});
afterEach(() => {
  for (const key of Object.keys(settings)) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

test("picker pages active owner memberships on the selected GHE.com API", async () => {
  const remote = spyOn(globalThis, "fetch").mockImplementation((async (url, init) => {
    expect(new URL(String(url)).origin).toBe(settings.GHEC_TARGET_URL);
    expect(new Headers(init?.headers).get("authorization")).toContain("unit-target");
    return new URL(String(url)).searchParams.get("page") === "1"
      ? Response.json([{ role: "member", organization: { login: "other" } }], {
          headers: {
            "x-oauth-scopes": "admin:org",
            link: '<https://api.fixture.ghe.com/user/memberships/orgs?page=2>; rel="next"',
          },
        })
      : Response.json(
          ["owned", "GitHub", "ACTIONS"].map((login) => ({
            state: "active",
            role: "admin",
            organization: { login },
          })),
          {
            headers: { "x-oauth-scopes": "repo, admin:org" },
          },
        );
  }) as typeof fetch);
  try {
    expect((await pickerTarget(requireMigrationTargetProfile())).organizations).toEqual(["owned"]);
    expect(remote).toHaveBeenCalledTimes(2);
  } finally {
    remote.mockRestore();
  }
});

test("explicit scope populates the picker and refuses other organizations without a provider call", async () => {
  process.env.GHEC_TARGET_ORGS = "allowed";
  const remote = spyOn(globalThis, "fetch");
  try {
    const target = requireMigrationTargetProfile();
    expect((await pickerTarget(target)).organizations).toEqual(["allowed"]);
    expect(await targetOrganizationPage(target, 0, new AbortController().signal)).toEqual({
      organizations: ["allowed"],
      next: null,
    });
    expect(await targetAdministrationError({ targetOrg: "other" })).toContain("not configured");
    expect(remote).not.toHaveBeenCalled();
  } finally {
    remote.mockRestore();
  }
});

test("checks the configured installation account, suspension and write permission even for empty organizations", async () => {
  Object.assign(process.env, {
    GHEC_TARGET_APP_ID: "17",
    GHEC_TARGET_APP_INSTALLATION_ID: "19",
    GHEC_TARGET_APP_PRIVATE_KEY: generateKeyPairSync("rsa", { modulusLength: 2048 })
      .privateKey.export({ format: "pem", type: "pkcs8" })
      .toString(),
  });
  let permission: string | undefined = "write";
  let suspendedAt: string | null = null;
  const remote = spyOn(globalThis, "fetch").mockImplementation((async (url) => {
    expect(String(url)).toBe("https://api.fixture.ghe.com/app/installations/19");
    return Response.json({
      suspended_at: suspendedAt,
      target_type: "Organization",
      account: { login: "installed" },
      permissions: { organization_administration: permission },
    });
  }) as typeof fetch);
  try {
    expect((await pickerTarget(requireMigrationTargetProfile())).organizations).toEqual([
      "installed",
    ]);
    expect(
      await credentialAdministrationError(requireMigrationTargetProfile(), "INSTALLED"),
    ).toBeNull();
    expect(
      await credentialAdministrationError(requireMigrationTargetProfile(), "different"),
    ).toContain("different");
    suspendedAt = "2026-01-01T00:00:00Z";
    expect(
      await credentialAdministrationError(requireMigrationTargetProfile(), "installed"),
    ).toContain("installed");
    suspendedAt = null;
    permission = undefined;
    expect(
      await credentialAdministrationError(requireMigrationTargetProfile(), "installed"),
    ).toContain("write permission");
  } finally {
    remote.mockRestore();
  }
});

test("GHES requires a site administrator and looks up the exact organization on its appliance", async () => {
  let siteAdmin = false;
  const remote = spyOn(globalThis, "fetch").mockImplementation((async (url, init) => {
    expect(new Headers(init?.headers).get("authorization")).toContain("unit-server");
    if (String(url) === "https://server.invalid/api/v3/user")
      return Response.json({ site_admin: siteAdmin });
    expect(String(url)).toBe("https://server.invalid/api/v3/orgs/team");
    return Response.json({ login: "Team" });
  }) as typeof fetch);
  try {
    const dest = { targetProfileId: "server", targetOrg: "team" };
    expect(
      await credentialAdministrationError(
        requireMigrationTargetProfile(dest.targetProfileId),
        dest.targetOrg,
      ),
    ).toContain("site administrator");
    expect(remote).toHaveBeenCalledTimes(1);
    siteAdmin = true;
    expect(
      await credentialAdministrationError(
        requireMigrationTargetProfile(dest.targetProfileId),
        dest.targetOrg,
      ),
    ).toBeNull();
  } finally {
    remote.mockRestore();
  }
});

test("an owner PAT with read-only scope cannot administer a configured organization", async () => {
  process.env.GHEC_TARGET_ORGS = "owned";
  const remote = spyOn(globalThis, "fetch").mockResolvedValue(
    Response.json(
      { state: "active", role: "admin", organization: { login: "owned" } },
      { headers: { "x-oauth-scopes": "read:org" } },
    ),
  );
  try {
    expect(await targetAdministrationError({ targetOrg: "owned" })).toContain("admin:org");
  } finally {
    remote.mockRestore();
  }
});
