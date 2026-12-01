<script module lang="ts">
	const bitbucket = {
		title: "Bitbucket",
		hex: "0052CC",
		path: "M.778 1.213a.768.768 0 00-.768.892l3.263 19.81c.084.5.515.868 1.022.873H19.95a.772.772 0 00.77-.646l3.27-20.03a.768.768 0 00-.768-.891zM14.52 15.53H9.522L8.17 8.466h7.561z",
	};
	const gitlab = {
		title: "GitLab",
		hex: "FC6D26",
		path: "m23.6004 9.5927-.0337-.0862L20.3.9814a.851.851 0 0 0-.3362-.405.8748.8748 0 0 0-.9997.0539.8748.8748 0 0 0-.29.4399l-2.2055 6.748H7.5375l-2.2057-6.748a.8573.8573 0 0 0-.29-.4412.8748.8748 0 0 0-.9997-.0537.8585.8585 0 0 0-.3362.4049L.4332 9.5015l-.0325.0862a6.0657 6.0657 0 0 0 2.0119 7.0105l.0113.0087.03.0213 4.976 3.7264 2.462 1.8633 1.4995 1.1321a1.0085 1.0085 0 0 0 1.2197 0l1.4995-1.1321 2.4619-1.8633 5.006-3.7489.0125-.01a6.0682 6.0682 0 0 0 2.0094-7.003z",
	};
</script>

<script lang="ts">
	import { ICONS, type UsedIconName } from "$lib/icons.generated";

	type BrandIconName = "gitlab-logo" | "bitbucket-logo";

	let {
		name,
		size = 16,
		class: className = "",
	}: {
		name: UsedIconName | BrandIconName;
		size?: 12 | 16 | 24;
		class?: string;
	} = $props();

	const brandIcon = $derived(
		name === "gitlab-logo" ? gitlab : name === "bitbucket-logo" ? bitbucket : null,
	);
	const icon = $derived(brandIcon ? null : ICONS[name as UsedIconName]);
	const height = $derived(icon ? (size === 24 ? icon[24] : icon[16]) : null);
</script>

{#if brandIcon}
	<svg
		class="inline-block align-text-bottom {className}"
		viewBox="0 0 24 24"
		width={size}
		height={size}
		aria-hidden="true"
	>
		<path d={brandIcon.path} fill="#{brandIcon.hex}"></path>
	</svg>
{:else if height}
	<svg
		class="inline-block fill-current align-text-bottom {className}"
		viewBox="0 0 {height.width} {height.height}"
		width={size}
		height={size}
		aria-hidden="true"
	>
		{#each height.paths as path (path.d)}
			<path
				d={path.d}
				fill={path.fill}
				fill-rule={path.fillRule}
				clip-rule={path.clipRule}
			></path>
		{/each}
	</svg>
{/if}