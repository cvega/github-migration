<script lang="ts">
  import { invalidateAll } from "$app/navigation";
  import { samlError, samlRequest, SamlRequestError } from "$lib/saml-ui";
  import type { PageData } from "./$types";

  let { username, settings }: { username: string; settings: PageData["saml"] } = $props();
  const button = "rounded-md border border-gray-600 bg-gray-800 px-3 py-2 text-sm font-medium text-gray-100 hover:bg-gray-700 disabled:opacity-50";
  let open = $state(false);
  let slot = $state<"active" | "draft">("draft");
  let subject = $state("");
  let busy = $state(false);
  let error = $state("");
  let stale = $state(false);
  let notice = $state("");
  let removing = $state(false);
  let expected = $state<{ revision: string; subject: string | null } | null>(null);
  const account = $derived(settings.account);
  const editable = $derived(settings.available && !account?.recovery && (settings.activeRevision || settings.draftRevision));

  function showDialog(dialog: HTMLDialogElement) { dialog.showModal(); }

  function selectSlot(value: "active" | "draft") {
    slot = value;
    const revision = slot === "active" ? settings.activeRevision : settings.draftRevision;
    const saved = (slot === "active" ? account?.activeSubject : account?.draftSubject) ?? null;
    expected = revision ? { revision, subject: saved } : null;
    subject = saved ?? "";
    error = ""; stale = false; removing = false;
  }

  async function changeLink(remove: boolean) {
    if (!expected || busy || (!remove && !subject.trim())) return;
    busy = true; error = ""; notice = "";
    try {
      await samlRequest("", {
        action: "link", slot, username, revision: expected.revision, expectedSubject: expected.subject,
        subject: remove ? null : subject,
      });
      await invalidateAll();
      notice = remove ? "SAML link removed." : "SAML link saved.";
      open = false;
    } catch (cause) {
      const code = cause instanceof SamlRequestError ? cause.code : null;
      stale = code === "stale_revision" || code === "stale_link";
      error = samlError(cause);
    } finally { busy = false; }
  }

  async function reload() {
    try { await invalidateAll(); selectSlot(slot); }
    catch (cause) { error = samlError(cause); }
  }
</script>

<section class="space-y-2 p-5" aria-labelledby="saml-account-heading">
  <div class="flex flex-wrap items-start justify-between gap-3">
    <div class="min-w-0">
      <h2 id="saml-account-heading" class="text-sm font-semibold text-gray-200">Sign-in method</h2>
      <p class="mt-1 text-sm text-gray-300">{account?.recovery ? "Local recovery administrator" : account?.activeSubject && !settings.disabled ? "SAML linked" : account?.federated ? "SAML link needed" : "Local password"}</p>
      {#if account?.activeSubject}<p class="text-xs wrap-anywhere text-gray-400">{settings.disabled ? "Saved link" : "Active link"} · {settings.activeIssuer} · <code>{account.activeSubject}</code></p>{/if}
      {#if account?.draftSubject}<p class="text-xs wrap-anywhere text-gray-400">Draft link · {settings.draftIssuer} · <code>{account.draftSubject}</code></p>{/if}
      {#if account?.recovery}<p class="text-xs text-gray-400">This account keeps local access available for SSO recovery.</p>{/if}
    </div>
    {#if editable}
      <button type="button" class={button} onclick={() => { selectSlot(settings.activeRevision ? "active" : "draft"); open = true; }}>{account?.activeSubject || account?.draftSubject ? "Edit SAML link" : "Link SAML identity"}</button>
    {/if}
  </div>
  {#if notice}<p role="status" class="text-sm text-green-300">{notice}</p>{/if}
</section>

{#if open}
  <dialog {@attach showDialog} onclose={() => (open = false)} aria-labelledby="saml-account-dialog-title" class="m-auto w-[calc(100%-2rem)] max-w-md space-y-3 rounded-lg border border-gray-700 bg-gray-900 p-5 text-gray-50 backdrop:bg-black/60">
    <h2 id="saml-account-dialog-title" class="text-lg font-semibold">{removing ? "Remove SAML link?" : "Link SAML identity"}</h2>
    {#if error}<p role="alert" class="text-sm text-red-300">{error}</p>{/if}
    {#if stale}<button type="button" class={button} onclick={() => void reload()}>Reload saved link</button>{/if}
    {#if removing}
      <p class="text-sm text-gray-300">{slot === "active" ? "This account will be signed out and will need a new link to sign in." : "The link will be removed from the draft."}</p>
    {:else}
      <label class="block space-y-1 text-sm">Configuration
        <select class="w-full rounded-md border border-gray-600 bg-gray-950 p-2" value={slot} onchange={(event) => selectSlot(event.currentTarget.value === "active" ? "active" : "draft")}>
          {#if settings.activeRevision}<option value="active">Active configuration</option>{/if}
          {#if settings.draftRevision}<option value="draft">Draft configuration</option>{/if}
        </select>
      </label>
      <label class="block space-y-1 text-sm">Exact IdP subject<input class="w-full rounded-md border border-gray-600 bg-gray-950 p-2" bind:value={subject} maxlength="1024" /></label>
      <p class="text-sm text-gray-400">{slot === "active" ? "An active link switches this account to SAML sign-in and ends its sessions." : "A draft link takes effect on activation."}</p>
    {/if}
    <div class="flex flex-wrap justify-end gap-2">
      <button type="button" class={button} disabled={busy} onclick={() => (open = false)}>Cancel</button>
      {#if expected?.subject && !removing}<button type="button" class={button} disabled={busy || stale} onclick={() => (removing = true)}>Remove link</button>{/if}
      <button type="button" class={button} disabled={busy || stale || !expected || (!removing && !subject.trim())} onclick={() => void changeLink(removing)}>{removing ? "Confirm remove link" : "Save link"}</button>
    </div>
  </dialog>
{/if}
