import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";
import { InMemoryCacheProvider } from "@node-saml/node-saml";
import {
  acceptSamlLogin,
  permitSamlRequest,
  startSamlLogin,
} from "../../src/lib/server/core/auth/saml-login";
import { createSamlProtocol } from "../../src/lib/server/core/auth/saml-protocol";
import {
  activateSaml,
  disableSaml,
  linkSamlAccount,
  samlDigest,
  saveSamlDraft,
} from "../../src/lib/server/core/auth/saml-settings";
import { authStore } from "../../src/lib/server/core/auth/schema";
import {
  createSession,
  hashSessionToken,
  resolveSession,
} from "../../src/lib/server/core/auth/sessions";
import {
  resetUserPassword,
  setUserActive,
  setUserRole,
} from "../../src/lib/server/core/auth/users";
import { initializeSchema, validateSchema } from "../../src/lib/server/core/db";

import { fixtureSigner, loginRequest, signedFixture } from "./saml-signed.fixture";

const certificate = `-----BEGIN CERTIFICATE-----
MIIDGzCCAgOgAwIBAgIUWqxbMKifBT6QF5X3JV+66uxKXz4wDQYJKoZIhvcNAQEL
BQAwHTEbMBkGA1UEAwwSc2FtbC1wcm90b2NvbC10ZXN0MB4XDTI3MDEwMTAxMTAx
NFoXDTM2MTIyOTAxMTAxNFowHTEbMBkGA1UEAwwSc2FtbC1wcm90b2NvbC10ZXN0
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAwNlsWN4la2/N5RZWxHW/
of1bsix0xD6lbJaLlTcx0hnu7ZeFQhQ+I81DTMBD04Fcvctb5Q8sflXJ8mCYFVaP
tT2UkmZjLgWCLpXM5w9KNlwPpzeq3rocrHfy4CUKUgmkg1H0JmLsgUaTJ1HlMzse
lkpa7p13kkTJZ/e/1WA2egt0ic55eafzkYHb6JnWq8uAUHNV7uhrrUnjotfHK+Yt
JX84rKZzU+L0IUQ+JETTLL7mTh6f/NLre9/BKh7TAzyeK4gWP5PjSTih0Txjwd3d
gR5Nslw3t0ra8KxJz7orG93+Iil9FSKb4wqzL7HI4tNmj+Uho66kacCE+7owYouZ
dQIDAQABo1MwUTAdBgNVHQ4EFgQUyvc/BosXjsrEdlrVM6W+QW+ilVEwHwYDVR0j
BBgwFoAUyvc/BosXjsrEdlrVM6W+QW+ilVEwDwYDVR0TAQH/BAUwAwEB/zANBgkq
hkiG9w0BAQsFAAOCAQEAuTjHVwc65myJRipOA5sPoshwT8zY2pGAU6VtHBQnWVIL
bj45lU4fAC/NHwn+ZLgxerF4kOqm4N2P+zblAKr9xJzzdkfdI2r9N63HnaJSt2r+
hOoep6cex3RWGccmJ1Wi5PN06aEPWkuaKZUQTOn0HocKKzitm6xlO/ATTuUUeLUx
Bud6VbevaEEEzdmQSQzfD+b6Ij9MpENLeSLnaehQIvsf0MmLIA+zN4oMs6YZTC5J
skTep9oMOWB4OA7Li6Olp1i6eg47LDdGfkQhlQgsVz+Y2Z464+FU+ha5/jaAAZAQ
viwtqAin4waxgSGJFZtY9vjMpjap/4OVNBwdlQNMgA==
-----END CERTIFICATE-----`;
const origin = "https://toolkit.example.test";
const redirectUrl = "https://provider.example.test/sso";
const protocol = createSamlProtocol(
  {
    origin,
    issuer: "https://provider.example.test/metadata",
    redirectUrl,
    certificates: [certificate],
    subject: { nameIdFormat: "urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress" },
  },
  new InMemoryCacheProvider({ keyExpirationPeriodMs: 300_000 }),
);

test("generates the Redirect request and advertises the canonical callback", async () => {
  const redirect = new URL(await protocol.loginUrl("fixture-state"));
  expect(redirect.origin + redirect.pathname).toBe(redirectUrl);
  expect(redirect.searchParams.get("RelayState")).toBe("fixture-state");
  const payload = redirect.searchParams.get("SAMLRequest");
  if (!payload) throw new Error("Missing authentication request");
  const request = inflateRawSync(Buffer.from(payload, "base64")).toString();
  expect(request).toContain(`${origin}/saml/acs`);
  expect(request).toContain(`${origin}/saml/metadata`);
  expect(protocol.metadata()).toContain(`${origin}/saml/acs`);
});

