# FinOps

## Measure

**The terms** (#817): **cost** is what one call cost — `UsageRecord.costUsd`, a `CostLine`, its
`CostSource` and `CostCategory`; **spend** is what was consumed against a budget —
`result.spend`, a counter's `findSpentByCounter`, `LimitError.Budget.spentUsd`; **usage** is
tokens only — `TokenUsage`. `UsageRecord` keeps its name: one call's record, with its cost. Every
amount that crosses a store boundary is `Usd` (`@agboss/core/units`); a `CostReport` — JSON —
keeps its `…Usd: number` fields.

- **Every model call is accounted**: a `UsageRecord` (caller, model, input/output/cache tokens,
  USD, `costSource`) per call, accumulated in graph state.
- **Cost source** — the call's [model provider](Model-providers#cost): a cost the provider reports
  in its answer (Jev, OpenRouter's `usage.cost`) is exact (`CostSource.Api`) and always comes first; else the
  provider's price table (`ModelCost.fromPrices`, `CostSource.PriceTable`):
  uncached input × input price + cache read/write × cache prices (fallback: input price) + output ×
  output price. A call with neither fails — never silently free; a reported cost below zero, or
  tokens that price at no amount, fail it too (#817) — never subtracted from the budgets.
- **Tool costs**: what a tool spends on models through the framework is recorded as the tool's —
  `tool:<name>` — in the same loop as the agent's model calls, so it counts in the budget check
  before the next model call, in the budgets' counters and in a failed agent's spend. A decision a
  tool's service makes through `DecisionModel` during the call (job-scout's fit judge) is accounted
  this way, with the decision's model and exact cost; a knowledge-base search reports its retrieval
  cost under `rag:<name>` (`costSource: CostSource.Tool`).
- **Services that are not models** (#280 S43): a `@Tool` or an `@Action` takes `SpendRecorder` in
  its `deps` and records what one call of the service cost —
  `this.spendRecorder.record({ service: "serp-api", cost: usd(0.002) })`. The record (`model`: the
  service, `costSource: CostSource.Tool`) joins the current tool call's spend (`tool:<name>`) or the step's
  (`action:<name>`, category `tools`), so it counts in every budget of the execution — the next
  check (before the agent's next model call, or the next step — an action too, #634) stops it with
  `LimitError.Budget` — and in the run's `spend`. What a channel's `send` pays while an agent asks for an
  approval or an answer is the spend of the tool call it asks about. Called outside a step or a
  tool call (a constructor, a timer after the call ended) it throws `SpendOutsideStepError`
  (`[spend.outside-step]`). `ExecutionContext` stays read-only: spend never goes through it.

<!-- snippet-context
import { Text } from "@agboss/core/dto";
export class WebQueryDto {
  @Text({ prompt: "what to search the web for" }) query!: string;
}
export class WebResultsDto {
  @Text() text!: string;
}
-->

```ts
import { SpendRecorder, Tool } from "@agboss/core";
import { usd } from "@agboss/core/units";

@Tool({
  name: "web-search-tool",
  description: "Searches the web (a paid API)",
  effect: "read-only",
  input: WebQueryDto,
  output: WebResultsDto,
  deps: [SpendRecorder],
})
export class WebSearchTool {
  constructor(private readonly spendRecorder: SpendRecorder) {}

  execute({ query }: WebQueryDto): Promise<WebResultsDto> {
    this.spendRecorder.record({ service: "serp-api", cost: usd(0.002) }); // tool:web-search-tool
    return Promise.resolve({ text: `results for ${query}` });
  }
}
```

A decision made through `DecisionModel` needs no recording — the framework accounts it:

<!-- snippet-context
import { Text } from "@agboss/core/dto";
export class RateQuery {
  @Text({ prompt: "currency pair, e.g. USD/ILS" }) pair!: string;
}
export class Rate {
  @Text() rate!: string;
}
-->

```ts
import { Decision, DecisionModel, Tool } from "@agboss/core";

@Tool({
  maxModelCalls: 4,
  name: "exchange-rate-tool",
  description: "Today's rate, checked by a cheap decision model",
  effect: "read-only",
  input: RateQuery,
  output: Rate,
  deps: [DecisionModel],
})
export class ExchangeRate {
  constructor(private readonly decisions: DecisionModel) {}

  async execute({ pair }: RateQuery): Promise<Rate> {
    // the decision's spend is recorded as tool:exchange-rate-tool, behind the budget check
    await this.decisions.decide({
      state: { text: `${pair} 3.71` },
      questions: {
        verdict: Decision.choice("is the rate plausible?", {
          plausible: "the rate is within a day's range",
          suspicious: "it is not",
        }),
      },
    });
    return { rate: `${pair} 3.71` };
  }
}
```

- **Report**: every run returns `CostReport` (total, calls, cache-read tokens, per caller) and what
  it was allowed to spend (the least its budgets had left at its start); the CLI prints it. Per-call traces: [Tracing](Tracing).

## Budgets

Money limits are `@Budget` components (#261): one template for every budget — the decorator says
what it limits, `maxSpend()` how much, its data through the constructor like any component's. Every
budget of the application is listed in `@Application({ budgets })`, written in
`src/budgets/` (`application.budgets.ts`); `name` ends with `-budget`, the class with `Budget`.

**Tokens and shared budgets (#1318).** A budget limits dollars, tokens or both: `maxSpend` and `maxTokens` in
`@Budget({ … })` (constants, or `env.usd(…)` / `env.integer(…)` read when the application starts, no class body needed), or a
`limit()` returning `{ maxSpend?, maxTokens? }` for an amount read from a service, in the start step's frame. Say it in one place:
`[budget.missing-limit]` is a budget that limits nothing, `[budget.conflicting-limit]` one that declares and also has `limit()`.
Both caps are enforced and each fails closed — an amount or a count that is no number refuses the execution before its first
step. A call that cost `$0` but used tokens (an unpriced CLI or local model, `CostSource.Unpriced`) is spend: it is written to the
ledger, waited for before a checkpoint and counted by `maxTokens`; `LimitError.Budget.unit` says which cap was hit
(`BudgetUnit.Usd` or `Tokens`) beside `maxSpend?`, `spent`, `maxTokens?`, `usedTokens`. `@Workflow({ budget: ThatBudget })`
attaches one, found without listing it in `@Application({ budgets })`; a budget's counter is keyed by its name, the scope key and
the period — never by a workflow — so five workflows that attach one budget share one cap. Pruning ledger entries
(`deleteByMadeAtBefore`) never lowers a counter, dollars or tokens. A trusted mesh caller's claim carries `remainingTokens`, and a
signed run report `spend.totalTokens`, charged even when the remote run cost nothing.

```ts
// budgets/application.budgets.ts
import { Budget, BudgetPeriod, BudgetScope, type BudgetHandler } from "@agboss/core";
import { usd, type Usd } from "@agboss/core/units";

@Budget({
  name: "application-daily-budget",
  scope: BudgetScope.Application, // the whole application per period
  period: BudgetPeriod.Day, // UTC: Day | Week | Month
})
export class ApplicationDailyBudget implements BudgetHandler {
  maxSpend(): Usd {
    return usd(20);
  }
}

@Budget({ name: "tenant-daily-budget", scope: BudgetScope.Tenant, period: BudgetPeriod.Day })
export class TenantDailyBudget implements BudgetHandler {
  maxSpend(): Usd {
    return usd(5); // per organization; its own amount comes from tenant data (#261 PR 3)
  }
}

@Budget({ name: "execution-budget", scope: BudgetScope.Execution }) // no workflow: the default
export class ExecutionBudget implements BudgetHandler {
  maxSpend(): Usd {
    return usd(0.1); // one full pass of app.execute, children included
  }
}
```

- The options are a union discriminated by `scope`: `period` is required for `Tenant` /
  `Application` and does not compile on `Execution`; `workflow: X` (a workflow's own execution
  budget) only on `Execution` — without it, the default execution budget of every workflow without
  its own.
- A budget is a component: injectable (`deps: [ApplicationDailyBudget]`), created at start with the
  application, replaced in a test with `mockService(TenantDailyBudget).maxSpend.mockReturnValue(usd(0.01))`.
- **Who reads what**: a budget's data come through its constructor — the injected
  `ExecutionContext` (the execution, its step, `executionContext.tenant`), the project's tenant
  context (`deps: [ShopTenantContext]`, its own amount from server-side tenant data) or a service
  such as `BillingService` — a trusted source, never the request body.

<!-- snippet-context
import { Budget, BudgetPeriod, BudgetScope, TenantContext, Workflow, WorkflowFinish, WorkflowStart, onStart, type BudgetHandler, Ttl } from "@agboss/core";
import { days } from "@agboss/core/units";
import { Float, WorkflowStartTextDto } from "@agboss/core/dto";
import { usd, type Usd } from "@agboss/core/units";
export class ShopTenantContext extends TenantContext {
  @Float()
  dailyBudgetUsd!: number;
}
@WorkflowStart({ name: "screening-workflow-start", description: "A role", input: WorkflowStartTextDto })
export class ScreeningWorkflowStart {}
@WorkflowFinish({ name: "screening-workflow-finish", description: "The role as given", output: WorkflowStartTextDto })
export class ScreeningWorkflowFinish {}
@Workflow({
  name: "screening-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(ScreeningWorkflowStart)
      .toFinish(ScreeningWorkflowFinish),
  ],
})
export class ScreeningWorkflow {}
-->

```ts
// budgets/tenant-own.budget.ts — the tenant's own daily amount, from its context (its fields: Context-And-Authorization)
@Budget({
  name: "tenant-daily-budget",
  scope: BudgetScope.Tenant,
  period: BudgetPeriod.Day,
  deps: [ShopTenantContext],
})
export class ShopTenantDailyBudget implements BudgetHandler {
  constructor(private readonly shopTenantContext: ShopTenantContext) {}

  maxSpend(): Usd {
    return usd(this.shopTenantContext.dailyBudgetUsd);
  }
}

@Budget({
  name: "screening-execution-budget",
  scope: BudgetScope.Execution,
  workflow: ScreeningWorkflow, // its own: replaces the default for executions of this workflow
})
export class ScreeningExecutionBudget implements BudgetHandler {
  maxSpend(): Usd {
    return usd(0.5);
  }
}
```

### Assembly

Every workflow of the application is covered by its own execution budget or by the one default, and
there is at least one tenant budget and one application budget — so no execution runs without a cap
on its cost, its tenant's and the application's. All violations at once, before any model call:

| Code | When |
| --- | --- |
| `[budget.execution-budget-required]` | a workflow with no own execution budget and no default — `screening-workflow has no execution budget and there is no default — add one with workflow: ScreeningWorkflow or one without workflow` |
| `[budget.duplicate-execution-budget]` | two own execution budgets for one workflow |
| `[budget.duplicate-default-execution-budget]` | two execution budgets without `workflow` |
| `[budget.tenant-budget-required]` | an application with a `tenantContext` has no `BudgetScope.Tenant` budget (one without it has its one tenant, `"default"`, and needs none) |
| `[budget.missing-limit]` / `[budget.conflicting-limit]` | a budget limits nothing, or declares `maxSpend` / `maxTokens` and also has `limit()` |
| `[budget.application-budget-required]` | no `BudgetScope.Application` budget |
| `[budget.not-a-budget]` | a class in `budgets` without `@Budget` |

### At run time

- **`maxSpend()` once per execution**, at its start — in the frame of its start step, so an injected
  `ExecutionContext` reads the execution (its `tenant`, its own fields, `step.nodeId` is the start's)
  — and kept in the execution's state for the whole execution: a resume (also after a restart) and
  a recovery count against the same amounts; a plan change applies from the next execution. The
  framework never calls `maxSpend()` outside an execution.
- **Which budgets**: the execution budget of the started workflow (its own, else the default),
  every tenant budget (keyed by the execution's `tenantId`) and every application budget (keyed by
  the application's name). Several budgets of one scope with different periods work at once
  (tenant daily + tenant monthly).
- **Exhausted** means the counter has reached the limit, compared in whole micro-dollars (USD ×
  10⁶, rounded, #728). A sum of float costs lands a hair off its decimal value (eight $0.10 calls
  make 0.7999999999999999), and a plain `>=` would let one more step through a limit the spend
  reached exactly. There is no epsilon: a spend a micro-dollar under the limit still passes.
- **Before the first step** every budget is checked against its counter in the current period:
  one exhausted **rejects** the execution — `LimitError.Budget`, an `onExecutionRejected` (code
  `limit.budget`) — and the refused request leaves no trace: no thread (a new thread is created only
  once the budgets pass; `executionContext.threadId` read in `maxSpend()` of an execution on a new
  thread throws `ExecutionContextUnavailableError`), no record, no checkpoint, no model call, and
  the amounts it read are not kept as the last known limit.
- **During the execution** every model call's (and paid service's) real cost is counted the moment
  it is made — a live tally of the tree's pass on this instance (#338) — and **written to all of its
  counters at once** (#727, #732): a step of the same tree on another instance — a child on any
  instance, its sibling, the parent of one — sees it at its next read of the counters, not at the
  end of the superstep that spent it. The execution's state keeps the record marked as in the
  ledger — its one state `UsageRecord.ledger` (#817): `{ state: LedgerState.Written, ledgerId,
  madeAt }`; a child's call recorded on another instance `{ state: LedgerState.RecordedElsewhere
  }`; none while it is not in the ledger yet; `ledgerMarkOf(record)` reads it, a record kept before
  0.1.1 (`isRecordedElsewhere`) as the same state; a checkpoint keeps JSON, and every read of one
  through the application's checkpointer gives the mark back as kept — its date a `Date` —, a mark it
  cannot read failing the read —, so no later pass writes it again: the pass writes a checkpoint
  only once every spend it tallied before is in the ledger, and queues a child on any instance only
  then — also once the spend a sibling branch tallied after the launching step's own checkpoint is
  written (#776) —, so a takeover or a recovery that finds a marked record finds it counted. What is not tallied
  (a router's decision) is written when its step ends, an entry of its own too (#817). A read of the counters never overlaps a
  write of the same pass, and a child on any instance has its spend taken in by its parent's pass
  with a read of the counters before the parent's state shows it: every dollar counts once,
  whatever the placement (#685). Each such spend is an **entry** of the ledger under its
  `ledgerId` — an id of the pass that made it, never derived from where it was made —, and the
  ledger adds an entry once: a write retried after its answer was lost counts once — in the pass's
  own checks too, which read the counters only once such a write is retried (#770) —, and so does a
  record an earlier pass kept that reaches a later one from a durable state (a takeover's restored
  writes, an agent's loop continued from its checkpoint). Entries are not kept for ever (#771):
  each is dated by its `madeAt` (a `Date`, the `Clock`), and the recovery sweep prunes those made longer ago than
  `@Application({ retention: { costLedgerEntries } })` (default `hours(24)`) — see
  [Pruning the entries](#pruning-the-entries-771). A step **run again** after a crash or a
  takeover makes its spend again — its model calls are billed again, its services paid again — and
  that counts again, under the later pass's ids: the budget errs high, never low. What the lost
  pass sent is not known — see [A lost pass: Unknown cost](#a-lost-pass-unknown-cost-853). A service you pay
  through a deduplicated call (`Idempotency.sendOnce` replaying an earlier answer) should record its cost
  with `SpendRecorder` only when the call was sent. Before every step that can spend or reach out
  the counters are read again — the tenant's other executions count, on any instance, through the
  ledger — and every budget (and the execution's deadline) is checked; before every model call of
  an agent's loop too. The first exhausted **stops** the execution with `LimitError.Budget`
  before that step runs (into the step's `.onError(LimitError.Budget, …)` if it has one, else the
  execution fails and its open undos run; the spend so far is in the ledger and the failed record).
- **Which steps are held back** (#634): every one that can spend or have an effect — an agent, a
  router (a code one too), an action, a child workflow (`.toWorkflow`, one per item, an
  `AnyWorker` one), a level of a recursion, each branch of a launch (`.inParallel([…])`,
  `.inParallel([…])`, `.forEachItem(toWorkflow(…))`, a quorum's), the action of a side path an error of
  the step took. An action that pays past the budget is followed by nothing paid: a chain of paid
  actions stops at the first one after the budget ran out. Never held back:

  | Step | Why it runs |
  | --- | --- |
  | a start, a finish | it spends nothing: an execution whose last action overspends ends at its finish, its spend counted |
  | an undo (`compensateWith`) | it gives money back: a failure for the budget runs the open undos ([Rollback](Rollback)), with no budget check — and so does the undo action a side path runs to close an entry that was open when the side path was entered (`.onError(DeclinedError, toAction(RefundAction)…)`) |
  | an action of the side path that took a limit (`.onError(LimitError.Budget, toAction(NotifyAction)…)`, `.onError(…)`), and the actions it leads to step by step | it is the application's reaction to the limit — that path reaches only actions and finishes (`[graph.limit-handler-uses-model]`); what it spends still counts |

  Both exemptions hold **only on that side path** (#656): it is the visit the `.onError` leads to and, one visit after another, the visit each leads to — a record in the
  execution's checkpointed state, so the visit run again after a resume or a takeover reads it as
  the first run did. A finish or a launch ends it: the branches a side path launches, and whatever
  follows their join, are held back. An undo action reached any other way — a step of the main path
  that is also some entry's undo, or the undo of an entry opened on the side path itself — is a
  step like any other: held back. Without a side path for the budget's error the execution fails
  and its automatic undo undoes the entry; with one (`.toAction(RefundAction).onError(LimitError.Budget, …)`)
  the step stays held back, and the entry it would have closed is undone at once **as an undo**
  (#675) — the money goes back: the undo action in its own frame and key (`<step key>:compensation`),
  with no budget check, marked done in the tree's store like the automatic undo (a holder that
  takes the tree over and runs the visit again finds it undone), then the side path goes on. Its
  record is `CompensationReason.SidePath`, `Compensated` — `Failed` only with the undo's own error,
  never because the budget is exhausted.

  A call one of them makes is not refused either. A declared price (`costPerCall`) is reserved for everybody else while the
  call's outcome is unknown and booked once when it was carried out, as any other call's; what an undo spends counts at once,
  while it is still at work. An embeddings batch is sent without the check of its worst case, and a remote call's envelope
  claims no budget.

- **A call that exhausts a budget** runs none of the tools its move asks for: the agent fails with
  `LimitError.Budget`, the call's cost in its spend. An answer it gave is kept — the next step or
  call stops.
- **A parallel launch** (#273, #338): a branch is checked against the larger of what its state holds
  (the spend at the launch plus its siblings that already ended) and the live tally — so it sees
  its siblings' calls while they run. The call whose tally exhausts a budget **aborts the calls in
  flight** of every branch of the tree's launches through `executionContext.signal`: a sibling's
  model call is cancelled (its partial cost is unknown and not recorded), a tool waiting on the
  signal stops, and the sibling's loop fails at its next check with `LimitError.Budget` and its
  spend so far. The branches fail with that error and the launch with it — the same for
  `.inParallel([…])`, `.inParallel([…])` (the action's `executionContext.signal`),
  `.forEachItem(toWorkflow(…))` (the children's model and tool calls) and quorums — into
  `.onError(LimitError.Budget, toAction(…)… | toFinish(…))`, a side path without a model
  (`[graph.limit-handler-uses-model]`), else the execution fails. A branch that started after the
  budget was exhausted is not aborted: it stops at its own check before it runs — an action's branch
  too (#634), so a branch listed after the one that spent the last of the budget never runs.
  Of two calls with a declared price (`costPerCall`) the budget has room for one, the second is refused
  with `LimitError.Budget` before it is sent. Only money spent aborts the calls in flight: a price that is
  still reserved aborts none (#1609).

```ts no-check: a fragment of a flow
onStart(ReviewWorkflowStart)
  .inParallel([toAgent(StyleAgent), toAgent(FactsAgent), toAgent(LegalAgent)])
  .join()
  .onError(
    LimitError.Budget, // a branch's call exhausted a budget: the others were stopped at once
    toAction(NotifyEditorAction)
      .toFinish(ReviewStoppedWorkflowFinish),
  )
  .toAgent(SummaryAgent)
  .toFinish(ReviewWorkflowFinish);
```

- **Model calls are not reserved** (their cost is known only afterwards; an outbound call that
  declares `costPerCall` — `Idempotency.sendOnce`, `@A2AAgent` — has that price reserved until it is
  booked or released, [Held executions](Held-executions)): a budget protects from draining money, it is not exact accounting —
  parallel executions of one tenant may overrun it a little (each sees the others' calls once they
  are in the ledger — one write after they were made — and its counters read). A budget is
  exceeded by at most (#664, #727):

  | What | How much | Why no check bounds it |
  | --- | --- | --- |
  | the calls in flight when it was exhausted | what they cost | a step that passed its check before the spend that exhausted it runs to its end; a step that checks after it never runs |
  | the steps it never holds back (above, "Which steps are held back") | everything they spend | an undo gives money back, automatic or a side path's (a held-back undo's too, #675); the actions of the side path that took a limit are the application's reaction, step by step — `.onError(LimitError.Budget, toAction(NotifyAction).toAction(ArchiveAction)…)` overruns by what `NotifyAction` and `ArchiveAction` cost, however much that is |
  | across instances, per step and instance: the steps that read the counters before that spend was in the ledger | what those steps spend | a spend is in the ledger one write after it was made (#727, #732) — for another trees' steps and for the tree's own steps on another instance alike; a step on another instance that read the counters before that write landed, or checks only before its next step, runs as a call in flight does. An action that records a large spend and then works on no longer leaves the other steps passing their checks while it works: the one in flight at that moment is the bound, never the steps started after it |

  A model call reserves nothing because its cost is known
  only after it (a call is not pre-checked by its `maxTokens`, which
  bounds one call (with its reasoning budget); an action's service reports what it charged) — reserving money for
  parallel executions was rejected for them (#261, S76 f).

```text
LimitError.Budget {
  code: "limit.budget",
  message: "tenant acme spent $40.05 today; tenant-daily-budget allows $40",
  budget: { name: "tenant-daily-budget" }, // ComponentRecord: nameOf(TenantDailyBudget)
  scope: BudgetScope.Tenant,
  key: "acme",                             // the application's name, the tenantId, or the execution's id
  maxSpend: 40,
  spent: 40.05,
}
```

- **An automatic undo is never refused** (#340): the undo actions a failed join runs for its
  finished branches ([Rollback](Rollback#a-failed-join-undoes-its-finished-branches)) and those of
  an execution that ends without a finish — an exhausted budget among the reasons
  ([Rollback](Rollback#an-execution-that-ends-without-a-finish)) — take no budget check, so an
  exhausted budget never leaves a booking in place. What their services cost (`SpendRecorder`) is
  spend under `action:<undo name>`: in the join's update when its `.onError` takes the failure;
  otherwise — the join fails the execution, a child or a root ends without a finish, a late undo
  — written to the ledger's counters at once, since no state of the execution will hold it (#340
  PR 3). A child's undo spend is then in the ledger only, not in its parent's `result.spend`.

### The ledger

The application's `CostLedgerRepository` (#261 S28) keeps one counter per budget, scope key and
period — `findSpentByCounter({ budget, scope, key, period })` (`Usd`), `saveAll(counters,
entries)` (each entry's cost added to every counter, atomically per counter; an entry added once by
its `ledgerId`, #727 — a repeated or racing save of the id adds nothing; #771: one made before the
store's pruning mark and not held is refused; #817: only a `LedgerEntry` — a `UsageRecord` with
its `ledgerId`, `madeAt: Date` and `costUsd: Usd` — so a record without an identity does not
compile, and a JS caller's is refused, `StoreError.LedgerEntryInvalid`, nothing added),
`deleteByMadeAtBefore(cutoff)` (#771) — and the last `maxSpend()` read per
budget and key (`findMaxSpendByAccount`, `saveMaxSpend`: "the last known limit" for a report
outside an execution). A period is named by its first UTC day: `2026-10-18` for that day,
`2026-10-12` for the week starting Monday the 12th, `2026-10-01` for the month; an execution budget's
counter has no period. A store of the application's `@DatabaseStorage` (a class that
`extends CostLedgerRepository` is a driver's store), else the in-memory storage — each instance counts on its own
and the counters reset on restart; a durable driver (`SqliteDriver`, #265, #1321) shares them between the
instances on one file and survives a restart (a file written before budgets has its old per-workflow
day counters dropped).

#### A call that failed after its answer (#1399)

A provider that answered 2xx has billed the call, so it is recorded once, under the caller, provider and model that
made it, whatever becomes of the answer:

- **An answer that cannot be used** (cut inside a tool call, another shape, no JSON) or **a stream cut or aborted
  mid-way**: the usage the provider reported, else an estimate from the sizes of the request and of what came.
- **A 2xx whose body breaks off or stalls** (chat, decisions, embeddings), a streamed one before its first content
  included: an estimate of the request, no output.
- **A fallback chain**: each provider that was billed before it failed, under its own name and price, beside the one
  that answered — also when none did.
- **An attempt that was billed and made again** by the retry policy: a record of its own, beside the attempt that
  answered or failed last.
- **An answer with no price** (`ConfigError.ModelCost`): its tokens at 0 USD, `CostSource.Unpriced`; the call still fails.

An estimate says so: `CostSource.Estimated`, its `costUsd` the estimated tokens at the model's price (0 when it has
none). It counts against budgets like any spend, and the cost report of `agboss run` and `agboss chat` shows it as
`estimated: … in / … out`.

Not recorded, since nothing says it was billed: a call that timed out, was aborted or lost its connection before any
answer, and a 2xx that is an HTML page — the content type says so or, when there is none, the text starts with `<` —
which a proxy or a login wall sent, not the provider. The call fails all the same.

#### A lost pass: Unknown cost (#853)

A model call sent by a pass that dies before its answer (a `kill -9`, a frozen instance) is billed
by its provider and leaves no amount behind. The recovery — or the resume — that takes the tree
over and runs the step again records one ledger entry for each lost pass before the step runs:
`CostSource.Unknown`, `costUsd` 0, under the id
`unknown:<rootExecutionId>:<step>:<task>:<lease token of the lost pass>` (`UsageRecord.ledgerKey`).

- **Keyed by the pass, not by who finds it**: two instances that take the same lost pass over, or a
  re-run that is lost in turn and run again, write that entry once (the ledger adds an id once); a
  second lost pass — the re-run died too — has its own token, so its own entry. The re-run's own
  calls are billed and counted as usual: both passes are paid, the lost one shows as Unknown.
- **No write on the happy path**: the lost passes are read only by a pass that takes a tree over —
  the takeovers of the tree's audit log at its head checkpoint from a lease that expired, and the
  checkpoint's writes (a task with a write there finished: not lost — a pause's, its resume's or a
  failure's write runs it again, so a resumed step lost mid call is lost too).
- **Budgets add zero**; `result.spend.unknownCalls` counts the entries next to `totalUsd` and
  `calls` (which hold the known costs only; the entries are in `trace`, priced
  `unknown: a lost pass (#853)` by the CLI, whose total says `… of unknown cost`), and the metric
  [`agboss.instance.costs.unknown`](Metrics) adds them as the pass records them — whether the
  execution then finishes, fails or is cancelled (#875).
- **A read that fails records none**: when the takeover cannot read the audit log or the
  checkpoint, the pass goes on without the entries; the log says `cost.unknown-unrecorded` and
  [`agboss.instance.costs.unknown_unrecorded`](Metrics) adds one (#875).

#### A call still under way at a timeout (#1872)

A judge, an arbiter, a guardrail or a router in code that runs past its `timeout` is no longer waited for, but a model
call it made may still be under way, and its provider may bill it. The step holds that call as one `CostSource.Unknown`
record with the caller and the model, `costUsd` 0, counted in `unknownCalls`. If the answer comes after all, its cost
is added to the budgets' ledger alone, once: the step's record is closed by then and does not change.

#### What a stopped execution's steps had paid (#1872)

A cancel, a stop, an immediate pause, a framework hold and an instance that shuts down end a run while its steps work. What such a step
had paid is in no checkpoint. A cancelled or stopped execution counts it in its history, its record's
cost and its output, also for the branches of a launch and for a child. An execution that is parked, held or handed over keeps
it in its tree's keys (`@agboss/lost-spend/<n>`): the first step of the next pass takes it into the checkpoint, and an
execution that ends without another pass takes it into its record. A child with `ChildPlacement.AnyWorker` keeps it there too when its
worker stops or its step fails.

An execution that waits for an approval shows all it spent as well: its kept history, its record's cost and its output hold the
agent's calls before the approval and the steps a waiting child ended, at any depth, though the execution's own state has neither yet.

Every call counts once, by its id in the ledger, wherever its record is found. So for an execution that ended, the ledger, the history
and the record's cost are the same amount, with these exceptions, which are in the ledger only:

- what a step spends after its execution's record is written. On a cancel, the tree waits up to one lease from the stored cancel mark
  for a child on another instance that has nothing to undo (a recovery sweep never waits, and it never holds the tree); a child still
  at work after that bound gets one unknown-cost entry named `child-still-running:<workflow>`, with the child's id in the log;
- a call that answers after its component's timeout ([above](#a-call-still-under-way-at-a-timeout-1872)), and the undo of a child or a root;
- what an instance that dies or loses its lease had not written down: its pass is one call of unknown cost
  ([above](#a-lost-pass-unknown-cost-853)).

Limits — what Unknown does not say of a lost pass:

- **Unknown may be nothing**: a pass that took the tree over and died before it ran the step is a
  lost pass too; the amount is never estimated.
- **Only an agent's or a model router's step of the root workflow** (a parallel branch too, one
  cancelled before it runs included); a model call inside a child workflow, an action's or a
  tool's service spend, and a step a graceful stop interrupted (its lease released, no takeover)
  leave no entry.
- The metric counts what each pass records: a re-run lost again before its checkpoint has its taker
  record the same entries again — written once in the ledger, counted again in the metric.

#### A queued root begun again (#1609)

A root of `app.enqueue` may be begun more than once: when a store does not answer before its first checkpoint, or its worker
dies there, it goes back to the queue. No step ran, but a memory compaction may have, and it is a paid model call. Each such
payment is written to the ledger and then to the root's record at once; the next try starts from the record's amount, listed as
`memory:earlier-tries` in its costs, and does not write it to the ledger again. So `costUsd` and the budgets of the run, the
tenant and the application hold every payment once, and a budget the first try used up refuses the next.

- **A stored summary is not paid for again.** One whose own write was lost is made again: two payments, both counted.
- **Only a budget stops the tries.** A store whose answer to the summary's write is lost every time costs one model call per
  try: about every 30 seconds when it does not answer, about every 16 when the connection drops at once. Give the workflow a
  budget (`@Budget`), so that such a root ends `failed` with what it spent. A store that refuses the write ends it at once.
- **What can be missed.** The ledger and the record are two writes. A worker that dies between the provider's answer and the
  ledger's write leaves a payment nobody counted; one that dies between the two leaves it in the budgets and not in `costUsd`.
- **What the record does not say.** `memory:earlier-tries` is an amount without tokens, and its `costSource` is `api` whatever the
  provider's was: the run's own report shows fewer tokens than were used. Token budgets are right, since they read the ledger.
- **What tells you.** An amount a live worker could not write is the warning `root-queue.spend-not-recorded`, with the amount and
  the execution's id. The provider's invoice is the last word.

#### Pruning the entries (#771)

An entry exists so that a write retried after its answer was lost counts once. Only the pass that
made a spend ever writes its entry — its own write and its retries, at its next read of the counters
or checkpoint; every other pass only counts a marked record, never writes it — so an entry is needed
while that pass may still retry. The ledger keeps entries `@Application({ retention: { costLedgerEntries } })`
after they were made (default `hours(24)`, above the lease's 30 s —
`[application.retention-invalid]`); every look of the recovery sweep calls
`deleteByMadeAtBefore(now − retention)` on the `Clock`. A prune never touches a counter, and a
cutoff that is no valid `Date` is refused (#817): it would compare false with every entry and lower
the mark.

The prune raises the store's **pruning mark** to its cutoff (never lowers it) and removes the
entries made before the mark, atomically against a save. A save of an entry made before the mark
that the store does not hold — it may have been counted and pruned since — is refused:
`StoreError.LedgerEntryExpired` (`store.ledger-entry-expired`), nothing of that save added, and the
pass's reads fail with it from then on. So a retry is never counted twice, whatever the clocks say:
the guarantee compares an entry's own `madeAt` with the mark, never two machines' times; the
retention only decides how late a retry may come before it is refused. Within it a lost answer
retried counts once; past it (a pass frozen for a day) the pass fails closed, and the ledger holds
the spend once if its first write landed — or not at all if it never did, the one case where an
entry's spend may be missing, which only a pass asleep longer than the retention reaches.

| store | entries | pruning mark |
| --- | --- | --- |
| in memory | a map of `ledgerId` → `madeAt` | a `Date` in the instance |
| `SqliteCostLedgerRepository` | `cost_ledger_entries (ledger_id, made_at)`, indexed by `made_at`; a #727 file's entries dated "never" | `cost_ledger_entries_pruned`, read in the save's `BEGIN IMMEDIATE` |
| agbossjs/postgres | `agboss_cost_entries (ledger_id, made_at)` (migration `0023`) | `agboss_cost_entries_pruned`, read `FOR SHARE` in the save's statement |
| agbossjs/mongodb | `agboss_cost_entries` documents with `madeAt` | a document of `agboss_cost_entries` (`_id` `"\u0000pruned-before"`, made in the transaction that creates the collection, #798), read in the save's transaction |

The mark must exist for the guarantee to hold: a store that read a missing mark as "never pruned"
would accept a pruned entry saved again and count its spend twice. So the stores seed it once — in
the schema (SQLite, PostgreSQL migration `0023`) or in the transaction that creates the collection
(MongoDB) — and a mark deleted by hand (on MongoDB also one whose `prunedBefore` is no date) fails
every save closed, nothing added: `PostgresLedgerMarkMissingError`
(`postgres.ledger-mark-missing`), `MongoLedgerMarkMissingError` (`mongodb.ledger-mark-missing`, a
prune deletes nothing either; a restart never seeds it again — nor does one that makes a dropped
`agboss_cost_entries` again while `agboss_cost_counters` holds spend: its mark has no date, only
`recreatedAt`, the cutoff to put back, #832). Each message is the remedy: put the
mark back no lower than any prune's cutoff (`now − retention.costLedgerEntries`). Keep it when you prune
or empty the entries by hand.

### Tests

A budget is unit-tested without the container:
`new ShopTenantDailyBudget(testExecutionContext({ tenantContext: ShopTenantContext, tenant: { tenantId: "acme", dailyBudgetUsd: 40 } }).tenant).maxSpend()`
is `usd(40)`. An application test reaches an exhausted budget the real way —
`mockService(TenantDailyBudget).maxSpend.mockReturnValue(usd(0.01))` plus a scripted cost
(`replyWith(…, { cost: usd(0.02) })`) — and checks its own reaction (the `.onError` path, the
rejection). There is no `limits` option in `testWith`.

## Steps and visits

Counts protect the graph, not money ([Workflow](Workflow)):

| Limit | Error | Meaning |
| --- | --- | --- |
| `@Workflow({ executionLimits: { maxSteps } })` | `LimitError.Steps` (`workflow`, `maxSteps`, `steps`: `support-workflow took 41 steps; its maxSteps is 40`) | agent, router, action and external-task visits per execution (default (agents + routers + actions + external tasks) × 3) |
| `maxVisits` on `@Router` / `@Agent` | `LimitError.Visits` (`component`, `nodeId`, `maxVisits`, `visits`) | visits of one node per execution |
| `@Workflow({ executionLimits: { maxDepth } })` (#264) | `LimitError.Depth` (`workflow`, `maxDepth`, `depth`: `topic-research-workflow went 5 levels deep; its maxDepth is 4`), in the `cause` of `StepError.Child` | the levels a recursive workflow's executions run at, the root at 1 — a launch by code past it does not start ([Workflow as a step → Recursion](Workflow-as-a-step#recursion-264)) |
| `@Agent({ executionLimits: { loopPolicy } })` / `defaults.tools.loopPolicy` (#1525) | `LimitError.ToolSpin` (`agent`, `tool`, `reason`, `count`, `limit`: `research-agent called search-tool 3 times with the same arguments; its loopPolicy fails at 3`) | a tool repeated with the same arguments, or refused / failing in a row, inside one visit of an agent — explicit only, no default ([Agents → Spin protection](Agents#spin-protection-looppolicy-1525)) |

One class per limit, all subclasses of `LimitError` (`.onError(LimitError, …)` takes
any; codes `limit.steps`, `limit.visits`, `limit.budget`, `limit.depth`, `limit.tool-spin`). A spin
fails the run before the tool-call limit burns the rest of the agent's calls: its `usage` holds every
model call and every paid hook of the loop so far, written to the ledger like any limit's, and a call
at `remindAt` is answered by the loop instead of run — no tool cost, no approval asked. `agboss eval
mine-traces` / `score-traces` / `eval run` find spins in kept executions at $0 (`agent.tool-spin`) so
the policy can be declared where it pays. A recursive tree's
executions each count their own `maxSteps`; its money is the root's budgets, every level included. `maxSteps` is checked at assembly:
`[limits.max-steps-too-low]` — no finish fits in a hand-set `maxSteps`, or the default cannot hold the
worst case of a per-item launch (`maxItems` runs: set `@Workflow({ executionLimits: { maxSteps } })`, the default never
grows silently) —, `[limits.branch-exceeds-max-steps]`, `[limits.max-steps-unused]`, and the warning
`[limits.max-steps-above-0.1.0-default]` (#1278; an error under `language: { warnings: error }`): a flow with no `maxSteps` whose worst case takes
more steps than 0.1.0's default — (agents + routers) × 3 — allowed: actions and external tasks count
as steps now (an action that undoes an entry or reacts to a limit on a side path does not), the
default grew with them, and a loop through actions is bounded by `maxSteps`, not only by
`maxVisits`; set `@Workflow({ executionLimits: { maxSteps } })` to choose the bound. The error
`[limits.max-steps-below-worst-case]` (#643; a warning before 0.1.2, an error since #1455: S5 rests on it): a hand-set `maxSteps` below
the worst case of a flow whose every loop `maxVisits` bounds — each loop counted at its nodes'
`maxVisits`, its other nodes between two of their visits — would end a run with
`LimitError.Steps` before the loop's own `.onError(LimitError.Visits, …)` does; the
message names the loop and the `maxSteps` that fits. A flow that takes the steps limit itself is not
reported.
`agboss studio` runs the flow graphs with their steps and visits limited; budgets are opened per
execution by the app, so Studio's own runs are not capped by them. Optional extra backstop outside
the app: a spending limit on the OpenRouter key itself.

## Concurrency of a tree (#264)

A tree of executions — a root and the child workflows it launches, a recursion of unknown depth
([Workflow as a step](Workflow-as-a-step)) — shares one cap: `@Workflow({ executionLimits: { maxConcurrency: 6 } })`
of the root, default 10, a whole number from 1 (`[limits.max-concurrent-executions-invalid]`). It is
how many executions of the tree work on a step at once — a throttle, never an error:

| What | How |
| --- | --- |
| a slot | an execution holds one while one of its working steps runs — an agent, a router, an action, a branch of a launch; its parallel branches share it; starts and finishes take none |
| no slot held | an execution waiting at a join, while its child runs, or paused — so the tree never deadlocks |
| a step without a free slot | waits in the tree's queue |
| the queue's order | a parent whose children have all finished (its step right after its child, or its children's join: it closes a branch), then the deepest execution; every `seconds(10)` of waiting counts as one level deeper, read from the application's `Clock` |
| a launch's `maxConcurrency` | holds too: the stricter of the launch's width and the tree's cap wins |
| a child's own `maxConcurrency` | a smaller one limits its subtree inside the tree's; a larger one is never reached — `[limits.child-concurrency-above-parent]`, a warning (an error under `language: { warnings: error }`) |
| a quorum's `deadline` | the time its branches wait for a slot does not count ([Parallel → The deadline](Parallel#the-deadline)) |
| a sibling branch's failure, a cancel | the waiting steps of the aborted launch leave the queue unstarted |
| a pause, a crash | for a local tree, the slots live in the process that holds the tree's lease ([Several instances](Several-instances)), never in a store; when the tree can launch a child on any instance (`ChildPlacement.AnyWorker`, #333 PR 3), its slots are leases in `RateLimitRepository` (`tree:<tenantId>:<rootExecutionId>` and `:subtree:<executionId>`, renewed while held, so a crashed instance's slot expires by itself); the next pass rebuilds the queue from the unfinished tasks |

What it is not: a slot is an execution, not model load — one execution may fan out into several
model calls (provider throughput is `rateLimitPolicy`, below); the cap is per tree, not per
application; the queue order is per instance (across instances, whoever acquires the lease first
gets the slot). `agboss describe` prints it for a workflow that
launches children: `maxConcurrency 6 (set) · executions of the tree at work at once`
(`10 (default)` when unset).

## Capacity is not money: rate limits

Budgets and steps protect money and the graph; a provider's **capacity** is its own policy
([Model providers](Model-providers#ratelimitpolicy), #266): `rateLimitPolicy` caps the calls in
flight and per minute for the whole application, and after a 429 slows every caller down. A call
waiting for room spends nothing and counts toward no budget; its real usage (tokens) is counted in
the provider's per-minute window after the call, as its cost is counted in the budgets. A retried
call is one call, paid once; a wait between its attempts holds no slot.

## Turn financials — part of every result

Every `ExecutionOutput` carries `spend` (`CostReport`) — the core always reports it; each client
decides what to show:

| Field                                  | Meaning                                                                                         |
| --------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `totalUsd`, `calls`                    | the turn in total (`totalUsd` is `Usd`)                                                         |
| `inputTokens`, `outputTokens`, `cacheReadTokens`, `cacheWriteTokens`, `totalTokens` | the turn's tokens; `totalTokens` is input plus output, what a token budget counts |
| `unknownCalls`                         | the [lost passes of unknown cost](#a-lost-pass-unknown-cost-853) (#853) and the [calls still under way at a timeout](#a-call-still-under-way-at-a-timeout-1872) (#1872), outside every sum |
| `byCategory`                           | `agents`, `routing`, `guardrails`, `review`, `tools`, `memory`, `rag`, `files`, `pii`, `arbiters`, `pauses`, `shadow-experiment` — every key present |
| `byModel`, `byCaller`                  | the same money by model and by caller                                                           |
| `trace`                                | every call in order: caller, category, model, cost, how it was priced, tokens                   |

Categories come from the caller: `tool:*` and `action:*` → tools, `memory:*` → memory, `rag:*` and `reranker:*` → rag, `pii:*` → pii,
`files:*`, `file-redactor:*` and `file-transcriber:*` → files, `arbiter:*` → arbiters, `channel-interpreter:*` → pauses, `guardrail:*` → guardrails,
`router:quality:*` and `judge:*` → review, other `router:*` → routing, an agent name → agents. What a shadow run of an online experiment spends (#1665) is `shadow-experiment` whoever its caller: it is metered in its variant's own ledger scope, stopped by the variant's `maxSpendUsd`, and never charged to a budget of the execution, the tenant or the application. A resumed (paused) run reports the whole
run.

The CLI and the chat print it every turn:

```
thread 6cc2173e-… · http://localhost:3000/project/…/sessions/6cc2173e-…
researcher · stop: jev confidence 0.96
agents $0.002332 · routing $0.000038 · guardrails $0.000033 · tools $0.001000
   1. guardrail:prompt-injection-guardrail  typesafe/jev-1.13  $0.000014  api-priced
   2. router:main                    typesafe/jev-1.13  $0.000016  api-priced
   3. researcher                     kimi-k2.6          $0.000426  306 in / 116 out
   5. tool:exchange-rate-tool             exchange-rate-tool      $0.001000  tool-reported
   …
total $0.003403 (8 calls)
```

`api-priced` = exact price from the provider (Jev bills per decision); `N in / M out` = tokens ×
price table; `tool-reported` = the tool's own cost.

## Eval spend

`agboss eval run` runs within the application's budgets: an eval attempt's execution is an execution like any on an instance of its own (its stores in memory), and `--max-spend` / `--max-tokens` end the whole run once reached; a model judge's calls are the yardstick's, counted in the run's own meter, never in the application's budgets. See [Eval suites](Eval-Suites#--max-spend-usd-and---max-tokens-n).

## Tests

Unit tests use fakes and cost $0; real calls only in `make smoke`.

## Spend on files (#899)

The built-in transcriber and redactor are model calls billed under `files:transcriber` and `files:redactor`,
category `CostCategory.Files` — `CostReport.byCategory` has a `files` key. A project's own transcriber or redactor reports its `cost`, billed as `CostSource.Tool` under the
same caller. The budget is checked before each call; a transcription or a redacted copy is made once per
execution. See [Files for models](Files-for-models).

## Expected cost and latency beside the worst case (#1550)

`agboss check` and `agboss describe` print the **worst case** of one call of each start: the deterministic upper bound
from `maxSteps`, timeouts, `maxTokens` and `maxModelCalls`. It is the safety net, and it is rarely approached. For
capacity and spend planning the framework also reports what actually ran: the **p50, p95 and p99** of each start's
active time, output tokens and spend, from its finished root executions.

- **Active time** is the wall time without the time a human or a channel was asked (the union of every pause of the
  tree, overlapping pauses of parallel children counted once), so it compares with the worst case's compute seconds.
  The wall time is kept beside it.
- **Samples are enough or unknown.** A p50 needs 10 finished runs, a p95 20, a p99 100; below that the figure is
  `unknown (n=9, need ≥10)`, never an extrapolation. A failed, stopped or cancelled run is counted apart
  (`nonFinishedCount`) and never lowers a percentile.
- **Builds and profiles are never mixed:** figures are partitioned by `(workflow, start, profile, snapshotHash)`;
  `--build all` joins builds and says `mixedBuilds`. The execution history and an eval are two sources, never one
  distribution.
- **Where it comes from.** Every ended root execution's `ExecutionHistoryRecord` keeps a compact `treeSummary`
  (cost, tokens, active, wall and pause-wait time, build, snapshot, profile — numbers only) that survives a payload
  compaction (#865); an instance also keeps its latest 1,000 per start in memory, whatever its retention, for
  `app.executionExpectations(query?)`, the readiness summary and the soft limits. Records written before #1550 are read
  through their spend and times, without any wait.

```text
agboss executions stats --all-tenants --output .agboss/stats.json
agboss check --stats .agboss/stats.json
agboss describe --stats .agboss/stats.json
```

`executions stats` (`--window 7d`, `--max-samples 1000`, `--build current|<id>|all`, `--profile`, a tenant or
`--all-tenants`) writes a file with no tenant id, no execution id and no value. `check --stats` / `describe --stats`
also take an `executions export` JSONL or an eval `.baseline.json` / `.run.json` and print the rows right under
`Worst case of one <start> call`, with p95 and p99 as a share of the worst case; a file of another build is marked
`[stats.mixed-builds]`. Without `--stats` the check reads nothing but the source.

### Soft tail limits

```ts no-check: a fragment of a decorator
@Workflow({ …, softLimits: { exceedP99Factor: 1.5, maxExpectedUsd: usd(0.5) } })
// or @Application({ defaults: { softLimits: { maxExpectedDuration: seconds(30) } } })
```

A finished run above `p99 × exceedP99Factor` of its start's rolling window (once it has 100 samples) or above a
`maxExpected*` ceiling is **marked, never failed**: `execution.soft-limit-exceeded` in the log,
`agboss.instance.executions.soft_limit_exceeded`, `onExecutionSoftLimitExceeded`, and the anomaly
`soft-limit.p99-exceeded` on its history record, so a payload compaction keeps its whole trace for
`agboss eval mine-traces`. `markAnomaly: false` turns the mark off. A bad threshold is `[soft-limits.invalid-threshold]`.
Hard bounds (`maxSteps`, timeouts, `maxTokens`, `@Budget`) are unchanged, and readiness stays `Healthy`.

### Eval ratchets

`gates.yaml` `eval` lines `maxLatencyP95IncreasePct` and `maxCostP95IncreasePct` fail `gate run` (exit 5,
`eval.percentile-regressed`) when a suite's p95 latency or spend per case is that much above its baseline's, once both
have 20 cases. Production history never gates a pull request.

Planning with these figures: size capacity from the p95 and the p99 times the rate you expect, keep the worst case as the
bound you are willing to pay in the tail, and read `soft_limit_exceeded` as the rate of the outliers whose traces were kept.
