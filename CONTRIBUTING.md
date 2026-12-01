# Contributing

Use the Bun version in `package.json`. Install with `bun install --frozen-lockfile` and start the dashboard with `bun run dev`.

Read the [repository policy](AGENTS.md) for scope, review and submission requirements. Find the owning module and its tests in the [code map](docs/code-map.md). Keep public payloads and durable schemas stable unless the change explicitly includes their cutover.

Follow existing TypeScript, Svelte 5 and Biome conventions. Test the operator-visible behavior with deterministic fixtures. The [development guide](docs/development.md) covers test commands, verification and generated files. UI work follows [Migration Workbench](docs/design-system/migration-workbench.md).
