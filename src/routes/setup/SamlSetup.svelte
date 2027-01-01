<script lang="ts">
  import { onMount, untrack } from "svelte";
  import Octicon from "$lib/components/Octicon.svelte";
  import { type SamlAttempt, type SamlConfiguration, SamlRequestError, type SamlSetupData, samlError, samlRequest } from "$lib/saml-ui";

  let { initial, attemptId = null }: { initial: SamlSetupData | null; attemptId?: string | null } = $props();
  const button = "inline-flex min-h-8 items-center justify-center gap-1.5 rounded-md border border-gray-600 bg-gray-800 px-3 py-1.5 text-sm font-semibold text-gray-100 hover:bg-gray-700 disabled:opacity-50";
  const primary = "inline-flex min-h-8 items-center justify-center rounded-md border border-green-700 bg-green-700 px-3 py-1.5 text-sm font-semibold text-white hover:bg-green-600 disabled:opacity-50";
  const input = "w-full min-w-0 rounded-md border border-gray-600 bg-gray-950 px-3 py-2 text-sm text-gray-50";
  const link = "text-sm font-medium text-blue-400 hover:underline";

  const nameIdFormats = [
    { value: "urn:oasis:names:tc:SAML:2.0:nameid-format:persistent", label: "Persistent" },
    { value: "urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress", label: "Email address" },
    { value: "urn:oasis:names:tc:SAML:1.1:nameid-format:unspecified", label: "Unspecified" },
  ];

  function editor(configuration?: SamlConfiguration | null) {
    const subject = configuration?.subject;
    return {
      issuer: configuration?.issuer ?? "",
      redirectUrl: configuration?.redirectUrl ?? "",
      mode: subject && "attribute" in subject ? "attribute" : "nameIdFormat",
      identifier: subject ? ("attribute" in subject ? subject.attribute : subject.nameIdFormat) : "urn:oasis:names:tc:SAML:2.0:nameid-format:persistent",
      certificates: configuration?.certificates.map((cert) => cert.pem.trim()).join("\n") ?? "",
    };
  }

  let setup = $state(untrack(() => initial));
  let form = $state(untrack(() => editor(initial?.draft)));
  let editorToken = $state(untrack(() => initial?.setupToken));
  let editing = $state(untrack(() => Boolean(initial?.draft || (!initial?.active && !initial?.disabled))));
  let busy = $state(false);
  let notice = $state("");
  let error = $state("");
  let fields = $state<string[]>([]);
  let stale = $state(false);
  let testUser = $state("");
  let signer = $state("");
  let attempt = $state<SamlAttempt | null>(null);
  let currentAttempt = $state<string | null>(null);
  let continueUrl = $state<string | null>(null);
  let confirm = $state<"activate" | "disable" | "reset" | null>(null);
  let metadataOpen = $state(false);
  let metadataOptions = $state<{ issuer: string; redirectUrl: string; certificates: string[]; signers: { fingerprint: string; expiresAt: string }[] }[]>([]);
  let metadataRequest = 0;
  let metadataChoice = $state(0);
  let metadataError = $state("");
  const draft = $derived(setup?.draft);
  const customFormat = $derived(form.mode !== "attribute" && !nameIdFormats.some((format) => format.value === form.identifier));
  const draftChanged = $derived(JSON.stringify(form) !== JSON.stringify(editor(draft)));
  const activeUnavailable = $derived(Boolean(setup?.active && setup.active.origin !== setup.serviceProvider?.origin));

  function date(value: string) { return value.slice(0, 10); }
  function testTime(value: string) { return value ? `${value.slice(0, 10)} ${value.slice(11, 16)} UTC` : ""; }
  function fingerprint(value: string) { return `${value.slice(0, 11)}…${value.slice(-8)}`; }
  function showDialog(dialog: HTMLDialogElement) { dialog.showModal(); }

  async function refresh(reset = false) {
    setup = await samlRequest<SamlSetupData>();
    if (reset) {
      form = editor(setup.draft ?? setup.active ?? setup.disabled);
      editorToken = setup.setupToken;
    }
  }

  function report(cause: unknown) {
    const failure = cause instanceof SamlRequestError ? cause : null;
    stale = failure?.code === "stale_revision";
    fields = failure?.fields ?? [];
    error = fields.length ? "Check the highlighted fields and try again." : samlError(cause);
  }

  async function run(operation: () => Promise<void>) {
    if (busy) return;
    busy = true;
    error = ""; notice = ""; fields = []; stale = false;
    try { await operation(); }
    catch (cause) { report(cause); }
    finally { busy = false; }
  }

  function startEdit(configuration?: SamlConfiguration | null) {
    form = editor(configuration);
    editorToken = setup?.setupToken;
    editing = true;
  }

  async function save(resetLinks = false) {
    await run(async () => {
      const certificates = form.certificates.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) ?? [];
      if (!certificates.length || form.certificates.replace(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g, "").trim()) {
        throw new SamlRequestError("Check signing certificates.", undefined, ["settings.certificates"]);
      }
      try {
        await samlRequest("", {
          action: "save", setupToken: editorToken, confirmLinkReset: resetLinks,
          settings: { issuer: form.issuer.trim(), redirectUrl: form.redirectUrl.trim(), certificates, subject: { [form.mode]: form.identifier.trim() } },
        });
      } catch (cause) {
        if (cause instanceof SamlRequestError && cause.code === "draft_links_reset") { confirm = "reset"; return; }
        confirm = null;
        throw cause;
      }
      confirm = null;
      await refresh(true);
      currentAttempt = null; attempt = null; continueUrl = null;
      notice = "Draft saved.";
    });
  }

  async function readAttempt(id: string) {
    attempt = await samlRequest<SamlAttempt>(`?attempt=${encodeURIComponent(id)}`);
    await refresh();
  }

  onMount(() => {
    const id = attemptId;
    if (id && setup?.serviceProvider) {
      currentAttempt = id;
      void run(() => readAttempt(id));
    }
  });

  async function testSignIn() {
    if (!draft || !testUser || busy) return;
    const tab = window.open("about:blank", "_blank");
    if (tab) tab.opener = null;
    await run(async () => {
      try {
        const result = await samlRequest<{ location: string; attemptId: string }>("", {
          action: "test", username: testUser, revision: draft?.revision,
          linksVersion: draft?.linksVersion, signerFingerprint: draft?.certificates.some((cert) => cert.fingerprint === signer) ? signer : undefined,
        });
        currentAttempt = result.attemptId;
        continueUrl = tab ? null : result.location;
        if (tab) tab.location.replace(result.location);
        await readAttempt(result.attemptId);
      } catch (cause) {
        tab?.close();
        throw cause;
      }
    });
  }

  async function finish(action: "activate" | "disable") {
    await run(async () => {
      const configuration = action === "activate" ? draft : setup?.active;
      try {
        await samlRequest("", { action, revision: configuration?.revision, linksVersion: configuration?.linksVersion });
      } finally {
        confirm = null;
      }
      editing = false;
      currentAttempt = null; attempt = null; continueUrl = null;
      notice = action === "activate" ? "SSO activated." : "SSO disabled. Settings and links were kept.";
      await refresh();
    });
  }

  async function previewMetadata(file?: File) {
    const request = ++metadataRequest;
    metadataOptions = []; metadataChoice = 0; metadataError = "";
    if (!file) return;
    try {
      if (file.size > 128 * 1024) throw new SamlRequestError("Select a metadata file up to 128 KB.");
      const result = await samlRequest<{ options: typeof metadataOptions }>("", { action: "previewMetadata", xml: await file.text() });
      if (request === metadataRequest) metadataOptions = result.options;
    } catch (cause) {
      if (request === metadataRequest) metadataError = samlError(cause);
    }
  }

  function useMetadata() {
    const selected = metadataOptions[metadataChoice];
    if (!selected) return;
    form = { ...form, issuer: selected.issuer, redirectUrl: selected.redirectUrl, certificates: selected.certificates.join("\n") };
    metadataOpen = false;
  }

  async function copy(value: string, label: string) {
    try { await navigator.clipboard.writeText(value); notice = `${label} copied.`; }
    catch { report(new SamlRequestError("Copy is unavailable. Select the value to copy it.")); }
  }
