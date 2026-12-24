# ADR-0046: A dry run intercepts writes at the effect and Idempotency seams

Status: accepted (#1620; epic #1609). Builds on ADR-0041 (a write is checked twice): the effect algebra says what
every step and service does; a dry run is its runtime consumer.

## Context

A developer, an operator or a coding agent had two extremes: an offline replay against recorded cassettes, with no live
read, and a real execution that commits rows, charges cards and messages people. Nothing ran the real reads and the real
model against real data and stopped at the first write.

## Decision

1. **A dry run is `app.simulate(Start, input, options?)` or `app.execute(Start, input, { dryRun })`.** Reads (`"reads"`
   services, `@Rag.retrieve`) and models run live. Every write is answered instead of made and listed in
   `result.simulation` (a `SimulationReport`): the step, the seam, the declared effect, the business key, the request and
   the answer, both through the execution's observability mask (`ObservabilityMask`, the PII policies).
2. **Four tiers answer a write, in this order.** The call's `mocks` (validated against the component's output DTO:
   `SimulationError.InvalidMock`); the step's own `simulate(input)` (a `@Tool` or `@Action` that is not read-only: it runs
   under `inComponent(name, "read-only", …)`, so it may look and cannot write); the `simulate` callback of an
   `Idempotency.runOnce | sendOnce | fenced` call (run in the read-only `reconcile` scope); and a value of the step's own
   output DTO, synthesized field by field with the engine of masked history (#885) — `onUnstubbedWrite: "synthesize"`
   (the default) or `"fail"` (`SimulationError.UnstubbedWrite`, `--strict-dry-run`). A write nothing answers unwinds its step
   with an internal signal; the step answers with its synthesized output and the entry is `partialStep`.
3. **`Idempotency` is intercepted at the call, not at the store.** The callbacks (`execute`, `send`, `fn`) never run; one
   business key twice in a run is answered once (`idempotency-replayed-in-run`). No key reaches a store.
4. **The effect guard answers a writing service where the guard does not refuse it** (the body of an `"at-least-once"`
   step, an `@AllowAmbientEffects` write step): the service is never called; an MCP or A2A call is answered by
   `mocks.mcp` / `mocks.a2a`.
5. **The stores are overlays dropped with the run.** `TurnStore`, the summaries and the files read through to production
   and write to memory; every other store is a fresh in-memory one. The cost ledger and the rate limits stay live: a dry
   run's model and embedding calls are counted against the `@Budget`s. A real execution after a dry run, with the same
   business key, runs for real. A worker sees no overlay, so no child of a dry run is queued: whatever its `placement`, it runs in
   the dry run's process and context, and so do its own children (#1865).
6. **A dry run fails closed.** Every place a run can write or leave the process is one line of `DRY_RUN_SEAMS`
   (`intercepted`, `refused`, `live`). A seam a dry run cannot answer yet — a channel's `poll` and notices, a `@Rag`
   index write, an MCP facade tool with no mock, a write call that reached the wire unguarded — throws
   `SimulationError.Refused` before anything is called. A test fails when a hook names a seam not on the list, or a
   refused seam has no hook.
7. **A pause asks no channel.** `@Channel.send` is never called: the pause is listed in `wouldPause` and waits in memory
   (`pausePolicy: "pause-ephemeral"`, the default; the result is `Paused` with its `simulation`), or is answered
   (`"auto-approve"`: a `@ToolApproval` is approved; `{ answers }`: a scripted decision by target).
8. **`agboss check`** reports `[effect.simulate-on-read-only]` (a read-only step declares `simulate()`: it would never be
   called) and `[effect.simulate-writes]` (a `simulate()` or a `simulate` callback reaches a write).

## Consequences

- A dry run costs real money: its model and embedding calls are live, metered and capped by the `@Budget`s, and
  `agboss run --dry-run` prints the spend at its end.
- Every refusal and every unwind names its seam and the mock that answers it (`mocks.mcp["<server>__<tool>"]`,
  `mocks.a2a["<agent>"]`, `mocks.idempotency["<name>"]`, `mocks.tools["<name>"]`, `mocks.actions["<name>"]`), so a caller fixes it in one step.
- The guarantee is the effect algebra's: a service that lied about its effect (`"reads"` that writes) is not caught.
- A step that reaches a write only through a service with no declared effect (`[effect.service-undeclared]` forbids it)
  would run live: declare every service.
- A refused seam is a refusal of the run, never a silent live call; making a seam answerable is a change of the list.

## Amendment (#1708): MCP and A2A answers are synthesized

`mcp.call` moves from `refused` to `intercepted`, and `a2a.call` joins it. With no mock:

- an MCP facade tool is answered by a value made from the tool's `outputSchema` as `tools/list` gave it, an A2A
  `execute` of a peer — one that reads as one that writes: reads are not made live — by a value of the contract's `output` DTO — read or write alike, because neither
  carries an effect class. The server's `tools/call` and the peer's `message/send` / `message/stream` are never made;
  discovery (`initialize`, `tools/list`, the agent card) is metadata and may go live.
- The value is deterministic (`default`, `examples[0]`, `const`, `enum[0]`, the smallest value meeting the limits;
  `date-time` / `date` from the application's `Clock`, fixed constants for `uuid`, `email`, `uri`) and goes through the
  check a live answer goes through (the facade's output parse; `validate(contract.output, …)`).
- Refused, naming the keyword and the mock to add: a tool with no `outputSchema` ("this tool declares no outputSchema, so a
  dry run cannot synthesize its answer; add a mock"), a keyword the generator cannot meet (`pattern`, an unknown `format`,
  `$ref`, `allOf`, …), a count that is no non-negative safe integer, a value larger than the tool's `maxResultSize` (counted
  while it is made, never allocated first), a value the check rejects. `onUnstubbedWrite: "fail"` / `--strict-dry-run` turns synthesis off.
- Order: `mocks`, synthesis, refusal. The entry is `resolution: "schema-synthesized"` with `effect: "read" | "write" |
  "unknown"` — from the MCP `readOnlyHint`, `"unknown"` for A2A: a label that shows which faked calls would have
  written, never a change of behaviour. A synthesized answer is never written to a VCR cassette or a shadow recording.
