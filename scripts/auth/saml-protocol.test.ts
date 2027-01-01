import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";
import { InMemoryCacheProvider } from "@node-saml/node-saml";
import { acceptSamlLogin, startSamlLogin } from "../../src/lib/server/core/auth/saml-login";
import { createSamlProtocol } from "../../src/lib/server/core/auth/saml-protocol";
import {
  activateSaml,
  linkSamlAccount,
  samlDigest,
  saveSamlDraft,
} from "../../src/lib/server/core/auth/saml-settings";
import { authStore } from "../../src/lib/server/core/auth/schema";
import { createSession, resolveSession } from "../../src/lib/server/core/auth/sessions";
import { resetUserPassword } from "../../src/lib/server/core/auth/users";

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

test("links an account without leaving a usable password or recovery override", async () => {
  const previous = process.env.ORIGIN;
  process.env.ORIGIN = origin;
  using database = new Database(":memory:");
  try {
    seedAccounts(database);
    const priorSession = createSession("operator", new Date(), database);
    const revision = saveSamlDraft(testSettings, "admin", database);
    expect(() => activateSaml(revision, "admin", database)).toThrow("Test this draft");
    expect(() => linkSamlAccount("admin", "somebody", "admin", database)).toThrow("ineligible");
    linkSamlAccount("operator", "exact-subject", "admin", database);
    expect(resolveSession(priorSession, new Date(), database)).toBeNull();
    linkSamlAccount("operator", null, "admin", database);
    await expect(resetUserPassword("operator", database)).rejects.toThrow("Federated accounts");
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
