<script lang="ts">
	import { onMount, tick } from "svelte";
	import { enhance } from "$app/forms";
	import { page } from "$app/state";
	import DecisionFields from "$lib/components/migrate/DecisionFields.svelte";
	import Octicon from "$lib/components/Octicon.svelte";

	let { data, form } = $props();
	type RowEditor = { row: (typeof data.identityMappings)[number]; trigger: HTMLButtonElement };
	let interactive = $state(false);
	onMount(() => { interactive = true; });
	let teams = $state(false);
	let editor = $state.raw<"manual" | "csv" | "export" | RowEditor | null>(null);
	const rowEditor = $derived(typeof editor === "object" ? editor : null);
	let selection = $state("");
	let source = $state("");
	let busy = $state(false);
	const kind = $derived(teams ? "team" : "user");
	const options = $derived(data.scopes.filter(s => !teams || s.platform === "ghes"));
	const key = (s: {target: string; organization: string}) => `${s.target}/${s.organization}`;
	const scope = $derived(options.find(s => key(s) === selection) ?? options.find(s => s.target === data.target.id && s.organization === data.organization) ?? options[0]);
	const sources = $derived([
		...(scope?.platform === "ghes" ? [
			[`ghe-migrator:bitbucket-server${teams ? ":team" : ""}`, teams ? "Bitbucket group" : "Bitbucket user"],
			[`ghe-migrator:gitlab${teams ? ":team" : ""}`, "GitLab URL"],
		] : []),
		...(!teams ? [["mannequin-login", "Mannequin login"], ["mannequin-id", "Mannequin node ID"]] : []),
	]);
	const sourceKind = $derived(sources.some(([id]) => id === source) ? source : sources[0]?.[0]);
	/** An action URL that keeps the selected target and organization, which pending rows are listed for. */
	const action = (name: string) => {
		const query = [...page.url.searchParams].filter(([param]) => !param.startsWith("/"));
		return `?${query.length ? `${new URLSearchParams(query)}&` : ""}/${name}`;
	};
	const isGhes = (kind: string | undefined) => kind?.startsWith("ghe-migrator:") === true;
	const isGhesUser = (kind: string | undefined) => isGhes(kind) && !kind?.endsWith(":team");
	/** Where a row's decision applies: the whole GHES instance for a user, one organization otherwise. */
	const place = (row: { host: string; targetOrg: string | null }) => row.targetOrg ? `${row.host}/${row.targetOrg}` : row.host;
	const csvHeader = $derived(teams ? "source_identity,target_team_slug" : isGhesUser(sourceKind) ? "source_identity,target_username,decision" : "source_identity,target_username");
	/** The saved decision in plain words; a GHES row says what the import will do with it. */
	function decisionText(row: (typeof data.identityMappings)[number]): string | null {
		if (!isGhes(row.sourceKind) || row.targetLogin === null) return null;
		const team = row.sourceKind.endsWith(":team");
		if (row.decision === "separate") return "Kept separate as a new suspended user";
		return team ? "Merged into the existing team" : "Mapped to the existing user";
	}
	/** Who approved a saved decision and the evidence group it came from, when either is recorded. */
	function approval(row: (typeof data.identityMappings)[number]): string {
		return [row.approvedBy && `Approved by ${row.approvedBy}`, row.evidenceGroup].filter(Boolean).join(" · ");
	}
	const rows = $derived(data.identityMappings.filter(m => m.sourceKind.endsWith(":team") === teams));
	const targetHost = $derived(new URL(data.target.webUrl).host);
	const attributionScopes = $derived(data.scopes.filter(s => data.identityMappings.some(m =>
		m.targetId === s.target && m.targetOrg === s.organization && m.sourceKind.startsWith("mannequin-"))));
	async function closeEditor() {
		const trigger = rowEditor?.trigger;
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

<svelte:head><title>Mappings - GitHub Migration Toolkit</title></svelte:head>
<div class="mx-auto max-w-5xl space-y-5">
	<header><h1 class="text-2xl font-semibold text-gray-50">Mappings</h1>
		<p class="mt-1 text-sm text-gray-400">Match source users and teams to GitHub identities across repositories.</p></header>
	<fieldset class="flex gap-2 border-b border-gray-700"><legend class="sr-only">Mapping type</legend>
		{#each [false, true] as isTeam (isTeam)}
			<button type="button" disabled={!interactive || busy} aria-pressed={teams === isTeam} onclick={() => {teams = isTeam; editor = null;}}
				class="border-b-2 px-3 py-2 text-sm font-medium {teams === isTeam ? 'border-orange-400 text-gray-50' : 'border-transparent text-gray-400'}">
				{isTeam ? "Teams" : "Users"} <span class="ml-1 rounded-full bg-gray-800 px-2">{data.identityMappings.filter(m => m.sourceKind.endsWith(":team") === isTeam).length}</span>
			</button>
		{/each}
	</fieldset>
	<div class="flex flex-wrap items-center gap-2">
		<h2 class="mr-auto w-full text-base font-semibold sm:w-auto">Saved {kind} mappings</h2>
		<button type="button" class="secondary" disabled={!interactive || !options.length || busy} onclick={() => editor = "export"}>Export CSV</button>
		<button type="button" class="secondary" disabled={!interactive || !options.length || busy} onclick={() => editor = "csv"}>Import CSV</button>
		<button type="button" class="primary" disabled={!interactive || !options.length || busy} onclick={() => editor = "manual"}>Add {kind} mapping</button>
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
			<input type="hidden" name="sourceKind" value={editing.sourceKind} /><input type="hidden" name="sourceRef" value={editing.sourceRef} />
			{#if !pending}<input type="hidden" name="previousLogin" value={editing.targetLogin} /><input type="hidden" name="previousDecision" value={editing.decision} />{/if}
			{#key rowEditor}
				{#if isGhes(editing.sourceKind)}
					{#if editing.reservedLogin}<p class="text-sm text-gray-400">{editing.sourceLabel} is reserved on GitHub, so it can only be mapped or kept separate.</p>{/if}
					<DecisionFields team={teams} decision={pending ? null : editing.decision} targetLogin={editing.targetLogin}
						suggestedSeparate={editing.suggestedSeparate} focusOnOpen disabled={busy} />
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
				<label>Source identity type<select name="sourceKind" value={sourceKind} onchange={e => source = e.currentTarget.value}>
					{#each sources as [id, label] (id)}<option value={id}>{label}</option>{/each}
				</select></label>
			</div>
			<p class="text-sm text-gray-400">{isGhesUser(sourceKind) ? "User decisions apply to this GHES instance, so every organization exports the same users." : isGhes(sourceKind) ? `Team decisions apply to ${scope.organization}.` : `Mannequin mappings apply to ${scope.organization}.`}
				{isGhes(sourceKind) ? "Names that still need a decision have an empty target. Fill them in and import the file." : ""}</p>
			<div class="flex justify-end gap-2"><button type="button" class="secondary" onclick={() => editor = null}>Cancel</button>
				<button type="submit" class="primary">Download CSV</button></div>
		</form>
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
				<label>Source identity type<select name="sourceKind" value={sourceKind} onchange={e => source = e.currentTarget.value}>
					{#each sources as [id, label] (id)}<option value={id}>{label}</option>{/each}
				</select></label>
			</div>
			{#if isGhesUser(sourceKind)}<p class="text-sm text-gray-400">User decisions apply to this GHES instance.</p>{/if}
			{#if editor === "manual"}
				<div class="grid gap-3 {sourceKind === 'ghe-migrator:bitbucket-server:team' ? 'sm:grid-cols-3' : 'sm:grid-cols-2'}">
					{#if sourceKind === "ghe-migrator:bitbucket-server:team"}
						<label>Bitbucket project key<input name="projectKey" required placeholder="PROF01" /></label>
						<label>Bitbucket group name<input name="groupName" required placeholder="project_admin_access" maxlength="2048" /></label>
					{:else if sourceKind === "ghe-migrator:bitbucket-server"}
						<label>Bitbucket username<input name="sourceUsername" required maxlength="2048" /></label>
					{:else}
						<label>{teams ? "Source group or team URL" : "Source identity"}<input name="sourceIdentity" required maxlength="2048" /></label>
					{/if}
					{#if !isGhes(sourceKind)}<label>{teams ? "Target team slug" : "Target username"}<input name="targetLogin" required maxlength={teams ? 100 : 39} /></label>{/if}</div>
				{#if isGhes(sourceKind)}
					{#key `${key(scope)}\0${sourceKind}`}<DecisionFields team={teams} disabled={busy} />{/key}
				{/if}
			{:else}
				<label>CSV file<input type="file" name="csv" accept=".csv,text/csv" required /></label>
				<p class="text-sm text-gray-400">Header: <code class="break-all">{csvHeader}</code>{isGhesUser(sourceKind) ? ", with map or keep_separate as each decision" : ""}. Up to 500 mappings. An exported file imports as it is; rows left empty stay undecided.</p>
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
	{#if data.sameDirectory && !teams}
		<!-- One statement per GHES instance; it only lets review propose a map, which still waits for approval. -->
		<form method="POST" action={action("sameDirectory")} use:enhance={submit} class="flex flex-wrap items-center gap-3 border-y border-gray-800 py-3 text-sm">
			<input type="hidden" name="target" value={data.target.id} />
			<p class="mr-auto min-w-0 basis-64 grow"><span class="font-medium">Same directory on {targetHost}: {data.sameDirectory.enabled ? "On" : "Off"}</span>{#if data.sameDirectory.updatedBy}<span class="text-gray-400"> · set by {data.sameDirectory.updatedBy}</span>{/if}
				<span class="block text-[13px] text-gray-400">Turn this on only when source accounts and {targetHost} accounts come from one directory, so the same login is the same person. Review then proposes a map for people whose emails differ, which still needs approval. A person with an email missing on either side needs review.</span></p>
			<button type="submit" name="sameDirectory" value={data.sameDirectory.enabled ? "off" : "on"} disabled={!interactive || busy} class="secondary">{data.sameDirectory.enabled ? "Turn off" : "Turn on"}</button>
		</form>
	{/if}
	{#if form?.error || form?.success}<p role="status" class="text-sm {form.error ? 'text-red-400' : 'text-green-400'}">{form.error ?? form.success}</p>{/if}
	<div class="overflow-hidden rounded-md border border-gray-700">
		<div class="hidden grid-cols-[1fr_1fr_5rem] gap-4 bg-gray-900 px-4 py-2 text-sm text-gray-400 sm:grid"><span>Source {teams ? "group or team" : "user"}</span><span>GitHub {kind}</span></div>
		{#each rows as row ([row.targetId,row.targetOrg,row.sourceKind,row.sourceRef].join("\0"))}
			<div class="grid items-center gap-2 border-t border-gray-800 px-4 py-3 sm:grid-cols-[1fr_1fr_5rem] sm:gap-4">
				<span class="min-w-0"><span class="block break-words font-mono text-sm">{row.sourceLabel}</span>{#if !row.sourceRecognized}<span class="block text-[13px] text-gray-400">Unrecognized identity URL</span>{/if}{#if row.reservedLogin}<span class="block text-[13px] text-gray-400">Reserved login on GitHub</span>{/if}<span class="block break-all text-[13px] text-gray-400">{place(row)}</span></span>
				{#if row.targetLogin === null}
					<span class="min-w-0"><span class="block text-sm text-gray-400">Needs a decision</span>{#if row.evidenceGroup}<span class="block text-[13px] text-gray-400">{row.evidenceGroup}</span>{/if}</span>
				{:else}
					<span class="min-w-0"><span class="block break-words font-mono text-sm">{teams ? "" : "@"}{row.targetLogin}</span>{#if decisionText(row)}<span class="block text-[13px] text-gray-400">{decisionText(row)}</span>{/if}{#if approval(row)}<span class="block break-words text-[13px] text-gray-400">{approval(row)}</span>{/if}</span>
				{/if}
				<form method="POST" action={action("removeMapping")} use:enhance={submit} class="flex gap-2 sm:justify-end">
					<input type="hidden" name="target" value={row.targetId} /><input type="hidden" name="organization" value={row.organization} /><input type="hidden" name="sourceKind" value={row.sourceKind} /><input type="hidden" name="sourceRef" value={row.sourceRef} />
					<button type="button" disabled={!interactive || busy} aria-label={row.targetLogin === null ? `Decide ${row.sourceLabel} in ${place(row)}` : `Edit mapping for ${row.sourceLabel}`} title={row.targetLogin === null ? "Decide" : "Edit mapping"} class="row-action hover:text-blue-400" onclick={(event) => editor = { row, trigger: event.currentTarget }}><Octicon name="pencil" /></button>
					<button type="submit" disabled={busy} aria-label={`Remove mapping for ${row.sourceLabel}`} title="Remove mapping" class="row-action hover:text-red-400"><Octicon name="trash" /></button>
				</form>
			</div>
		{:else}<p class="px-4 py-3 text-sm text-gray-400">No saved {kind} mappings.</p>{/each}
	</div>
	{#if !teams && attributionScopes.length}
		<details><summary class="cursor-pointer text-sm text-gray-300">Post-import mannequin attribution</summary>
			{#each attributionScopes as s (key(s))}
				<form method="POST" use:enhance={submit} class="mt-3 flex flex-wrap items-center gap-2">
					<span class="mr-auto text-sm">{s.host}/{s.organization}</span><input type="hidden" name="target" value={s.target} /><input type="hidden" name="organization" value={s.organization} />
					<button type="submit" formaction={action("checkMappings")} disabled={busy} class="secondary">Check mappings</button>
					<button type="submit" formaction={action("applyMappings")} disabled={busy} class="secondary">Send matched invitations</button>
				</form>
			{/each}
			{#each form?.checked ?? [] as item (item.sourceKind + item.sourceRef)}<p class="mt-2 text-sm">{item.sourceLabel}: {item.user}{item.match ? ` · ${item.match}` : ""}{item.invitationStatus ? ` · ${item.invitationStatus}` : ""}{item.claimant ? ` · @${item.claimant}` : ""}</p>{/each}
			{#each form?.outcomes ?? [] as item (item.sourceKind + item.sourceIdentity)}<p class="mt-2 text-sm">{item.sourceIdentity}: {item.outcome}</p>{/each}
		</details>
	{/if}
</div>
<style>
	.secondary,.primary { border:1px solid var(--color-gray-600);border-radius:6px;padding:6px 12px;font-size:14px;font-weight:500;background:var(--color-gray-900); }
	.primary {border-color:var(--color-green-700);background:var(--color-green-700);color:white}
	button:disabled {opacity:.5}
	.row-action {display:inline-grid;place-items:center;width:2rem;height:2rem;border:1px solid var(--color-gray-600);border-radius:6px;background:var(--color-gray-900)}
	label {display:block;min-width:0;font-size:14px;font-weight:500}
	select,input:not([type=hidden]) {display:block;width:100%;min-width:0;margin-top:4px;border-radius:6px;border:1px solid var(--color-gray-600);background:var(--color-gray-950);padding:8px 12px;font-size:14px}
</style>
