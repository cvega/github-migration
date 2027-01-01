# SAML 2.0 sign-in

Status: draft for review.

## Scope

Offer SAML sign-in for fresh Toolkit installations. The Toolkit is the service
provider (SP) and trusts one configured identity provider (IdP) per deployment.
Use a single SAML 2.0 Web Browser SSO implementation with generic IdP
configuration. Okta is the live reference provider for the initial spike.
Microsoft Entra verification can follow when a test tenant is available.
The Toolkit continues to manage accounts, roles, repository grants, and
migration ownership.

The first version excludes existing-account migration, automatic provisioning,
IdP group-to-role mapping, SCIM, IdP-initiated sign-in, single logout, and
automatic metadata refresh. V1 uses signed IdP responses or assertions as
validated by the spike. SP request signing and encrypted assertions are out of
scope for V1. An IdP policy requiring either is outside the support contract.

## Configure and enable

1. Bootstrap a local recovery administrator. SAML configuration and sign-in
   are unavailable in unauthenticated mode.
2. Use deployment `ORIGIN` as the single canonical public HTTPS origin.
   Setup displays the derived SP entity ID and Assertion Consumer Service
   (ACS) URL and offers SP metadata. An origin change requires revalidation
   before SSO serves logins at the new origin.
3. Save a draft IdP configuration from uploaded metadata or by entering the
   issuer, Redirect sign-in URL, and trusted signing certificates. Select
   the intended IdP entity, Redirect endpoint, and signing keys when importing
   metadata. Choose a stable NameID with its expected format or one named
   attribute. Provider guides explain how to obtain a stable value.
4. An administrator starts an isolated test against a specific draft revision
   and an explicitly selected test subject linked for that draft. The test
   validates identity and protocol handling and records the result for the
   initiating administrator. It creates no application session or grants.
5. Activate only the exact successfully tested revision. Editing a draft
   invalidates its test while the previous configuration stays active.
   The login page offers **Sign in with SSO** and recovery sign-in.

Show the active and draft configurations and certificate expiry. Expired
certificates are ineligible to verify responses. For rollover, add the new
certificate alongside the old one, activate the overlap after testing, and
retire the old certificate only after a test specifically verifies an
assertion using the new certificate. Show which certificate verified the test.

Bind account links to the configured issuer and subject selector, including
the NameID format or attribute name. Activating a change to either invalidates
affected links and revokes SAML sessions atomically. An administrator must
explicitly rebind each affected account under the new selector. Draft links
reviewed for the new selector can be activated with that revision. Show the
impact before activation. Disablement revokes SAML sessions and retains the paused configuration and
links. A same-identity restore uses a new tested draft. Every activation
or disablement invalidates outstanding login transactions. Recheck the active
revision and SSO state at session issuance.

## Link accounts and sign in

- An administrator creates a local account, sets its role and grants, and
  enters the IdP subject. The link is the exact issuer, selector, and subject.
  Match subjects case-sensitively. Each link belongs to at most one local account. Email and
  display name can appear as labels. Linking requires an explicit admin action.
- An operator starts sign-in from the Toolkit. The Toolkit redirects to the
  IdP with a SAML authentication request. The IdP posts its response to the ACS.
  An active linked account receives a Toolkit session with its existing local
  user ID. An unlinked or disabled account gets a generic sign-in failure and
  instructions to contact its Toolkit administrator.
- Persist an explicit account authentication method independent of link
  presence. Federated accounts have no usable local password. Password
  sign-in, change, reset, and administrative recovery tools enforce this
  server-side. Unlinking leaves a federated account unable to sign in until
  it is relinked. Replacing or removing a link, or disabling the account,
  revokes that account's sessions. Role and grant changes follow existing
  authorization rules. Jobs and authorization remain tied to the local user ID.
- Keep at least one active local recovery administrator while SAML is configured.
  The bootstrap administrator starts in that role. Enforce the invariant in
  account mutations, including linking, demotion, disablement and deletion.
  While SSO is active, only designated local recovery administrators can sign
  in with a password. Activation revokes any existing password sessions for
  other accounts. Enforce this at session issuance and when resolving an
  existing session. Losing recovery status ends that account's local sessions
  while SSO is active.
  The local reset procedure applies to recovery accounts. Document a recovery
  drill covering IdP outage and forgotten local password.
- Record the authentication method on sessions. Sign-out ends the Toolkit session. Proposed session policy is an eight-hour
  absolute maximum, shortened by any earlier validated IdP session expiry.
  Removing IdP access blocks fresh sign-ins once the IdP enforces the change.
  Administrators use local disable or session revocation for immediate cutoff.
- During an IdP outage, existing sessions follow their expiry and revocation
  rules. The local recovery administrator can sign in, correct the
  configuration, or disable SSO.

## Security requirements

- Use an established, maintained SAML library verified on the repository's Bun
  version. The Toolkit sends authentication requests using HTTP Redirect and
  accepts responses using HTTP POST on the ACS.
- Require trusted signatures covering the identity and conditions consumed by
  the application. Validate the issuer, audience, destination, recipient,
  time conditions, and correlation to a Toolkit-issued request. Reject
  unsolicited replies, duplicate or ambiguous subject values, and replay.
  Use a short-lived, single-use server-side login transaction bound to the
  initiating browser. Use a dedicated short-lived Secure, HttpOnly,
  SameSite=None correlation cookie for the cross-site ACS POST. Keep the
  ordinary session cookie policy. Bind the opaque RelayState and request
  ID to the browser transaction, and consume it atomically before issuing a
  session. Store any return path server-side and restrict it to a local route.
  Require the signed assertion correlation and expiration conditions needed
  by the chosen profile. Use bounded clock skew and reject expired or
  insufficiently constrained assertions.
