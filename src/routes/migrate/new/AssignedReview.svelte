<script module lang="ts">
	import type { BatchImportPreview } from "$lib/migrate/batch-import-preview";

	type Person = {
		sourceIdentity: string;
		login?: string;
		result: string;
		targetLogin?: string;
		policySuspended?: boolean;
		editable: boolean;
	};
	export type ReviewedPreview = BatchImportPreview & { reviewId: string; people: Person[] };
	type Candidate = { login: string; suspended?: boolean };

	function decision(person: Person) {
		const account = `@${person.targetLogin}`;
		if (person.policySuspended) return `${account} (suspended) · Destination policy`;
		switch (person.result) {
			case "ghost": return "Ghost · Destination policy";
			case "choose-policy": return "An administrator must choose the destination policy.";
			case "needs-suspended-account": return "An administrator must create a suspended account.";
			case "approved": return `${account} · Administrator mapping`;
			case "assigned": return `${account} · Approved for this migration`;
			case "unavailable": return "Account lookup unavailable. Check again later.";
			case "same-login": return `${account} · Same login`;
			default: return "Needs an existing account";
		}
	}
</script>

<script lang="ts">
	import { onMount } from "svelte";

	let { body, reviewId, path, repositories, finish }: {
		body: string;
		reviewId?: string;
		path: { source: string; destination: string };
		repositories: string[];
		finish: (body: string, data?: ReviewedPreview) => void;
	} = $props();

	let dialog: HTMLDialogElement;
	let preview = $state<ReviewedPreview>();
	let busy = $state(true);
	let editing = $state<string>();
	let login = $state("");
	let candidate = $state<Candidate>();
	let error = $state("");
	let failedIdentity = $state<string>();
	const abort = new AbortController();

	async function post<T>(fields: object): Promise<T> {
		const response = await fetch("/api/migrate/batches/preview", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ ...JSON.parse(body), ...fields }),
			signal: abort.signal,
		});
		if (!response.ok) throw new Error();
		return response.json();
	}

	async function refresh(id?: string, close = false) {
		try {
			const data = await post<ReviewedPreview>(id ? { reviewId: id } : { review: true });
			if (!data.reviewId || !data.decisions || !data.people || (id && id !== data.reviewId)) throw new Error();
			preview = data;
			if (close) finish(body, data);
		} catch {
			if (!abort.signal.aborted) finish(body);
		} finally {
			busy = false;
		}
	}

	onMount(() => {
		dialog.showModal();
		void refresh(reviewId);
		return () => abort.abort();
	});

	function change(identity: string) {
		editing = identity;
		login = "";
		candidate = undefined;
		error = "";
	}

	async function act(person: Person, action: "lookup" | "approve") {
		if (busy || !preview || !person.editable) return;
		const id = preview.reviewId;
		const target = editing === person.sourceIdentity ? candidate?.login : person.targetLogin;
		const name = action === "lookup" ? login.trim() : target;
		if (!name) return;
		busy = true;
		error = "";
		candidate = undefined;
		try {
			const response = await post<{ candidate: Candidate }>({
				reviewId: id, person: { action, sourceIdentity: person.sourceIdentity, login: name },
			});
			if (action === "approve") return await refresh(id, true);
			candidate = response.candidate;
			busy = false;
		} catch {
			// A missing login and an expired review both return 403. Recheck before allowing another action.
			failedIdentity = person.sourceIdentity;
			error = action === "lookup"
				? "Could not verify this account. Check the exact login and try again."
				: "Could not confirm approval. Check the refreshed mapping before trying again.";
			await refresh(id);
		}
	}
</script>

<dialog bind:this={dialog} aria-labelledby="assigned-title" oncancel={(event) => { event.preventDefault(); if (!busy) finish(body, preview); }}
	class="m-auto w-[calc(100%-2rem)] max-w-3xl rounded-md border border-gray-700 bg-gray-900 text-sm text-gray-100 shadow-xl backdrop:bg-black/60">
	<header class="space-y-2 border-b border-gray-700 p-5 wrap-anywhere">
		<h2 id="assigned-title" class="text-lg font-semibold">Review mappings</h2>
		<p>{path.source} → {path.destination}</p>
		<details><summary class="cursor-pointer text-blue-400">Selected repositories ({repositories.length})</summary>
			{#each repositories as repo (repo)}<p class="font-mono">{repo}</p>{/each}
		</details>
		<p class="text-gray-400">Approvals apply only to this selection. After migration, pull requests, reviews and comments cannot move to another account.</p>
	</header>
	{#if preview}
		{#if preview.decisions?.message}<p class="px-5 pt-4 text-amber-400">{preview.decisions.message}</p>{/if}
		<p class="px-5 py-3 text-gray-400">Ask an administrator to resolve team access or change the destination policy.</p>
		<fieldset disabled={busy} class="min-w-0 divide-y divide-gray-700">
			{#each preview.people as person (person.sourceIdentity)}
				{@const changing = editing === person.sourceIdentity}
				<section class="space-y-3 px-5 py-4 wrap-anywhere">
					<div class="flex flex-wrap items-center justify-between gap-2">
						<p><strong>{person.login || person.sourceIdentity}</strong> → {decision(person)}</p>
						{#if person.editable && !changing}
							<button type="button" onclick={() => change(person.sourceIdentity)}>Change</button>
						{/if}
					</div>
					{#if person.editable}
						{#if changing}
							<div class="flex flex-wrap items-end gap-2">
								<label class="min-w-0 flex-1">Existing GHES login
									<input class="mt-1 block w-full rounded-md border border-gray-600 bg-gray-950 px-3 py-2"
										bind:value={login} oninput={() => { candidate = undefined; error = ""; }}
										onkeydown={(event) => { if (event.key === "Enter") { event.preventDefault(); void act(person, "lookup"); } }} />
								</label>
								<button type="button" disabled={!login.trim()} onclick={() => act(person, "lookup")}>Look up</button>
							</div>
							{#if candidate}<p>Map to @{candidate.login}{candidate.suspended ? " (suspended)" : ""}</p>{/if}
						{/if}
						{#if changing ? candidate : person.result === "same-login"}
							<button type="button" class="bg-green-600 text-white" onclick={() => act(person, "approve")}>Approve for this migration</button>
						{/if}
					{:else if person.result === "same-login" || person.result === "needs-choice"}
						<p class="text-amber-400">An administrator must approve this mapping.</p>
					{/if}
					{#if error && failedIdentity === person.sourceIdentity}<p role="alert" class="text-amber-400">{error}</p>{/if}
				</section>
			{:else}
				<p class="p-5">No people were reported for this selection.</p>
			{/each}
		</fieldset>
	{/if}
	<footer class="flex flex-wrap items-center justify-end gap-3 border-t border-gray-700 p-4">
		{#if busy}<p role="status">Checking mappings…</p>{/if}
		<button type="button" disabled={busy} onclick={() => finish(body, preview)}>Back to readiness</button>
	</footer>
</dialog>

<style>
	button { border: 1px solid var(--color-gray-600); border-radius: .375rem; padding: .5rem .75rem; font-weight: 600; }
	button:hover { border-color: var(--color-gray-400); }
	button:disabled { opacity: .55; }
</style>
