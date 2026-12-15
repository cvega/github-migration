<script lang="ts">
	import { onMount, tick } from "svelte";
	import { SvelteMap } from "svelte/reactivity";
	import { enhance } from "$app/forms";
	import { page } from "$app/state";
	import Octicon from "$lib/components/Octicon.svelte";
	import { MAX_CSV_ROWS } from "$lib/migrate/csv-limits";
	import { mappingParts } from "$lib/source/mapping-key";
	import DecisionFields from "./DecisionFields.svelte";
	import DraftExport from "./DraftExport.svelte";
	import MappingPanel from "./MappingPanel.svelte";
	import Suggestions from "./Suggestions.svelte";

	let { data, form } = $props();
	type RowEditor = { row: (typeof data.identityMappings)[number]; trigger: HTMLButtonElement };
	let interactive = $state(false);
	onMount(() => { interactive = true; });
	let initialName = $state("");
	let initialSource = $state("");
	let manualName = $state("");
	let teams = $state(false);
	let editor = $state.raw<"manual" | "csv" | "export" | RowEditor | null>(null);
	let draftSection = $state<HTMLDivElement>();
	const rowEditor = $derived(typeof editor === "object" ? editor : null);
	let selection = $state("");
	let source = $state("");
	let addButton: HTMLButtonElement;
	let busy = $state(false);
	const kind = $derived(teams ? "team" : "user");
	const options = $derived(data.scopes.filter(s => !teams || s.platform === "ghes"));
	const key = (s: {target: string; organization: string}) => `${s.target}/${s.organization}`;
	const scope = $derived(options.find(s => key(s) === selection) ?? options.find(s => s.target === data.target.id && s.organization === data.organization) ?? options[0]);
	const panelSources = $derived(scope?.platform === "ghec" ? data.reclaimSources : data.mappingSources);
	const sources = $derived([
		...(scope?.platform === "ghes" ? data.mappingSources.map(s => ({kind: `ghe-migrator:${s.provider}${teams ? ":team" : ""}`, label: s.label, origin: s.origin})) : []),
		...(!teams ? [{kind: "mannequin-login", label: "Mannequin login", origin: ""}, {kind: "mannequin-id", label: "Mannequin node ID", origin: ""}] : []),
	]);
	const selected = $derived(sources.find(s => s.label === source) ?? sources[0]);
	const sourceKind = $derived(selected?.kind);
	/** An action URL that keeps the selected target and organization, which pending rows are listed for. */
	const action = (name: string) => {
		const query = [...page.url.searchParams].filter(([param]) => !param.startsWith("/"));
		return `?${query.length ? `${new URLSearchParams(query)}&` : ""}/${name}`;
	};
	const isGhes = (kind: string | undefined) => kind?.startsWith("ghe-migrator:") === true;
	const isGhesUser = (kind: string | undefined) => isGhes(kind) && !kind?.endsWith(":team");
	/** Where a row's decision applies: the whole GHES instance for a user, one organization otherwise. */
	const place = (row: { host: string; targetOrg: string | null }) => row.targetOrg ? `${row.host}/${row.targetOrg}` : row.host;
	const csvHeader = $derived(teams ? "source,source_group,organization,ghes_team,decision" : isGhesUser(sourceKind) ? "source,source_username,ghes_username,decision" : "source_identity,target_username");
	/** The saved decision in plain words; a GHES row says what the import will do with it. */
	function decisionText(row: (typeof data.identityMappings)[number]): string | null {
		if (!isGhes(row.sourceKind) || row.targetLogin === null) return null;
		const team = row.sourceKind.endsWith(":team");
		if (row.decision === "create") return "Created with exported members and repository access";
		return team ? "Merged into the existing team" : "Mapped to the existing user";
	}
	let origin = $state("");
	const tabRows = $derived(data.identityMappings.filter(m => m.sourceKind.endsWith(":team") === teams));
	const origins = $derived(new Map(data.identityMappings.flatMap(row =>
		row.sourceOriginLabel ? [[row.sourceOrigin, row.sourceOriginLabel] as const] : []
	)));
	const originCounts = $derived.by(() => {
		const counts = new SvelteMap<string, number>();
		for (const row of tabRows) counts.set(row.sourceOrigin, (counts.get(row.sourceOrigin) ?? 0) + 1);
		return counts;
	});
	const activeOrigin = $derived(origins.has(origin) ? origin : "");
	const filteredRows = $derived(activeOrigin ? tabRows.filter(row => row.sourceOrigin === activeOrigin) : tabRows);
	const rows = $derived(teams
		? filteredRows.toSorted((a, b) => (a.targetOrg ?? "").localeCompare(b.targetOrg ?? "") || place(a).localeCompare(place(b)))
		: filteredRows);
	const ready = $derived(Object.entries(data.reclaimStatuses).flatMap(([org, statuses]) => Object.values(statuses).flatMap(s => s.ready ? [{org, key:s.ready}] : [])));
	async function openDraft() {
		source = "";
		editor = "export";
		await tick();
		draftSection?.focus();
	}
	async function closeEditor() {
		const trigger = rowEditor?.trigger ?? (editor === "manual" ? addButton : null);
		editor = null;
		if (trigger) {
			await tick();
			trigger.focus();
		}
	}
	const submit: NonNullable<Parameters<typeof enhance>[1]> = () => {
		busy = true;
		return async ({ result, update }) => {
			try { await update(); }
			finally { busy = false; }
			if (result.type === "success") await closeEditor();
		};
	};
