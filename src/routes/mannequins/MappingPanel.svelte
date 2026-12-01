<script lang="ts">
  import { enhance } from "$app/forms";
  import Octicon from "$lib/components/Octicon.svelte";
  import { getSourceProviderAdapter } from "$lib/source-provider";
  import type { PageData } from "./$types";

  let { destination, scopes, sources, team, action, submit, close, busy }: {
    destination: PageData["scopes"][number]; scopes: PageData["scopes"]; sources: PageData["mappingSources"];
    team: boolean; action: string; submit: NonNullable<Parameters<typeof enhance>[1]>; close: () => void; busy: boolean;
  } = $props();
  let provider = $state("");
  let selectedOrg = $state("");
  let sourceName = $state("");
  let login = $state("");
  let decision = $state("map");
  const source = $derived(sources.find(s => s.provider === provider) ?? sources[0]!);
  const organization = $derived(selectedOrg || destination.organization);
  const sourceKind = $derived(`ghe-migrator:${source.provider}${team ? ":team" : ""}`);
  type Card = { name: string; detail: string };
  function lookup(side: string, getName: () => string) {
    type Result = { card: Card | null; failure?: "invalid" | "unavailable" | "denied" };
    let result = $state.raw<Result | null>(null);
    $effect(() => {
      const name = getName();
      const params = new URLSearchParams({ side, name, sourceKind, target: destination.target, org: organization });
      if (side === "to") params.set("decision", decision);
      result = null;
      if (!name) return;
      const abort = new AbortController();
      const timer = setTimeout(async () => {
        try {
          const response = await fetch(`/mannequins/lookup?${params}`, { signal: abort.signal });
          let next: Result;
          if (response.ok) next = { card: await response.json() };
          else {
            const failure = response.status === 400 ? "invalid" : response.status < 500 ? "denied" : "unavailable";
            next = { card: null, failure };
          }
          if (!abort.signal.aborted) result = next;
        } catch {
          if (!abort.signal.aborted) result = { card: null, failure: "unavailable" };
        }
      }, 250);
      return () => { clearTimeout(timer); abort.abort(); };
    });
    return { get result() { return result; } };
  }
  const from = lookup("from", () => sourceName);
  const to = lookup("to", () => login);
  const separate = $derived(decision === "separate");
  const checked = $derived(to.result && (to.result.failure === "unavailable" || (!to.result.failure && (separate ? !to.result.card : !!to.result.card))));
</script>

