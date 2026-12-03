<script lang="ts">
	import Octicon from "$lib/components/Octicon.svelte";
	import type { NewMigrationController } from "./workflow.svelte";

	let { controller }: { controller: NewMigrationController } = $props();
</script>

<div class="space-y-5">
	<div data-migration-field="sourceApiUrl" tabindex="-1" class="flex items-center justify-between gap-3 rounded-md border border-blue-500/20 bg-blue-500/5 px-4 py-3">
		<span class="inline-flex min-w-0 items-center gap-2 text-sm">
			<Octicon name={controller.sourceIcon} size={16} class="shrink-0 text-blue-400" />
			<span class="truncate text-gray-100">{controller.sourcePlatformLabel}</span>
			{#if !controller.sourceIsCloud && controller.sourceHost}<span class="text-machine truncate text-gray-500">{controller.sourceHost}</span>{/if}
		</span>
	</div>
	<div data-migration-field="sourceAuth" tabindex="-1" class="inline-flex items-center gap-2 rounded-full bg-green-500/15 px-3 py-1.5 text-xs font-medium text-green-400"><Octicon name="shield-check" size={12} />Administrator-managed credentials</div>
</div>