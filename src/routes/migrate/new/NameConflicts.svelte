<script lang="ts">
	import Octicon from "$lib/components/Octicon.svelte";
	import {
		type EvidenceGroup,
		evidenceGroupRule,
		isApprovableGroup,
	} from "$lib/migrate/ghes-evidence";
	import NameRow from "./NameRow.svelte";
	import type { NewMigrationController } from "./workflow.svelte";

	/**
	 * Names the listed repositories bring that already exist on the GHES
	 * destination, grouped by evidence. A group proposes one decision for its
	 * members and waits for an administrator to approve it. The section is absent
	 * when no name exists there, and for a destination that has no name check.
	 */
	let { controller }: { controller: NewMigrationController } = $props();
	const names = $derived(controller.names);
	const check = $derived(names.check);
	const preflight = $derived(names.preflight);
	const review = $derived(preflight?.groups.find((entry) => entry.group === "needs-review"));
	let open = $state<EvidenceGroup[]>([]);

	function toggle(group: EvidenceGroup) {
		open = open.includes(group) ? open.filter((entry) => entry !== group) : [...open, group];
	}
	const mappings = $derived(
		preflight
			? `target=${encodeURIComponent(preflight.targetProfileId)}&org=${encodeURIComponent(preflight.organization)}`
			: "",
	);
	const exportHref = $derived(
		`/mannequins/export?${mappings}&sourceKind=${encodeURIComponent(`ghe-migrator:${controller.sourceProvider}`)}`,
	);
</script>

{#if check.status === "checking"}
	<p role="status" class="names-note">Checking names on {controller.targetHost}</p>
{:else if check.status === "failed"}
	<div class="names-note flex flex-wrap items-center justify-between gap-3">
		<p role="alert" class="min-w-0 text-[var(--workbench-danger)]">
			Could not check names on {controller.targetHost}: {check.reason}
		</p>
		<button type="button" class="quiet" onclick={() => names.again()}>Check again</button>
	</div>
{:else if preflight && names.count > 0}
	<section class="names border-t border-gray-700 px-5 py-6 lg:px-7" aria-labelledby="names-title">
		<div class="flex flex-wrap items-start justify-between gap-3">
			<div class="min-w-0">
				<h3 id="names-title" class="text-base font-semibold text-gray-100">
					{names.count}
					{names.count === 1 ? "name already exists" : "names already exist"} on {preflight.host}
				</h3>
				<p class="mt-1 text-sm text-gray-400">
					User decisions apply to this GHES instance. Team decisions apply to {preflight.organization}.
				</p>
			</div>
			<div class="flex flex-wrap gap-2">
				<a class="quiet" href={exportHref} data-sveltekit-reload download>Export CSV</a>
				<a class="quiet" href={`/mannequins?${mappings}`} target="_blank" rel="noopener">Import CSV</a>
				<button type="button" class="quiet" disabled={names.saving} onclick={() => names.again()}>
					Check again
				</button>
			</div>
		</div>
		{#if names.error}<p role="alert" class="mt-3 text-sm text-[var(--workbench-danger)]">{names.error}</p>{/if}
		{#if !preflight.complete}
			<p class="mt-3 text-[13px] text-gray-400">
				A source listing was cut short, so some names may be missing. The import stops if one needs
				a decision.
			</p>
		{/if}

		<ul class="mt-4 divide-y divide-gray-700 border-y border-gray-700">
			{#each preflight.groups as entry (entry.group)}
				{@const rule = evidenceGroupRule(entry.group)}
				{@const expandable = entry.group !== "needs-review"}
				{@const expanded = open.includes(entry.group)}
				<li>
					<div class="group-row">
						<div class="group-head">
							{#if expandable}
								<button
									type="button"
									class="group-name"
									aria-expanded={expanded}
									aria-controls={`names-${entry.group}`}
									onclick={() => toggle(entry.group)}
								>
									<Octicon name={expanded ? "chevron-down" : "chevron-right"} size={16} class="shrink-0 text-gray-500" />
									<span class="min-w-0">{rule.label}</span>
								</button>
							{:else}
								<p class="group-name"><span class="w-4 shrink-0"></span>{rule.label}</p>
							{/if}
							<p class="group-count">
								{entry.identities.length} <span class="sr-only">in {rule.label}</span>
							</p>
						</div>
						<div class="group-outcome">
							<p class="text-sm text-gray-300">{rule.proposalLabel}</p>
							{#if entry.approvedBy}
								<p class="flex min-w-0 items-center gap-1.5 text-sm text-gray-300">
									<Octicon name="check" size={16} class="shrink-0 text-[var(--workbench-ready)]" />
									<span class="min-w-0 break-words">Approved by {entry.approvedBy}</span>
								</p>
							{:else if isApprovableGroup(preflight, entry.group)}
								<button
									type="button"
									class="quiet"
									disabled={names.saving}
									aria-label={`Approve ${rule.label}`}
									onclick={() => names.approve(entry.group)}
								>
									Approve
								</button>
							{/if}
						</div>
					</div>
					{#if expandable && expanded}
						<ul id={`names-${entry.group}`} class="divide-y divide-gray-800 pb-2 pl-6">
							{#each entry.identities as identity (identity.ref)}
								<NameRow {identity} group={entry.group} {names} />
							{/each}
						</ul>
					{/if}
				</li>
			{/each}
		</ul>

		{#if review}
			<ul class="divide-y divide-gray-800" aria-label="Names that need review">
				{#each review.identities as identity (identity.ref)}
					<NameRow {identity} group="needs-review" {names} />
				{/each}
			</ul>
		{/if}
	</section>
{:else if preflight && !preflight.complete}
	<p class="names-note">
		A source listing was cut short, so names on {preflight.host} could not all be checked. The import
		stops if one needs a decision.
	</p>
{/if}

<style>
	.names-note {
		border-top: 1px solid var(--color-gray-700);
		padding: 1rem 1.25rem;
		font-size: 14px;
		color: var(--workbench-text-muted);
	}
	@media (min-width: 64rem) {
		.names-note {
			padding-inline: 1.75rem;
		}
	}
	/* Rows lay out by the section's own width, which the launch settings column narrows on desktop. */
	.names {
		container-type: inline-size;
	}
	.group-row {
		display: grid;
		gap: 0.25rem 1rem;
		padding-block: 0.625rem;
	}
	.group-head,
	.group-outcome {
		display: flex;
		min-width: 0;
		align-items: center;
		justify-content: space-between;
		gap: 1rem;
	}
	.group-outcome {
		min-height: 2rem;
		padding-left: 1.5rem;
	}
	.group-count {
		flex-shrink: 0;
		font-size: 14px;
		font-variant-numeric: tabular-nums;
		color: var(--color-gray-300);
	}
	@container (min-width: 38rem) {
		.group-row {
			grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
			align-items: center;
		}
		.group-outcome {
			padding-left: 0;
		}
		.group-outcome > :first-child {
			width: 9rem;
			flex-shrink: 0;
		}
	}
	.group-name {
		display: flex;
		min-width: 0;
		min-height: 2rem;
		align-items: center;
		gap: 0.5rem;
		text-align: left;
		font-size: 15px;
		font-weight: 600;
		color: var(--workbench-text);
	}
	.quiet {
		display: inline-flex;
		min-height: 2rem;
		flex-shrink: 0;
		align-items: center;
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
	button:disabled {
		opacity: 0.5;
	}
	@media (max-width: 47.99rem) {
		.quiet {
			min-height: 2.75rem;
		}
	}
</style>
