# App — `@Application` and `createApp`

An **application** is the one point of the whole app (#261): it lists its workflows, its
infrastructure and its budgets, and is what `createApp` and `testWith` take — never a single
workflow (`createApp(Workflow)` / `testWith(Workflow)` do not compile). Built and started, it is
one container for the whole application (every component, DI), every workflow's graph (every
assembly rule — **all** violations at once, before any model call) and the components' `onInit` →
`onStart` hooks. The CLI (`agboss chat`, `agboss run`) and the tests ([Testing](Testing)) use the
same `app`.

<!--
```ts file=job-scout.workflow.ts
import { inline, Agent, Workflow, WorkflowFinish, WorkflowStart, onStart, toAgent, toFinish, Ttl } from "@agboss/core";
import { days } from "@agboss/core/units";
import { WorkflowFinishTextDto, WorkflowStartTextDto } from "@agboss/core/dto";
@WorkflowStart({ name: "chat-workflow-start", description: "A message", input: WorkflowStartTextDto })
export class ChatWorkflowStart {}
@WorkflowFinish({ name: "chat-workflow-finish", description: "The answer", output: WorkflowFinishTextDto })
export class ChatWorkflowFinish {}
@Agent({ name: "shortlist-agent", description: "Keeps the shortlist", prompt: inline("Keep the shortlist."), model: "moonshotai/kimi-k2.6" })
export class ShortlistAgent {}
@Workflow({
  name: "job-scout-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(ChatWorkflowStart)
      .toAgent(ShortlistAgent)
      .toFinish(ChatWorkflowFinish),
  ],
})
export class JobScout {}
```
-->

```ts file=job-scout.application.ts
// job-scout.application.ts — its config/ folder (the profiles) is next to this file
import { Application, Budget, type BudgetHandler, BudgetPeriod, BudgetScope } from "@agboss/core";
import { usd, type Usd } from "@agboss/core/units";
import { JobScout } from "./job-scout.workflow.js";

// budgets/application.budgets.ts in a project: the whole application, a tenant per day, every execution
@Budget({ name: "application-daily-budget", scope: BudgetScope.Application, period: BudgetPeriod.Day })
export class ApplicationDailyBudget implements BudgetHandler {
  maxSpend(): Usd {
    return usd(5);
  }
}

@Budget({ name: "tenant-daily-budget", scope: BudgetScope.Tenant, period: BudgetPeriod.Day })
export class TenantDailyBudget implements BudgetHandler {
  maxSpend(): Usd {
    return usd(1);
  }
}

@Budget({ name: "execution-budget", scope: BudgetScope.Execution }) // the default of every workflow
export class ExecutionBudget implements BudgetHandler {
  maxSpend(): Usd {
    return usd(0.1);
  }
}

@Application({
  name: "job-scout-application", // ends with -application; the class with Application
  version: "1.0.0", // the release; each workflow's version is its behaviour version
  workflows: [JobScout], // the top-level workflows
  providers: [], // infrastructure only here: none → the built-in in-memory defaults and model providers
  budgets: [ApplicationDailyBudget, TenantDailyBudget, ExecutionBudget], // FinOps → Budgets
})
export class JobScoutApplication {}
```

<!-- snippet-context
import { ChatWorkflowStart } from "./job-scout.workflow.js";
import { JobScoutApplication } from "./job-scout.application.js";
-->

```ts
import { ExecutionStatus, createApp } from "@agboss/core";

// optional: { profile: "scout-low-thinking" } or { profile: "prod,economy" }
const app = await createApp(JobScoutApplication);

const first = await app.execute(ChatWorkflowStart, { text: "save the first job" });
const [waiting] = first.pending; // an Owner pause lists its id (Pauses)
if (first.status === ExecutionStatus.Paused && waiting?.pauseId !== undefined) {
  await app.resume({ pauseId: waiting.pauseId, decision: { approved: true } });
}
const next = await app.execute(
  ChatWorkflowStart,
  { text: "and the second" },
  { threadId: first.threadId },
);
console.log(next.output?.text, next.spend.totalUsd);

await app.close(); // onStop hooks, the running executions (up to the shutdown timeout), MCP, tracing
```

## The application's rules

