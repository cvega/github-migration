<script lang="ts">
	import { goto, invalidateAll } from "$app/navigation";
	import Octicon from "$lib/components/Octicon.svelte";
	import { type ProfileSourceConnection, sourceEditionLabel } from "$lib/source/editions";
	import { getSourceProviderAdapter } from "$lib/source-provider";
	import SourceDiscovery from "./SourceDiscovery.svelte";

	let { connections }: { connections: ProfileSourceConnection[] } = $props();
	let dialog: HTMLDialogElement;
	const key = (source: ProfileSourceConnection) => `${source.provider} ${source.apiUrl}`;
	let selection = $state("");
	const source = $derived(connections.find(connection => key(connection) === selection));
	const provider = $derived(source?.provider ?? "github");
	let scope = $state("enterprise");
	let target = $state("");
	let busy = $state(false);
	let error = $state("");
	let notice = $state("");
	let queue = $state("");
	const presentation = $derived(getSourceProviderAdapter(provider).presentation);
	const edition = $derived(source && sourceEditionLabel(source.provider, source.apiUrl));
	const unit = $derived(edition?.id === "bitbucket-cloud" ? "workspace" : presentation.namespaceUnit);
	const field = $derived(edition?.hosting === "cloud" && presentation.cloudEnterpriseField);
	let requestNumber = 0;
	async function readQueue() {
		const n = ++requestNumber;
		queue = "";
		if (!source) return;
		try {
			const res = await fetch(`/api/profile/queue?provider=${provider}`);
			if (!res.ok) throw new Error(`HTTP ${res.status}`);
			const data = await res.json();
			if (n === requestNumber) queue = `${data.pending} waiting · ${data.failed} failed to start`;
		} catch (cause) {
			if (n === requestNumber) queue = `Queue status unavailable: ${cause instanceof Error ? cause.message : "request failed"}`;
		}
	}
	function open() {
		selection = connections[0] ? key(connections[0]) : "";
		scope = "enterprise"; target = error = notice = "";
		dialog.showModal();
		void readQueue();
	}
	function selectSource(connection: ProfileSourceConnection) {
		selection = key(connection);
		target = error = "";
		void readQueue();
	}
	async function start(e: SubmitEvent) {
		e.preventDefault();
		if (busy || !source) return;
		busy = true; error = "";
		const enterprise = scope === "enterprise";
		try {
			const response = await fetch(enterprise ? "/api/profile/queue" : "/api/profile", {
				method:"POST", headers:{"content-type":"application/json"},
				body: JSON.stringify({
					sourceProvider: source.provider,
					sourceApiUrl: source.apiUrl,
					...(enterprise ? { scope, enterprise: target.trim() } : { org: target.trim() }),
				})
			});
			const data = await response.json();
			if (!response.ok) throw new Error(data.error ?? `HTTP ${response.status}`);
			if (enterprise) {
				notice = `${data.added} queued from ${data.discovered} eligible namespaces.${data.scopeNotice ? ` ${data.scopeNotice}` : ""}`;
				dialog.close();
				await invalidateAll();
			} else await goto(`/profile/${data.id}`);
		} catch (cause) { error = cause instanceof Error ? cause.message : "Could not start profiling."; }
		finally { busy = false; }
	}
