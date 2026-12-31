<script lang="ts">
	import { goto, invalidate } from "$app/navigation";
	import Octicon from "$lib/components/Octicon.svelte";
	import Pagination from "$lib/components/Pagination.svelte";
	import ProfileForm from "$lib/components/profile/ProfileForm.svelte";
	import ProfileList from "$lib/components/profile/ProfileList.svelte";

	let { data } = $props();
	let queueNotice = $state<{ added: number; scopeNotice?: string }>();
	const refreshMs = $derived(data.profileSetup ? 5000 : 15_000);
	const pending = $derived(data.profileSetup?.queue?.pending ?? 0);
	const failed = $derived(data.profileSetup?.queue?.failed ?? 0);

	$effect(() => {
		const interval = refreshMs;
		let timer: ReturnType<typeof setInterval> | undefined;
		function updateRefreshTimer() {
			clearInterval(timer);
			if (document.visibilityState === "visible") {
				timer = setInterval(() => {
					void invalidate("app:profile-catalog");
				}, interval);
			}
		}

		updateRefreshTimer();
		document.addEventListener("visibilitychange", updateRefreshTimer);
		return () => {
			clearInterval(timer);
			document.removeEventListener("visibilitychange", updateRefreshTimer);
		};
	});

	function navigate(q:string,page:number,replaceState=false) {
		const params=new URLSearchParams();
		if(q.trim())params.set("q",q.trim());
		if(page>1)params.set("page",String(page));
		return goto(`/profile${params.size?`?${params}`:""}`,{reset:false,replaceState});
	}
</script>

<svelte:head><title>Profile - GitHub Migration Toolkit</title></svelte:head>

<div class="mx-auto max-w-5xl space-y-6">
	<header class="flex items-start justify-between gap-4">
		<div class="min-w-0">
			<h1 class="text-2xl font-semibold text-gray-50">Source profiles</h1>
			<p class="mt-1 text-sm text-gray-400">
				Repository inventory and activity, by source.
			</p>
		</div>
		{#if data.profileSetup}
			<div class="max-w-1/2 shrink-0 text-right"><ProfileForm connections={data.profileSetup.connections} onQueued={(notice) => (queueNotice = notice)} /></div>
		{/if}
	</header>
	{#if queueNotice || pending || failed}
		<div role="status" class="flex items-start gap-2 rounded-md border border-gray-700 px-4 py-3 text-sm text-gray-300">
			<Octicon name="clock" size={16} class="mt-0.5 shrink-0 text-gray-400" />
			<div class="min-w-0">
				{#if queueNotice}<p>{queueNotice.added ? `${queueNotice.added.toLocaleString()} ${queueNotice.added === 1 ? "profile" : "profiles"} queued.` : "No new profiles were queued."}</p>{/if}
				{#if pending || failed}
					<p class="text-gray-400">{pending.toLocaleString()} waiting to start{#if failed} · {failed.toLocaleString()} failed to start{/if}</p>
				{/if}
				{#if queueNotice?.scopeNotice}<p class="text-gray-400">{queueNotice.scopeNotice}</p>{/if}
			</div>
		</div>
	{/if}
	<div>
		<ProfileList runs={data.runs} totalRuns={data.pagination.total} search={data.q} onSearch={q=>navigate(q,1,true)} assigned={!data.profileSetup} awaitingStart={pending > 0} />
		<Pagination {...data.pagination} onPageChange={page=>navigate(data.q,page)} />
	</div>
</div>