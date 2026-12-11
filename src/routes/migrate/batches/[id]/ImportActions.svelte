<script lang="ts">
	import { invalidateAll } from "$app/navigation";
	import { readApiErrorReason } from "$lib/api-error";
	import CompactButton from "$lib/components/CompactButton.svelte";
	import ConfirmDialog from "$lib/components/ConfirmDialog.svelte";
	import { ConfirmAction } from "$lib/confirm-action.svelte";
	import type { BatchImport } from "$lib/migrate/batch-imports";

	let { entry, scoped }: { entry: BatchImport; scoped: boolean } = $props();
	type Operation = "restart" | "withoutMissing" | "cancel";
	let operation = $state<Operation>("restart");
	const confirmation = new ConfirmAction("Import request failed");
	const inputId = $props.id();
	const missing = $derived(entry.repositories.filter((row) => row.status === "Missing from export"));
	const count = $derived(entry.repositories.length);
	const cancel = $derived(operation === "cancel");
	const omit = $derived(operation === "withoutMissing");
	const withoutMissingLabel = $derived(missing.length === 1
		? `Restart without ${missing[0]?.source.split("/").at(-1)}`
		: `Restart without these ${missing.length}`);

	function open(next: Operation) {
		operation = next;
		confirmation.show({ clearError: true });
	}

	async function submit() {
		const member = entry.actions?.member;
		if (!member || confirmation.submitting) return;
		const url = `/api/migrate/${encodeURIComponent(member)}`;
		await confirmation.submit(async () => {
			const response = cancel ? await fetch(url, { method: "DELETE" }) : await fetch(`${url}/restart`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(scoped && !omit ? {} : { withoutMissing: omit }),
			});
			if (!response.ok) return readApiErrorReason(response);
			confirmation.close();
			await invalidateAll();
			return null;
		});
	}
</script>

<div class="flex flex-wrap items-center gap-2">
	{#if entry.actions?.canRestart}
		<CompactButton aria-haspopup="dialog" onclick={() => open("restart")}>Restart import</CompactButton>
		{#if entry.status === "Failed" && missing.length && missing.length < count}
			<button type="button" class="compact-neutral-action max-w-full !h-auto min-h-8 !whitespace-normal text-left [overflow-wrap:anywhere]" aria-haspopup="dialog" onclick={() => open("withoutMissing")}>{withoutMissingLabel}</button>
		{/if}
	{/if}
	{#if entry.actions?.canCancel}
		<CompactButton aria-haspopup="dialog" onclick={() => open("cancel")}>Cancel import</CompactButton>
	{/if}
</div>

<ConfirmDialog
	bind:open={confirmation.open}
	title={cancel ? "Cancel import?" : omit ? "Restart without missing repositories?" : "Restart import?"}
	confirmPhrase={cancel ? "cancel" : "restart"}
	submitLabel={cancel ? "Cancel import" : "Restart import"}
	cancelLabel={cancel ? "Keep running" : "Go back"}
	submitting={confirmation.submitting}
	error={confirmation.error}
	{inputId}
	tone={cancel ? "danger" : "warning"}
	onConfirm={submit}
>
	{#snippet body()}
		{#if cancel}
			<p>This cancels the whole import ({count} {count === 1 ? "repository" : "repositories"}).</p>
		{:else if omit}
			<p>{count - missing.length} {count - missing.length === 1 ? "repository exports" : "repositories export"} again. The {missing.length === 1 ? "missing repository stays" : `${missing.length} missing repositories stay`} Failed with the archive check message.</p>
			{#if missing.length === 1}<p class="[overflow-wrap:anywhere]">{missing[0]?.source}</p>{/if}
		{:else}
			<p>This starts a new export and runs the checks again for the whole import ({count} {count === 1 ? "repository" : "repositories"}).</p>
		{/if}
	{/snippet}
</ConfirmDialog>