test("rejects unsolicited responses without exposing protocol contents", async () => {
  const response =
    '<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" ID="_unsolicited" Version="2.0" InResponseTo="_unknown"/>';
  await expect(protocol.verifyResponse(Buffer.from(response).toString("base64"))).rejects.toThrow(
    "SAML response rejected",
  );
});

const testSettings = {
  issuer: "https://provider.example.test/metadata",
  redirectUrl,
  certificates: [certificate],
  subject: { nameIdFormat: "urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress" },
};

function seedAccounts(database: Database) {
  authStore.applySchema(database);
  database.run(`INSERT INTO app_users (id, username, password_hash, is_recovery, role, created_at, updated_at)
    VALUES ('admin', 'admin', 'example', 1, 'admin', 'now', 'now'),
           ('operator', 'operator', 'example', 0, 'operator', 'now', 'now')`);
}

test("isolates draft links from local authentication and protects recovery", async () => {
  const previous = process.env.ORIGIN;
  process.env.ORIGIN = origin;
  using database = new Database(":memory:");
  try {
    seedAccounts(database);
    const priorSession = createSession("operator", new Date(), database);
    const revision = saveSamlDraft(testSettings, "admin", database);
    expect(() => activateSaml(revision, "admin", database)).toThrow("Test this draft");
    expect(() => linkSamlAccount("draft", "admin", "somebody", "admin", database)).toThrow(
      "ineligible",
    );
    linkSamlAccount("draft", "operator", "exact-subject", "admin", database);
    expect(resolveSession(priorSession, new Date(), database)?.user.id).toBe("operator");
    linkSamlAccount("draft", "operator", null, "admin", database);
    expect(await resetUserPassword("operator", database)).toBeTruthy();
  } finally {
    if (previous === undefined) delete process.env.ORIGIN;
    else process.env.ORIGIN = previous;
  }
});

test("preserves browser correlation across reopen and consumes the exact transaction once", async () => {
  const previous = process.env.ORIGIN;
  process.env.ORIGIN = origin;
  const directory = mkdtempSync(join(tmpdir(), "toolkit-saml-"));
  const filename = join(directory, "auth.sqlite");
  try {
    let state: string;
    {
      using database = new Database(filename);
      seedAccounts(database);
      saveSamlDraft(testSettings, "admin", database);
      const url = await startSamlLogin(
        origin,
        "fixture-browser",
        {
          actorId: "admin",
          sessionHash: "fixture-session-digest",
          userId: "operator",
        },
        database,
      );
      state = new URL(url ?? "").searchParams.get("RelayState") ?? "";
      expect(state).not.toBe("");
    }
    using reopened = new Database(filename);
    const lookup = reopened.prepare("SELECT state_hash, browser_hash FROM saml_login_transactions");
    expect(lookup.get()).toEqual({
      state_hash: samlDigest(state),
      browser_hash: samlDigest("fixture-browser"),
    });
    await expect(
      acceptSamlLogin(origin, state, "another-browser", "bad", reopened),
    ).resolves.toBeNull();
    expect(lookup.get()).not.toBeNull();
    await expect(
      acceptSamlLogin(origin, state, "fixture-browser", "bad", reopened),
    ).rejects.toThrow("SAML response rejected");
    expect(lookup.get()).toBeNull();
    await expect(
      acceptSamlLogin(origin, state, "fixture-browser", "bad", reopened),
    ).resolves.toBeNull();
  } finally {
    if (previous === undefined) delete process.env.ORIGIN;
    else process.env.ORIGIN = previous;
    rmSync(directory, { recursive: true, force: true });
  }
});

