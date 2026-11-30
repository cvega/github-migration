<script lang="ts">
	import Octicon from "$lib/components/Octicon.svelte";
	import type { IdentityDecisionsNeeded } from "$lib/migrate/types";

	let { decisions, lines }: { decisions: IdentityDecisionsNeeded; lines: string[] } = $props();
	const unlisted = $derived(decisions.count - lines.length);
	const heading = $derived(
		decisions.count === 1 ? "1 name already exists on GHES" : `${decisions.count} names already exist on GHES`,
	);
</script>

<!-- The one page-level alert for a GHES import that stopped before import for missing decisions. -->
<section
	role="alert"
	aria-labelledby="identity-decisions-heading"
	class="flex gap-3 rounded-md border border-(--workbench-danger-border) bg-(--workbench-danger-muted) px-4 py-3 text-sm text-gray-200"
>
	<Octicon name="alert" size={16} class="mt-0.5 shrink-0 text-(--workbench-danger)" />
	<div class="min-w-0 space-y-2">
		<h2 id="identity-decisions-heading" class="font-semibold text-gray-100">{heading}</h2>
		<ul class="space-y-1">
			{#each lines as line, index (index)}
				<li class="wrap-anywhere">{line}</li>
			{/each}
		</ul>
		{#if unlisted > 0}<p class="text-gray-300">And {unlisted} more.</p>{/if}
		<p class="text-gray-300">Decide each one in Mappings, then restart from mapping.</p>
	</div>
</section>
