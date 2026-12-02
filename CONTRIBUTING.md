# Contributing

Use the Bun version in `package.json`. Install with `bun install --frozen-lockfile` and start the dashboard with `bun run dev`.

Read the [repository policy](AGENTS.md) for scope, review and submission requirements. Find the owning module and its tests in the [code map](docs/code-map.md). Keep public payloads and durable schemas stable unless the change explicitly includes their cutover.

Follow existing TypeScript, Svelte 5 and Biome conventions. Test the operator-visible behavior with deterministic fixtures. The [development guide](docs/development.md) covers test commands, verification and generated files. UI work follows [Migration Workbench](docs/design-system/migration-workbench.md).

When changing the base branch of a pull request, mark it as a draft first. After retargeting, mark it ready for review so CI verifies the merge against the new base. If you already retargeted an open PR, close and reopen it to trigger verification. Confirm the new run passes before merging.
