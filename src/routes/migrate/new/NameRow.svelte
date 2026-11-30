<script lang="ts">
	import { tick } from "svelte";
	import DecisionFields from "$lib/components/migrate/DecisionFields.svelte";
	import Octicon from "$lib/components/Octicon.svelte";
	import { type GhesDecision, isGhesDecision } from "$lib/migrate/ghes-decisions";
	import {
		type EvidenceGroup,
		evidenceGroupRule,
		type PreflightIdentity,
	} from "$lib/migrate/ghes-evidence";
	import type { NameConflicts } from "./name-conflicts.svelte";

	/**
	 * One name that already exists on GHES: its source, the evidence from both
	 * sides, and its decision. A name that needs review shows its two choices at
	 * once with neither chosen; any other name shows what its group proposes or
	 * what was saved, and opens the same control to decide or override it.
	 */
	let {
		identity,
		group,
		names,
	}: { identity: PreflightIdentity; group: EvidenceGroup; names: NameConflicts } = $props();

	const team = $derived(identity.kind === "team");
	const decision = $derived(identity.decision);
	const reviewing = $derived(group === "needs-review" && decision === null);
	let opened = $state(false);
	const editing = $derived(opened || reviewing);
	let trigger = $state<HTMLButtonElement>();

	const handle = (target: string) => (team ? target : `@${target}`);
	/** The saved decision in the words Mappings uses for it. */
	function decisionText(saved: { decision: GhesDecision }): string {
		if (saved.decision === "separate") return "Kept separate as a new suspended user";
		return team ? "Merged into the existing team" : "Mapped to the existing user";
	}
	const proposal = $derived(
		identity.proposedTarget === null
			? "No decision proposed"
			: `${evidenceGroupRule(group).proposalLabel}: ${handle(identity.proposedTarget)}`,
	);

	async function save(event: SubmitEvent) {
		event.preventDefault();
		const data = new FormData(event.currentTarget as HTMLFormElement);
		const choice = data.get("decision");
		if (!isGhesDecision(choice)) return;
		const saved = await names.decide(identity, choice, String(data.get("targetLogin") ?? ""));
		if (saved) await close();
	}

	/** Closes the editor and returns focus to the action that opened it, once it is back on the page. */
	async function close() {
		opened = false;
		await tick();
		trigger?.focus();
	}
</script>

<li class={["name-row", reviewing && "reviewing"]}>
	<div class="min-w-0">
		<p class="break-all font-mono text-sm text-gray-100">{identity.sourceLabel}</p>
		{#if !identity.sourceRecognized}<p class="detail">Unrecognized identity URL</p>{/if}
	</div>
	<div class="min-w-0">
		{#each identity.evidence as line (line)}<p class="detail break-words">{line}</p>{/each}
		{#if team}
			<p class="consequence">
				<Octicon name="alert" size={16} class="mt-0.5 shrink-0" />Members of this team get access to
				the imported repositories.
			</p>
		{/if}
	</div>
	<div class="name-decision">
		{#if decision}
			<div class="min-w-0">
				<p class="break-all font-mono text-sm text-gray-100">{handle(decision.target)}</p>
				<p class="detail">{decisionText(decision)}</p>
				{#if decision.approvedBy}<p class="detail">Approved by {decision.approvedBy}</p>{/if}
			</div>
		{:else if !reviewing}
			<p class="detail min-w-0 break-words">{proposal}</p>
		{/if}
		{#if !reviewing && !opened}
			<button
				type="button"
				bind:this={trigger}
				class="quiet"
				disabled={names.saving}
				aria-label={`${decision ? "Override" : "Decide"} ${identity.sourceLabel}`}
				onclick={() => (opened = true)}
			>
				{decision ? "Override" : "Decide"}
			</button>
		{/if}
	</div>
	{#if editing}
		<form class="name-editor" onsubmit={save} aria-label={`Decide ${identity.sourceLabel}`}>
			{#if identity.reservedLogin}
				<p class="detail">
					{identity.sourceLabel} is reserved on GitHub, so it can only be mapped or kept separate.
				</p>
			{/if}
			<DecisionFields
				{team}
				decision={decision?.decision ?? null}
				targetLogin={decision?.target ?? null}
				suggestedSeparate={identity.suggestedSeparate}
				suggestedMap={identity.existing}
				focusOnOpen={opened}
				disabled={names.saving}
			/>
			<div class="editor-actions">
				{#if opened}
					<button type="button" class="quiet" disabled={names.saving} onclick={close}>
						Cancel
					</button>
				{/if}
				<button type="submit" class="confirm" disabled={names.saving}>Save decision</button>
			</div>
		</form>
	{/if}
</li>

<style>
	.name-row {
		display: grid;
		gap: 0.5rem 1rem;
		padding-block: 0.75rem;
	}
	/* Columns follow the names section's width, not the viewport: the launch settings column narrows it. */
	@container (min-width: 38rem) {
		.name-row {
			grid-template-columns: minmax(0, 1fr) minmax(0, 1.4fr) minmax(0, 1.3fr);
			align-items: start;
		}
		/* A name under review has no saved or proposed decision to show, so its evidence takes the room. */
		.name-row.reviewing {
			grid-template-columns: minmax(0, 1fr) minmax(0, 1.6fr);
		}
	}
	.name-row.reviewing .name-decision {
		display: none;
	}
	.editor-actions {
		display: flex;
		flex-wrap: wrap;
		justify-content: flex-end;
		gap: 0.5rem;
	}
	/* The field and its save action appear once one of the two choices is made. */
	.name-editor:has(:global(input[type="radio"])):not(:has(:global(input[type="radio"]:checked)))
		.editor-actions {
		display: none;
	}
	.name-decision {
		display: flex;
		min-width: 0;
		align-items: flex-start;
		justify-content: space-between;
		gap: 0.75rem;
	}
	.name-editor {
		display: grid;
		gap: 0.75rem;
		grid-column: 1 / -1;
		max-width: var(--workbench-form-width);
	}
	.detail {
		font-size: 13px;
		line-height: 18px;
		color: var(--workbench-text-muted);
	}
	/* Amber is reserved for the access a team merge grants. */
	.consequence {
		display: flex;
		gap: 0.5rem;
		margin-top: 0.25rem;
		font-size: 13px;
		line-height: 18px;
		color: var(--workbench-production);
	}
	.quiet,
	.confirm {
		flex-shrink: 0;
		min-height: 2rem;
		border: 1px solid var(--workbench-rule);
		border-radius: 6px;
		padding-inline: 0.75rem;
		font-size: 14px;
		font-weight: 500;
		background: var(--workbench-control-surface);
		color: var(--workbench-text);
	}
	.quiet:hover:not(:disabled) {
		background: var(--workbench-control-hover);
	}
	.confirm {
		border-color: var(--workbench-ready-emphasis);
		background: var(--workbench-ready-emphasis);
		color: var(--button-primary-fgColor-rest);
	}
	button:disabled {
		opacity: 0.5;
	}
	@media (max-width: 47.99rem) {
		.quiet,
		.confirm {
			min-height: 2.75rem;
		}
	}
</style>
