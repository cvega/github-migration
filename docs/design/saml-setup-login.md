# SAML Setup and sign-in

Draft reference for review. The reviewed SAML 2.0 specification defines
authentication, account ownership, and authorization. The auth v10 backend
contracts below cover the data and actions this interface needs.

## Setup

Add **Single sign-on** to Setup, after the source and target connection sections.
Use the existing Setup heading hierarchy and one primary task surface. Keep
active configuration in a concise summary above the draft editor. The draft
editor follows one vertical sequence on desktop and mobile.

```text
Single sign-on                                  SSO enabled

Active configuration
Identity provider    idp.example.com
Signing certificates   Current signer · expires 12 Jun 2028
                                               Edit configuration

Draft configuration
Service provider details                         Copy / Download
Identity provider details                        Import IdP metadata
Test sign-in                                     Choose linked account
                                                 Save draft     Test sign-in
```

Use mutually exclusive status text **Not configured**, **SSO enabled**, or
**SSO disabled**. When an active setup also has a draft, show **Changes saved
as draft** inside the draft section. Editing a draft keeps the active summary
visible and clearly labels which settings will change. A disabled setup shows
its saved trust configuration and offers **Restore SSO** to start a new draft
from those settings. Restore follows the same test and activation flow.

### Configure the identity provider

- **Service provider details** shows **Entity ID**, **ACS URL**, and
  **Download SP metadata**. Copy actions sit next to their fields and announce
  completion. The deployment's canonical HTTPS origin supplies these values,
  including on a fresh installation before anyone saves an IdP draft.
  Long values wrap. The origin itself is read-only.
- **Identity provider details** offers **Import IdP metadata** and **Enter
  details manually**. Import previews the issuer, Redirect sign-in URL, and
  signing certificates before saving. If metadata offers multiple eligible
  Redirect entries, require the administrator to choose an entity and URL.
  Import is a preview. **Save draft** explicitly trusts the selected entry. Invalid or unsupported
  metadata shows an inline error and keeps the current form values.
- The manual editor labels **IdP issuer**, **IdP sign-in URL**, and
  **Signing certificates**. Certificates show their SHA-256 fingerprint, expiry,
  and whether they are already trusted. Collapse certificate text after saving.
  Display expired and expiring states in words as well as color.
- **Account identifier** offers **NameID** and **Named attribute**. Show only
  the expected NameID format or attribute name field for the selected option.
  Helper text reads “Use a stable identifier for each person.” The interface
  presents the same fields regardless of IdP.
- **Save draft** includes the setup token from when the editor opened,
  including when there was no draft. It saves without enabling SSO. Same-issuer and same-selector saves
  keep the draft's links. If an issuer or selector change would remove draft
  links, show
  **Change identifier and remove draft links** as a confirmation before
  resubmitting. Validation errors appear by field when the API identifies a
  field. A revision conflict offers **Reload latest draft** and keeps the
  unsaved editor values until the administrator reloads.

If authentication is disabled, show a read-only explanation that SSO requires
dashboard authentication. If the public origin is unavailable or invalid, show
the HTTPS origin requirement and a link to the deployment documentation.
Keep SAML actions unavailable in either state.

### Test and activate

Show **Test sign-in** for a saved draft. The administrator selects an active
Toolkit account with a link for that draft. If none is eligible, show **Link a
test account** and return the administrator here after linking. Start the
test in a separate tab from the same browser session. If the browser blocks
the new tab, allow **Continue test in this tab**. Offer a signing-certificate
selector when more than one draft certificate is available. Default to the
already trusted signer during certificate overlap.

The test action returns an attempt ID. Its callback returns to Setup with
that ID and creates no Toolkit session. Late callbacks still return to the
corresponding result when browser and attempt correlation match. **Check test status** in the original
tab reads the same attempt. Only the administrator who started it can read
the result. Show the actual signer and completion time on success. Show a
generic failure, expiry, or superseded result with a way to start again.

| Draft state | What Setup shows |
| --- | --- |
| Saved, untested | **Test sign-in** and an inactive **Activate SSO** with the reason |
| Test underway | The selected test account and **Check test status** |
| Test failed or expired | A safe failure message and **Try again** |
| Exact revision passed | **Test passed**, test time and verified signer, then **Activate SSO** |
| Draft or linked accounts changed | **Changes need a new test** and **Test sign-in** |

Activate the revision and link version shown in the confirmation. The dialog
names the IdP and the changes being applied. If the
issuer or subject selector changes, show how many active links will need to be
recreated and provide a link to manage accounts. The dialog also says that
activation ends existing SAML sessions and removes password sign-in from
accounts other than designated local recovery administrators. An administrator
using SAML will also need to sign in again. A conflict
keeps the draft visible and refreshes its test and activation status.

