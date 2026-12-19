---
section: Added
issue: 1620
---

**A dry run: `app.simulate(Start, input)` and `execute(…, { dryRun })`** (#1620, ADR-0046): reads, `@Rag.retrieve` and
model calls run live; every write is answered instead of made, and listed in `result.simulation`.

- A write step is answered by, in order: the call's `mocks`, the step's own read-only `simulate(input)`, the
  `simulate` callback of its `Idempotency.runOnce | sendOnce | fenced`, or a value of its output DTO
  (`onUnstubbedWrite: "synthesize"`, the default; `"fail"` throws `SimulationError.UnstubbedWrite`). One business key twice
  in a run is answered once (`idempotency-replayed-in-run`).
- A dry run fails closed: every place a run can write or leave the process is on one list; one a dry run cannot answer
  refuses the run with `SimulationError.Refused`, never runs live. `@Channel` sends are never made: a pause is listed in
  `wouldPause` and waits, or is answered by `pausePolicy` (`"auto-approve"`, scripted `{ answers }`).
- The stores are overlays dropped with the run (the ledger of spend and the rate limits stay live: a dry run's model calls
  count against the `@Budget`s). A real execution afterwards with the same key runs for real.
- `agboss check` reports `[effect.simulate-on-read-only]` and `[effect.simulate-writes]`.
- `agboss run --dry-run [--strict-dry-run] [--auto-approve] [--mock-tool|--mock-action|--mock-a2a|--mock-mcp <name=json|@file>]`;
  a dry-run flag without `--dry-run` exits 2 (`usage.option-requires-dry-run`), `--dry-run` with `--pause` exits 2
  (`usage.option-conflict`).

No migration.
