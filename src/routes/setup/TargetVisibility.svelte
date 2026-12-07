<script lang="ts">
  import { enhance } from "$app/forms";
  import { VISIBILITIES, type Visibility, visibilityLabel } from "$lib/repository-visibility";

  type Props = {
    connection: string;
    policy: { allowed: Visibility[]; preselected: Visibility };
    cloud: boolean;
    feedback?: { error?: string; success?: string };
  };
  let { connection, policy, cloud, feedback }: Props = $props();
  let saving = $state(false);
  let failedSaves = $state(0);
  const choices = $derived(new Intl.ListFormat("en").format(policy.allowed.map(visibilityLabel)));
</script>

<form method="POST" action="?/visibility" class="space-y-3 border-t border-gray-700 px-4 py-4 text-sm" use:enhance={() => {
  saving = true;
  return async ({ update, result }) => {
    try {
      await update({ reset: false });
      if (result.type === "failure") failedSaves++;
    } finally {
      saving = false;
    }
  };
}}>
  <input type="hidden" name="connection" value={connection} />
  <div class="flex flex-wrap items-baseline justify-between gap-x-3">
    <h4 class="font-semibold">Repository visibility</h4>
    <p class="text-xs text-gray-400">{cloud ? "Applies to every migration into this target" : "Migration requests must use an allowed visibility. The GHES importer does not set repository visibility."}</p>
  </div>
  {#key failedSaves}
  <fieldset disabled={saving} class="space-y-2">
    <legend class="font-medium">Allowed</legend>
    <div class="flex flex-wrap gap-2">
      {#each VISIBILITIES as option (option)}
        <label class="flex items-center gap-2 rounded-md border border-gray-600 px-3 py-1 has-checked:border-blue-500 has-checked:bg-blue-950">
          <input type="checkbox" name="allowed" value={option} checked={policy.allowed.includes(option)}
            onchange={(event) => {
              if (!event.currentTarget.checked && policy.allowed.length === 1) event.currentTarget.checked = true;
              else event.currentTarget.form?.requestSubmit();
            }} />
          {visibilityLabel(option)}
        </label>
      {/each}
    </div>
    {#if policy.allowed.length > 1}
      <div class="flex flex-wrap items-center gap-2">
        <label class="flex items-center gap-2">Preselected for users
          <select name="preselected" class="rounded-md border border-gray-600 bg-gray-950 px-2 py-1" value={policy.preselected} onchange={(event) => event.currentTarget.form?.requestSubmit()}>
            {#each policy.allowed as option (option)}<option value={option}>{visibilityLabel(option)}</option>{/each}
          </select>
        </label>
        <p class="text-gray-400">Users choose between {choices}.</p>
      </div>
    {:else}
      <input type="hidden" name="preselected" value={policy.preselected}/>
      <p class="text-gray-400">{cloud ? "Every repository is created as" : "Every request uses"} {choices}. Users don't see a choice.</p>
    {/if}
  </fieldset>
  {/key}
  {#if feedback?.error}<p role="alert" class="text-red-400">{feedback.error}</p>
  {:else if feedback?.success}<p role="status" class="text-green-400">{feedback.success}</p>{/if}
</form>
