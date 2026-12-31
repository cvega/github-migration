# SAML 2.0 sign-in

Status: draft for review.

## Scope

Offer SAML sign-in for fresh Toolkit installations. The Toolkit is the service
provider (SP) and trusts one configured identity provider (IdP) per deployment.
Use a single SAML 2.0 Web Browser SSO implementation. Validate interoperability
with Okta and Microsoft Entra ID using the same settings and application flow.
The Toolkit continues to manage accounts, roles, repository grants, and
migration ownership.

The first version excludes existing-account migration, automatic provisioning,
IdP group-to-role mapping, SCIM, IdP-initiated sign-in, single logout, and
automatic metadata refresh.

## Configure and enable

1. Bootstrap the local administrator. Keep this account available for recovery
   when SSO is enabled.
2. In Setup, enter the canonical external HTTPS base URL. Show the SP entity ID
   and Assertion Consumer Service (ACS) URL with copy controls, and offer SP
   metadata for import into the IdP.
3. Upload IdP metadata or enter the issuer, sign-in URL, and trusted signing
   certificates manually. Choose a stable NameID or name one attribute that
   contains a stable subject. Setup guidance for each IdP explains how to find
   that value for an assigned user.
4. Test sign-in with a pre-linked account in a separate browser session. Require
   a successful test against the saved configuration before enabling SSO. Show
   actionable setup errors to administrators without exposing assertion contents.
5. Enable SSO. Show **Sign in with SSO** on the login page and retain a local
   sign-in option for the recovery administrator.

Show the current configuration state and signing certificate expiry in Setup.
Allow old and new signing certificates to overlap so an administrator can add,
test, and retire certificates in that order. Changing the issuer or subject
source requires explicit confirmation, a new sign-in test, and review of
affected account links. Preserve the last recovery administrator and their
ability to sign in locally.

## Link accounts and sign in

- An administrator creates a local account, sets its role and grants, and
  enters the IdP subject. The link is the exact pair of configured issuer and
  stable subject. Each pair belongs to at most one local account. Email and
  display name can appear as labels. Linking requires an explicit admin action.
- An operator starts sign-in from the Toolkit. The Toolkit redirects to the
  IdP with a SAML authentication request. The IdP posts its response to the ACS.
  An active linked account receives a Toolkit session with its existing local
  user ID. An unlinked or disabled account gets a generic sign-in failure and
  instructions to contact its Toolkit administrator.
- SAML accounts use SSO. Replacing or removing a link, or disabling the account,
  revokes that account's sessions. Role and grant changes follow existing
  authorization rules. Jobs and authorization remain tied to the local user ID.
- Sign-out ends the Toolkit session. Proposed session policy is an eight-hour
  absolute maximum, shortened by any earlier validated IdP session expiry.
  Removing IdP access blocks fresh sign-ins once the IdP enforces the change.
  Administrators use local disable or session revocation for immediate cutoff.
- During an IdP outage, existing sessions follow their expiry and revocation
  rules. The local recovery administrator can sign in, correct the
  configuration, or disable SSO. Disabling SSO revokes SAML sessions.

## Security requirements

- Use an established, maintained SAML library verified on the repository's Bun
  version. The Toolkit sends authentication requests using HTTP Redirect and
  accepts responses using HTTP POST on the ACS.
- Require trusted signatures covering the identity and conditions consumed by
  the application. Validate the issuer, audience, destination, recipient,
  time conditions, and correlation to a Toolkit-issued request. Reject
  unsolicited replies, duplicate or ambiguous subject values, and replay.
  Use a short-lived, single-use server-side login transaction bound to the
  initiating browser. Verify concurrent and cross-site browser behavior.
- Use the configured public HTTPS URL to identify the SP and callback behind a
  reverse proxy. Limit the cross-origin POST exception to the ACS. Preserve
  existing request-local identity, session token digests, secure cookies,
  no-store responses, and protections for other state-changing routes.
- Audit configuration, certificate, enablement, and account-link changes with
  actor and time. Record sanitized sign-in outcomes. Keep raw assertions,
  session secrets, and protocol payloads out of application logs and audit data.

[OASIS Web Browser SSO profile](https://docs.oasis-open.org/security/saml/v2.0/saml-profiles-2.0-os.pdf#page=14) ·
[OWASP SAML guidance](https://cheatsheetseries.owasp.org/cheatsheets/SAML_Security_Cheat_Sheet) ·
[Okta SAML setup](https://developer.okta.com/docs/guides/create-an-app-integration/saml2/main/) ·
[Microsoft Entra SAML protocol](https://learn.microsoft.com/en-us/entra/identity-platform/single-sign-on-saml-protocol)

## Implementation and acceptance

1. **Interoperability spike.** Prove on Bun that the candidate library can complete
   login with both sandbox IdPs, handle the configured subject sources and
   overlapping certificates, and reject invalid or uncorrelated replies.
   Record the supported signing settings and reverse-proxy setup.
2. **Authentication and persistence.** Build the config, links, login
   transactions, and existing-session integration. Use isolated SQLite tests
   for concurrent replay, expired requests, duplicate links, revoked sessions,
   disabled accounts, and malformed or incorrectly signed responses.
3. **Setup and account UI.** Exercise bootstrap, test sign-in, enablement,
   operator onboarding, bad configuration, expiry warnings, recovery, and
   disablement in the browser. Verify keyboard and mobile flows.
4. **Acceptance.** Run the setup guide from fresh installs against Okta and Entra.
   Confirm certificate rollover and IdP outage recovery. Verify through normal
   Toolkit routes that admins and scoped operators retain their intended
   permissions, view-only operators cannot migrate, and other users' jobs stay
   inaccessible. Record results for each IdP before claiming support.
