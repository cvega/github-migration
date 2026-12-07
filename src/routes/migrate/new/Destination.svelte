<script lang="ts">
	import VisibilityField from "$lib/components/migrate/VisibilityField.svelte";
	import Octicon from "$lib/components/Octicon.svelte";
	import OrgSelect from "$lib/components/OrgSelect.svelte";
	import type { NewMigrationController } from "./workflow.svelte";

	let { controller }: { controller: NewMigrationController } = $props();
	const form = $derived(controller.form);
</script>

<div class="space-y-5">
	{#if controller.selectedTargetProfile}<div class="flex items-center gap-3 rounded-md border border-blue-500/20 bg-blue-500/5 px-4 py-3 text-sm text-gray-100"><span class="flex h-8 w-8 items-center justify-center rounded-md bg-gray-800"><Octicon name="mark-github" size={16} /></span><span class="min-w-0 flex-1"><span class="block font-medium">{controller.targetDisplayName(controller.selectedTargetProfile)}</span><span class="block truncate text-xs text-gray-500">Selected migration target</span></span><button type="button" onclick={() => controller.goToRoute()} class="text-xs font-medium text-blue-400 hover:text-blue-300">Change path</button></div>{/if}
	{#if controller.hasTargetOrgs && controller.singleTargetOrg && !controller.overrideTargetOrg}
		<div data-migration-field="targetOrganization" tabindex="-1"><span class="block text-sm font-medium text-gray-400">Target organization</span><div class="mt-1.5 flex h-10 items-center justify-between gap-3 rounded-md border border-blue-500/20 bg-blue-500/5 px-3"><span class="inline-flex min-w-0 items-center gap-2 text-sm"><Octicon name="organization" size={16} class="shrink-0 text-blue-400" /><span class="truncate font-mono text-gray-100">{controller.targetOrg}</span></span><button type="button" onclick={() => (controller.overrideTargetOrg = true)} class="text-xs font-medium text-blue-400 hover:text-blue-300">Change</button></div></div>
	{:else}
		<div data-migration-field="targetOrganization" tabindex="-1"><div class="flex items-center justify-between gap-2"><label for="targetOrg" class="block text-sm font-medium text-gray-400">Target organization <span class="text-red-400">*</span></label>{#if controller.hasTargetOrgs && controller.overrideTargetOrg}<button type="button" onclick={() => { controller.targetOrg = controller.defaultTargetOrg; controller.overrideTargetOrg = false; }} class="text-xs font-medium text-blue-400 hover:text-blue-300">Cancel</button>{/if}</div>{#if controller.hasTargetOrgs && !controller.overrideTargetOrg}<OrgSelect id="targetOrg" bind:value={controller.targetOrg} options={controller.targetOrgs} placeholder="my-ghec-org" />{:else}<input id="targetOrg" data-migration-field="targetOrganization" type="text" bind:value={controller.targetOrg} placeholder="my-ghec-org" class="mt-1.5 h-10 w-full rounded-md border border-gray-700 bg-gray-800 px-3 font-mono text-sm text-gray-50 placeholder-gray-500 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500" />{/if}</div>
	{/if}
	{#if controller.mode === "single"}<div><label for="targetRepo" class="block text-sm font-medium text-gray-400">Target repository name <span class="text-gray-600">defaults to source name</span></label><input id="targetRepo" type="text" bind:value={controller.targetRepo} placeholder={controller.sourceBareName || "repo"} class="mt-1.5 h-10 w-full rounded-md border border-gray-700 bg-gray-800 px-3 font-mono text-sm text-gray-50 placeholder-gray-500 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500" /></div>{/if}
	{#if controller.targetServerAuthed}<div data-migration-field="targetAuth" tabindex="-1" class="inline-flex items-center gap-2 rounded-full bg-green-500/15 px-3 py-1.5 text-xs font-medium text-green-400"><Octicon name="shield-check" size={12} />Administrator-managed credentials</div>{:else}<p data-migration-field="targetAuth" tabindex="-1" class="text-sm text-gray-400">Destination credentials are missing on the server.</p>{/if}
	{#if controller.selectedTargetProfile}
		<VisibilityField policy={controller.selectedTargetProfile.visibility} bind:value={form.state.targetRepoVisibility} batch={controller.mode === "batch"} />
	{/if}
</div>