- Use the configured public HTTPS URL to identify the SP and callback behind a
  reverse proxy. Limit the cross-origin POST exception to the ACS. Preserve
  existing request-local identity, session token digests, secure cookies,
  no-store responses, and protections for other state-changing routes.
- The spike must prove the ACS exception in a production SvelteKit build.
  If the framework requires lifting its global form-origin gate, equivalent
  server-side protection for every other unsafe route must be in place in
  the same change. Explicitly classify public SSO endpoints and test ordinary
  form and API mutation routes. Bound ACS request size and login/callback
  rates. Reject unsafe XML and ambiguous signature or assertion structures
  through the library.
- Audit configuration, certificate, enablement, and account-link changes with
  actor and time. Record sanitized sign-in outcomes. Keep raw assertions,
  session secrets, and protocol payloads out of application logs and audit data.

[OASIS Web Browser SSO profile](https://docs.oasis-open.org/security/saml/v2.0/saml-profiles-2.0-os.pdf#page=14) ·
[OWASP SAML guidance](https://cheatsheetseries.owasp.org/cheatsheets/SAML_Security_Cheat_Sheet) ·
[Okta SAML setup](https://developer.okta.com/docs/guides/create-an-app-integration/saml2/main/) ·
[Microsoft Entra SAML protocol](https://learn.microsoft.com/en-us/entra/identity-platform/single-sign-on-saml-protocol)

## Implementation and acceptance

1. **Interoperability spike.** Use the live evidence below to select the library
   candidate. Prove the production-build callback and origin protection before
   wiring the flow to application sessions.
2. **Authentication and persistence.** Build the config, links, login
   transactions, and existing-session integration. Use isolated SQLite tests
   for concurrent replay, expired requests, duplicate links, revoked sessions,
   disabled accounts, and malformed or incorrectly signed responses.
3. **Setup and account UI.** Exercise bootstrap, test sign-in, enablement,
   operator onboarding, bad configuration, expiry warnings, recovery, and
   disablement in the browser. Verify keyboard and mobile flows.
4. **Acceptance.** Run the setup guide from a fresh install against the Okta
   sandbox. Confirm certificate rollover and IdP outage recovery. Verify through normal
   Toolkit routes that admins and scoped operators retain their intended
   permissions, view-only operators cannot migrate, and other users' jobs stay
   inaccessible. Record results for each IdP before claiming verified
   interoperability.

### Interoperability evidence

The isolated Bun 1.5.0 harness used `@node-saml/node-saml` 5.3.0. Offline,
it generated Redirect authentication requests and SP metadata, accepted a
signed synthetic assertion, and rejected a replay and an unsolicited response.

A disposable Okta SAML app completed a live, SP-initiated browser sign-in.
The localhost HTTPS callback validated the signed response, matched the
request and browser correlation state, and checked the expected test account's
NameID. The harness issued no Toolkit session. An earlier callback rejection
had no diagnostic detail. A fresh sign-in passed after adding sanitized
diagnostics, so the earlier rejection's cause remains unknown.

The live run used the app's active SHA-2 signing certificate. A subsequent
isolated adapter-node production build ran behind a local HTTPS proxy with
a synthetic IdP on a different site. Chromium sent the correlation cookie
with the signed callback, which returned 200. A replay returned 400 and a
cross-site form POST to ordinary login returned 403. The build used temporary
routes and an origin guard to test the framework integration. That experiment preceded the durable backend described below.

Live certificate rollover and Microsoft Entra interoperability remain
unverified. The implementation uses generic SAML configuration with Okta
as the live reference provider.

### Backend acceptance

A fresh auth v10 data directory is required. The backend exposes a protected
configuration and account-link API and SP sign-in, callback and metadata
routes. Setup and sign-in affordances are a separate UI slice.

A separate production adapter-node build exercised the durable flow in
Chromium against a synthetic IdP. The test completed draft verification
without a session, activated the tested revision, signed into the linked
operator account, and verified that the operator could read its scoped API
and could not access an administrator API. A replay was rejected and
disabling SAML revoked the operator session.

On the integrated production build, the disposable Okta app also completed
the administrator-started draft test with no new session. After activating
that revision, normal SP-initiated sign-in returned 303 and recorded one
active SAML session for the linked local operator. The live test used a
fresh isolated database and the existing Okta app and test user.

### Required regression scenarios

- An old subject value is also a different person's value under a new
  selector. Activation leaves the old account inaccessible through it.
- Disable or activate a new revision while a login is returning. The old
  callback issues no session. A draft test never issues an application session.
- Password sign-in and all reset paths refuse federated accounts, including
  unlinked ones. A pre-activation password account without recovery status
  cannot sign in locally or keep using its old password session after
  activation. Attempts to remove the final recovery path fail atomically.
- Run a production build behind a reverse proxy with the IdP on another site.
  The ACS completes with the expected browser cookie. Cross-browser replay,
  stale or duplicate callbacks, external redirect attempts, and cross-origin
  submissions to other form and API routes fail.
- Use negative assertion fixtures for wrong issuer, audience, destination,
  recipient, signature and correlation, missing or expired time bounds,
  XML external entities, and signature wrapping. Verify synthetic sensitive
  markers never reach logs or audit output.
- Verify overlap with both signing certificates, confirm the test identifies
  the new signer, then demonstrate that the retired signer is refused. Verify
  that disablement revokes SAML sessions while local recovery stays available.