Checked at assembly, all at once (`ConfigError.GraphRules`, stable codes): `name` ends with `-application`
and the class with `Application` (`[name.kind-suffix]`); it lists workflows
(`[application.no-workflows]`, `[application.not-a-workflow]`); workflow names are unique in the
application (`[application.duplicate-workflow]`), and so is every component name
(`[graph.duplicate-node-name]`); a start is the door of one workflow — one start in two workflows
→ `[application.ambiguous-start]`; every entry of `budgets` is a `@Budget` (`[budget.not-a-budget]`,
its name ends with `-budget`), every workflow has an execution budget — its own or the default — and
there is a tenant and an application budget (`[budget.execution-budget-required]`,
`[budget.duplicate-execution-budget]`, `[budget.duplicate-default-execution-budget]`,
`[budget.tenant-budget-required]`, `[budget.application-budget-required]`,
[FinOps](FinOps#assembly)); infrastructure — model providers too — is listed only in
`@Application({ providers })` (`[di.infrastructure-in-workflow]`); every model use of every workflow
reaches one listed model provider by `modelProvider` — its own, its workflow's or the application's
(`[model.missing-provider]`, `[model.incompatible-provider]`, #266, #1313,
[Model providers](Model-providers#the-model-cascade-1313)).

## Infrastructure

A framework contract with a built-in default, one per application. Registered **only** in
`@Application({ providers })` — a class that `extends` the contract, created by the container
(`@Injectable({ deps })`, never `new`); found by inheritance: none listed → the built-in default,
two → `[di.ambiguous-implementation]`. A service that needs one injects the contract
(`deps: [CostLedgerRepository]`) and gets the listed implementation.

| Contract                        | What it keeps                                                                                                                                                                                                                                                                                                                                                                                                                                 | Built-in default |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- |
| `ExecutionRecordRepository`     | threads and their owners, one record per execution (`completeIfStatus`: a compare-and-set status write), who answered each pause (`savePauseAnswer`, #267 S107)                                                                                                                                                                                                                                                                               | in memory        |
| `CostLedgerRepository`          | the budgets' counters per budget, scope key and period, and each budget's last `maxSpend()` (`findSpentByCounter`, `saveAll`, `findMaxSpendByAccount`, `saveMaxSpend`)                                                                                                                                                                                                                                                                        | in memory        |
| `PausedExecutionRepository`     | the paused execution of each thread (`findByTenantIdAndThreadId`, `save`, `deleteByTenantIdAndThreadId`) and every pause by its id (`findOrCreateByStepKey` — by tenant, tree and step key, #663 —, `resolveByTenantIdAndPauseId` — `Pending → Resolved` with its answer, atomic —, `decideByTenantIdAndPauseId`, `cancelByTenantIdAndPauseId`, `markTakenByTenantIdAndPauseId`, `deleteByResolvedAtBefore` — [Pauses](Pauses#a-pauses-life)) | in memory        |
| `BaseCheckpointSaver`           | LangGraph's checkpoints, taken as is (ecosystem savers plug in)                                                                                                                                                                                                                                                                                                                                                                               | `MemorySaver`    |
| `ExecutionLeaseRepository`      | one lease per execution tree: who moves it (`acquire`, `renew`, `release`, #265)                                                                                                                                                                                                                                                                                                                                                              | in memory        |
| `ExecutionTreeRepository`       | the shared state of one request (`saveIfAbsentInTree`, `findByIdInTree`; removed when the tree ends)                                                                                                                                                                                                                                                                                                                                          | in memory        |
| `RateLimitRepository`           | concurrency slots as leases (`acquire(key, maxSlots, lease)`, `renew`, `release`) — the model providers' limits (#266)                                                                                                                                                                                                                                                                                                                        | in memory        |
| `ExecutionHistoryRepository`    | each root execution's history, masked, only with `@Application({ retention: { executionRecords } })` (#401, [Execution history](Execution-history))                                                                                                                                                                                                                                                                                           | in memory        |
| `ExecutionStreamRepository`     | the stream of events of each execution tree, one gapless sequence per tree, read by `app.watchExecution` from any cursor on any instance (`appendBatch`, `readAfter`, `deleteExpired`, optional `watchTree`, #1613)                                                                                                                                                                                                                           | in memory        |
| `ExperimentRepository`          | the online experiments (`1 control + 1..N` variants, a ring of 1 000 slots) and the sticky pins that keep a thread on its variant: versioned `replace`, first-writer `pin` (#1665, ADR-0048); `SqliteExperimentRepository` keeps them in the SQLite file                        | in memory        |
| `ReflectionRollupRepository`    | the `$0` counters of ended runs per hour or day (`recordRunDelta`, `queryBuckets`) and a bounded ring of anomaly samples: what is left of a run once `historyTtl` took its record (#1664)                           | in memory        |
| `ScheduleRepository` | the `@Schedule`s of the application and the slots that fired: one instance at a time evaluates a schedule (`declare`, `claimDue`, `reserveFire`, `commitEvaluation`, `holdReservation`, `giveUpReservation`, #1615) | in memory |
| `ChildExecutionQueueRepository` | the children launched with `ChildPlacement.AnyWorker`, claimed by any instance (#333, [Several instances](Several-instances#children-on-any-instance-333))                                                                                                                                                                                                                                                                                    | in memory        |

**Ids** (#313) are infrastructure too, like the `Clock`: the `IdGenerator` contract —
`newThreadId()` and `newExecutionId()` — gives every thread id the framework mints (`app.execute`
without a `threadId`) and every execution id (roots, children, recursion levels); a caller's own
`threadId` is used as given and a recovered execution keeps its id. The built-in
`RandomIdGenerator` gives random UUIDs (the formats before #313); a class in
`@Application({ providers })` that `extends IdGenerator` replaces it (two →
`[di.ambiguous-implementation]`). It is created before the stores that inject it (`deps:
[IdGenerator]`), so it may not depend on the contexts. Never a `pauseId` — an answer credential, a
random 128-bit token — nor a model call's id. Under `testWith` the ids are `thread-1`,
`execution-1`, … ([Testing → Ids](Testing#ids)).

Every id it mints is a key's text (#578), checked at the mint by the rules every id that comes in
follows (`keyTextRuleOf`: 1–200 characters, no lone surrogate, control, format, invisible,
private-use, unassigned or blank-looking character, no space but single inner U+0020, NFC — see
[Several instances → Business keys](Several-instances#business-idempotency-keys-508)): one that breaks a rule, or is no string,
fails the execution with `ExecutionError.InvalidMintedId` (`execution.invalid-minted-id`; `generator`, `method`,
`rule`, never the id) before it is used or stored — a generator minting `x\uD800` and then
`x\uDFFF` would otherwise make two trees one lease on SQLite and PostgreSQL, both `x�` in UTF-8. A
thread id is minted once the budgets passed, so their `maxSpend()` is kept as for any admitted
execution; a child's refused id fails its launch before the child starts.

`app.resolve(IdGenerator)` gives that check around the listed generator (`CheckedIdGenerator`, what
every part of the framework mints through); `app.resolve(<the listed class>)` gives the listed
instance itself, **unchecked** — the same object the check wraps (#614). A component that mints ids
of its own injects `IdGenerator` (`deps: [IdGenerator]`), never its generator's own class.

An id is never handed out twice (#591), whatever the generator does: every execution id it mints —
a root's, a child's, a recursion level's — is kept by the lease store before anything else of the
execution is written (`ExecutionLeaseRepository.claimExecutionId`: one insert-if-absent by
the id alone, across tenants, never removed). An id any execution had — running, paused, finished,
failed or cancelled, of any tenant — fails the new one with `ExecutionError.DuplicateExecutionId`
(`execution.duplicate-execution-id`; `generator`, never the id): a root before its budgets, its thread or
its lease, a child or a level before it starts. Without it, a sequential generator restarted on a
kept database gave a new tree an old tree's lease, fencing token, audit log and step keys
(`<executionId>:<nodeId>:<visit>`), and an idempotent write or an outbound call replayed the other tree's
result. Of two instances minting one id at once, one runs. A resume or a recovery keeps its id and is
not a create; a create that fails after its id was kept leaves the id taken and nothing else.
The ids of before an upgrade are kept too (#638): a SQLite file of an older version fills
`execution_ids` from its leases (roots, `AnyWorker` children) and from its outbound calls — every
execution that made one, a `CurrentProcess` child's too, whose step-keyed key
(`<executionId>:<nodeId>:<visit>:<name>`) the other system has seen and would answer again with the
old call's response — and (#663) from its pauses, every execution that paused and its tree: a
pause is found by its step key, so a `CurrentProcess` child of before that paused and sent nothing
would otherwise be minted again and its step would find the old pause's decision; agbossjs/postgres
does the same in migrations `0018`, `0019` and `0020`. A `CurrentProcess` child of before that sent
nothing and paused nothing shares no key with another system nor with this one's stores.
A pause is found by its step key **in its tree** (#663: `PausedExecutionRepository.findOrCreateByStepKey`
matches the tenant, `rootExecutionId` and step key): even an id minted again that the kept ids miss
never takes another tree's decision — its step asks again with a pause of its own. What is left
unprotected: a pause store more durable than the lease store (pauses on SQLite or PostgreSQL, leases
in memory) — the kept ids live only as long as the lease store, so after a restart a repeating
generator can give a new tree an old root's id, and with it that tree's pauses; list the lease store
on the same database as the pause store.

A minted **thread** id the tenant already has is minted again (#550), up to 100 times; a generator
that never gives a free one fails the execution with `ExecutionError.ThreadIdsExhausted`
(`execution.thread-ids-exhausted`; `generator`, `tries`, never an id, #613) before any thread is written.
`idGeneratorNameOf(generator)` (`@agboss/core/stores`, #890) names the project's class (never the framework's check) for a store of
your own that refuses a minted id the same way.

```ts
import { randomUUID } from "node:crypto";
import { IdGenerator, Injectable } from "@agboss/core";

// @Application({ …, providers: [PrefixedIdGenerator] })
@Injectable()
export class PrefixedIdGenerator extends IdGenerator {
  override newThreadId(): string {
    return `thr_${randomUUID()}`;
  }

  override newExecutionId(): string {
    return `exe_${randomUUID()}`;
  }
}
```

**Model providers** (#266, #1313) are infrastructure too: `@ModelProvider` classes, driver-based and
named through `@Application({ modelProvider })` or a component's own `modelProvider` — there is no
built-in one. They are not created by the container and not injected; the application's model gateway
calls them ([Model providers](Model-providers#register-them-in-the-application)).

Nothing is written to the home folder: with no `storage` (`InMemoryDatabaseStorage`), records, spend,
pauses and leases live in the instance and are gone after a restart. Where the durable rows go is one
**storage component** (#1321): `@Application({ storage: DeskDatabaseStorage })` names a
`@DatabaseStorage({ driver, auditLogTtl, ledgerEntriesTtl, … })` — the core ships `SqliteDriver({ path })`,
`@agboss/postgres` and `@agboss/mongodb` their own drivers — and every store of the database (records,
ledger, pauses, leases, trees, rate limits, checkpoints, the child queue, history, …) is created by the
driver over one connection; `{ database, cluster?, objects? }` adds a `@ClusterStorage` (Redis) and an
`@ObjectStorage` (files) beside it ([Several instances → SQLite](Several-instances#sqlite--several-instances-on-one-machine)).
A SQLite file the framework creates for the application is private: its new folders are `0700`, the new file (with its `-wal` and `-shm`) `0600`; a file that already exists keeps its mode (#998).
A store of your own `extends` its contract and is a driver's store, written with `defineStorageDriver`
([Your own store](Your-own-store)). A workflow run on its own (`agboss eval`,
`createAppDeps`) uses the infrastructure of the one application that lists it.
Running more than one instance: [Several instances](Several-instances). Every store contract has a
fast `ping()` (#300) — `app.checkReadiness()` calls it; a project's own implementation adds it
([Health checks](Health-checks)).

## At start: the log, the warnings, `describe`

`createApp` logs once, through the application's `Logger` ([Observability → The framework's
log](Observability#the-frameworks-log)): what started (application, version, profiles, host,
process) and the worst case of one call of each start in counts — then the startup warnings,
`app.warnings`: a config changed without a version bump, and the assembly warnings
(`[application.in-memory-cost-ledger]`, `[application.in-memory-pauses]`; errors under
`language: { warnings: error }`). No `maxSpend()` is called and nothing per tenant is logged; `testWith`
logs none of it. Observers are listed in `@Application({ observers })` only
([Observability](Observability)).

`agboss describe` (the application of `package.json`, or `--application <path>`, #268) shows the
application once: its tree of workflows, starts and children, each infrastructure contract with its
implementation and why (`CostLedgerRepository → SqliteCostLedgerRepository (job-scout-database-storage, driver sqlite)` / `(in-memory default: no storage)`, the `Logger`, the `Clock` and the
`IdGenerator` included), the model
providers, the channels, the budgets by scope with their periods, the execution budget that caps
each workflow (its own or the default — when it is the root of `app.execute`; nested, it spends from
its root's), the observers and the assembly warnings; then each workflow with its count limits
(`maxSteps` set or default, each node's `maxVisits`, `maxDepth`, `maxConcurrency`, the
worst case of each start with how each number is made up — the [check report](CLI#the-check-report-268)).
`--json` gives the same as `application` and each workflow's `limits`.

## `app.execute(Start, input, options?)`

- `Start` is a `@WorkflowStart` of any workflow of the application: the execution runs the
  workflow that start opens (else `ConfigError.NotAWorkflowStart`); `input` is
  typed by the generated `.agboss/types.d.ts` (`agboss check`) and checked against the start's
  `input` before any call (`ValidationError.DtoInvalid`, the field named, never the value).
- Options: `threadId` continues a conversation (without it a new thread is created; its id is in
  the result). An id the tenant does not have yet creates that thread (#262 Q4): the caller's own,
  idempotent id — an order number, a ticket — keyed by `tenantId` + `threadId` (the same id in
  another tenant is another thread) and bound to `ownerId`; it is created only once the budgets
  pass, so a refused execution leaves nothing. An id that cannot be one (empty, over 200
  characters, a control character) is `ExecutionError.InvalidThreadId` (`execution.invalid-thread-id`, an
  `onExecutionRejected`). `ownerId` (a thread created with an owner rejects another one — `ExecutionError.ThreadOwnerMismatch`),
  `tenant` / `execution` (the typed values of the context levels), `signal`, `onStream` (the answer's text and
  tool-call events — `{ kind: StreamEventKind.TextDelta, delta, step }` of an `@Agent`'s own answering model call, and `{ kind: StreamEventKind.ToolCall, tool, step }` as an
  agent's tool call starts, its name only, never its arguments, #848, under the step of the model call that asked for it, #1311; **never** a router's, judge's, guardrail's, arbiter's, PII detector's, compaction's, reranker's, reply interpreter's or launch decider's model — the stream is no callback of the run, only the answering call is marked, and an agent with an `output` DTO streams no text, #1004; every `textDelta` carries `step: { agent, visit, branch, attempt }` and `{ kind: "discarded", step, reason }` retracts the text of a step — a judge's rejection, the text before a tool call, a refused move, a broken call, a failed visit —, the kept deltas joined are the reply; an agent with an output guardrail or a PII block rule has its text held until its checks passed, #1006; the stream is revealed and trimmed as the reply is — a PII token the model wrote is shown as its value, also when written in pieces, a made-up token as its kind (`<email>`), the kept deltas joined are exactly `output`, #1007; a listener that throws — or an `async` one whose promise rejects; it is never awaited — never fails the run: the first failure of a run is logged once through the `Logger` as `stream.listener-failed`, #1008, #1124; a held agent's call still goes out as a stream, its answer reaches the listener once the checks passed, #1122; a provider's `timeout` also bounds a streamed answer's silence after its first token, #1125), `configurable` (extra LangGraph keys), `record`. There is no untyped
  `metadata` or `executionContext` option (#261 PR 6): channels, guardrails, MCP sessions and A2A
  calls read the typed contexts (an A2A request's from its `@HttpAuthenticator`, [A2A](A2A)). See
  [Context and Authorization](Context-And-Authorization).
- Before the first step (#261 PR 5) each budget of the execution is read once (`maxSpend()`, in the
  execution's context) and checked: one exhausted refuses it with `LimitError.Budget`
  (`limit.budget`) and an `onExecutionRejected` — no record, no model call ([FinOps](FinOps#at-run-time)).

## `app.simulate(Start, input, options?)` — a dry run (#1620)

<!-- snippet-context
import type { App } from "@agboss/core";
import { ChatWorkflowStart } from "./job-scout.workflow.js";
declare const app: App;
-->

```ts
const result = await app.simulate(ChatWorkflowStart, { text: "save the first job" }, { mocks: { tools: { "save-job": { id: "j-1" } } } });
result.simulation.effects; // every write that was intercepted, with the key, the request and the answer (PII-masked)
```

`app.simulate` is `app.execute(…, { dryRun })` with the dry run's options beside the call's, and the result always
carries `simulation` ([ADR-0046](ADR-0046-Dry-run-intercepts-writes-at-the-effect-and-idempotency-seams)). Reads, `@Rag.retrieve`
and models run live and are metered against the `@Budget`s; no write happens and nothing is stored: a real execution
afterwards with the same business key runs for real. `dryRun: true` takes the defaults.

| Option             | Default             |                                                                                                                                                                                    |
| ------------------ | ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mocks`            | none                | `{ tools, actions, a2a, mcp, idempotency }`: the answer of a write, by name — a value or a function of the input, validated against the output DTO (`SimulationError.InvalidMock`) |
| `onUnstubbedWrite` | `"synthesize"`      | `"fail"`: a write nothing answers is `SimulationError.UnstubbedWrite`                                                                                                              |
| `pausePolicy`      | `"pause-ephemeral"` | `"auto-approve"`: a `@ToolApproval` is approved; `{ answers }`: a scripted decision by target                                                                                      |

**A dry run spends model money.** Its reads and its model and embedding calls are real: they are metered in the cost
ledger and counted against the `@Budget`s like any run's, and `result.spend` says what they cost. `agboss run --dry-run`
prints that spend at the end (`dry-run spend: total $… (N calls)`).

A write is answered by, in order: the mock, the step's own `simulate(input)` (read-only: `[effect.simulate-writes]`),
the `simulate` callback of its `Idempotency` call, a value of its output DTO. A `@Channel` is never called: a pause is in
`simulation.wouldPause`. What a dry run cannot answer yet is refused with `SimulationError.Refused`, never run live.

## `app.fork(request)` — a new execution from a step of a kept one (#1621)

Another prompt or model on the state a kept, paused or exported execution had right before a step; a dry run unless
`dryRun: false`. What it takes, what it never does and what a live one can do again:
[Execution history](Execution-history#time-travel-debugging-agboss-executions-fork-and-appfork-1621).

## The result — `ExecutionOutput`

| Field                                  | What it holds                                                                                                                                                                                                                                              |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `thread`                               | the conversation id — pass it to the next `execute` or to `resume`                                                                                                                                                                                         |
| `status`                               | `ExecutionStatus.Finished`, `Paused`, `Stopped` (`app.stop`) or `Cancelled` (`app.cancel`, the caller's `signal`)                                                                                                                                                                                                     |
| `reason`                               | why it was stopped or cancelled, when given |
| `isHeld`, `holdReason`                 | a `Paused` result the framework [holds](Held-executions) |
| `finish`                               | the `@WorkflowFinish` the run reached, as `{ name }` (absent when paused)                                                                                                                                                                                  |
| `output`                               | the finish's DTO — the business result only (`WorkflowFinishTextDto`: `{ text }`), typed by the finishes of the start's paths                                                                                                                              |
| `record`                               | with `execute(…, { includeRecord: true })`: the execution record (path scope, last error)                                                                                                                                                                  |
| `pending`                              | every pause the run waits for — `PendingPause[]` ([Pauses](Pauses)), empty unless paused                                                                                                                                                                   |
| `path`                                 | the flow nodes it visited, in order, by name                                                                                                                                                                                                               |
| `spend`                                | the `CostReport` of this run ([FinOps](FinOps))                                                                                                                                                                                                            |
| `executionId`, `compacted`, `traceUrl` | the execution's id, what memory compacted, the trace                                                                                                                                                                                                       |
| `compensations`                        | the undo actions that ran, in the order they ended — on a side path or automatically (a failed join's finished branches, #340) — `CompensationRecord[]` ([Rollback](Rollback)); also `record.compensations`. A child execution's undos are not listed here |

A run that fails (a limit, a router, an agent) and that no `.onError` takes throws an `AGBossError`
with a stable `code`; the Turn and the spend are recorded first.

**`@Application({ executionLimits: { compensationTimeout } })`** (#340, default `seconds(15)`): how long each automatic
undo action may run — its clean-up `executionContext.signal` aborts after it (and when the instance
loses the tree's lease or stops), not with the execution's; a failed join also waits this long for
its launch's branches still running before it undoes ([Rollback](Rollback#a-failed-join-undoes-its-finished-branches)).

## `app.resume({ pauseId, decision }, { tenantId, ownerId | actor })`

Answers **one pause, by its id** (#267) — never by thread: the pause is found by `(tenantId,
pauseId)` anywhere in its execution tree (a parallel branch, later a child); an unknown id, or
another tenant's, is the same `PauseError.UnknownPause` (`pause.unknown-pause`). A resume takes keys and
credentials only — the tenant by its id (omitted → `"default"`) and who answers, as the pause's
target says (`respondent` on `@ToolApproval` / `@ExternalTask`): `ownerId` for a `PauseRespondent.Owner`
pause (another → `ExecutionError.ThreadOwnerMismatch`), a non-empty `actor` for a `PauseRespondent.Delegate` one;
the other credential → `PauseError.PermissionDenied`. The decision is a `ToolCallApprovalDecisionDto`
(`approved`, `reason?`, `overrideInput?` only with `approved: true`), validated before it is
recorded (`ValidationError.DtoInvalid`; the pause keeps waiting). The execution runs on the context values
it started with ([Context and Authorization](Context-And-Authorization#the-values-per-execution)),
as the thread's owner; the result has the same shape — `threadId` and `executionId` included — and, when
other pauses remain, `status: Paused` with the rest in `pending`. A pause that is closed (taken,
withdrawn, expired, …) → `PauseError.Closed` with its `reason`. A run paused under another build is continued when its state is provably compatible
([ADR-0043](ADR-0043-Resume-across-a-deployment-is-a-proof-between-two-snapshots), #1465): the same snapshot — a prompt edit
keeps it — or no problem in the relation between the two builds' `describe --json` snapshots at the node it rests at, and a
`buildSequence` not below the build that took it last. Otherwise the answer is refused with
`ExecutionError.IncompatibleResume` (`execution.incompatible-resume`, an `AGBossError`, its message the `[resume.*]` problems
by node and field, never a value), the pause stays pending, and the workflow's `onIncompatibleResume` policy decides what
the relation refuses. When the build could be judged only after the answer was recorded (the execution's first pass was still
about to rest, or its checkpoint could not be read), the error has `isAnswerRecorded: true` and its message says so (#1925): do
not send the answer again, a build that may continue the execution goes on with it; `channelRefusalOf` gives `closed`, as
`answered`. A child's pause is checked against the root's tree as well. The whole model:
[Pauses](Pauses).

A resume has two phases (#265, Q58): it records the decision — the pause goes `Pending → Resolved`
atomically, so a second resume of the same pause gets `PauseError.Closed` (`reason: answered`) — then takes the tree's lease
and continues with every answer recorded for the tree. While another call or instance moves the
tree it waits, and returns the tree's current output once the holder took its decision
([Several instances](Several-instances#the-execution-lease)). Observers get `onExecutionResume` —
one per decision taken, with `actor` — and `reason: ResumeReason.Answered`
(`ResumeReason.Recovered` when [recovery](Several-instances#recovery) continues a tree).

## `@ChannelListener` (#940)

A class listed in `@Application({ providers })` with `@ChannelListener({ name: "…-pause-listener",
deps?, includePauseIds? })` and `implements ChannelListenerHandler` hears every pause of the
application open and close, at least once ([Pauses → Telling the channel and the
listeners](Pauses#telling-the-channel-and-the-listeners-940)). The container creates it at start —
its `onInit` / `onStart` run with the application's — one instance for every workflow. `agboss
describe` lists the listeners and marks `includePauseIds`.

## `app.setPauseTimeout({ pauseId, timeout, reason? }, { tenantId, ownerId | actor })` (#942, #1307)

Moves an open pause's deadline to `now + timeout` — later or earlier — or takes it away
(`timeout: Timeout.None`), and returns `PauseTimeoutChangeResult { expiresAt?, previousExpiresAt? }` (`Date`s; absent:
no deadline). Who may: as an answer (the `ownerId` of a thread owner's pause, the `actor` of a channel's), and the
target's `permitTimeoutChange` when it has one (fail closed: `PauseError.PermissionDenied`). The options are
`PauseCallerOptions` — the caller fields only, no `signal` / `onStream` / `record`: nothing runs. Refused: a timeout
below `seconds(1)` (`PauseError.InvalidTimeout`), a closed or expired pause (`PauseError.Closed`), a deadline past the one
the pause was made under or past its `escalationLimits` (`PauseError.EscalationLimitExceeded`), a pause whose first
send is still in flight (`PauseError.UpdateContended`), another tenant's pause (`PauseError.UnknownPause`). Atomic in
the store against the expiry look; no lease is taken. [Pauses → Changing a pause's deadline](Pauses#changing-a-pauses-deadline-and-reminding-before-it-942-1307).

## `app.listPauses({ tenantId | allTenants, status?, target?, channel?, assignee?, externalRef?, expiringBefore?, includePauseIds?, limit?, cursor? })` (#943, #1307)

An operator's queue of pauses, a page at a time: `Page<ListedPause>` (`{ items, nextCursor? }`, like `listExecutions`).
The scope is the tenant (`tenantId`; `"default"` when the application has no `tenantContext` and none is named) or
`allTenants: true` for every tenant's pauses, never both; an application with a `tenantContext` that names neither
rejects with `ValidationError.TenantRequired`. `status` is one `PauseStatus` or a list (default `Pending`); `target`
is a `@ToolApproval` / `@ExternalTask` class or its name; `channel` a `@Channel` class or its name (a class that is no channel is a `ValidationError.DtoInvalid`); `assignee` keeps the pauses that one is among the
`assignees` of; `externalRef` the pause its channel gave that reference; `expiringBefore` a `Date` or an ISO 8601 text with its zone
(a pause with no deadline is never listed by it); `limit` 1 to 1000 (default 100); `cursor` the `nextCursor`
of the page before. Pauses come in the order they were made and the cursor is a position in that order — never an
offset — so a pause that opens or closes between two pages makes no other pause skipped or repeated. A cursor is bound to the tenant scope and filters of the query that made it (the page size may change): with another scope or filter it is a `ValidationError.DtoInvalid`. A field the
query does not have (the retired `after`, `role`) is refused, never ignored.

A `ListedPause` shows no `pauseId` by default (the listing is an operator's, possibly across tenants; the id of
any pause is the right to answer it, and a thread started without an `ownerId` is answered by the id alone;
a thread's owner reads his own id from `result.pending`, which is unchanged), its `pauseKey` and `tenantId` always, `kind`, `step`, `target`, `channel`, `assignees`, `externalRef`, `trail`,
`status`, `rootExecutionId`, `threadId`, `askedAt` and `expiresAt` (`Date`s, like `trail[].at`), a closed one also `reason` (`PauseClosedReason`),
`closedAt` (a `Date`) and `actor` (who answered; absent when its channel decided). `includePauseIds: true` (default `false`)
shows the `pauseId` of every pause (`Owner` and delegated), so an admin tool can act on a stuck pause: a pause's id is the
right to answer it, so ask for it only for a caller who may answer, and never put it in a log or a report. Its
`input` is masked by the policies of the workflow it waits in. Another tenant's pauses are never listed without
`allTenants`; an invalid query is a `ValidationError.DtoInvalid` (`dto: "PausesQuery"`). On the application the
method finds each pause's workflow by its root's; a pause of a workflow the application no longer lists is masked
with the union of every workflow's policies (fail closed).

## `app.reassignPause({ pauseId, assignees }, { tenantId, ownerId | actor })` (#946)

Moves an open pause to another addressee of the same channel — `send` again with a new `pauseId`,
`ChannelAsk.assignees` and `ChannelAsk.replaces` (the old id), `onPauseClosed` told `reassigned` for the old
message, in no fixed order — and returns `PauseReassignment { pauseKey }`: the new id goes to the channel only.
Who may: as an answer; the options are `PauseCallerOptions`, as `setPauseTimeout`. The old id is `PauseError.Closed`
(`reassigned`) from then on; the deadline is kept; the agent and the step do not run again. Refused: a closed
or expired pause (`PauseError.Closed`), an `assignee` that is no key's text (`ValidationError.DtoInvalid`, `dto:
"ReassignPauseRequest"`), another tenant's pause (`PauseError.UnknownPause`); of two reassignments, or a
reassignment and an answer, at once exactly one wins. `target` and `channel` are the decorated class **or its
component name** (`"tier-two-external-task"`, `"tier-two-sap-channel"`, #1624: what `agboss pauses reassign
--target <name> --channel <name>` passes); a name the pause's workflow has none of is `PauseError.IncompatibleTarget`
naming it, a name that is no key's text is `ValidationError.DtoInvalid`.
[Pauses → Reassigning a pause](Pauses#reassigning-a-pause-to-someone-else-946).

## `app.cancel(threadId, { tenantId, ownerId })`

Aborts a running run — it stops before its next model or tool call and `execute` resolves with
`status: ExecutionStatus.Cancelled` — or drops a paused one, whose pauses are withdrawn (their `resume` then
throws `PauseError.Closed`, `reason: cancelled`);
`cancelled` is `false` when the thread had neither ([Cancellation and idempotency](Saga-And-Cancellation)).
`isUndoPending: true` (#1850): the call answered before the tree had ended — it runs, or its end takes longer than
`compensationTimeout` —, so undoes may still be owed ([What the answer says](Saga-And-Cancellation#global-cancellation)).
A thread the tenant does not have is `ExecutionError.UnknownThread` (#261: a thread's key is `tenantId` +
`threadId`).

**An operator is not the owner (#1624).** `app.cancel`, `app.stop`, `app.pause` and `app.unpause` take
`actor: { id, orgId? }` — who the operator is, as `app.steer` takes it — and `anyOwner: true`. The status history
(`app.getStatusHistory`) names the `actor`, under #1471's actor write guard (`app.eraseData({ actorId })` anonymises
it), instead of the `ownerId`. `anyOwner` lets the operator reach a thread **whatever its owner is**, never without being
named: it needs an `actor`, excludes `ownerId` (`ValidationError.DtoInvalid` otherwise, before any store is read), and
the thread must still exist in the tenant (`ExecutionError.UnknownThread`). An `actor` without `anyOwner` is no key to
another owner's thread (`ExecutionError.ThreadOwnerMismatch`). The held commands (`app.liftHold`, `app.cancelHeld`) take
the `actor` too; a cancel of a held thread is then the operator's, whatever its owner.
`agboss threads <cancel|stop|pause|unpause> --actor <id> [--org <id>] [--any-owner]` passes them ([CLI](CLI)).

**From a step of the same execution (#1857).** A step may end or pause the execution it runs in: `app.stop`,
`app.cancel` and `app.pause` leave a mark that the execution obeys. It cannot lift its own pause: `app.unpause`, and
`app.steer` with `unpause: true`, throw `PauseError.OwnExecution` (`pause.own-execution`) and change nothing, also when the
step belongs to a child and names the thread of its root. Call them from outside the execution, as an operator does (the
CLI, your own endpoint). A step that does not catch the error fails, as with any other. The same holds for an observer's
hook that the execution waits for, for an `onStream` callback, which runs in the step that streams, and for a step of a separate execution that this one called for, while the calling step
is still open: the lift could wait in a circle. Work that an ended step left behind, such as a timer that lifts the pause
later, is an outside caller. The caller is known only within its own process: a step that reaches the application over HTTP
or a queue counts as an outside caller too, and must not wait there for its own pause to be lifted.

**From a step or an observer's hook, about another execution (#1894).** A call does what it does from outside every step: `app.unpause`,
`app.resume`, `app.execute` and the others start the other execution on its own, with its own checkpoints, lease and
cost, and the calling step goes on with the answer. What holds for the whole call still holds: inside a dry run the
other execution is a dry run too. A call the step awaits still counts in the step's own timeout, and with
`maxConcurrentSteps` the other execution's steps need slots of their own while the calling step holds its slot.

**Inside `Idempotency.runOnce` (#1894).** Inside `runOnce` only the effect's own write and reads of the same database belong to the transaction. A call that leaves the
process, counts a spend, or starts or moves an execution is refused there with `IdempotencyError.ExternalCallInTransaction`
(`idempotency.external-call-in-transaction`) on every store, before anything is sent or changed, and whatever is configured.
Make it before or after `runOnce` ([the whole rule](Core-Execution-Context-And-Observers)).
For the application that is each call that starts or moves an execution (`app.execute`, `app.resume`, `app.unpause`, `app.cancel`, `app.eraseData` and the like): the transaction covers none
of what another execution does, so make the call after `runOnce`, or in a step of its own. This includes `app.enqueue`, which is **not an outbox**: the root is not queued in the caller's transaction. Enqueue
after `runOnce`, with an `idempotencyKey`, so that a repeated call queues one root. Calls that only read are not refused.

## `app.watchExecution(rootExecutionId, { tenantId, ownerId, afterSequence, view, follow, signal })` (#1613)

An execution tree's events — the text a model streams, its tool calls, steps, pauses, lease takeovers, the end — as an
`AsyncIterable<SequencedExecutionEvent>`, read from the application's `ExecutionStreamRepository`, so on **any**
instance: a browser that reconnects to another replica, a tree another pod runs, one a lease takeover moved. Every event
has a `sequence` (1, 2, 3… gapless within a tree); a reader resumes with `afterSequence` set to the last it saw.

- `view: "operator"` (the default) is the whole timeline. `view: "client"` is the chat-safe one: the text, tool calls
  (the name only), the start, a pause (that it waits, and for how many answers — never why the framework holds it),
  the end — no step, retrieval, lease takeover, hand-over or steer, none of the instance ids and hashes they carry. The
  client view of a thread that has an owner is that owner's: `ownerId` (`ExecutionError.ThreadOwnerMismatch`
  otherwise, and when none is given). A client view's sequences have gaps where operator events were left out;
  the cursor stays the stream's.
- A cursor older than the stream's ring buffer (`firstAvailableSequence` of the store) gets one `cursor-expired`
  event first — `{ requestedAfterSequence, firstAvailableSequence }` — then the events the buffer still has: a client that
  kept text a retracted attempt (`discarded`) was trimmed away must drop what it shows.
- It ends when the tree's stream does (the root's end), or at once with what is buffered when `follow: false`, or when
  `signal` aborts. Between events it waits on the application's `Clock` (a look every 250 ms, or at once when the store's
  `watchTree` says the tree moved).
- A root the tenant has no execution of (unknown, or another tenant's) is `ExecutionError.UnknownExecution`
  (`execution.unknown-execution`); an application with a `tenantContext` needs `tenantId`
  (`ValidationError.TenantRequired`). A tree erased before or while it is watched ends the iteration with
  `ExecutionError.Erased`: the store checks the tree's `erased_at` in every read, and an erasure wakes the readers waiting on it.

What the stream holds is **masked** before it is stored (#1150): the text by the workflow chain's PII policies, whatever
the split of a value across the model's tokens, and no `actor` is in it. A text held for a blocking check is stored only
once it passed.

### Server-sent events: `writeExecutionSse`, `executionSseResponse`

`writeExecutionSse(app, rootExecutionId, req, res, options?)` writes the stream to a Node `http` response,
`await executionSseResponse(app, rootExecutionId, request, options?)` gives it as a Fetch `Response`. `options`:
`tenantId`, `ownerId`, `view` (**`"client"` by default**, so a browser never sees the operator's topology unless the
server says so) and `afterSequence` (else the request's `Last-Event-ID`, a whole number). The frames:

```text
retry: 1000

id: 5
event: text-delta
data: {"sequence":5,"at":"…","tenantId":"default","rootExecutionId":"…","event":{"kind":"text-delta",…}}

: keep-alive
```

A `: keep-alive` comment follows 15 s of idle and a reader that takes nothing for 60 s is cut — both on the
application's `Clock`, and the run never waits for a reader. Refused before the first byte: `404` an unknown execution,
`403` another owner's, `400` a missing tenant or a bad cursor, `410` an erased one (`{ "code": "execution.erased" }`); an
erasure while it streams is an `event: error` frame with the code, then the socket closes.

## `app.close(options?)`

From the call on, no new execution is accepted: `execute` / `resume` reject with
`ApplicationStoppingError` (`app.stopping`) — nothing was cancelled, the request is refused before
an execution starts, so observers get `onExecutionRejected` (`operation: ExecutionOperation`,
`tenantId`, `code`, a message without input values); `cancel` still works. Then, in order (#265 S30 / S51):

1. the instance stops its own [recovery sweep](Several-instances#recovery) and its child workers; a
   store call of theirs that is never answered (a server gone quiet) is given up at the end of the
   shutdown timeout and logged `app.stop-store-call-pending` (#923) — it never holds the stop;
2. `onStop` of the components;
3. it waits for the running executions of every workflow to finish or pause — the whole stop
   ends within the **shutdown timeout**: `@Application({ executionLimits: { shutdownTimeout } })`, overridden by
   `app.close({ timeout })`, default `seconds(25)` (under the usual 30 s grace period of a
   platform and the 30 s lease). A **grace** before its end — `min(seconds(5), 20 %)` of it
   (#367 S3: `seconds(25)` → 5 s, `seconds(10)` → 2 s; not a setting) — what still runs is
   **interrupted**: its call rejects with `ApplicationStoppingError`, without `.onError` or
   `onExecutionError` (it is no failure), the tree's lease is released and its record stays
   `running` — so another instance continues it from its last checkpoint without waiting for the
   lease to expire;
4. the grace is spent on the **step bodies still running** (#367): an interrupted pass ends before
   an action's, a router's, an agent's or a tool call's body that ignores its signal has returned,
   so the instance keeps each tree's lease until that tree's bodies returned — no other instance
   reruns the step meanwhile — and starts `onDestroy` only once every body returned, both at the
   latest at the end of the shutdown timeout. A body still running then is logged once, at
   `LogLevel.Warn` with the code `app.step-still-running` (the execution, its tenant and the step —
   node id, visit, item, tool call id — never a value), and the stop goes on; the interrupted call
   rejects once its tree's lease is released;
5. `onDestroy`, then MCP connections and tracing are closed.

**The stop never outlives its shutdown timeout, whatever a store does** (#923). What has not
ended at the stop's end — the recovery sweep's look or a child worker's claim, a running execution
blocked in a store call that ignores the interruption, an `onDestroy` (a connection's close) that a
quiet server holds — is **abandoned**: `close()` returns, the work is left running, its late answer
or failure dropped (no unhandled rejection), and one warning `app.stop-store-call-pending` names
what is still pending. The store packages close their clients in order and, past a short grace
(1 s on the `Clock`), destroy the socket where the driver allows it (`@agboss/redis`; the MongoDB
driver finishes its close by itself once the server answers); an `onDestroy` the stop abandons
because earlier phases used the whole timeout is followed at once by the connection's `onAbandon`,
which destroys the socket (#954).

Every hook runs; failures are collected into one `AggregateError`. Calling it again is fine — with
a shorter `timeout` it interrupts sooner and ends sooner: the stop ends at the earliest end any call
set, so it never outlives the timeout it was given. `seconds(0)` interrupts at once and stops
waiting for the step bodies at once (a second Ctrl+C during the grace: `onDestroy` at once).

<!-- snippet-context
import type { App } from "@agboss/core";
declare const app: App;
-->

```ts
import { seconds } from "@agboss/core/units";

await app.close({ timeout: seconds(10) }); // interrupted at 8 s, its bodies awaited until 10 s
```

**SIGTERM / SIGINT.** `createApp(App, { handleSignals: true })` listens for both and calls `app.close()` (a
platform stopping the instance, Ctrl+C); a second signal while it stops interrupts at once. The default is
`false`: a library never takes the process's signals unasked (`@agboss/cli` passes `true`). The listeners are removed when
`close()` finishes, however it was called; when nothing else listens for the signal received, it is
then raised again, so the process ends as it would have without the app. `testWith` never listens.

## `app.checkLiveness()` / `app.checkReadiness()`

The instance's probes (#300) → `HealthReport { status, components, isBusy, isAlive, isReady }`, never a rejection
(`isBusy`: every step slot taken; `isAlive`: not `Unhealthy`; `isReady`: alive and not busy — 200, else 503).
Liveness reads only the instance itself: `Unhealthy` (`stopping`) from `app.close()` on, and when
its recovery loop or pause timers are stuck. Readiness adds one `ping()` per storage component, the model providers' circuit
breakers (open or half-open → `Degraded`), the held executions (`Degraded` while any) and the project's `@HealthCheck`s of `@Application({ healthChecks })`.
The project's server exposes them ([Health checks](Health-checks)).

## `app.readClusterDemand(options?)`

The work of the whole application that needs a live worker, read from its stores (#786) → `ClusterWakeDemand`:
`unleasedRunningRoots`, `unfinishedMoves`, `queuedRoots`, `queuedChildren`, `unleasedRunningChildren`, `dueSchedules`,
`duePauseActions`, `dueHoldActions`, `unfinishedErasures` and their sum `totalWakeDemand`. Above `0` a worker is needed. At `0` an empty pool may stay empty; what a live worker holds is not counted, so a busy pool is not
scaled down on `0` alone.
It speaks for the pool of the build you ask: of the queued roots, those pinned to that build or to none. `{ buildId }` counts only what
needs that build, for the pool of a canary. It covers every tenant and names none. A store that cannot count throws
`StoreError` (`store.deployment-unsupported`) with the method it lacks: it never answers `0` for what it could not read. Every
role may call it. How a pool rests at zero: [Deploying on Kubernetes](Deploying-on-Kubernetes#scaling-a-worker-pool-to-zero).

## `app.listSchedules()` and the calls on a schedule (#1615)

`app.listSchedules()`, `app.pauseSchedule(name, { reason, actor })`, `app.resumeSchedule(name, { catchUp, actor })`,
`app.triggerScheduleNow(name, { idempotencyKey, actor })` and `app.readmitTenant(tenantId, { actor })` control the schedules of the
application from an instance of any role, every tenant's. What each does and refuses: [Schedules](Schedules#what-an-operator-can-do).

## The other calls

| Call                                                                                   | Where it is described                                                                                     |
| -------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `app.enqueue`, `app.enqueueResume`                                                     | [Several instances → Roles and the root queue](Several-instances#roles-and-the-root-queue-1614)           |
| `app.stop`, `app.pause`, `app.unpause` (`unpause` can answer `queued`)                 | [App → cancel](#appcancelthreadid--tenantid-ownerid-), [Several instances → Roles and the root queue](Several-instances#roles-and-the-root-queue-1614) |
| `app.steer`                                                                            | [Pauses → Steering an execution](Pauses#steering-an-execution-appsteer-1529)                              |
| `app.listHeld`, `app.liftHold`, `app.cancelHeld`                                       | [Held executions](Held-executions)                                                                        |
| `app.settleOutboundCall`                                                               | [Several instances](Several-instances)                                                                    |
| `app.eraseData`                                                                        | [Erasure](Erasure)                                                                                        |
| `app.getExecution`, `app.listExecutions`, `app.recordFeedback`, `app.fork`             | [Execution history](Execution-history)                                                                    |
| `app.outboundCallsOf`, `app.pendingOutboundCallsOf`, `app.auditLogOf`                  | [Observability](Observability#outbound-calls-505), [Several instances](Several-instances#the-audit-log-501) |
| `app.reflection`                                                                       | [Observability → Reflection](Observability#reflection-what-the-runs-add-up-to-1664)                       |
| `app.experiments`                                                                      | [Profiles and comparisons](Profiles-and-comparisons)                                                      |
| `app.exportLiveSnapshots`, `app.activateBuild`                                         | [ADR-0043](ADR-0043-Resume-across-a-deployment-is-a-proof-between-two-snapshots)                          |

## Lifecycle hooks

Four hooks, per application instance, for every component the container creates (services,
repositories, providers, tools, handlers, guardrails, observers) — `implements OnInit, OnStart,
OnStop, OnDestroy`, each optional (#261):

| Hook        | When                                                                              | For                                              |
| ----------- | --------------------------------------------------------------------------------- | ------------------------------------------------ |
| `onInit`    | the component is created, its dependencies injected and past their own `onInit`   | opening its own: a connection, a pool, a warm-up |
| `onStart`   | every component is past `onInit`; the app is ready; no `execute` yet              | what needs the whole app: a check, a log line    |
| `onStop`    | `app.close()` (SIGTERM with `handleSignals`): no new executions, running ones go on      | stop taking work, finish its own operations      |
| `onDestroy` | the running executions on this instance have finished, paused or been interrupted | closing connections, releasing resources         |

<!-- snippet-context
import { onStart } from "@agboss/core";
import { Injectable, type OnDestroy, type OnInit, type OnStart, type OnStop } from "@agboss/core";
interface Pool {
  ping(): Promise<void>;
  drain(): Promise<void>;
  end(): Promise<void>;
}
@Injectable()
export class PoolProvider {
  readonly pool: Pool = {
    ping: () => Promise.resolve(),
    drain: () => Promise.resolve(),
    end: () => Promise.resolve(),
  };
}
// @snippet
-->

```ts
@Injectable({ deps: [PoolProvider] })
export class JobIndexService implements OnInit, OnStart, OnStop, OnDestroy {
  constructor(private readonly poolProvider: PoolProvider) {}

  async onInit(): Promise<void> {
    await this.poolProvider.pool.ping(); // no database → the app does not start
  }

  onStart(): void {
    /* the whole app is ready */
  }

  async onStop(): Promise<void> {
    await this.poolProvider.pool.drain();
  }

  async onDestroy(): Promise<void> {
    await this.poolProvider.pool.end();
  }
}
```

- A failing `onInit` / `onStart` → the app does not start: `[di.hook-failed] JobIndexService.onInit
failed: …` (the original as `cause`); the components already past `onInit` get `onDestroy`.
- A failing `onStop` / `onDestroy` → the other hooks still run; the failures are collected into one
  `AggregateError`.
- A store connection may also have `onAbandon(): void` (`OnAbandon`, `@agboss/core/stores`, #954): the
  stop calls it, synchronously, when its end passed with the connection's `onDestroy` still running
  — the stop abandons that hook and returns, so the connection destroys the socket its orderly close
  still holds. It is not called when `onDestroy` returned in time; a throw is dropped.
- Values (`provide(TOKEN, value)`) and test mocks have no hooks. Per-execution work is an observer,
  not a hook. `AfterAssemble` and the run-scoped `OnDestroy` are gone (#261).

## Options

`createApp(Application, options)` takes the external parts; anything not given is the production
default. Infrastructure is not an option: it is listed in `@Application({ providers })`
(`createApp({ stores, pausedRuns })` is gone, #261).

| Option           | Default                                                                                                 |
| ---------------- | ------------------------------------------------------------------------------------------------------- |
| `profile`        | `dev` ([Configuration → Profiles](Configuration#profiles-srcconfig-1318), [Environments](Environments)) |
| `processEnv`     | `process.env` (provider keys, the `env()` / `secret()` variables)                                       |
| `meterProvider`  | none: no metrics ([Metrics](Metrics))                                                                   |
| `tracerProvider` | none: no tracing; a `TracerProvider` or a `TracingAdapter` ([Tracing](Tracing))                         |
| `loggerProvider` | none: log records go to the `Logger` only; an OpenTelemetry `LoggerProvider` or a `LoggingAdapter` ([Observability](Observability)) |
| `role`           | `ExecutionRole.All`: which execution duties this process runs ([Several instances → Roles](Several-instances#roles-and-the-root-queue-1614)) |
| `canary`         | `AGBOSS_CANARY`, else `false` ([ADR-0048](ADR-0048-Online-experiments-auto-rollback-and-build-pinned-canaries)) |
| `handleSignals`  | `false`: no SIGTERM / SIGINT handling (see below)                                                       |

The model gateway, the transports, the clock and the ids are not options: the model providers, the
`Clock` and the `IdGenerator` are listed in `@Application({ providers })`.

`@agboss/core/testing` builds its apps on the internal build path: a scripted gateway, stubbed MCP servers, a test clock,
deterministic ids — on the infrastructure the application lists.
