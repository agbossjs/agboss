# Memory and compaction

This page holds a reference section of the `@agboss/core` README, moved here so the npm page stays short. Back to the [overview](https://www.npmjs.com/package/@agboss/core) · [Home](Home).

A thread's turns are its finished executions (`start <name>: <input>` / `finish <name>: <output>`).
What a workflow, an agent or a model router remembers of its thread is a `@Memory` class, named by
`memory` on `@Workflow`, `@Agent` or `@Router` (the lowest level that sets one wins; a workflow
without `memory` is stateless). `ttl` says how long an idle thread is kept (a duration, or
`Ttl.Forever`), `keptHistory` how much of it (a size, a number of turns or both, or `KeptHistory.Unlimited`; required,
[Memory Management](Memory-Management)), `uncompactedTurns` how many recent turns a reader sees in full (default 5,
`TurnLimit.All` = every turn), and what is older is summarised by its `compaction`, or by a
`compact(input)` method of its class; neither → the window only. `NoMemory` on an agent or a router
sees no earlier turn:

<!-- snippet-context
import { CompactionStrategy, KeptHistory, Memory, NoMemory, Ttl, TurnLimit, inline } from "@agboss/core";
import { days, megabytes } from "@agboss/core/units";
-->

```ts
// a queue: every 5 turns older than the window become one summary, the latest 10 are kept
@Memory({
  name: "conversation-memory",
  description: "Remembers the conversation for 30 days, summarising old turns",
  ttl: days(30),
  keptHistory: { maxSize: megabytes(8), maxTurns: 1000 },
  uncompactedTurns: 6,
  turnsBetweenCompactions: 5,
  compaction: {
    strategy: CompactionStrategy.SummaryQueue,
    prompt: inline("Summarise the turns under `Turns to compact`: what was asked, decided and is still open."),
    model: "moonshotai/kimi-k2.6",
    summaryQueueLength: 10,
    summaryMaxTokens: 400,
  },
})
export class ConversationMemory {}

// one running summary, rewritten from the previous one and the new turns (the built-in prompt)
@Memory({
  name: "code-context-memory",
  description: "Keeps one summary of the code touched so far",
  ttl: Ttl.Forever,
  keptHistory: { maxSize: megabytes(8), maxTurns: 1000 },
  turnsBetweenCompactions: 3,
  compaction: {
    strategy: CompactionStrategy.SingleSummary,
    model: "moonshotai/kimi-k2.6",
    summaryMaxTokens: 1024,
  },
})
export class CodeContextMemory {}

// no summaries at all: only the window
@Memory({
  name: "recent-memory",
  description: "Only the window of recent turns",
  ttl: days(1),
  keptHistory: KeptHistory.Unlimited,
  uncompactedTurns: TurnLimit.All,
})
export class RecentMemory {}
```

A memory summarises everything older than the **smallest** window among the agents and routers that
use it, so no one loses a turn. `summaryMaxTokens` is the summary call's `max_tokens` (the model's
server counts it; thinking is off on that call): a summary cut there is asked once more, shorter,
and cut again fails the execution with `StepError.Memory` (`memory`) — never a cut summary. A
compaction runs lazily, before a new execution first reads its thread — never after a turn: a
finished answer is always kept, a thread that ends pays for none, and a `StepError.Memory` fails the
new execution before any of its work (no model call, no step, no turn kept). The memory's model reads
the turns through the application's and the workflow's PII policies, its summary is revealed before
it is stored, and each reader's own policies mask it on the way into its model. Spend is
`memory:<name>`; `result.compacted` says what each memory did before the execution, and
`onCompactionStart` / `onCompactionEnd` of an observer show it as it happens. In tests,
`mockModel(ConversationMemory).thenReturn(replyWith("…"))` scripts it (`replyWith("…", { truncated:
true })` is a summary cut at the limit); unscripted, it writes a fixed summary.