{#snippet confirmation(card: Card, badge: string)}
  <div class="confirmation" role="status"><b class="avatar">{#if team}<Octicon name="people" size={16} />{:else}{badge}{/if}</b><div class="min-w-0 flex-1"><strong>{card.name}</strong><p>{card.detail}</p></div><Octicon name="check" size={16} /></div>
{/snippet}
{#snippet feedback(message: string, tone: "neutral" | "danger" | "success" = "neutral")}
  <div role="status" class="feedback {tone}">{message}</div>
{/snippet}
<form method="POST" {action} use:enhance={submit} class="overflow-hidden rounded-xl border border-gray-700 bg-gray-900 text-sm">
  <input type="hidden" name="target" value={destination.target} /><input type="hidden" name="organization" value={organization} />
  <input type="hidden" name="sourceKind" value={sourceKind} /><input type="hidden" name="source" value={source.label} />
  <header class="flex items-center justify-between gap-3 border-b border-gray-800 p-4 sm:p-5">
    <div><h3 class="text-base font-semibold">New {team ? "team" : "user"} mapping</h3>
      <p class:desktop-scope={!team}>{team ? "Applies to this group in every project migrated into the organization." : `Applies to every repository migrated to ${destination.host}.`}</p>{#if !team}<p class="phone-scope">Applies to this GHES instance.</p>{/if}</div>
    <button type="button" aria-label="Close mapping panel" onclick={close} disabled={busy}><Octicon name="x" size={16} /></button>
  </header>
  <div class="path">
    <section><div class="endpoint"><span>From</span><div class="chip source-chip" title={source.label}><b data-provider={source.provider}>{getSourceProviderAdapter(source.provider).presentation.initials}</b>
      <span class="source-name">{source.label}</span><span aria-hidden="true">⌄</span>
      <select aria-label="Configured source" value={source.provider} onchange={e => provider = e.currentTarget.value}>
        {#each sources as s (s.provider)}<option value={s.provider}>{s.label}</option>{/each}
      </select></div></div>
      <label for="mapping-source">{team ? "Source group" : "Source username"}</label>
      <div class={["input-field", {user:!team}]}><input id="mapping-source" required name="sourceIdentity" maxlength="2048" bind:value={sourceName} {@attach el => el.focus()} /></div>
      {#if sourceName}
        {#if !from.result}{@render feedback("Checking…")}
        {:else if from.result.failure}{@render feedback("Could not check this name.")}
        {:else if from.result.card}{@render confirmation(from.result.card, from.result.card.name.charAt(0))}
        {:else}{@render feedback("Not in the profile yet. You can still save it.")}{/if}
      {/if}
    </section>
    <fieldset class="connector"><legend class="sr-only">Decision</legend>
      {#each (team ? ["map"] : ["map", "separate"]) as value (value)}
        <label><input type="radio" class="sr-only" name="decision" {value} bind:group={decision} />{team ? "Merge into" : value === "map" ? "Map to" : "Keep separate"}</label>
      {/each}
    </fieldset>
    <section><div class="endpoint"><span>To</span><div class={["flex min-w-0 items-center gap-2", {chip:team}]}><b>GH</b>
      {#if team}<select aria-label="GHES organization" value={organization} onchange={e => selectedOrg = e.currentTarget.value}>
        {#each scopes.filter(s => s.target === destination.target) as s (s.organization)}<option>{s.organization}</option>{/each}
      </select>{:else}{destination.host}{/if}</div></div>
      <label for="mapping-login">{team ? "Existing team" : separate ? "New GHES username" : "Existing GHES username"}</label>
      <div class={["input-field", {user:!team}]}><input id="mapping-login" required name="targetLogin" maxlength={team ? 100 : 39} bind:value={login} /></div>
      {#if login}
        {#if !to.result}{@render feedback("Checking…")}
        {:else if to.result.failure === "invalid"}{@render feedback("Enter a valid destination name.", "danger")}
        {:else if to.result.failure}{@render feedback("Couldn’t check GHES right now.")}
        {:else if separate && to.result.card}{@render feedback(`${login} already exists on GHES`, "danger")}
        {:else if separate}{@render feedback("Will be imported as a new suspended user", "success")}
        {:else if to.result.card}{@render confirmation(to.result.card, to.result.card.name.charAt(0))}
        {:else}{@render feedback(`No GHES ${team ? "team" : "user"} named ${login}`, "danger")}{/if}
      {/if}
    </section>
  </div>
  <footer class="flex flex-wrap items-center gap-2 border-t border-gray-800 bg-gray-950 px-4 py-3 sm:px-5">
    <p class={["mr-auto w-full sm:w-auto", {warning:team}]}>{#if team}<Octicon name="alert" size={16} /> Members of this team get access to the imported repositories.
      {:else if separate}Imported as a new suspended user.
      {:else if sourceName && login}{sourceName}'s pull requests, reviews and comments will be credited to <code>@{login}</code>.
      {:else}Their history will be attributed to the existing GHES user.{/if}</p>
    <button type="button" onclick={close} disabled={busy}>Cancel</button><button type="submit" disabled={busy || !checked || !sourceName}>Save mapping</button>
  </footer>
</form>
<style>
  .path { display:grid; align-items:stretch; grid-template-columns:minmax(0,1fr) auto minmax(0,1fr); gap:12px; padding:24px 20px; }
  section,.connector { min-width:0; background:var(--bgColor-default); border:1px solid var(--borderColor-muted); border-radius:10px; padding:18px; }
  section { grid-row:1 / span 4; display:grid; grid-template-rows:subgrid; grid-template-columns:minmax(0,1fr); row-gap:inherit; overflow-wrap:anywhere; }
  section:last-child { grid-column:3; }
  .endpoint,.chip { display:flex; align-items:center; gap:6px; }
  .endpoint { justify-content:space-between; color:var(--fgColor-muted); }
  .endpoint > span,.endpoint b { flex:none; }
  .endpoint b { padding:3px; border-radius:5px; background:var(--bgColor-neutral-muted); font-size:13px; }
  b[data-provider="gitlab"] { background:var(--bgColor-attention-muted); color:var(--fgColor-attention); }
  b[data-provider="bitbucket-server"] { background:var(--bgColor-accent-muted); color:var(--fgColor-accent); }
  .chip { min-width:0; border:1px solid var(--borderColor-default); padding:3px 8px; border-radius:20px; background:var(--bgColor-muted); }
  .source-chip { position:relative; line-height:1.3; }
  .source-name { overflow:hidden; white-space:nowrap; text-overflow:ellipsis; }
  .source-chip select { position:absolute; inset:0; width:100%; height:100%; opacity:0; cursor:pointer; }
  .source-chip:focus-within { outline:2px solid var(--fgColor-accent); }
  select { min-width:0; max-width:100%; color:var(--fgColor-default); }
  section input { width:100%; height:40px; border:1px solid var(--borderColor-default); border-radius:7px; background:var(--bgColor-inset); padding:10px 12px; font-family:var(--font-mono); }
  .input-field { position:relative; align-self:center; }
  .input-field.user::before { content:"@"; position:absolute; bottom:11px; left:12px; color:var(--fgColor-muted); }
  .input-field.user input { padding-left:32px; }
  section input:focus-visible { outline:none; box-shadow:0 0 0 2px var(--fgColor-accent); }
  .desktop-scope { display:block; } .phone-scope { display:none; }
  @media(max-width:600px) { .desktop-scope {display:none;} .phone-scope {display:block;} }
  .connector { grid-area:3 / 2; position:relative; align-self:center; display:grid; padding:4px; }
  .connector::before,.connector::after { content:""; position:absolute; top:50%; width:13px; height:2px; background:var(--borderColor-accent-muted); }
  .connector::before { right:100%; } .connector::after { left:100%; }
  .connector label { display:grid; place-items:center; cursor:pointer; height:32px; padding:0 12px; border:1px solid transparent; border-radius:6px; }
  .connector label:has(:checked) { border-color:var(--fgColor-accent); color:var(--fgColor-accent); background:var(--bgColor-accent-muted); }
  .connector label:has(:focus-visible) { outline:2px solid var(--fgColor-accent); }
  p { color:var(--fgColor-muted); overflow-wrap:anywhere; }
  .feedback { padding:12px; border:1px solid var(--borderColor-muted); border-radius:8px; background:var(--bgColor-muted); color:var(--fgColor-muted); }
  .danger { border-color:var(--borderColor-danger-muted); background:var(--bgColor-danger-muted); color:var(--fgColor-danger); }
  .success { border-color:var(--borderColor-success-muted); background:var(--bgColor-success-muted); color:var(--fgColor-success); }
  .confirmation { display:flex; align-items:center; gap:12px; padding:12px; border:1px solid var(--borderColor-success-muted); border-radius:8px; background:var(--bgColor-success-muted); color:var(--fgColor-success); }
  .confirmation strong { color:var(--fgColor-default); }
  .avatar { display:grid; place-items:center; flex:none; width:36px; height:36px; border-radius:50%; background:var(--bgColor-accent-muted); color:var(--fgColor-accent); }
  footer button { padding:6px 14px; border:1px solid var(--borderColor-default); border-radius:6px; background:var(--bgColor-muted); }
  footer button[type=submit] { color:white; background:var(--bgColor-success-emphasis); }
  button:disabled { opacity:.5; }
  .warning { display:flex; align-items:center; gap:6px; color:var(--fgColor-attention); }
  @media(max-width:760px) {
    .path { grid-template-columns:minmax(0,1fr); padding:16px; }
    section,section:last-child { grid-area:auto; grid-template-rows:auto; }
    .connector { grid-area:auto; grid-auto-flow:column; grid-auto-columns:1fr; }
    .connector::before,.connector::after { display:none; }
    footer button { flex:1; }
  }
</style>
