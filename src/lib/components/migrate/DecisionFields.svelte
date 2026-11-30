<script lang="ts">
	import { untrack } from "svelte";
	import Octicon from "$lib/components/Octicon.svelte";
	import { GHES_DECISIONS, type GhesDecision } from "$lib/migrate/ghes-decisions";

	/**
	 * The decision for one GHES user or team. A user is mapped to an existing
	 * login or kept separate under a new one, and a pending user starts with no
	 * choice, so nobody is mapped by default. A team can only be merged into an
	 * existing team that the administrator names: ghe-migrator documents no
	 * action that creates a conflicting team under a new slug.
	 */
	let {
		team,
		decision = null,
		targetLogin = null,
		suggestedSeparate = null,
		suggestedMap = null,
		focusOnOpen = false,
		disabled = false,
	}: {
		team: boolean;
		decision?: GhesDecision | null;
		targetLogin?: string | null;
		suggestedSeparate?: string | null;
		/** The existing GHES login or team slug a preflight found, offered once `Map to` is chosen. */
		suggestedMap?: string | null;
		focusOnOpen?: boolean;
		disabled?: boolean;
	} = $props();

	// The editor is keyed per row, so these start from the saved decision once and then belong to the form.
	let choice = $state(untrack(() => (team ? "map" : decision)));
	let mapLogin = $state(
		untrack(() => (decision === "map" ? (targetLogin ?? "") : (suggestedMap ?? ""))),
	);
	let separateLogin = $state(
		untrack(() => (decision === "separate" ? (targetLogin ?? "") : (suggestedSeparate ?? ""))),
	);
	const labels = { map: "Map to", separate: "Keep separate" } as const;
	// Focus moves in only once, when the editor opens; switching the choice keeps focus on the choice.
	let focused = false;
	function initialFocus(element: HTMLInputElement) {
		if (!focusOnOpen || focused) return;
		focused = true;
		element.focus();
	}
</script>

{#if team}
	<input type="hidden" name="decision" value="map" />
{:else}
	<fieldset class="min-w-0" {disabled}>
		<legend class="text-sm font-medium">Decision</legend>
		<div class="decision-control">
			{#each GHES_DECISIONS as option, index (option)}
				<label class="decision-option">
					<input
						class="sr-only"
						type="radio"
						name="decision"
						value={option}
						required
						bind:group={choice}
						{@attach (input) => { if (index === 0 && choice === null) initialFocus(input); }}
					/>
					{labels[option]}
				</label>
			{/each}
		</div>
	</fieldset>
{/if}
{#if choice === "map"}
	<label class="decision-field">{team ? "Existing team slug" : "Existing GHES username"}
		<input name="targetLogin" bind:value={mapLogin} required maxlength={team ? 100 : 39} autocomplete="off" {disabled}
			{@attach (input) => initialFocus(input)} />
	</label>
	{#if team}
		<p class="consequence"><Octicon name="alert" size={16} class="mt-0.5 shrink-0" />Members of this team get access to the imported repositories.</p>
		<p class="hint">GHES can only merge this group into an existing team.</p>
	{:else}
		<p class="hint">Their history is attributed to this account.</p>
	{/if}
{:else if choice === "separate"}
	<label class="decision-field">New login
		<input name="targetLogin" bind:value={separateLogin} required maxlength={39} autocomplete="off" {disabled}
			{@attach (input) => initialFocus(input)} />
	</label>
	<p class="hint">Imported as a new suspended user.</p>
{/if}

<style>
	.decision-control {
		display: grid;
		grid-template-columns: repeat(2, minmax(0, 1fr));
		gap: 0.125rem;
		margin-top: 4px;
		padding: 0.125rem;
		border: 1px solid var(--controlTrack-borderColor-rest);
		border-radius: 0.375rem;
		background: var(--controlTrack-bgColor-rest);
	}
	@media (min-width: 40rem) {
		.decision-control { width: 22rem; }
	}
	.decision-option {
		position: relative;
		display: flex;
		min-height: 2rem;
		align-items: center;
		justify-content: center;
		padding-inline: 0.5rem;
		border: 1px solid transparent;
		border-radius: 0.25rem;
		color: var(--controlTrack-fgColor-rest);
		font-size: 14px;
		font-weight: 500;
		white-space: nowrap;
		cursor: pointer;
	}
	.decision-option:not(:has(input:checked)):hover {
		background: var(--controlTrack-bgColor-hover);
		color: var(--fgColor-default);
	}
	.decision-option:has(input:checked) {
		border-color: var(--borderColor-accent-muted);
		background: var(--bgColor-accent-muted);
		color: var(--fgColor-accent);
		font-weight: 600;
	}
	.decision-option:has(input:focus-visible) {
		z-index: 2;
		outline: 2px solid var(--fgColor-accent);
		outline-offset: -2px;
	}
	fieldset:disabled .decision-option { cursor: default; opacity: 0.5; }
	.decision-field { display: block; min-width: 0; font-size: 14px; font-weight: 500; }
	.decision-field input {
		display: block;
		width: 100%;
		min-width: 0;
		margin-top: 4px;
		border-radius: 6px;
		border: 1px solid var(--color-gray-600);
		background: var(--color-gray-950);
		padding: 8px 12px;
		font-size: 14px;
	}
	.hint { font-size: 13px; color: var(--fgColor-muted); }
	.consequence {
		display: flex;
		gap: 0.5rem;
		font-size: 13px;
		color: var(--workbench-production);
	}
</style>
