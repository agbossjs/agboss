---
section: Added
issue: 1621
---

**`ForkError` and the state a fork starts from** (#1621, first part): the pure rehydrator that gives the exact state of a kept
execution right before any `<nodeId>[:visit]` — the path scope and the outdated values the earlier steps left, the path,
the visit and step counters, the failure its side path took in — for a finished, failed, paused, stopped or cancelled
source, the visit it stopped before (the frontier) included.

- `ForkError` (`fork.unknown-step`, `fork.ambiguous-visit`, `fork.parallel-branch-step`, `fork.payload-compacted`,
  `fork.checkpoint-unreadable`, `fork.running-header`, `fork.surrogate-live-refused`, `fork.unknown-override-target`):
  refused before any model call, with the visits to choose from.
- `app.fork`, the graph entry and `agboss executions fork` follow in the next parts.

No migration.
