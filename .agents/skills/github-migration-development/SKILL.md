---
name: github-migration-development
description: Use for backend migration recovery, provider adapters, scoped authorization, SQLite state, SSE and repository-analysis changes or reviews.
---

# GitHub migration development

Start with [repository policy](../../../AGENTS.md) and the [code map](../../../docs/code-map.md). Trace the affected request through validation, application policy, domain operation, persistence and public DTO. Include dispatch and recovery when either can execute it later.

| Change | Reference |
|---|---|
| Queue, retry, cancel, recovery, schema and events | [Migration lifecycle](references/migration-lifecycle.md) |
| Discovery, observations, readiness and worker jobs | [Providers and analysis](references/providers-and-analysis.md) |
| Sessions, grants, ownership and credentials | [Authorization](references/authorization.md) |
| GHES import phases, identity decisions, grouped imports | [GHES imports](references/ghes-import.md) |
| Tests, generated contracts, CI and packaging | [Development](../../../docs/development.md) |

Use the owning implementation and nearest tests. Cover remote uncertainty, interruption and scope with offline fixtures and real SQLite. Report the changed behavior and checks run. Development uses isolated stores and grants no authority for live remote writes.
