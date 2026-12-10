---
name: design-system-reference
description: Use for the migration dashboard styleguide, live component specimens, font assets, typography roles and reference-page review.
---

# Design system reference

Use [Migration Workbench](../../../docs/design-system/migration-workbench.md) and the [frontend workflow](../svelte-frontend-engineering/SKILL.md) for implementation and browser checks.

## Compose the reference

Lead with an actual migration workflow at natural size. Show its rail, source-to-destination route, workbench and action dock within the first two screenfuls. Follow with anatomy, foundations in context, live components and lookup details. Keep the cover, title and index on one grid with at most five navigation entries.

Before editing, identify the reference model, signature geometry, dominant composition and visual constraints. Use the canvas and one surface level, with insets for actual controls. Blue signals path, selection and focus, green a safe executable action, amber production consequences and red failure or destructive action. Use borders for controls, tables or containment.

Align captions, token examples and callouts with the composition they explain. Limit a screenful to three presentation treatments and give sections over roughly 700px a subsection or disclosure. Show full navigation labels and stack captions above specimens on mobile.

## Live specimens

1. Inventory shared components by product role, required props, useful states and side effects. Identify deterministic, interactive, network-dependent, mutating and shell components. Record the reason for each omission.
2. Render at least half of safely demonstrable component types. Import production Svelte files. Label the product context and component name. Derive counts from the rendered data and put exhaustive inventory behind disclosure.
3. Group by migration operations, source intelligence, identity/access, status/consequence and navigation/primitives. Give each group its production context. Show at least two meaningful states for state-bearing components.
4. Use typed local fixtures with fixed timestamps and counts. Exclude real credentials, hosts and user data. Prevent network calls, polling, mutations and navigation on load. Use existing fixture boundaries for dependencies.
5. Preserve keyboard, focus and accessible labels. Test selection, input, pagination limits, dialogs, validation, copy feedback and applicable disabled, loading, failure and destructive states.

## Typography

Use bundled Mona Sans for interface text and Mona Sans Mono for paths, IDs, tokens and dimensions. Check font files, variable weight ranges, local fallbacks and `font-display: swap`. Verify loading with `document.fonts` and inspect computed family, size, weight and line height.

| Role | Size / line height / weight |
|---|---|
| Page | 32 / 40 / 600 |
| Stage | 20 / 28 / 600 |
| Body | 15 / 22 / 400 |
| Meta | 13 / 18 / 500 |
| Machine | 14 / 20 / mono |

Keep required text at least 13px. Use sentence case, normal letter spacing and tabular numerals for changing counts. Show roles in a route with a title, instruction, repository pair and operational status. Place the metrics beside or below it. At narrow widths reduce the title deliberately, preserve route direction and stack the ledger. Check zoom, long names, large counts and status text.

## Review

Capture the full page at 1440px, the reported viewport and 390px. Compare the first two screenfuls, alignment, hierarchy, legibility and full mobile content. Exercise every live specimen and selected state. Add a focused Playwright contract for distinct live component coverage and an interaction per group. Run the Svelte autofixer, project checks, focused browser tests and production build.