test("accepts either signed layer, isolates draft links, and issues one scoped session", async () => {
  const previous = process.env.ORIGIN;
  process.env.ORIGIN = "https://TOOLKIT.example.test:443/";
  using database = new Database(":memory:");
  try {
    seedAccounts(database);
    const admin = createSession("admin", new Date(), database);
    const operatorPassword = createSession("operator", new Date(), database);
    const signer = fixtureSigner();
    const settings = { ...testSettings, certificates: [signer.certificate] };
    const revision = saveSamlDraft(settings, "admin", database);
    linkSamlAccount("draft", "operator", "old", "admin", database);
    const draftTest = {
      actorId: "admin",
      sessionHash: hashSessionToken(admin),
      userId: "operator",
    };
    const request = loginRequest(await startSamlLogin(origin, "browser", draftTest, database));
    const parts = { ...request, origin, issuer: settings.issuer, key: signer.key, subject: "old" };
    const response = signedFixture({ ...parts, mode: "response" });
    expect(await acceptSamlLogin(origin, request.state, "browser", response, database)).toEqual({
      kind: "test",
    });
    expect(resolveSession(operatorPassword, new Date(), database)?.user.id).toBe("operator");
    activateSaml(revision, "admin", database);
    expect(resolveSession(operatorPassword, new Date(), database)).toBeNull();
    expect(resolveSession(admin, new Date(), database)?.user.role).toBe("admin");

    const abandoned = saveSamlDraft(settings, "admin", database);
    linkSamlAccount("draft", "operator", "draft-only", "admin", database);
    const wrong = loginRequest(await startSamlLogin(origin, "browser", undefined, database));
    expect(
      await acceptSamlLogin(
        origin,
        wrong.state,
        "browser",
        signedFixture({
          ...parts,
          ...wrong,
          subject: "draft-only",
        }),
        database,
      ),
    ).toBeNull();
    const active = loginRequest(await startSamlLogin(origin, "browser", undefined, database));
    const valid = signedFixture({ ...parts, ...active });
    const results = await Promise.all([
      acceptSamlLogin(origin, active.state, "browser", valid, database),
      acceptSamlLogin(origin, active.state, "browser", valid, database),
    ]);
    const signedIn = results.find((result) => result?.kind === "session");
    expect(results.filter(Boolean)).toHaveLength(1);
    if (signedIn?.kind !== "session") throw new Error("Expected a SAML session");
    expect(resolveSession(signedIn.token, new Date(), database)?.user.role).toBe("operator");
    const next = saveSamlDraft(settings, "admin", database);
    expect(next).not.toBe(abandoned);
    expect(
      database.prepare("SELECT subject FROM saml_account_links WHERE revision = ?").get(next),
    ).toEqual({ subject: "old" });
    for (let attempt = 0; attempt < 16; attempt++) {
      expect(
        await startSamlLogin(origin, `rotation-${attempt}`, undefined, database, "shared-address"),
      ).toBeTruthy();
    }
    await expect(
      startSamlLogin(origin, "more-cookies", undefined, database, "shared-address"),
    ).rejects.toThrow("busy");
    expect(
      await startSamlLogin(origin, "other-browser", undefined, database, "another-address"),
    ).toBeTruthy();
    expect(() => setUserActive("other-admin", "admin", false, database)).toThrow();
    expect(() => setUserRole("other-admin", "admin", "operator", database)).toThrow();
    disableSaml("admin", database);
    expect(resolveSession(signedIn.token, new Date(), database)).toBeNull();
    expect(resolveSession(admin, new Date(), database)?.user.role).toBe("admin");
  } finally {
    if (previous === undefined) delete process.env.ORIGIN;
    else process.env.ORIGIN = previous;
  }
});

