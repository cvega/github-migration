<script lang="ts">
	import { enhance } from "$app/forms";
	import Octicon from "$lib/components/Octicon.svelte";

	let { data, form } = $props();
	let submitting = $state(false);
</script>

<div class="flex min-h-screen items-center justify-center bg-gray-950 px-4">
	<div class="w-full max-w-sm">
		<div class="mb-8 text-center">
			<img src="/imgs/github-logo.png" alt="GitHub" class="mx-auto mb-4 h-16 w-16" />
			<h1 class="text-2xl font-bold text-gray-50">GitHub Migration Dashboard</h1>
			<p class="mt-1 text-sm text-gray-500">Sign in to continue</p>
		</div>

		<div class="rounded-lg border border-gray-700 bg-gray-900 p-5">
			{#if data.saml === "on"}
				<a href="/saml/login" class="flex w-full items-center justify-center gap-2 rounded-md bg-green-700 px-4 py-2.5 text-sm font-semibold text-white hover:bg-green-600"><Octicon name="sign-in" size={16} />Sign in with SSO</a>
			{/if}
			{#if data.samlFailed || data.saml === "unavailable"}
				<p role="alert" class="mt-3 rounded-md border border-red-500/30 bg-red-500/10 p-3 text-sm text-red-300">{data.samlFailed ? "We couldn’t verify your sign-in. Try again or contact your Toolkit administrator." : "SSO is unavailable at this address. Contact your Toolkit administrator."}</p>
			{/if}
			{#if data.saml === "off"}
				{@render passwordForm()}
			{:else}
				<details class="mt-3" open={Boolean(form?.error || data.saml === "unavailable")}>
					<summary class="cursor-pointer text-center text-sm font-semibold text-blue-400 hover:underline">Local administrator sign-in</summary>
					<div class="mt-3 border-t border-gray-700 pt-3">{@render passwordForm()}</div>
				</details>
			{/if}
		</div>
	</div>
</div>

{#snippet passwordForm()}
		<form
			method="POST"
			class="space-y-4"
			use:enhance={() => {
				submitting = true;
				return async ({ update }) => {
					submitting = false;
					await update();
				};
			}}
		>
			{#if form?.error}
				<div
					role="alert"
					class="flex items-center gap-2 rounded-md border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm text-red-400"
				>
					<Octicon name="alert" size={16} />
					{form.error}
				</div>
			{/if}

			<div>
				<label for="login-username" class="mb-1 block text-sm font-medium text-gray-400"
					>Username</label
				>
				<input
					id="login-username"
					name="username"
					type="text"
					required
					autocomplete="username"
						value={form?.username ?? ""}
					class="w-full rounded-md border border-gray-700 bg-gray-800 px-3 py-2 text-sm text-gray-50 placeholder-gray-500 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
				/>
			</div>

			<div>
				<label for="login-password" class="mb-1 block text-sm font-medium text-gray-400"
					>Password</label
				>
				<input
					id="login-password"
					name="password"
					type="password"
					required
					autocomplete="current-password"
					class="w-full rounded-md border border-gray-700 bg-gray-800 px-3 py-2 text-sm text-gray-50 placeholder-gray-500 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
				/>
			</div>

			<button
				type="submit"
				disabled={submitting}
				class="flex w-full items-center justify-center gap-2 rounded-md px-4 py-2.5 text-sm font-medium text-white transition-colors disabled:cursor-not-allowed disabled:opacity-50 {data.saml === 'off' ? 'bg-green-600 hover:bg-green-500' : 'border border-gray-600 bg-gray-800 hover:bg-gray-700'}"
			>
				{#if submitting}
					Signing in...
				{:else}
					<Octicon name="sign-in" size={16} />
					{data.saml === "off" ? "Sign in" : "Sign in locally"}
				{/if}
			</button>
		</form>
{/snippet}
