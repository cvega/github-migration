<script lang="ts">
	import { type Visibility, type VisibilityPolicy, visibilityLabel } from "$lib/repository-visibility";

	let { policy, value = $bindable(), batch = false }: {
		policy: VisibilityPolicy;
		value: Visibility | undefined;
		batch?: boolean;
	} = $props();
	const group = $props.id();
</script>

{#if policy.allowed.length > 1}
	<fieldset aria-describedby={`${group}-help`}>
		<legend class="mb-1.5 text-sm font-medium text-gray-400">Repository visibility</legend>
		<div class="inline-flex rounded-md border border-gray-700 p-0.5">
			{#each policy.allowed as option (option)}
				<label class="cursor-pointer">
					<input class="peer sr-only" type="radio" name={group} bind:group={value} value={option} />
					<span class="block rounded px-3 py-2 text-sm text-gray-400 peer-checked:bg-blue-600 peer-checked:text-white peer-focus-visible:outline-2 peer-focus-visible:outline-blue-400">{visibilityLabel(option)}</span>
				</label>
			{/each}
		</div>
		<p id={`${group}-help`} class="mt-1.5 text-xs text-gray-500">Only the options your administrator allows are shown.{batch ? " In a batch, this applies to every repository." : ""}</p>
	</fieldset>
{/if}