</script>

<section id="single-sign-on" class="space-y-4" aria-labelledby="saml-setup-heading">
  <header class="flex flex-wrap items-start justify-between gap-3">
    <div><h2 id="saml-setup-heading" class="text-lg font-semibold">Single sign-on</h2><p class="mt-1 text-sm text-gray-400">Manage SAML sign-in for the Toolkit.</p></div>
    <span class="rounded-full border px-2.5 py-0.5 text-xs {setup?.active && !activeUnavailable ? 'border-green-500/40 text-green-300' : 'border-gray-600 text-gray-300'}">
      {activeUnavailable ? "SSO unavailable" : setup?.active ? "SSO enabled" : setup?.disabled ? "SSO disabled" : "Not configured"}
    </span>
  </header>
  {#if error}
    <p {@attach (node) => node.focus()} tabindex="-1" role="alert" class="rounded-md border border-red-500/40 bg-red-500/10 p-3 text-sm text-red-300">{error}</p>
    {#if stale}<button type="button" class={button} onclick={() => void run(async () => { await refresh(true); editing = true; currentAttempt = null; attempt = null; })}>Reload latest draft</button>{/if}
  {/if}
  {#if notice}<p role="status" class="text-sm text-green-300">{notice}</p>{/if}

  {#if !setup}
    <p class="text-sm text-gray-400">Enable dashboard authentication to configure SSO.</p>
  {:else if !setup.serviceProvider}
    <p class="text-sm text-gray-400">Configure the Toolkit’s public HTTPS address to enable SSO.</p>
  {:else}
    {#if setup.active || setup.disabled}
      {@const saved = setup.active ?? setup.disabled}
      <div class="flex flex-wrap items-center justify-between gap-3 border-y border-gray-700 py-3">
        <div class="min-w-0">
          <h3 class="text-sm font-semibold">{setup.active ? "Active configuration" : "Disabled configuration"}</h3>
          <p class="mt-1 text-sm wrap-anywhere text-gray-400">{saved?.issuer}</p>
          {#each saved?.certificates ?? [] as cert (cert.fingerprint)}
            <p class="text-xs text-gray-400">{fingerprint(cert.fingerprint)} · {cert.expiresAt <= new Date().toISOString() ? "Expired" : "Expires"} {date(cert.expiresAt)}</p>
          {/each}
        </div>
        <div class="flex flex-wrap gap-2">
          {#if !editing}<button type="button" class={button} onclick={() => startEdit(saved)}>{setup.active ? "Edit configuration" : "Restore SSO"}</button>{/if}
          {#if setup.active}<button type="button" class={button} disabled={busy} onclick={() => (confirm = "disable")}>Disable SSO</button>{/if}
        </div>
      </div>
    {/if}

    {#if editing}
      <div class="divide-y divide-gray-700 overflow-hidden rounded-lg border border-gray-700">
        <div class="flex flex-wrap items-center justify-between gap-2 bg-gray-900 px-4 py-3"><h3 class="text-sm font-semibold">Draft configuration</h3>{#if draft}<span class="text-sm text-gray-400">{draftChanged ? "Unsaved changes" : "Changes saved as draft"}</span>{/if}</div>
        <section class="grid gap-3 p-4 lg:grid-cols-[11rem_minmax(0,1fr)]">
          <div><h4 class="text-sm font-semibold">Service provider</h4><a href="/saml/metadata" download="toolkit-sp-metadata.xml" class={link}>Download SP metadata</a></div>
          <div class="grid gap-3 sm:grid-cols-2">
            {#each [{label: "Entity ID", value: setup.serviceProvider.entityId}, {label: "ACS URL", value: setup.serviceProvider.acsUrl}] as {label, value} (label)}
              <div class="min-w-0 space-y-1"><span class="text-sm font-semibold">{label}</span><div class="flex min-w-0 items-center gap-2 rounded-md border border-gray-700 bg-gray-900 p-2"><code class="min-w-0 flex-1 text-xs wrap-anywhere">{value}</code><button type="button" class={button} aria-label={`Copy ${label}`} onclick={() => void copy(value, label)}>Copy</button></div></div>
            {/each}
          </div>
        </section>
        <form id="saml-draft-form" class="grid gap-3 p-4 lg:grid-cols-[11rem_minmax(0,1fr)]" onsubmit={(event) => { event.preventDefault(); void save(); }}>
          <div><h4 class="text-sm font-semibold">Identity provider</h4><button type="button" class={link} onclick={() => { metadataRequest++; metadataOptions = []; metadataError = ""; metadataOpen = true; }}>Import IdP metadata</button></div>
          <div class="min-w-0 space-y-3">
            <div class="grid gap-3 sm:grid-cols-2">
              <label class="space-y-1 text-sm"><span class="font-semibold">IdP issuer</span><input class={input} required maxlength="1024" aria-invalid={fields.includes("settings.issuer")} bind:value={form.issuer} /></label>
              <label class="space-y-1 text-sm"><span class="font-semibold">IdP sign-in URL</span><input class={input} type="url" required maxlength="2048" aria-invalid={fields.includes("settings.redirectUrl")} bind:value={form.redirectUrl} /></label>
              <label class="space-y-1 text-sm"><span class="font-semibold">Account identifier</span><select class={input} bind:value={form.mode} onchange={() => (form.identifier = form.mode === "attribute" ? "" : editor().identifier)}><option value="nameIdFormat">NameID</option><option value="attribute">Named attribute</option></select></label>
              {#if form.mode === "attribute"}
                <label class="space-y-1 text-sm"><span class="font-semibold">Attribute name</span><input class={input} required maxlength="1024" aria-invalid={fields.some((field) => field.startsWith("settings.subject"))} bind:value={form.identifier} /></label>
              {:else}
                <label class="space-y-1 text-sm"><span class="font-semibold">Expected NameID format</span>
                  <select class={input} value={customFormat ? "" : form.identifier} onchange={(event) => (form.identifier = event.currentTarget.value)}>
                    {#each nameIdFormats as format (format.value)}<option value={format.value}>{format.label}</option>{/each}
                    <option value="">Custom format</option>
                  </select>
                </label>
                {#if customFormat}<label class="space-y-1 text-sm sm:col-span-2"><span class="font-semibold">Custom NameID format</span><input class={input} required maxlength="1024" aria-invalid={fields.some((field) => field.startsWith("settings.subject"))} bind:value={form.identifier} /></label>{/if}
              {/if}
            </div>
            <details open={!draft || fields.some((field) => field.startsWith("settings.certificates"))}>
              <summary class="cursor-pointer text-sm font-semibold">Signing certificates{draft ? ` · ${draft.certificates.length} in draft` : ""}</summary>
              {#each draft?.certificates ?? [] as cert (cert.fingerprint)}
                <p class="mt-1 text-xs wrap-anywhere text-gray-400">{cert.fingerprint} · {cert.expiresAt <= new Date().toISOString() ? "Expired" : "Expires"} {date(cert.expiresAt)}</p>
              {/each}
              <label class="mt-2 block space-y-1 text-sm">Public certificates (PEM)<textarea class={`${input} font-mono`} rows="4" maxlength="32768" aria-invalid={fields.some((field) => field.startsWith("settings.certificates"))} bind:value={form.certificates}></textarea></label>
            </details>
          </div>
        </form>
        <section class="grid gap-3 p-4 lg:grid-cols-[11rem_minmax(0,1fr)]">
          <div><h4 class="text-sm font-semibold">Test sign-in</h4><p class="text-sm text-gray-400">Uses a linked test account.</p></div>
          <div class="min-w-0 space-y-2">
            {#if draft && setup.testAccounts.length}
              <div class="flex flex-col gap-2 sm:flex-row sm:items-end">
                <label class="min-w-0 flex-1 space-y-1 text-sm"><span class="font-semibold">Toolkit account</span><select class={input} bind:value={testUser}><option value="">Choose linked account</option>{#each setup.testAccounts as account (account.username)}<option value={account.username}>{account.displayName ?? account.username}</option>{/each}</select></label>
                {#if draft.certificates.length > 1}<label class="min-w-0 flex-1 space-y-1 text-sm"><span class="font-semibold">Signing certificate</span><select class={input} bind:value={signer}><option value="">Prefer a trusted signer</option>{#each draft.certificates as cert (cert.fingerprint)}<option value={cert.fingerprint}>{fingerprint(cert.fingerprint)}</option>{/each}</select></label>{/if}
                <button type="button" class={button} disabled={busy || draftChanged || !setup.testAccounts.some((account) => account.username === testUser)} onclick={() => void testSignIn()}>Test sign-in <Octicon name="link-external" size={16} /></button>
              </div>
            {:else if draft}<a href="/admin/users" class={link}>Link a test account</a>
            {:else}<p class="text-sm text-gray-400">Save a draft to test sign-in.</p>{/if}
            {#if draftChanged && draft}<p class="text-sm text-gray-400">Save changes before testing.</p>{/if}
            {#if currentAttempt}<button type="button" class={link} disabled={busy} onclick={() => currentAttempt && void run(() => readAttempt(currentAttempt!))}>Check test status</button>{/if}
            {#if continueUrl}<a href={continueUrl} class={link}>Continue test in this tab</a>{/if}
            {#if attempt?.status === "passed" || draft?.testedAt}
              <p role="status" class="rounded-md border border-green-500/40 bg-green-500/10 p-2 text-sm wrap-anywhere text-green-200"><Octicon name="check" size={16} /> Test passed · {fingerprint((attempt?.status === "passed" ? attempt.signerFingerprint : draft?.certificates.find((cert) => cert.verifiedSigner)?.fingerprint) ?? "")} · {testTime(attempt?.finishedAt ?? draft?.testedAt ?? "")}</p>
            {/if}
            {#if attempt && attempt.status !== "passed"}
              <p role="status" class="text-sm text-gray-300">{ { pending: "Test pending.", failed: "Test failed. Try again.", expired: "Test expired. Start a new test.", superseded: "Draft changed. Start a new test." }[attempt.status] }</p>
            {/if}
          </div>
        </section>
        <div class="flex flex-wrap items-center justify-between gap-3 bg-gray-900 px-4 py-3">
          <a href="/admin/users" class={link}>Manage account links</a>
          <div class="flex flex-wrap gap-2"><button type="submit" form="saml-draft-form" class={button} disabled={busy}>Save draft</button><button type="button" class={primary} disabled={busy || draftChanged || !draft?.testedAt} onclick={() => (confirm = "activate")}>Activate SSO</button></div>
        </div>
      </div>
    {/if}
  {/if}
</section>

{#if confirm}
  <dialog {@attach showDialog} onclose={() => (confirm = null)} aria-labelledby="saml-confirm-title" class="m-auto w-[calc(100%-2rem)] max-w-md rounded-lg border border-gray-700 bg-gray-900 p-5 text-gray-50 backdrop:bg-black/60">
    <h2 id="saml-confirm-title" class="text-lg font-semibold">{confirm === "activate" ? "Activate SSO?" : confirm === "disable" ? "Disable SSO?" : "Change identity and remove draft links?"}</h2>
    <p class="my-3 text-sm wrap-anywhere text-gray-300">
      {#if confirm === "activate"}Activate the tested draft for {draft?.issuer}. Existing SAML sessions will end. Only designated recovery administrators will be able to sign in with a password. {#if setup?.relinksRequired}{setup.relinksRequired} accounts will need to be relinked.{/if}
      {:else if confirm === "disable"}Current SAML sessions will end. SAML-linked users will be unable to sign in until SSO is restored. Configuration and account links are kept.
      {:else}The issuer or account identifier changed. Draft links for the previous identity will be removed when you save.{/if}
    </p>
    <div class="flex flex-wrap justify-end gap-2">
      <button type="button" class={button} disabled={busy} onclick={() => (confirm = null)}>Cancel</button>
      <button type="button" class={primary} disabled={busy} onclick={() => confirm === "reset" ? void save(true) : confirm && void finish(confirm)}>{confirm === "activate" ? "Activate SSO" : confirm === "disable" ? "Disable SSO" : "Save and remove draft links"}</button>
    </div>
  </dialog>
{/if}

{#if metadataOpen}
  <dialog {@attach showDialog} onclose={() => (metadataOpen = false)} aria-labelledby="saml-import-title" class="m-auto w-[calc(100%-2rem)] max-w-lg space-y-3 rounded-lg border border-gray-700 bg-gray-900 p-5 text-gray-50 backdrop:bg-black/60">
    <h2 id="saml-import-title" class="text-lg font-semibold">Import IdP metadata</h2>
    <label class="block space-y-1 text-sm">Metadata XML<input type="file" accept=".xml,text/xml,application/xml" class={input} onchange={(event) => void previewMetadata(event.currentTarget.files?.[0])} /></label>
    {#if metadataError}<p role="alert" class="text-sm text-red-300">{metadataError}</p>{/if}
    {#if metadataOptions.length}<label class="block space-y-1 text-sm">Identity provider and endpoint<select class={input} bind:value={metadataChoice}>{#each metadataOptions as option, index (`${index}:${option.issuer}`)}<option value={index}>{option.issuer} · {option.redirectUrl}</option>{/each}</select></label>{/if}
    {#if metadataOptions[metadataChoice]?.signers.length}
      <div class="space-y-1 text-sm">
        <p class="font-semibold">Signing certificates</p>
        <ul class="space-y-2">
          {#each (metadataOptions[metadataChoice]?.signers ?? []) as signer (signer.fingerprint)}
            <li class="wrap-anywhere"><code>{signer.fingerprint}</code><span class="block text-gray-300">Expires {signer.expiresAt.slice(0, 10)} UTC</span></li>
          {/each}
        </ul>
      </div>
    {/if}
    <div class="flex flex-wrap justify-end gap-2"><button type="button" class={button} onclick={() => (metadataOpen = false)}>Cancel</button><button type="button" class={primary} disabled={!metadataOptions.length} onclick={useMetadata}>Use selected metadata</button></div>
  </dialog>
{/if}
