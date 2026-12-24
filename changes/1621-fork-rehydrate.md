---
section: Added
issue: 1621
---

**`ForkError` and the state a fork starts from** (#1621, first part): the pure rehydrator that gives the exact state of a kept
execution right before any `<nodeId>[:visit]` — the path scope and the outdated values the earlier steps left, the path,
the visit and step counters, the failure its side path took in — for a finished, failed, paused, stopped or cancelled
source, the visit it stopped before (the frontier) included.

- `ForkError` (`fork.unknown-step`, `fork.ambiguous-visit`, `fork.parallel-branch-step`, `fork.payload-compacted`,
  `fork.checkpoint-unreadable`, `fork.running-header`, `fork.missing-input`):
  refused before any model call, with the visits to choose from.
- The counters are the runtime's own: actions and external tasks count in `maxSteps`, a launch is one visit of each node, a side
  path carries its failure from step to step. A step after a launch that failed with an error the record does not have (a
  quorum not reached, a list over its `maxItems`) cannot be forked from.
- `app.fork`, the graph entry and `agboss executions fork` follow in the next parts.

No migration.
