---
name: svelte-frontend-engineering
description: Use for migration dashboard product workflow and visual design, Svelte implementation, accessibility, responsive layouts, screenshot critique and browser verification.
---

# Svelte frontend engineering

Follow [Migration Workbench](../../../docs/design-system/migration-workbench.md). For styleguide compositions, component catalogs and typography use the [design system reference](../design-system-reference/SKILL.md).

## Diagnose and design

Inspect the live page at the reported viewport and capture the initial state. Identify the operator's task, decision sequence, information to compare and next action. Inspect the owning layout and a nearby shared component. Test a concrete hypothesis about width, grouping, state or interaction before changing styles.

For a redesign, name a concrete reference model and three visible design decisions. Describe the signature geometry, dominant composition, supporting content and limits on surfaces, borders and color. Ground critiques in the observed effect on task completion, then give component changes, responsive behavior and observable acceptance criteria.

Put the primary workflow within the first two screenfuls. Allocate width by content and task importance. Use a 4px/8px spacing rhythm, meaningful contrast and progressive disclosure. Reserve borders for controls and data boundaries. Keep important short labels intact. Stack complete groups in task order before controls compress.

## Implement

- Use Svelte 5 runes, existing shared components, Tailwind utilities, Primer tokens and generated Octicons. Give icon-only controls accessible names.
- Keep routes focused on composition and page serialization limited to client-safe DTOs. Scope a layout fix to its owner. Add shared variants only for actual reuse.
- Use semantic HTML and native controls. Preserve focus visibility, keyboard operation, labels and stable control dimensions across state changes.
- Use official Svelte MCP tools during Svelte development. Run the autofixer on each changed component and again after corrections. If unavailable, use installed checks and browser tooling and disclose the limitation.
- Run a focused check after the first edit. Exercise affected loading, empty, error, selected, disabled, success and destructive states.

## Verify

Render desktop, 390px, the reported viewport and a narrower and wider width for the reported issue. Inspect computed fonts, dimensions and grid tracks. Check long repository names, control labels, hover and focus, overflow, clipping, duplication and overlap. Compare before and after screenshots against the original complaint.

Run focused tests, the affected configured Playwright workflow, `bun run check` and `git diff --check`. Build for shared styling, routing or production-sensitive changes. Report tested viewports and results and attach screenshots to the PR.
