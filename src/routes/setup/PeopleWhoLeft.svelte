<script lang="ts">
  import { enhance } from "$app/forms";

  let { connection, policy, feedback }: {
    connection: string;
    policy: "ghost" | "suspended" | null;
    feedback?: { error?: string; success?: string };
  } = $props();

  const choices = [
    { value: "suspended", label: "Map to their own suspended account", detail: "Their name stays on their pull requests, reviews and comments, and the account can be handed back if they return. You create the suspended accounts on GHES; readiness lists who still needs one." },
    { value: "ghost", label: "Map to ghost", detail: "Their pull requests, reviews and comments show as a deleted user. Nothing to set up. This is permanent: they can't be moved to another account later. Commits keep their original author." },
  ] as const;

  let saving = $state(false);
  let failedSaves = $state(0);
</script>

<form method="POST" action="?/peopleWhoLeft" class="space-y-3 border-t border-gray-700 p-4 text-sm" use:enhance={() => {
  saving = true;
  return async ({ result, update }) => {
    try {
      await update({ reset: false });
      if (result.type === "failure") failedSaves++;
    } finally {
      saving = false;
    }
  };
}}>
  <input type="hidden" name="connection" value={connection} />
  <fieldset disabled={saving} class="min-w-0 space-y-2">
    <legend class="font-semibold">People who left</legend>
    <p class="mb-3 mt-2 text-gray-400">Inactive in Bitbucket or GitLab, with no matching account on this GHES target</p>
    {#key failedSaves}
      {#each choices as choice (choice.value)}
        <label class="flex max-w-2xl items-start gap-3 rounded-md border border-gray-600 p-3 has-checked:border-blue-500 has-checked:bg-blue-950">
          <input type="radio" name="policy" value={choice.value} checked={choice.value === policy}
            class="mt-1 shrink-0" onchange={(event) => event.currentTarget.form?.requestSubmit()} />
          <span><strong class="font-semibold">{choice.label}</strong>
            <span class="mt-1 block text-gray-400">{choice.detail}</span>
          </span>
        </label>
      {/each}
    {/key}
    <noscript><button type="submit" class="rounded-md border border-gray-600 px-3 py-1">Save choice</button></noscript>
  </fieldset>
  {#if policy === null}<p class="text-yellow-400">Not chosen yet. Migrations that include people who left stop at readiness until it is.</p>
  {:else}<p class="text-gray-400">Changing it later affects only migrations that haven't started.</p>{/if}
  {#if feedback?.error}<p role="alert" class="text-red-400">{feedback.error}</p>
  {:else if feedback?.success}<p role="status" class="text-green-400">{feedback.success}</p>{/if}
</form>