</script>

{#snippet sourcePicker()}
  <label>Source identity type<select value={selected?.label} onchange={e => source = e.currentTarget.value}>
    {#each sources as s (s.label)}<option value={s.label}>{s.label}</option>{/each}
  </select></label>
  <input type="hidden" name="sourceKind" value={sourceKind} />
  {#if selected?.origin}<input type="hidden" name="sourceOrigin" value={selected.origin} />{/if}
{/snippet}

{#snippet csvSource()}
  {#if sourceKind?.startsWith("mannequin-") && data.reclaimSources.length}
    <label>Source origin<select name="csvOrigin"><option value="">Target-only mannequins</option>
      {#each [...new Set(data.reclaimSources.map(s => s.origin))] as origin (origin)}<option value={origin}>{origin}</option>{/each}
    </select></label>
  {/if}
{/snippet}

<svelte:head><title>Mappings - GitHub Migration Toolkit</title></svelte:head>
<div class="mx-auto max-w-5xl space-y-5" class:panel-open={editor === "manual" && scope && panelSources.length}>
	<header><h1 class="text-2xl font-semibold text-gray-50">Mappings</h1>
		<p class="mt-1 text-sm text-gray-400">{data.review ? "Suggestions come from the selected projects and GHES. Saved decisions apply to later imports to this GHES instance." : "Match source users and teams to GitHub identities across repositories."}</p></header>
  {#if data.review && data.organization}
    <Suggestions review={data.review} destination={data.target.webUrl} org={data.organization} action={action("approveSuggestions")} {busy} {submit}
      change={async (row) => {
        teams = row.group === "Teams"; selection = key({target:data.target.id,organization:data.organization!});
        initialSource = data.review!.source; initialName = mappingParts(row.sourceIdentity)?.name ?? row.login; editor = "manual";
        await tick(); document.getElementById("mapping-source")?.focus();
      }} />
  {:else if data.reports.length}
    <nav aria-label="Review suggestions" class="flex flex-wrap gap-3 text-sm"><strong>Review suggestions</strong>
      {#each data.reports as report (report.id)}
        <a class="text-blue-400 underline" href={`/mannequins?${new URLSearchParams({target:data.target.id,org:data.organization!,provider:report.sourceProvider,sourceOrigin:new URL(report.sourceApiUrl).origin,run:report.id})}`}>{report.namespace} · {new URL(report.sourceApiUrl).host}</a>
      {/each}
    </nav>
  {/if}
	<fieldset class="flex flex-wrap items-center gap-2 rounded-md border border-gray-700 bg-gray-900 px-4 py-3"><legend class="sr-only">Mapping type</legend>
		{#each (scope?.platform === "ghec" ? [false] : [false, true]) as isTeam (isTeam)}
			<button type="button" disabled={!interactive || busy} aria-pressed={teams === isTeam} onclick={() => {teams = isTeam; editor = null;}}
				class="rounded-md border px-3 py-1.5 text-sm font-medium {teams === isTeam ? 'border-gray-600 bg-gray-800 text-gray-50' : 'border-transparent text-gray-400 hover:bg-gray-800'}">
				{isTeam ? "Teams" : "Users"} <span class="ml-1 rounded-full bg-gray-800 px-2">{data.identityMappings.filter(m => m.sourceKind.endsWith(":team") === isTeam).length}</span>
			</button>
		{/each}
		<label class="source-filter w-full items-center gap-2 text-gray-400 sm:ml-auto sm:w-auto sm:max-w-md">
			Source
			<select class="mt-0! min-w-0 truncate py-1! text-gray-100 max-sm:min-h-11 max-sm:px-2! max-sm:text-[13px]!" value={activeOrigin} disabled={!interactive || busy}
				onchange={e => { origin = e.currentTarget.value; editor = null; }}>
				<option value="">All sources ({tabRows.length})</option>
				{#each origins as [value, label] (value)}
					<option {value}>{label} ({originCounts.get(value) ?? 0})</option>
				{/each}
			</select>
		</label>
	</fieldset>
	<div class="flex flex-wrap items-center gap-2">
		<h2 class="mr-auto w-full text-base font-semibold sm:w-auto">Saved {kind} mappings</h2>
    {#if data.target.platform === "ghec" && !teams && data.organization}
      <form method="POST" action={action("refreshStatuses")} use:enhance={submit}>
        <input type="hidden" name="target" value={data.target.id} /><input type="hidden" name="organization" value={data.organization} />
        <button type="submit" class="secondary" disabled={busy || !data.targetAuthReady || !!data.error}>Refresh</button>
      </form>
      <form method="POST" action={action("applyMappings")} use:enhance={submit}>
        <input type="hidden" name="target" value={data.target.id} /><input type="hidden" name="organization" value={data.organization} />
        {#each ready as r (r.key)}<input type="hidden" name={`ready:${r.org}`} value={r.key} />{/each}
        <button type="submit" class="secondary" disabled={busy || !ready.length || !data.targetAuthReady || !!data.error}>Send invitations ({ready.length} ready)</button>
      </form>
    {/if}
		{#if scope?.platform === "ghes" && data.mappingSources.length}
			<button type="button" class="secondary" disabled={!interactive || busy} onclick={openDraft}>Export people to map</button>
		{/if}
		<button type="button" class="secondary" disabled={!interactive || !options.length || busy} onclick={() => editor = "export"}>Export CSV</button>
		<button type="button" class="secondary" disabled={!interactive || !options.length || busy} onclick={() => editor = "csv"}>Import CSV</button>
		<button type="button" bind:this={addButton} hidden={editor === "manual"} class="primary" disabled={!interactive || !options.length || busy} onclick={() => {initialName = ""; initialSource = ""; editor = "manual";}}>Add {kind} mapping</button>
	</div>
	<noscript><p class="text-sm text-gray-400">Enable JavaScript to add, import, or edit mappings and to switch mapping type.</p></noscript>
	{#if !options.length}<p class="text-sm text-gray-400">{teams ? "Team merges are supported for GHES imports only." : "No target organizations configured."} <a href="/setup#targets" class="text-blue-400">Open Setup</a></p>{/if}
	{#if rowEditor}
		{@const editing = rowEditor.row}
		{@const pending = editing.targetLogin === null}
		<!-- A pending GHES identity has no saved target yet, so mapping it saves a new approval. -->
		<form method="POST" action={action(pending ? "saveMappings" : "editMapping")} use:enhance={submit} class="space-y-3 rounded-md border border-gray-700 bg-gray-900 p-4">
			<!-- The same source can be pending in two organizations, so the editor names the one it saves to. -->
			<h3 class="font-semibold">{pending ? `Decide ${editing.sourceLabel}` : `Edit ${kind} mapping for ${editing.sourceLabel}`}</h3>
			<p class="text-sm text-gray-400">In <span class="break-all font-mono text-gray-200">{place(editing)}</span>{#if isGhes(editing.sourceKind)}. {editing.targetOrg ? `Team decisions apply to ${editing.targetOrg}.` : "User decisions apply to this GHES instance."}{/if}</p>
			<input type="hidden" name="target" value={editing.targetId} /><input type="hidden" name="organization" value={editing.organization} />
			<input type="hidden" name="sourceKind" value={editing.sourceKind} /><input type="hidden" name="sourceKey" value={editing.sourceKey} /><input type="hidden" name="sourceOrigin" value={editing.sourceOrigin} />
			{#if !pending}<input type="hidden" name="previousLogin" value={editing.targetLogin} /><input type="hidden" name="previousDecision" value={editing.decision} />{/if}
			{#key rowEditor}
				{#if isGhes(editing.sourceKind)}
					{#if editing.reservedLogin}<p class="text-sm text-gray-400">{editing.sourceLabel} is reserved on GitHub, so map it to an existing account.</p>{/if}
					<DecisionFields team={teams} organization={editing.organization} sourceName={editing.sourceLabel} sourceKind={editing.sourceKind} sourceOrigin={editing.sourceOrigin} decision={pending ? null : editing.decision} targetLogin={editing.targetLogin}
						focusOnOpen disabled={busy} />
				{:else}
					<label>{teams ? "Target team slug" : "Target username"}<input name="targetLogin" value={editing.targetLogin} required maxlength={teams ? 100 : 39} {@attach (input) => input.focus()} /></label>
				{/if}
			{/key}
			<div class="flex justify-end gap-2"><button type="button" class="secondary" disabled={busy} onclick={closeEditor}>Cancel</button>
				<button type="submit" class="primary" disabled={busy}>{pending ? "Save decision" : "Save changes"}</button></div>
		</form>
	{:else if editor === "export" && scope}
		<!-- A plain GET download: the file is the only place exact keys reach the browser, so it never passes through page or form data. -->
		<form method="GET" action="/mannequins/export" data-sveltekit-reload class="space-y-3 rounded-md border border-gray-700 bg-gray-900 p-4">
			<h3 class="font-semibold">Export {kind} mappings</h3>
			<input type="hidden" name="target" value={scope.target} /><input type="hidden" name="org" value={scope.organization} />
			<div class="grid gap-3 sm:grid-cols-2">
				<label>GitHub organization
					<select value={key(scope)} onchange={e => {selection = e.currentTarget.value; source = "";}}>
						{#each options as s (key(s))}<option value={key(s)}>{s.host}/{s.organization}</option>{/each}
					</select>
				</label>
				{@render sourcePicker()}
          {@render csvSource()}
			</div>
			<p class="text-sm text-gray-400">{isGhesUser(sourceKind) ? "User decisions apply to this GHES instance, so every organization exports the same users." : isGhes(sourceKind) ? `Team decisions apply to ${scope.organization}.` : `Mannequin mappings apply to ${scope.organization}.`}
				{isGhes(sourceKind) ? "Names that still need a decision have an empty target. Fill them in and import the file." : ""}</p>
			<div class="flex justify-end gap-2"><button type="button" class="secondary" onclick={() => editor = null}>Cancel</button>
				<button type="submit" class="primary">Download CSV</button></div>
			{#if sourceKind && selected?.origin}
				<div bind:this={draftSection} tabindex="-1"><DraftExport target={scope.target} org={scope.organization} {sourceKind} sourceOrigin={selected.origin} /></div>
			{/if}
		</form>
	{:else if editor === "manual" && scope && panelSources.length}
		{#key initialName + initialSource}<MappingPanel {initialName} {initialSource} destination={scope} scopes={data.scopes} sources={panelSources} team={teams} action={action("saveMappings")} {submit} close={closeEditor} {busy} />{/key}
	{:else if editor && scope}
		<form method="POST" enctype="multipart/form-data" action={action("saveMappings")} use:enhance={submit} class="space-y-3 rounded-md border border-gray-700 bg-gray-900 p-4">
			<h3 class="font-semibold">{editor === "csv" ? `Import ${kind} mappings` : `Add ${kind} mapping`}</h3>
			<input type="hidden" name="target" value={scope.target} /><input type="hidden" name="organization" value={scope.organization} />
			<div class="grid gap-3 sm:grid-cols-2">
				<label>GitHub organization
					<select value={key(scope)} onchange={e => {selection = e.currentTarget.value; source = "";}}>
						{#each options as s (key(s))}<option value={key(s)}>{s.host}/{s.organization}</option>{/each}
					</select>
				</label>
				{@render sourcePicker()}
          {@render csvSource()}
			</div>
			{#if isGhesUser(sourceKind)}<p class="text-sm text-gray-400">User decisions apply to this GHES instance.</p>{/if}
			{#if editor === "manual"}
				{#if isGhes(sourceKind)}<input type="hidden" name="source" value={selected?.label} />{/if}
				<div class="grid gap-3 sm:grid-cols-2">
					<label>{teams ? "Source group" : isGhes(sourceKind) ? "Source username" : "Source identity"}<input name="sourceIdentity" bind:value={manualName} required maxlength="2048" /></label>
					{#if !isGhes(sourceKind)}<label>{teams ? "Target team slug" : "Target username"}<input name="targetLogin" required maxlength={teams ? 100 : 39} /></label>{/if}</div>
				{#if isGhes(sourceKind)}
					{#key `${key(scope)}\0${sourceKind}`}<DecisionFields team={teams} organization={scope.organization} sourceName={manualName} sourceKind={sourceKind ?? ""} sourceOrigin={selected?.origin ?? ""} disabled={busy} />{/key}
				{/if}
			{:else}
				<label>CSV file<input type="file" name="csv" accept=".csv,text/csv" required /></label>
				<p class="text-sm text-gray-400">Header: <code class="break-all">{csvHeader}</code>{isGhesUser(sourceKind) ? ", with map as each decision" : ""}. Up to {MAX_CSV_ROWS} mappings. An exported file imports as it is; rows left empty stay undecided.</p>
			{/if}
			<div class="flex justify-end gap-2"><button type="button" class="secondary" onclick={() => editor = null}>Cancel</button>
				<button type="submit" class="primary" disabled={busy}>{editor === "csv" ? "Import mappings" : "Save mapping"}</button></div>
		</form>
	{/if}
	{#if data.pendingElsewhere.length}
		<p class="text-sm text-gray-400">Other destinations have names that already exist on GHES without a decision:
			{#each data.pendingElsewhere as other, index (`${other.target}/${other.organization ?? ""}`)}{index > 0 ? ", " : " "}<a class="break-all text-blue-400 hover:underline" href={`?${new URLSearchParams(other.organization ? { target: other.target, org: other.organization } : { target: other.target })}`}>{place({ host: other.host, targetOrg: other.organization })} ({other.count})</a>{/each}.
		</p>
	{/if}
	{#if form?.error || form?.success}<p role="status" class="text-sm {form.error ? 'text-red-400' : 'text-green-400'}">{form.error ?? form.success}</p>{/if}
	<div class="overflow-hidden rounded-md border border-gray-700">
		<div class="hidden grid-cols-[1fr_1fr_5rem] gap-4 bg-gray-900 px-4 py-2 text-sm text-gray-400 sm:grid"><span>Source {teams ? "group or team" : "user"}</span><span>GitHub {kind}</span></div>
		{#each rows as row, index ([row.targetId,row.targetOrg,row.sourceOrigin,row.sourceKind,row.sourceKey].join("\0"))}
      {@const reclaimStatus = row.targetId === data.target.id ? data.reclaimStatuses[row.organization]?.[JSON.stringify([row.sourceOrigin,row.sourceKind,row.sourceKey])] : null}
			{#if teams && (index === 0 || place(rows[index - 1]!) !== place(row))}
				<h3 class="break-all border-t border-gray-800 bg-gray-900 px-4 py-2 text-sm font-semibold">{place(row)}</h3>
			{/if}
			<div class="grid items-center gap-2 border-t border-gray-800 px-4 py-3 sm:grid-cols-[1fr_1fr_5rem] sm:gap-4">
				<span class="min-w-0"><span class="block break-words font-mono text-sm">{row.sourceLabel}</span><span class="block break-all text-[13px] text-gray-400">{row.sourceDescription ?? place(row)}</span>{#if row.reservedLogin}<span class="block text-[13px] text-gray-400">Reserved login on GitHub</span>{/if}</span>
				{#if row.targetLogin === null}
					<span class="text-sm text-gray-400">Needs a decision</span>
				{:else}
					<span class="min-w-0">
						<span class="block break-words font-mono text-sm">{teams ? (row.targetOrg ? `${row.targetOrg} / ` : "") : "@"}{row.targetLogin}</span>
						{#if row.targetId === data.target.id && data.target.platform === "ghec" && row.sourceKind.startsWith("mannequin-")}
							{#if reclaimStatus?.text !== ""}
								<span class="block text-[13px]" class:text-green-400={reclaimStatus?.tone === "success"}
									class:text-amber-400={reclaimStatus?.tone === "warning"} class:text-red-400={reclaimStatus?.tone === "danger"}
									class:text-gray-400={!reclaimStatus?.tone}>
									{reclaimStatus?.text ?? (data.targetAuthReady && !data.error ? "Status not checked yet" : "Status unavailable right now")}
								</span>
							{/if}
							{#if reclaimStatus?.text}
								<span class="block text-[13px] text-gray-400">As of <time datetime={reclaimStatus.asOf}>{reclaimStatus.asOf.slice(0, 19).replace("T", " ")} UTC</time></span>
							{/if}
						{:else if decisionText(row)}
							<span class="block text-[13px] text-gray-400">{decisionText(row)}</span>
						{/if}
					</span>
				{/if}
				<form method="POST" action={action("removeMapping")} use:enhance={submit} class="flex gap-2 sm:justify-end">
					<input type="hidden" name="target" value={row.targetId} /><input type="hidden" name="organization" value={row.organization} /><input type="hidden" name="sourceKind" value={row.sourceKind} /><input type="hidden" name="sourceKey" value={row.sourceKey} /><input type="hidden" name="sourceOrigin" value={row.sourceOrigin} />
					<button type="button" disabled={!interactive || busy} aria-label={row.targetLogin === null ? `Decide ${row.sourceLabel} in ${place(row)}` : `Edit mapping for ${row.sourceLabel}`} title={row.targetLogin === null ? "Decide" : "Edit mapping"} class="row-action hover:text-blue-400" onclick={(event) => editor = { row, trigger: event.currentTarget }}><Octicon name="pencil" /></button>
					<button type="submit" disabled={busy} aria-label={`Remove mapping for ${row.sourceLabel}`} title="Remove mapping" class="row-action hover:text-red-400"><Octicon name="trash" /></button>
				</form>
			</div>
		{:else}<p class="px-4 py-3 text-sm text-gray-400">{activeOrigin ? `No ${kind} mappings for this source.` : `No saved ${kind} mappings.`}</p>{/each}
	</div>
</div>
<style>
	@media(min-width:640px) { .source-filter { display:flex; } }
	@media(max-width:600px) { .panel-open > header p, .panel-open > fieldset, .panel-open > div.flex { display:none; } }
	.secondary,.primary { border:1px solid var(--color-gray-600);border-radius:6px;padding:6px 12px;font-size:14px;font-weight:500;background:var(--color-gray-900); }
	.primary {border-color:var(--color-green-700);background:var(--color-green-700);color:white}
	button:disabled {opacity:.5}
	.row-action {display:inline-grid;place-items:center;width:2rem;height:2rem;border:1px solid var(--color-gray-600);border-radius:6px;background:var(--color-gray-900)}
	label {display:block;min-width:0;font-size:14px;font-weight:500}
	select,input:not([type=hidden]) {display:block;width:100%;min-width:0;margin-top:4px;border-radius:6px;border:1px solid var(--color-gray-600);background:var(--color-gray-950);padding:8px 12px;font-size:14px}
</style>
