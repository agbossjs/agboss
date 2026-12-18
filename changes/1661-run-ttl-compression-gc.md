---
section: Added
issue: 1661
---

**`@Workflow({ runTtl })`, `@Memory({ maxKeptTurns })`, ended-tree metadata GC and opt-in checkpoint compression** (#1661): high-frequency
workloads stop leaking disk. `runTtl` (or `@Application({ retention: { runTtl } })`) says how long the runs of a workflow with no `@Memory`
and their tree's rows stay; left out it is `[limits.run-ttl-required]` (an application that wants none says `Ttl.Forever`, which warns
`[retention.unbounded-storage]`). A workflow with no `@Memory` stores `start <name> [stateless]` in `Turn.task`, not its start input. A
thread that never goes idle keeps at most `maxKeptTurns` finished turns (`ExecutionRecordRepository.pruneThreadTurns`). The retention sweep
removes the lease row and build identity of trees that ended (the fence row and execution ids stay: they are the locators of an erasure) (`ExecutionLeaseRepository.deleteEndedTreeMetadataBefore`,
never an erased or held tree) in batches within `retention.sweepBudgetPerTick`. `@DatabaseStorage({ compression: Compression.zstd() })`
(also `gzip`, `brotli`, `deflate`, or a `PayloadCompressor`; `additionalDecoders` for rotation) compresses a checkpoint before it is sealed.

**Migration (breaking):** every `@Workflow` with no `@Memory` names `runTtl` (`days(7)` keeps a run for a week; `Ttl.None`, `Ttl.Forever`), or the
application sets `retention: { runTtl }`.
