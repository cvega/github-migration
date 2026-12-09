<script lang="ts">
  import { untrack } from "svelte";
  import { enhance } from "$app/forms";
  import Octicon from "$lib/components/Octicon.svelte";
  import { exportedTeamSlug } from "$lib/migrate/ghes-decisions";
  import { isAtlassianAccountId } from "$lib/source/bitbucket-cloud-account";
  import { getSourceProviderAdapter } from "$lib/source-provider";
  import type { PageData } from "./$types";

  let { destination, scopes, sources, team, action, submit, close, busy }: {
    destination: PageData["scopes"][number]; scopes: PageData["scopes"]; sources: (PageData["reclaimSources"][number] & { workspace?: string })[];
    team: boolean; action: string; submit: NonNullable<Parameters<typeof enhance>[1]>; close: () => void; busy: boolean;
  } = $props();
  let selectedSource = $state("");
  let selectedOrg = $state("");
  let sourceName = $state("");
  let login = $state("");
  let decision = $state(untrack(() => team ? "" : "map"));
  const source = $derived(sources.find(s => s.label === selectedSource) ?? sources[0]!);
  const organization = $derived(selectedOrg || destination.organization);
  const reclaim = $derived(destination.platform === "ghec");
  const sourceKind = $derived(reclaim ? "mannequin-login" : `ghe-migrator:${source.provider}${team ? ":team" : ""}`);
  type Card = { name: string; detail: string };
  const cloud = $derived(!reclaim && !team && source.workspace !== undefined);
  const chip = $derived(cloud && source.workspace ? `Bitbucket Cloud · ${source.workspace}` : source.label);
  const sourceLabel = $derived(chip.split(" · "));
  let query = $state("");
  let personId = $state("");
  function initials(name: string) {
    return name.trim().split(/\s+/).slice(0, 2).map(word => word.charAt(0)).join("");
  }
  type Person = Card & { identity: string };
  function lookup<T = Card>(side: string, getName: () => string) {
    type Result = { card: T | null; failure?: "invalid" | "unavailable" | "denied" };
    let result = $state.raw<Result | null>(null);
    $effect(() => {
      const name = getName();
      const params = new URLSearchParams({ side, name, sourceKind, target: destination.target, org: organization });
      params.set("sourceOrigin", source.origin);
      if (reclaim) params.set("provider", source.provider);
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
  const from = lookup("from", () => cloud ? "" : sourceName);
  const people = lookup<Person[]>("people", () => cloud ? query : "");
  const chosen = $derived(people.result?.card?.find(row => row.identity === personId));
  const unseenAccount = $derived(people.result?.card?.length === 0 && isAtlassianAccountId(query) ? query : "");
  const cloudIdentity = $derived(chosen?.identity ?? unseenAccount);
  const sourceDisplayName = $derived(cloud ? chosen?.name ?? unseenAccount : sourceName);
  const creating = $derived(decision === "create");
  const slug = $derived(exportedTeamSlug(sourceName, sourceKind, source.origin));
  const targetName = $derived(creating ? slug : login);
  const to = lookup("to", () => targetName);
  const separate = $derived(decision === "separate");
  const checked = $derived(to.result && ((!reclaim && to.result.failure === "unavailable") || (!to.result.failure && (separate || creating ? !to.result.card : !!to.result.card))));
</script>

{#snippet feedback(message: string, tone: "neutral" | "danger" | "success" = "neutral")}
  <span class={tone}>{#if tone === "success"}<Octicon name="check" size={16} /> {/if}{message}</span>
{/snippet}
<form method="POST" {action} use:enhance={submit} class="overflow-hidden rounded-xl border border-gray-700 bg-gray-900 text-sm">
  <input type="hidden" name="target" value={destination.target} /><input type="hidden" name="organization" value={organization} />
  <input type="hidden" name="sourceKind" value={sourceKind} /><input type="hidden" name={reclaim ? "reclaimSource" : "source"} value={source.label} />
  {#if reclaim}<input type="hidden" name="reclaimProvider" value={source.provider} />{/if}
  <input type="hidden" name="sourceOrigin" value={source.origin} />
  <header class="flex items-center justify-between gap-3 p-4 sm:p-5">
    <div><h3 class="text-base font-semibold">New {team ? "team" : "user"} mapping</h3>
      <p class={{"desktop-scope":!team && !reclaim}}>{reclaim ? `Applies to every repository migrated into ${organization} on GitHub Enterprise Cloud.` : team ? "Applies to this group in every project migrated into the organization." : `Applies to every repository migrated to ${destination.host}.`}</p>{#if !team && !reclaim}<p class="phone-scope">Applies to this GHES instance.</p>{/if}</div>
    <button type="button" aria-label="Close mapping panel" onclick={close} disabled={busy}><Octicon name="x" size={16} /></button>
  </header>
  <div class="body">
    {#if reclaim}
      <input type="hidden" name="decision" value="map" />
      <p class="info"><Octicon name="info" /> Reclaim a mannequin as an organization member after import.</p>
    {:else}
      <fieldset><legend class="sr-only">Decision</legend>
        {#each ["map", team ? "create" : "separate"] as value (value)}
          {@const teamLabel = value === "map" ? "Merge into an existing team" : `Create on GHES as ${organization}/${slug || "team"}`}
          <label><input type="radio" class="sr-only" name="decision" {value} bind:group={decision} />
            <span class={["desktop-scope", {"team-option":team}]}>{team ? teamLabel : value === "map" ? "Map to an existing user" : "Keep as a separate user"}</span>
            <span class="phone-scope">{team ? teamLabel : value === "map" ? "Map to existing" : "Keep separate"}</span>
          </label>
        {/each}
      </fieldset>
    {/if}
    <div class="path">
      <section>
        <span>Source</span>
        <div class="endpoint" title={chip}>
          <Octicon name={getSourceProviderAdapter(source.provider).presentation.icon} size={16} />
          <span>{sourceLabel[0]}</span><small>{sourceLabel[1]}</small><Octicon name="chevron-down" />
          <select aria-label="Configured source" value={source.label} onchange={e => { selectedSource = e.currentTarget.value; sourceName = ""; query = ""; personId = ""; }}>
            {#each sources as s (s.label)}<option value={s.label}>{!team && s.workspace ? `Bitbucket Cloud · ${s.workspace}` : s.label}</option>{/each}
          </select>
        </div>
        {#if cloud}
          <label for="cloud-person">Person</label>
          <div class="input-field person"><Octicon name="search" size={16} /><input id="cloud-person" maxlength="128" value={query} {@attach el => el.focus()}
            oninput={e => { query = e.currentTarget.value; personId = ""; }} /></div>
          <input type="hidden" name="sourceIdentity" value={cloudIdentity} /><input type="hidden" name="workspace" value={source.workspace} />
          <div class="people">
            {#each people.result?.card ?? [] as row (row.identity)}
              <button type="button" aria-pressed={personId === row.identity} onclick={() => personId = row.identity}>
                <b>{initials(row.name)}</b>
                <span><strong>{row.name}</strong><small>{row.detail}</small></span>
              </button>
            {/each}
            <p role="status">{people.result?.failure ? "Could not check this name." : unseenAccount ? "Account ID, not in the profile. You can still save it." : "Not listed? Profile the workspace, or paste an Atlassian account ID."}</p>
          </div>
        {:else}
          <label for="mapping-source">{team ? "Group" : "Username"}</label>
          <div class={["input-field", {user:!team}]}><input id="mapping-source" required name="sourceIdentity" maxlength="2048" bind:value={sourceName} {@attach el => el.focus()} /></div>
          <div class="feedback" role="status">
            {#if sourceName}
              {#if !from.result}{@render feedback("Checking…")}
              {:else if from.result.failure}{@render feedback("Could not check this name.")}
              {:else if from.result.card}<b class="avatar">{from.result.card.name.charAt(0)}</b><span>{from.result.card.name} · {from.result.card.detail.replace(/^Found in profile · /, "")}</span>
              {:else}{@render feedback("Not in the profile yet. You can still save it.")}{/if}
            {/if}
          </div>
        {/if}
      </section>
      <div class="arrow"><Octicon name="arrow-right" /></div>
      <section>
        <span>{team || reclaim ? "Organization" : "Destination"}</span>
        <div class={["endpoint", {readonly:!team && !reclaim}]} title={team || reclaim ? `${organization} · ${destination.host}` : destination.host}>
          <Octicon name="mark-github" size={16} />
          {#if team || reclaim}<span>{organization}</span>{:else}<span class="desktop-scope">GitHub Enterprise Server</span><span class="phone-scope">GHES</span>{/if}
          <small>{destination.host}</small>
          {#if team || reclaim}<Octicon name="chevron-down" /><select aria-label={reclaim ? "GitHub organization" : "GHES organization"} value={organization} onchange={e => selectedOrg = e.currentTarget.value}>
            {#each scopes.filter(s => s.target === destination.target) as s (s.organization)}<option>{s.organization}</option>{/each}
          </select>{/if}
        </div>
        <label for="mapping-login">{reclaim ? "Organization member" : creating ? "New team" : team ? "Existing team" : separate ? "New GHES username" : "Existing GHES username"}</label>
        <div class={["input-field", {user:!team}]}><input id="mapping-login" required name="targetLogin" maxlength={team ? 100 : 39} value={targetName} readonly={creating} oninput={e => login = e.currentTarget.value} aria-invalid={!!((separate || creating) && to.result?.card)} /></div>
        <div class="feedback" role="status">
          {#if targetName}
            {#if !to.result}{@render feedback("Checking…")}
            {:else if to.result.failure === "invalid"}{@render feedback("Enter a valid destination name.", "danger")}
            {:else if to.result.failure}{@render feedback(reclaim ? "Couldn’t check organization membership." : "Couldn’t check GHES right now.")}
            {:else if (separate || creating) && to.result.card}{@render feedback(`${targetName} already exists on GHES`, "danger")}
            {:else if creating}{@render feedback(`${targetName} is available on GHES`, "success")}
            {:else if separate}{@render feedback("Will be imported as a new suspended user", "success")}
            {:else if to.result.card}{@render feedback(reclaim ? `${to.result.card.name} · ${to.result.card.detail}` : `${to.result.card.name} exists on GHES`, "success")}
            {:else if reclaim}{@render feedback(`No active member named ${login} in ${organization}`, "danger")}
            {:else}{@render feedback(`No GHES ${team ? "team" : "user"} named ${login}`, "danger")}{/if}
          {/if}
        </div>
      </section>
    </div>
  </div>
  <footer class="flex flex-wrap items-center gap-2 border-t border-gray-800 bg-gray-950 px-4 py-3 sm:px-5">
    <p class={["mr-auto flex-1", {warning:team && decision === "map"}]}>{#if creating}Keeps the exported members and repository access.
      {:else if team && decision === "map"}<Octicon name="alert" size={16} /> Members of this team get access to the imported repositories.
      {:else if team}Choose how to import this group.
      {:else if reclaim}After import, send an invitation for {#if login}<code>@{login}</code>{:else}the organization member{/if} to claim {sourceName ? `${sourceName}'s` : "this user's"} history. It moves when they accept.
      {:else if separate}Imported as a new suspended user.
      {:else if sourceDisplayName && login}{sourceDisplayName}'s pull requests, reviews and comments will be credited to <code>@{login}</code>.
      {:else}Their history will be attributed to the existing GHES user.{/if}</p>
    <button type="button" onclick={close} disabled={busy}>Cancel</button><button type="submit" disabled={busy || !decision || !checked || !(cloud ? cloudIdentity : sourceName)}>Save mapping</button>
  </footer>
</form>
<style>
  .body { padding:0 20px 22px; }
  fieldset,.info { padding:4px; border:1px solid var(--borderColor-default); border-radius:7px; background:var(--bgColor-default); }
  fieldset { display:grid; grid-template-columns:1fr 1fr; }
  fieldset label { display:grid; place-items:center; height:32px; color:var(--fgColor-muted); cursor:pointer; border-radius:4px; }
  fieldset label:has(.team-option) { height:auto; min-height:32px; text-align:center; overflow-wrap:anywhere; }
  fieldset label:has(:checked) { background:var(--bgColor-neutral-muted); color:var(--fgColor-default); font-weight:600; }
  fieldset label:has(:focus-visible),.endpoint:focus-within,section input:focus-visible { outline:2px solid var(--fgColor-accent); outline-offset:1px; }
  .info { display:flex; align-items:center; gap:8px; padding:8px 12px; }
  .path { display:grid; grid-template-columns:minmax(0,1fr) 16px minmax(0,1fr); gap:6px 16px; margin-top:20px; }
  section { display:grid; grid-row:1 / span 5; grid-template-rows:subgrid; grid-template-columns:minmax(0,1fr); min-width:0; }
  section:last-child { grid-column:3; }
  section > label { margin-top:10px; }
  .arrow { grid-area:4 / 2; align-self:center; color:var(--fgColor-muted); }
  .endpoint,section input { height:36px; width:100%; border:1px solid var(--borderColor-default); border-radius:6px; background:var(--bgColor-default); }
  .endpoint { position:relative; display:flex; align-items:center; gap:8px; padding:0 10px; }
  .endpoint span,.endpoint small { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .endpoint small { flex:1; color:var(--fgColor-muted); font-size:inherit; }
  .endpoint :global(svg),.info :global(svg) { flex:none; }
  .endpoint select { position:absolute; inset:0; width:100%; height:100%; opacity:0; cursor:pointer; }
  .readonly { background:transparent; border-color:var(--borderColor-muted); }
  .input-field { position:relative; }
  section input { background:var(--bgColor-inset); padding:0 10px; font-family:var(--font-mono); }
  .user::before { content:"@"; position:absolute; top:50%; transform:translateY(-50%); left:10px; color:var(--fgColor-muted); pointer-events:none; }
  .user input { padding-left:27px; }
  input[aria-invalid=true] { border-color:var(--fgColor-danger); }
  p,.feedback { color:var(--fgColor-muted); overflow-wrap:anywhere; }
  .person { display:grid; align-items:center; }
  .person :global(svg) { position:absolute; left:12px; color:var(--fgColor-muted); }
  .person input { padding-left:38px; font-family:inherit; }
  .people { align-self:start; overflow:hidden; overflow-wrap:anywhere; }
  .people button { display:flex; width:100%; align-items:center; gap:12px; padding:10px 12px; text-align:left; border-radius:4px; }
  .people button:hover,.people button:focus-visible,.people button[aria-pressed=true] { background:var(--bgColor-accent-muted); }
  .people b { display:grid; place-items:center; flex:none; width:32px; height:32px; border-radius:50%; background:var(--bgColor-done-muted); color:var(--fgColor-done); }
  .people button:nth-child(even) b { background:var(--bgColor-success-muted); color:var(--fgColor-success); }
  .people small { display:block; font-size:inherit; color:var(--fgColor-muted); }
  .people p { padding:6px 0; font-size:13px; }
  .path:has(.people) .feedback { align-self:start; }
  .feedback { display:flex; align-items:center; gap:6px; font-size:13px; }
  .danger { color:var(--fgColor-danger); }
  .success { color:var(--fgColor-success); }
  .avatar { display:grid; place-items:center; flex:none; width:18px; height:18px; border-radius:50%; background:var(--bgColor-neutral-muted); }
  footer button { padding:6px 14px; border:1px solid var(--borderColor-default); border-radius:6px; background:var(--bgColor-muted); }
  footer button[type=submit] { color:white; background:var(--bgColor-success-emphasis); }
  button:disabled { opacity:.5; }
  .warning { display:flex; align-items:center; gap:6px; color:var(--fgColor-attention); }
  .phone-scope { display:none; }
  @media(max-width:760px) {
    .desktop-scope { display:none; } .phone-scope { display:block; }
    .body { padding:0 16px 18px; }
    .path { grid-template-columns:minmax(0,1fr); row-gap:12px; }
    section,section:last-child { grid-area:auto; grid-template-rows:auto; row-gap:6px; }
    .arrow { grid-area:auto; justify-self:center; transform:rotate(90deg); }
    footer p { flex-basis:100%; }
    footer button { flex:1; height:44px; }
  }
</style>