When SSO is active, **Disable SSO** opens a separate confirmation that explains
that current SAML sessions end and federated users lose sign-in access until
SSO is restored. Saved configuration and links stay available. A same-issuer,
same-selector restore keeps the links and requires a fresh successful test.
Local recovery remains available.

### Replace a signing certificate

Keep rotation in the same draft editor. Show the active and draft trust sets
side by side on desktop and stacked on narrow screens.

1. Add the replacement alongside the current certificate. Test and activate
   the overlap while the IdP still uses the current signer.
2. Change the IdP to the replacement signer. In a retirement draft, remove
   the old certificate and test using the replacement. The test result names
   the signer and matches the fingerprint shown in the certificate list.
3. Activate the tested retirement. Explain that activation requires current
   SAML users to sign in again.

## Account linking

Put **Sign-in method** on the existing administrator user detail page, alongside
the account's authentication controls. Keep roles and repository grants in their
existing sections. Show **Local password**, **SAML linked**, **SAML link needed**,
or **Local recovery administrator**. A linked account shows the configured
issuer and exact case-sensitive subject. The user list may show the sign-in
method as secondary text when space permits.

- **Link SAML identity** and **Edit link** require a target of **Active
  configuration** or **Draft configuration** whenever both are available. Show
  which setting is selected before the administrator enters a subject. Save
  against that revision and the subject shown in the editor. A stale revision
  or stale link reloads the saved values before the administrator can retry.
  An active link converts the account to SAML sign-in and ends its current
  sessions. A draft link takes effect on activation.
- **Remove link** confirms the affected configuration and account. Removing an
  active link ends the account's sessions and requires a new link before it can
  sign in. If the subject already belongs to another account under that
  configuration, show an inline conflict and keep the editor open.
- The local recovery administrator shows a read-only explanation of the
  recovery role. Federated accounts show their sign-in method in place of
  password reset controls. Recovery status is managed by the bootstrap and
  configuration flow. The first UI does not add a recovery-role editor.
  The server remains authoritative for all mutations.

## Login and recovery

Keep the existing centered Toolkit sign-in surface and its width.

| Deployment state | Primary sign-in | Secondary action |
| --- | --- | --- |
| SSO absent, draft only, or disabled | Existing local username and password form | Existing sign-in help |
| SSO enabled | Full-width **Sign in with SSO** | **Local administrator sign-in** reveals the existing password form |
| SSO unavailable on the current origin | Local administrator sign-in | Brief instruction to contact the Toolkit administrator |
| Explicit unauthenticated mode | Existing dashboard entry | No SAML controls |

On return to the login page with the generic SAML failure state, show “We couldn't
verify your sign-in. Try again or contact your Toolkit administrator.” Offer
**Try SSO again** and **Local administrator sign-in**. Keep account existence,
IdP assertions, and raw provider errors out of the page. Successful ordinary
sign-in goes to the Toolkit. The draft test returns to the administrator's existing
Setup session and displays the attempt result there.

## Backend contract

- **Setup read** uses `GET /api/admin/saml`. It returns the public SP values,
  separate active, disabled, and draft summaries, certificate facts,
  eligible test accounts, and the count of active accounts needing a relink.
  Read a particular account with `?username=<toolkit-user>`.
- **Setup actions** use `POST /api/admin/saml`. The interface handles
  `stale_revision`, `stale_link`, `duplicate_subject`, and
  `draft_links_reset` explicitly. Errors include safe field names when
  available. Unknown errors use one generic action failure.
- **Test status** uses `GET /api/admin/saml?attempt=<id>` from the administrator's
  session. The callback redirects to `/setup?samlTest=<id>`. Ordinary
  SSO failure redirects to `/login?saml=failed`. URLs contain an opaque attempt
  ID or generic failure status. The UI consumes no assertion or provider error
  details.

## Browser acceptance

- Verify desktop and 390px with long issuer, subject, and certificate values.
  Labels, copy controls, and the current step stay usable without horizontal
  scrolling. Action groups stack in task order when they no longer fit.
- Use a keyboard to configure, link, test, activate, and reach recovery.
  Focus moves to an error summary on submit failure, to a confirmation
  dialog when it opens, and back to its initiating control when dismissed.
  Async status and copy feedback are announced without moving focus.
- Exercise invalid metadata, an expired certificate, a stale draft, a duplicate
  subject, and late return from an older test. Verify the initial, active-plus-draft,
  and disabled configurations. Restore and verify that unchanged identity
  settings retain account links. Test recovery while the IdP is unavailable.
- Exercise a linked operator, an unlinked identity, and a disabled account.
  Confirm the backend applies the existing operator grants and job ownership
  rules. Only administrators see configuration, test, and linking controls.
- Verify overlap activation, a successful test with the replacement signer,
  and retirement. Test that the previous signer is rejected after rotation.
