<script lang="ts">
	import Octicon from "$lib/components/Octicon.svelte";
	import OrgSelect from "$lib/components/OrgSelect.svelte";
	import ProjectPicker from "./ProjectPicker.svelte";
	import type { NewMigrationController } from "./workflow.svelte";

	let { controller }: { controller: NewMigrationController } = $props();
	let fileInput = $state<HTMLInputElement>();
</script>

<div class="space-y-5">
	<div class="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
		<fieldset class="min-w-0">
			<legend class="float-left mr-2 text-[13px] leading-9 font-medium text-gray-400">Migration type</legend>
			<div class="inline-flex rounded-md border border-gray-700 bg-gray-900 p-0.5">
				<button type="button" disabled={!!controller.assignedProjects} aria-pressed={controller.mode === "single"} onclick={() => (controller.mode = "single")} class="min-h-8 whitespace-nowrap rounded px-2.5 text-[13px] text-gray-400 hover:text-gray-200 aria-pressed:bg-gray-700 aria-pressed:font-semibold aria-pressed:text-gray-50">Single repository</button>
				<button type="button" aria-pressed={controller.mode === "batch"} onclick={() => (controller.mode = "batch")} class="min-h-8 whitespace-nowrap rounded px-2.5 text-[13px] text-gray-400 hover:text-gray-200 aria-pressed:bg-gray-700 aria-pressed:font-semibold aria-pressed:text-gray-50">Batch</button>
			</div>
		</fieldset>
		{#if controller.mode === "batch" && !controller.batchProjectsUnavailable && !controller.assignedProjects}
			<button type="button" onclick={() => {
				controller.batchInput = controller.choosingProjects ? "pastedList" : "projects";
				controller.issues = [];
			}} class="min-h-9 rounded text-[13px] font-medium text-blue-400 hover:underline">
				{controller.choosingProjects ? "Paste a list" : "Choose from projects"}
			</button>
		{/if}
	</div>

	{#if controller.mode === "single"}
		{#if controller.hasSourceOrgs && controller.singleSourceOrg}
			{#if controller.overrideSourceOrg}
				<div><div class="flex items-center justify-between gap-2"><label for="sourceOrg" class="block text-sm font-medium text-gray-400">{controller.sourceNamespaceLabel} <span class="text-red-400">*</span></label><button type="button" onclick={() => { controller.sourceOrg = controller.defaultSourceOrg; controller.overrideSourceOrg = false; }} class="text-xs font-medium text-blue-400 hover:text-blue-300">Cancel</button></div><input id="sourceOrg" data-migration-field="sourceNamespace" type="text" bind:value={controller.sourceOrg} placeholder={controller.sourceNamespacePlaceholder} class="mt-1.5 h-10 w-full rounded-md border border-gray-700 bg-gray-800 px-3 font-mono text-sm text-gray-50 placeholder-gray-500 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500" /></div>
			{:else}
				<div data-migration-field="sourceNamespace" tabindex="-1"><span class="block text-sm font-medium text-gray-400">{controller.sourceNamespaceLabel}</span><div class="mt-1.5 flex h-10 items-center justify-between gap-3 rounded-md border border-blue-500/20 bg-blue-500/5 px-3"><span class="inline-flex min-w-0 items-center gap-2 text-sm"><Octicon name="organization" size={16} class="text-blue-400" /><span class="truncate font-mono text-gray-100">{controller.sourceOrg}</span></span><button type="button" onclick={() => (controller.overrideSourceOrg = true)} class="text-xs font-medium text-blue-400 hover:text-blue-300">Change</button></div></div>
			{/if}
			<div><label for="sourceRepoName" class="block text-sm font-medium text-gray-400">Repository name <span class="text-red-400">*</span></label><input id="sourceRepoName" data-migration-field="sourceRepository" type="text" bind:value={controller.sourceRepoName} placeholder="repo" class="mt-1.5 h-10 w-full rounded-md border border-gray-700 bg-gray-800 px-3 font-mono text-sm text-gray-50 placeholder-gray-500 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500" /></div>
		{:else if controller.hasSourceOrgs}
			<div class="grid gap-4 sm:grid-cols-[minmax(0,0.8fr)_minmax(0,1.2fr)]"><div data-migration-field="sourceNamespace" tabindex="-1"><label for="sourceOrg" class="block text-sm font-medium text-gray-400">{controller.sourceNamespaceLabel} <span class="text-red-400">*</span></label><OrgSelect id="sourceOrg" bind:value={controller.sourceOrg} options={controller.sourceOrgs} placeholder={controller.sourceNamespacePlaceholder} /></div><div><label for="sourceRepoName" class="block text-sm font-medium text-gray-400">Repository name <span class="text-red-400">*</span></label><input id="sourceRepoName" data-migration-field="sourceRepository" type="text" bind:value={controller.sourceRepoName} placeholder="repo" class="mt-1.5 h-10 w-full rounded-md border border-gray-700 bg-gray-800 px-3 font-mono text-sm text-gray-50 placeholder-gray-500 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500" /></div></div>
		{:else}
			<div><label for="sourceRepo" class="block text-sm font-medium text-gray-400">Source repository <span class="text-red-400">*</span></label><input id="sourceRepo" data-migration-field="sourceRepository" type="text" bind:value={controller.sourceRepo} placeholder="owner/repository" class="mt-1.5 h-10 w-full rounded-md border border-gray-700 bg-gray-800 px-3 font-mono text-sm text-gray-50 placeholder-gray-500 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500" /></div>
		{/if}
	{:else if controller.batchProjectsUnavailable}
		<p role="status" class="text-sm text-gray-400">Project profiles could not be loaded. You can still paste a list.</p>
	{/if}

	{#if controller.choosingProjects}
		<ProjectPicker picker={controller.projectPicker} projects={controller.batchProjects} groups={controller.assignedProjects?.length ? controller.assignedProjects.every(p => p.assignment?.groups) : controller.sourceAdapter?.presentation.namespaceUnit === "group"} assigned={!!controller.assignedProjects} activeRoute={controller.assignedRoute} selected={controller.pickedRepos} onselect={(paths, route) => {
			controller.pickedRepos = paths;
			controller.assignedRoute = paths.length ? route : undefined;
			if (paths.length) controller.issues = [];
		}} />
	{:else if controller.mode === "batch"}
		{#if controller.hasSourceOrgs}<div data-migration-field="sourceNamespace" tabindex="-1"><div class="flex items-center justify-between gap-2"><label for="batchSourceOrg" class="block text-sm font-medium text-gray-400">{controller.sourceNamespaceLabel} <span class="text-gray-600">applied to names without a {controller.sourceNamespacePrefix}/</span></label></div><OrgSelect id="batchSourceOrg" bind:value={controller.sourceOrg} options={controller.sourceOrgs} placeholder={controller.sourceNamespacePlaceholder} /></div>{/if}
		<div><label for="repoInput" class="block text-sm font-medium text-gray-400">Repository list <span class="text-red-400">*</span> <span class="text-gray-600">one per line</span></label><textarea id="repoInput" data-migration-field="repositoryInput" bind:value={controller.repoInput} rows="6" placeholder={controller.hasSourceOrgs ? "api-server\nweb-frontend\nshared-libs" : "acme-corp/api-server\nacme-corp/web-frontend"} class="mt-1.5 w-full resize-y rounded-md border border-gray-700 bg-gray-800 px-3 py-2 font-mono text-sm text-gray-50 placeholder-gray-500 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"></textarea></div>
		<button type="button" class="w-full rounded-md border-2 border-dashed p-4 text-center text-sm transition-colors {controller.dragOver ? 'border-blue-500 bg-blue-500/5' : 'border-gray-700'}" onclick={() => fileInput?.click()} ondragover={(event) => { event.preventDefault(); controller.dragOver = true; }} ondragleave={() => (controller.dragOver = false)} ondrop={(event) => controller.handleDrop(event)}><span class="flex items-center justify-center gap-1.5 text-gray-400"><Octicon name="upload" size={16} /><span>Drag a CSV or text file here, or</span><span class="text-blue-400">browse</span></span></button><input bind:this={fileInput} type="file" accept=".csv,.txt,.text" class="hidden" onchange={(event) => controller.handleFileInput(event)} />
		{#if controller.parsedRepos.length > 0}<div class="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm"><span class="text-green-400">{controller.validRepos.length} valid</span>{#if controller.invalidRepos.length > 0}<span class="text-red-400">{controller.invalidRepos.length} invalid: {controller.invalidRepos.join(", ")}</span>{/if}</div>{/if}
	{/if}
</div>