test("rejects malformed signed callbacks and proves the new rollover signer", async () => {
  const previous = process.env.ORIGIN;
  process.env.ORIGIN = origin;
  using database = new Database(":memory:");
  try {
    seedAccounts(database);
    const admin = createSession("admin", new Date(), database);
    const old = fixtureSigner();
    const next = fixtureSigner();
    const settings = { ...testSettings, certificates: [old.certificate] };
    const draft = saveSamlDraft(settings, "admin", database);
    linkSamlAccount("draft", "operator", "operator", "admin", database);
    const draftTest = {
      actorId: "admin",
      sessionHash: hashSessionToken(admin),
      userId: "operator",
    };
    async function tryDraft(
      key: string,
      options: { duplicateNameId?: boolean; destination?: string } = {},
    ) {
      const request = loginRequest(await startSamlLogin(origin, "browser", draftTest, database));
      const response = signedFixture({
        ...request,
        origin,
        issuer: settings.issuer,
        key,
        subject: "operator",
        ...options,
      });
      return acceptSamlLogin(origin, request.state, "browser", response, database);
    }
    await expect(tryDraft(old.key, { destination: "https://wrong.example.test/" })).rejects.toThrow(
      "SAML response rejected",
    );
    await expect(tryDraft(old.key, { duplicateNameId: true })).rejects.toThrow(
      "SAML response rejected",
    );
    expect(await tryDraft(old.key)).toEqual({ kind: "test" });
    activateSaml(draft, "admin", database);
    const overlap = saveSamlDraft(
      { ...settings, certificates: [old.certificate, next.certificate] },
      "admin",
      database,
    );
    expect(await tryDraft(old.key)).toEqual({ kind: "test" });
    activateSaml(overlap, "admin", database);
    const liveDuringRollover = loginRequest(
      await startSamlLogin(origin, "browser", undefined, database),
    );
    expect(
      (
        await acceptSamlLogin(
          origin,
          liveDuringRollover.state,
          "browser",
          signedFixture({
            ...liveDuringRollover,
            origin,
            issuer: settings.issuer,
            key: next.key,
            subject: "operator",
          }),
          database,
        )
      )?.kind,
    ).toBe("session");

    const retirement = saveSamlDraft(
      { ...settings, certificates: [next.certificate] },
      "admin",
      database,
    );
    linkSamlAccount("active", "operator", "changed", "admin", database);
    expect(
      database.prepare("SELECT subject FROM saml_account_links WHERE revision = ?").get(retirement),
    ).toEqual({ subject: "changed" });
    const attempt = loginRequest(await startSamlLogin(origin, "browser", draftTest, database));
    await expect(
      acceptSamlLogin(
        origin,
        attempt.state,
        "browser",
        signedFixture({
          ...attempt,
          origin,
          issuer: settings.issuer,
          key: old.key,
          subject: "changed",
        }),
        database,
      ),
    ).rejects.toThrow("SAML response rejected");
    expect(() => activateSaml(retirement, "admin", database)).toThrow("Test this draft");
    const proof = loginRequest(await startSamlLogin(origin, "browser", draftTest, database));
    expect(
      await acceptSamlLogin(
        origin,
        proof.state,
        "browser",
        signedFixture({
          ...proof,
          origin,
          issuer: settings.issuer,
          key: next.key,
          subject: "changed",
        }),
        database,
      ),
    ).toEqual({ kind: "test" });
    activateSaml(retirement, "admin", database);
    database.run(`INSERT INTO app_users (id, username, password_hash, role, created_at, updated_at)
      VALUES ('local', 'local', 'existing-password', 'operator', 'now', 'now')`);
    linkSamlAccount("active", "local", null, "admin", database);
    expect(
      database.prepare("SELECT password_hash FROM app_users WHERE id = 'local'").get(),
    ).toEqual({ password_hash: "existing-password" });
    const stale = loginRequest(await startSamlLogin(origin, "browser", undefined, database));
    disableSaml("admin", database);
    expect(
      await acceptSamlLogin(
        origin,
        stale.state,
        "browser",
        signedFixture({
          ...stale,
          origin,
          issuer: settings.issuer,
          key: next.key,
          subject: "operator",
        }),
        database,
      ),
    ).toBeNull();
    expect(() =>
      saveSamlDraft(
        { ...settings, certificates: [old.certificate + "\nextra material"] },
        "admin",
        database,
      ),
    ).toThrow("public signing certificate");
  } finally {
    if (previous === undefined) delete process.env.ORIGIN;
    else process.env.ORIGIN = previous;
  }
});

test("bounds login attempts independently of browser cookies", () => {
  using database = new Database(":memory:");
  authStore.applySchema(database);
  for (let attempt = 0; attempt < 60; attempt++)
    expect(permitSamlRequest("login", "192.0.2.1", database)).toBe(true);
  expect(permitSamlRequest("login", "192.0.2.1", database)).toBe(false);
  expect(permitSamlRequest("login", "192.0.2.2", database)).toBe(true);
  expect(permitSamlRequest("callback", "192.0.2.1", database)).toBe(true);
});

test("refuses an auth v8 directory instead of opening it with changed SAML tables", () => {
  using database = new Database(":memory:");
  initializeSchema(database, [authStore]);
  database.run("UPDATE app_schema_versions SET version = 8 WHERE domain = 'auth'");
  expect(() => validateSchema(database, [authStore])).toThrow("fresh data directory");
});