</script>
<button type="button" class="primary" onclick={open}>New profile</button>
{#if notice}<p role="status" class="mt-1 text-sm break-words text-gray-300">{notice}</p>{/if}
<dialog bind:this={dialog} aria-labelledby="new-profile-title" oncancel={e=>{if(busy)e.preventDefault();}}
	class="fixed inset-0 m-auto max-h-[90dvh] w-[calc(100%-2rem)] max-w-[480px] overflow-hidden rounded-xl border border-gray-700 bg-gray-900 text-left text-gray-100 shadow-xl backdrop:bg-black/70 max-sm:h-dvh max-sm:max-h-none max-sm:w-full max-sm:max-w-none max-sm:rounded-none max-sm:border-0">
	<div class="flex max-h-[90dvh] flex-col max-sm:h-full max-sm:max-h-none">
		<header class="flex shrink-0 items-center justify-between px-6 pt-6 max-sm:border-b max-sm:border-gray-700 max-sm:px-4 max-sm:py-4">
			<h2 id="new-profile-title" class="text-lg font-semibold">New profile</h2>
			<button type="button" disabled={busy} onclick={()=>dialog.close()} aria-label="Close new profile"
				class="grid size-11 place-items-center rounded-md text-gray-400 hover:bg-gray-800 sm:hidden"><Octicon name="x" /></button>
		</header>
		<form onsubmit={start} class="flex min-h-0 flex-1 flex-col">
			<div class="flex-1 overflow-y-auto px-6 py-5 max-sm:px-4">
				<fieldset disabled={busy} class="min-w-0 space-y-5">
					<fieldset aria-describedby="profile-source-help" class="min-w-0">
						<legend class="mb-2 text-sm font-semibold">Source</legend>
						<div class="space-y-2">
							{#each connections as connection (key(connection))}
								{@const display = sourceEditionLabel(connection.provider, connection.apiUrl)}
								{@const hosting = display.hosting === "cloud" ? "Cloud" : "Self-hosted"}
								<label class="flex min-h-16 cursor-pointer items-center gap-3 rounded-lg border border-gray-700 px-3 py-2 hover:bg-gray-800 has-checked:border-(--workbench-path) has-checked:bg-(--workbench-path-muted) max-sm:min-h-14">
									<input type="radio" name="profile-source" checked={selection === key(connection)} onchange={()=>selectSource(connection)} />
									<span class="relative size-7 shrink-0 sm:size-8">
										<Octicon name={getSourceProviderAdapter(connection.provider).presentation.icon} size={24} class="size-full" />
										<span class="absolute -right-1 -bottom-1 grid size-4 place-items-center rounded-full border border-gray-600 bg-gray-900"><Octicon name={display.hosting === "cloud" ? "cloud" : "server"} size={12} /></span>
									</span>
									<span class="min-w-0 flex-1">
										<span class="block text-sm font-semibold">{display.label}</span>
										<span class="block break-words font-mono text-[13px] text-gray-400">{display.host}<span class="sm:hidden"> · <span class="whitespace-nowrap">{hosting}</span></span></span>
									</span>
									<span class="hidden shrink-0 text-[13px] text-gray-400 sm:block">{hosting}</span>
								</label>
							{/each}
						</div>
						<p id="profile-source-help" class="mt-2 text-[13px] text-gray-400">Only configured sources are listed. <a href="/setup" class="text-blue-400 hover:underline">Add a source in Setup</a></p>
					</fieldset>
					{#if source}
						<fieldset>
							<legend class="mb-2 text-sm font-semibold">Scope</legend>
							<div class="flex flex-col sm:flex-row sm:flex-wrap sm:gap-5">
								<label class="flex min-h-11 items-center gap-2 text-sm sm:min-h-0"><input type="radio" bind:group={scope} value="enterprise" onchange={()=>{target=error="";}} /> Every {unit}</label>
								<label class="flex min-h-11 items-center gap-2 text-sm sm:min-h-0"><input type="radio" bind:group={scope} value="one" onchange={()=>{target=error="";}} /> One {unit}</label>
							</div>
							{#if scope === "enterprise"}
								<p class="mt-2 text-[13px] text-gray-400">Profiles every {unit} this source's credentials can reach. No migrations are started.</p>
								{#if edition?.id === "ghes"}<p class="mt-1 text-[13px] text-gray-400">Site administrators can list all organizations. Other tokens list only their organization memberships or installation.</p>{/if}
							{/if}
						</fieldset>
						{#if scope === "one"}
							<label class="block font-semibold">{unit === "workspace" ? "Workspace slug" : presentation.profileNamespaceField}
								<input bind:value={target} list="profile-suggestions" required class="control" />
							</label>
							<datalist id="profile-suggestions">{#each source.suggestions as suggestion (suggestion)}<option value={suggestion}></option>{/each}</datalist>
							{#key selection}<SourceDiscovery {provider} sourceApiUrl={source.apiUrl} onselect={key=>{ target=key;error=""; }} />{/key}
						{:else}
							{#if field}<label class="block font-semibold">{field}
								<input bind:value={target} required class="control" /></label>{/if}
							{#if queue}<p class="text-[13px] text-gray-400">{queue} · <button type="button" class="text-blue-400" onclick={readQueue}>Refresh queue</button></p>{/if}
						{/if}
					{:else}<p class="text-sm text-amber-400">Configure a source in <a href="/setup" class="underline">Setup</a> before profiling.</p>{/if}
				</fieldset>
				{#if error}<p role="alert" class="mt-3 text-sm text-red-400">{error}</p>{/if}
			</div>
			<footer class="mx-6 flex shrink-0 justify-end gap-2 border-t border-gray-700 py-4 max-sm:mx-0 max-sm:grid max-sm:grid-cols-2 max-sm:px-4 max-sm:py-3">
				<button type="button" disabled={busy} onclick={()=>dialog.close()} class="rounded-md border border-gray-700 bg-gray-800 px-3 py-1 text-sm max-sm:min-h-11">Cancel</button>
				<button type="submit" disabled={busy || !source} class="primary max-sm:min-h-11">{busy ? "Starting…" : "Start profile"}</button>
			</footer>
		</form>
	</div>
</dialog>
<style>
	.primary{background:var(--button-primary-bgColor-rest,#238636);color:white;padding:5px 13px;border-radius:6px;font-weight:600;white-space:nowrap;font-size:14px}.primary:disabled{opacity:.5}
	.control{display:block;width:100%;background:var(--bgColor-default,#0d1117);border:1px solid var(--borderColor-default,#3d444d);border-radius:6px;margin-top:5px;padding:6px 10px;color:inherit;font-weight:400}
</style>
