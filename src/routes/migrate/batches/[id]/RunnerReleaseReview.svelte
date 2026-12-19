<script lang="ts">
	import { tick } from "svelte";
	import { deserialize } from "$app/forms";
	import { invalidateAll } from "$app/navigation";
	import CompactButton from "$lib/components/CompactButton.svelte";
	import ConfirmDialog from "$lib/components/ConfirmDialog.svelte";
	import { ConfirmAction } from "$lib/confirm-action.svelte";
	import { formatDateTime } from "$lib/format";
	import type { BatchImportRepository, RunnerReview } from "$lib/migrate/batch-imports";

	let { runnerReview, repositories, focusAfter }: {
		runnerReview: RunnerReview;
		repositories: readonly Pick<BatchImportRepository, "migrationId" | "source" | "target">[];
		focusAfter?: () => void;
	} = $props();
	const titleId = $props.id();
	let status = $state<HTMLParagraphElement>();
	const acknowledgement = new ConfirmAction("Could not acknowledge the runner release.");
	let release = $state<{ leader: string; token: string; repositories: typeof repositories }>();

	function openAcknowledgement() {
		if (runnerReview.acknowledged) return;
		release = { ...runnerReview, repositories: [...repositories] };
		acknowledgement.show({ clearError: true });
	}

	async function acknowledge() {
		if (!release || acknowledgement.submitting) return;
		const body = new FormData();
		body.set("leader", release.leader);
		body.set("token", release.token);
		await acknowledgement.submit(async () => {
			const response = await fetch("?/acknowledgeRunnerRelease", {
				method: "POST", headers: { accept: "application/json" }, body,
			});
			const result = deserialize(await response.text());
			if (result.type === "failure" && typeof result.data?.error === "string") return result.data.error;
			if (result.type !== "success" || result.data?.acknowledged !== true)
				return "Could not acknowledge the runner release.";
			await invalidateAll();
			acknowledgement.close();
			await tick();
			if (focusAfter) focusAfter();
			else status?.focus();
			return null;
		});
	}
</script>

{#if runnerReview.acknowledged}
	<p bind:this={status} role="status" tabindex="-1" class="text-gray-300">
		{#if runnerReview.actor && runnerReview.at}
			Runner release acknowledged by {runnerReview.actor} on <time datetime={runnerReview.at}>{formatDateTime(runnerReview.at)}</time>.
		{:else}
			Runner release acknowledged.
		{/if}
	</p>
{:else}
	<p class="text-gray-300">The runner released appliance capacity. Acknowledge the release to let other imports in this batch proceed when eligible.</p>
	<CompactButton aria-haspopup="dialog" onclick={openAcknowledgement}>Acknowledge release</CompactButton>
{/if}

<ConfirmDialog
	bind:open={acknowledgement.open}
	title="Acknowledge runner release?"
	confirmPhrase="acknowledge"
	submitLabel="Acknowledge"
	inputId={`${titleId}-acknowledge`}
	submitting={acknowledgement.submitting}
	error={acknowledgement.error}
	tone="warning"
	onConfirm={acknowledge}
>
	{#snippet body()}
		<p>This lifts the batch hold from this import. {repositories.length === 1 ? "This repository stays" : "These repositories stay"} in administrator review, and any existing locks stay in place.</p>
		<!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard access to the scrollable repository list) -->
		<!-- biome-ignore lint/a11y/noNoninteractiveTabindex: Keyboard access to the scrollable repository list. -->
		<section aria-label="Affected repositories" tabindex="0" class="max-h-[25dvh] overflow-y-auto rounded border border-gray-700 p-2">
			<ul class="space-y-1 text-sm font-mono [overflow-wrap:anywhere]">
				{#each release?.repositories ?? [] as repository (repository.migrationId)}
					<li>{repository.target ?? repository.source}</li>
				{/each}
			</ul>
		</section>
	{/snippet}
</ConfirmDialog>
