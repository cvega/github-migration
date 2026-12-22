<script lang="ts">
	import { tick } from "svelte";
	import { invalidateAll } from "$app/navigation";
	import { readApiErrorReason } from "$lib/api-error";
	import ConfirmDialog from "$lib/components/ConfirmDialog.svelte";
	import { ConfirmAction } from "$lib/confirm-action.svelte";
	import { formatDateTime } from "$lib/format";
	import { type VerificationReview, verificationLabels } from "$lib/migrate/verification";

	let { id, review, onOpen }: { id: string; review: VerificationReview; onOpen?: () => void } = $props();
	const headingId = $props.id();
	const confirmation = new ConfirmAction("Could not request unlock.");
	let snapshot = $state.raw<VerificationReview>();
	let queuedToken = $state<string>();
	let stale = $state(false);
	let heading: HTMLHeadingElement;
	function attachHeading(node: HTMLHeadingElement) { heading = node; }
	const pending = $derived(!!queuedToken && queuedToken === review.token);
	const status = $derived(pending ? "approved" : review.status);

	// A scoped page refresh can revoke the token while the dialog is open.
	$effect(() => {
		if (!snapshot || snapshot.token === review.token) return;
		snapshot = undefined;
		if (confirmation.open) {
			confirmation.close();
			heading.focus();
		}
	});

	function open() {
		onOpen?.();
		snapshot = review;
		stale = false;
		confirmation.show({ clearError: true });
	}

	function approve() {
		const token = snapshot?.token;
		if (!token || token !== review.token || stale || confirmation.submitting) return;
		return confirmation.submit(async () => {
			const response = await fetch(`/api/migrate/${encodeURIComponent(id)}/verification`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ token }),
			});
			if (!response.ok) {
				stale = response.status === 409;
				return readApiErrorReason(response, stale
					? "Verification approval is no longer available. Reload the import."
					: "Could not request unlock.");
			}
			queuedToken = token;
			confirmation.close();
			await tick();
			heading.focus();
			await invalidateAll().catch(() => {});
			return null;
		});
	}
</script>

{#snippet destinations(receipt: VerificationReview)}
	<ul class="list-disc space-y-1 pl-5 font-mono text-xs wrap-anywhere">
		{#each receipt.target.repositories as repository (repository)}
			<li>{receipt.target.organization}/{repository}</li>
		{/each}
	</ul>
{/snippet}

<section aria-labelledby={headingId} class="min-w-0 space-y-3 border-y border-gray-700 px-4 py-4 text-sm wrap-anywhere">
	<h3 id={headingId} {@attach attachHeading} tabindex="-1" class={[
		"font-semibold",
		status === "awaiting_verification" && "text-orange-300",
		status === "reconciliation_required" && "text-red-300",
		status === "succeeded" && "text-green-300",
	]} aria-live="polite">{verificationLabels[status]}</h3>
	<dl class="grid gap-x-6 gap-y-2 sm:grid-cols-2">
		<div><dt class="text-gray-400">GHES destination</dt><dd>{review.target.host} / {review.target.organization}</dd></div>
		<div><dt class="text-gray-400">Migration GUID</dt><dd class="font-mono">{review.guid}</dd></div>
	</dl>
	<p>Import audit passed with {review.audit.failedRecords} failed records. Repository ownership and {review.audit.checkedTeams ? "user and team" : "user"} identity checks passed.</p>
	<div class="space-y-1">
		<h4 class="font-semibold">Destination repositories</h4>
		{@render destinations(review)}
	</div>
	{#if review.pendingGrants.length}
		<div class="space-y-1">
			<h4 class="font-semibold">{review.grantRestorationFailed ? "Team grants to verify" : status === "unlocking" ? "Team grants scheduled for restoration" : "Team grants pending after unlock"}</h4>
			<ul class="list-disc space-y-1 pl-5">
				{#each review.pendingGrants as grant (JSON.stringify(grant))}
					<li>{review.target.organization}/{grant.repository} · {grant.team} · {grant.permission}</li>
				{/each}
			</ul>
		</div>
	{/if}
	{#if review.grantRestorationFailed}
		<p class="text-red-300">Team grant restoration failed after unlock. An administrator needs to check repository access on GHES.</p>
	{:else if status === "reconciliation_required"}
		<p class="text-red-300">An administrator needs to check the saved import and verify its status on GHES.</p>
	{/if}
	{#if review.approval}
		<p class="text-gray-400">Unlock approved by {review.approval.actorUserId} at {formatDateTime(review.approval.approvedAt)}.</p>
	{/if}
	{#if status === "awaiting_verification"}
		<p class="text-gray-300">The destination stays locked until unlock is approved.</p>
	{/if}
	{#if review.token && !pending}
		<button type="button" class="compact-neutral-action max-sm:min-h-11 max-sm:w-full" aria-haspopup="dialog" aria-expanded={confirmation.open} onclick={open}>Unlock repositories</button>
	{/if}
</section>

{#if snapshot && snapshot.token === review.token}
	{@const receipt = snapshot}
	<ConfirmDialog bind:open={confirmation.open} title="Unlock repositories?" confirmPhrase="unlock"
		inputId={`${headingId}-unlock`} tone="warning" submitLabel="Unlock repositories"
		submitting={confirmation.submitting} confirmDisabled={stale} error={confirmation.error} onConfirm={approve}>
		{#snippet body()}
			<div class="space-y-2 text-sm wrap-anywhere">
				<p>Approve unlock for every destination in this import on <strong>{receipt.target.host}</strong>.</p>
				<p class="font-mono text-xs text-gray-300">GUID {receipt.guid}</p>
				{@render destinations(receipt)}
			</div>
		{/snippet}
	</ConfirmDialog>
{/if}
