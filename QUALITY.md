# QUALITY

> Paths below are in `packages/agboss/` (the framework).

Rules the code must satisfy. `make check` enforces what a machine can; the rest is checked in
self-review before every PR.

## Design

- **SRP.** One module = one reason to change. One graph node per file.
- **DRY.** Second copy of logic → extract. Third copy is a defect.
- **Small units.** Files ≤ 200 lines (lint-enforced), functions ≤ 50 lines, cyclomatic
  complexity ≤ 10.
- **Dependency injection over globals.** Models, tools and clients are passed in (factory
  arguments), never imported as singletons. This is what makes graphs testable.
- **Components keep no state (#261).** One container per application instance, one instance per
  class; an execution may continue on another instance after a pause. Read the execution from
  `ExecutionContext`, keep data that outlive a step in the graph state, and caches or deduplication
  in a service over external storage — never `this.x = …` outside the constructor (lint
  `agboss/no-component-state`) and never a `Map<executionId, …>` in a component.
- **Pure core, effectful edges.** Business logic is pure; I/O (LLM, network, fs) sits at the
  boundary behind a small interface.
- **A new runtime subsystem loads lazily (#120 S123 c, #267 S124 d).** What is not needed at import
  time — a subsystem that runs only once an execution reaches it — is loaded with a dynamic
  `import()` on first use, the way tracing, MCP, SQLite and reply reading are (`lazyReplyAnswering`
  in `src/app/resume.ts`); the root import keeps only decorators, types and the small values they
  build. The root import stays under its module budget (`MODULE_BUDGET` = 1,500 in
  `tests/public-api/side-effects.test.ts`) — never raise it to make room: move the new code behind a
  lazy import instead.
- **Names say intent.** `routeToolCall`, not `handle`. Booleans read as questions: `isFinal`,
  `hasToolCalls`. Full words; kept abbreviations: DTO, PII, MCP, RAG, JSON, CSV, CLI, URL, ID, API
  (and `id`, `url`, `llm` in code).
- **Naming grammar (#127)** for every public name: kind as the suffix (`MainRouter`,
  `CoderAgent`; DTOs are noun pairs — `FileRead` → `FileContent`), when + what for moments
  (`BeforeToolCallJudge`), `max…` for one limit and a `limits` object for several, enums for closed
  sets, one field name per meaning, `…Of` for getting something for a component,
  `<verb>(what).on(target)` for attaching, `…Repository` for storage contracts, values with units
  (`usd()`, `seconds()`), `override…` only for replacing what is inherited.
- **Example code before spec.** A new decorator or parameter enters a spec only after example code
  using it is agreed.
- **Refactor while green.** Only after tests pass; never mix refactor and behaviour change in
  one commit.

## Types — the code is fully typed

Types are documentation that the compiler checks. A reader must understand **what a variable
holds from its type**, not guess it from the name.

- **Every domain concept has a named type.** Object shapes → `interface`; unions, function
  types, mapped types → `type`. No anonymous object types in exported signatures, no
  `Record<string, unknown>` / `object` / bare `string` where a domain type exists.
  - ✗ `function run(cfg: { key: string; m: string }): Promise<string>`
  - ✓ `function run(config: ModelConfig): Promise<AgentAnswer>`
- **Generics for reusable abstractions.** Nodes, tool wrappers, result types, repositories,
  retry helpers are generic with constraints (`<TState extends object>`) — not copy-pasted per
  type and not widened to `unknown`. With more than one parameter, name them: `TState`,
  `TUpdate`, `TInput`, `TOutput`. See `src/graph/types.ts`.
- **Branded types for primitives that can be confused**: IDs, model slugs, thread ids, amounts.
  `type ModelId = Brand<string, "ModelId">` (`src/types/brand.ts`). The brand is applied once,
  at the validated boundary.
- **Discriminated unions for variants and outcomes**:
  `type ToolOutput<T> = { kind: "ok"; value: T } | { kind: "error"; error: ToolError }`.
  `switch` over `kind` is exhaustive (default branch assigns to `never`).
- **One source per shape — derive, don't duplicate**: a DTO class is its own type; inside the
  framework `z.infer<typeof Schema>`, `typeof FlowState.State`, `ReturnType`, `Parameters`,
  `Pick` / `Omit`.
- **Immutable by default**: `readonly` fields and `ReadonlyArray` for data; `as const` for
  literal tables.
- **Compiler settings are the floor**: `strict` + `noUncheckedIndexedAccess`. No `any`, no
  non-null `!`, no `as` except at a validated boundary (parsing / branding). Exported functions
  have explicit return types.
- **Data crossing a tool or MCP boundary are DTO classes** (`@agboss/core/dto`): one field
  decorator per field, plain data, validated by the framework at the boundary (tool arguments and
  results, MCP server tools, workflow start input). Workflows never write zod.
- External input the framework parses itself (CLI, config, settings, model JSON output) is
  validated with **zod inside the framework**; inside the system, types are trusted.
- Errors: throw typed `Error` subclasses with context; never swallow. No `console.log` in `src/`.
- The framework logs only through the application's `Logger` (#261, `FrameworkLog`: a stable
  `code`, the `executionId` / `tenantId`, time from the `Clock`) — never `process.emitWarning` or
  the console; it logs the start once and then only problems of the system. What one execution did
  is its trace and its observer events, never the log.

## Agents (LangGraph)

- **The workflow file is the graph.** `@Workflow({ flow: [...] })` is a list of paths —
  `onStart(…)` / `onAgent(…)` / `onRouter(…)` / `onAction(…)` with `.toAgent` / `.toRouter` /
  `.toAction` / `.toFinish`, `.onRoute(…)`, `.toOneOf([…])` and `.onError(…)`
  (CLAUDE.md → The flow: paths); nodes are `@WorkflowStart`, `@Router`, `@Agent`, `@Action`,
  `@WorkflowFinish`. Each node reads its `input` from the path's scope; `.agboss/types.d.ts`
  (`agboss check`) types it.
  Assembly rules run at assembly, before any model call, and report **all** violations at once
  (`ConfigError.GraphRules` with stable codes). A new rule gets a code and a test.
- **Config-driven.** Agents, models, reasoning and caching live in the workflow's components
  (`@Agent`, `@Router`, `@Workflow`), assembled into the config and validated at startup; steps
  live in `@Workflow({ executionLimits: { maxSteps } })` and money in the application's `@Budget`s, not in config.
  Every chat model inherits `defaults.chat`; each router names its own `model` or takes
  `defaults.router.model`; guardrails take `defaults.guardrail.model` (Jev), never the router's —
  `defaults` cascade application → workflow → component (#261). Model choice is config, never code. Reference: Wiki → Configuration.
- **A model call is always bounded (#1462)**: `maxTokens` is a whole number through the cascade (`defaults.models.maxTokens` of the workflow or the application; there is no built-in value and no "model's maximum"), and thinking is `Reasoning.off()` or `Reasoning.on({ budget })` — `[limits.max-tokens-required]`, `[limits.reasoning-unbounded]`.
- **Models come from model providers** (`@ModelProvider({ driver, … })`, `@agboss/core/models`, #151,
  #1313): application infrastructure, an empty class whose driver speaks one protocol; there is no
  built-in provider and no provider is picked by a model's name. A component reaches one through
  `modelProvider` (its own, its workflow's, else `@Application({ modelProvider })`): none anywhere is
  `[model.missing-provider]` at assembly, a kind that does not fit (a chat model on a decisions
  driver) `[model.incompatible-provider]`; reasoning and caching are the provider's, a component may
  override them (`reasoning`, `cache`). Cache markers and
  every other provider-specific request field are set in one place, the provider's wire form
  (`toWireRequest`) — no provider-specific request code outside `src/models` / `src/llm`.
- **Provider policies are the provider's** (#266): `retryPolicy` is the only place backoff is set
  (a sleeping retry holds no slot); `rateLimitPolicy` and `circuitBreakerPolicy` keep their shared
  state — slots, per-minute windows, the 429 pause, the open breaker — in the application's
  `RateLimitRepository`, never in process memory, and read the time from its `Clock`.
- **Settings must fit their models**: checked against the provider's capabilities at startup and
  by `agboss gate check --models` (in `make check`), all problems at once; nothing is silently substituted.
- **Prompts are files first** (#1347): `prompt` is a `PromptSource` — a path to a `.prompt.md` file
  (`./`, `../` or `/`), `inline("…")` or `` inline`…` `` (the common indentation is removed), or a list of those; a
  bare string that is no path does not compile (`[prompt.bare-text]` for a JavaScript caller).
- **Prompts are checked at assembly** (#199): every agent, router and route prompt is read
  and its `{{variables}}` checked against `promptVariables` —
  `[prompt.unknown-variable] file:line …`, `[prompt.missing-file]`, all at once, also by
  `agboss check`; what a node reads comes in its input message, never as `{{input.…}}`
  (`[prompt.input-in-instructions]`). `promptVersion` hashes the rendered texts, never file paths.
- **Routers are isolated** (`src/routers`): input is plain text + options, output is a
  `RouteOutcome` union (`decided` | `failed`); they import only `config`, `finops`, `llm`, and the
  rest of the code imports them only via `src/routers/index.ts` — ESLint-enforced. Routers are
  tested on their own (`packages/agboss/tests/routers/`), the graph adapter separately.
- **`@Router` = how + what.** `decidedBy` says who chooses: a model router's `prompt` says how, its
  `routes` what each choice means (`{ prompt, target }`, the text
  required); a code router's `route(input)` (`implements RouterHandler<Self>`) decides by types,
  never by matching text. One `.onRoute(toX(Target)…)` per route in the flow lists exactly those targets
  (`[router.routes-mismatch]`). A route
  **to a workflow finish** is worded as a stop instruction ("Stop and send the answer: …") — worded as
  "the answer is ready", Jev kept sending the turn back to the last agent (#116).
- **A router failure fails the run** unless an `.onError(…)` right after it takes it (#280 S19):
  `StepError.Router` (`step.router` — its model call or its `route()` failed, the cause kept) or
  `StepError.RouterDecision` (`step.router.invalid-decision` — an answer outside its routes, never
  retried). No guessing, no fallback route; its spend is kept.
- **Classification is not generation**: routing, guardrails and detection use a decision model
  (Jev) — calibrated probabilities over fixed options; chat models produce content.
- State is declared once (`src/flow/runtime/state.ts`, `Annotation.Root`; the path's scope in its
  own channel). Nodes are typed with
  `SyncNode` / `AsyncNode<TState, TUpdate>` and return only the keys they own.
- Models are created only behind `ModelGateway` (the registry asks it; the default gateway asks the
  model providers) and injected; tests inject scripted models or fakes through the same gateway.
- Prompts live in `src/prompts/` (agents, graph) and `src/routers/prompts.ts` (routers own their
  prompts to stay isolated). No prompt strings inside nodes.
- Tools: `input` / `output` DTO classes (`*.dto.ts`), tested standalone (`testUnit(Tool, { overrides })`, `@agboss/core/testing`)
  before being wired into a graph. Agents run the framework's own loop (`src/graph/agent-loop/`) —
  no `createAgent`, no middlewares; side-effecting tools pass
  `executionContext.step.idempotencyKey` (`deps: [ExecutionContext]`) to the external service.
- **Bound every loop**: a node's `maxVisits` (required on a node on a cycle —
  `graph.cycle-without-max-visits`), the run's steps limit (`@Workflow({ executionLimits: { maxSteps } })` — visits of
  agents and routers, default (agents + routers) × 3), and LangGraph `recursionLimit` only as a
  safety net far above the steps.

## FinOps

- **Every LLM call is accounted.** Each node that calls a model appends a `UsageRecord`
  (caller, model, tokens, USD) via `recordUsage`. An untracked model call is a defect.
- **Prefer reported cost over estimates**: a provider with `ModelCost.fromResponse()` (OpenRouter,
  Jev) reports each call's exact cost (`costSource: "api"`); otherwise tokens × its price table
  (`ModelCost.fromPrices`, `costSource: "price-table"`). A call with neither fails.
- **Money limits are `@Budget` components** (#261), every one listed in
  `@Application({ budgets })` and written in `src/budgets/`: `@Budget({ name, scope,
period?, workflow?, deps? })` + `implements BudgetHandler` (`maxSpend(): Usd | Promise<Usd>`, no
  parameters — the data come through the constructor: `ExecutionContext`, the project's tenant
  context, a billing service; never the request body). `BudgetScope.Execution` — one full pass of
  `app.execute`, a workflow's own (`workflow: X`) or the default; `BudgetScope.Tenant` /
  `Application` — per `BudgetPeriod.Day | Week | Month` (UTC). Assembly requires an execution budget
  for every workflow (own or the default), a tenant and an application budget, and no duplicates
  (`[budget.*-required]`, `[budget.duplicate-…]`). Steps are `@Workflow({ executionLimits: { maxSteps } })`, visits each
  node's `maxVisits` — counts, never money.
  - `maxSpend()` is read **once per execution**, at its start (in its frame: an injected
    `ExecutionContext` reads it), and kept in its state for the whole execution — a resume and a
    recovery count against the same amounts; the ledger keeps the last one read.
  - The ledger (`CostLedgerRepository`, a store of the application's `@DatabaseStorage`, else the in-memory
    storage — nothing in the home folder; its entries live `ledgerEntriesTtl`) keeps one counter per budget, scope key (the
    application's name, the `tenantId`, the execution's id) and period; every call's cost is added
    to all of the execution's counters while it streams, so a crashed execution's spend still counts.
  - Before the first step every budget is checked: one exhausted **rejects** the execution
    (`LimitError.Budget`, an `onExecutionRejected`; no thread, no record, no call — a refused request leaves no trace). Before every step that can
    spend or reach out (#634: an agent, a router, an action, a child workflow or a recursion's
    level, each branch of a launch, a side path's action) the counters are read again (the
    tenant's other executions count) and every budget is checked; before every model call too.
    Never before a start or a finish (they spend nothing), an undo — a side path's undo action of
    an entry open when the side path was entered too — (it gives money back) or an
    action of the side path that took a limit (the application's reaction to it, and what it
    leads to step by step; its spend counts). Both only on that side path (#656): a launch ends
    it — its branches and what follows its join are checked —, and the same action reached any
    other way (a step of the main path that is also some entry's undo) is checked — and when the
    budget holds such a step back and its `.onError` takes the error, the entry it would have
    closed is undone at once as an undo (#675: the money goes back; never `Failed` for the budget). The first exhausted **fails the execution** — never a quiet stop,
    unless the path's `.onError(LimitError.Budget, …)` takes it — with `budget`, `scope`, `key`,
    `maxSpend`, `spent` and a sentence (`tenant acme spent $40.05 today; tenant-daily-budget allows
$40`). Limit errors are one class per limit, all `LimitError`s: `LimitError.Steps`
    (`workflow`, `maxSteps`, `steps`), `LimitError.Visits`, `LimitError.Budget`.
  - **Model calls are not reserved** (a declared `costPerCall` is, #1843): a budget protects from draining money, it is not exact accounting —
    parallel executions of one tenant may overrun it a little, and a budget is exceeded by at most
    the calls in flight when it was exhausted (their cost is known only after them; with
    `maxTokens` one call is bounded by its ceiling and its reasoning budget), plus (#664) the spend of the
    steps it never holds back — the undos, automatic or a side path's, and the actions of the side
    path that took a limit, step by step (no check bounds what they cost) —, plus, across
    instances, what the steps spend — other trees' and the tree's own on another instance — that
    read the counters before that spend was in the ledger: one write after it was made (#727,
    #732). Within one tree (#338) every call
    is counted the moment it is made — a live tally of the pass (`BudgetMeter.tally`), written to
    the ledger at once and checkpointed only after, nothing twice (#685: the meter's reads and writes never overlap, and
    a remote child's spend, in the ledger before its parent's state, is taken in with a read) — so a branch of a parallel launch sees its
    siblings' spend while they run; a tally that exhausts a budget aborts the in-flight model and
    tool calls of every branch through `executionContext.signal` (an aborted call's partial cost is
    unknown and not recorded), the branches fail with that `LimitError.Budget` and the launch
    with it, into a code-only `.onError(LimitError.Budget, …)`. Other instances see the spend
    through the ledger only. A call that exhausts a budget runs none of the tools its move asks for.
  - `maxSteps` is checked at assembly: `[limits.max-steps-too-low]` (no finish fits in a hand-set
    `maxSteps`, or the default (agents + routers) × 3 cannot hold the worst case of a per-item
    launch — set `maxSteps`), `[limits.branch-exceeds-max-steps]`, `[limits.max-steps-unused]`; a hand-set `maxSteps` below the
    worst case of a flow whose every loop `maxVisits` bounds is the error `[limits.max-steps-below-worst-case]`
    (#643: the run would fail with `LimitError.Steps` before the loop's `.onError(LimitError.Visits, …)` ends it; a warning before 0.1.2, an error since #1455).
  - A provider's fallback (`circuitBreakerPolicy.fallback`) maps each used model to its own
    (`fallbackModels`, checked at startup: `model.unknown-model` / `model.fallback-no-price`);
    a fallback call is sent and recorded as that model, at the fallback's prices.
- **Caching is accounted**: cached input is priced at `cacheReadPerMTok` / `cacheWritePerMTok`
  (fallback: input price); `CostReport.cacheReadTokens` shows how much caching saved.
- **Right-size models**: the cheapest capable model for routing/classification; expensive
  models only for agents that need them; reasoning only where it pays off.
- **Every run returns a `CostReport`** (total, calls, per caller); the CLI prints it. New
  cost-relevant behaviour gets a test asserting the accounting.
- **$0 test suite**: unit tests use fake models; real calls only in `make smoke`.
- Per-call inspection (latency, tokens, prompts): LangSmith tracing via env, no code changes.

## Tests

- **Coverage ≥ 80%** lines / branches / functions / statements (enforced).
- Tests never hit a real LLM or network. The whole application: `testWith(Application)` from
  `@agboss/core/testing` (scripted models, stubbed MCP servers, blocked network, matchers by class);
  units: `FakeListChatModel` / `FakeStreamingChatModel` from `@langchain/core/utils/testing`.
- Compile-time tests: `// @ts-expect-error — <reason>` lines in a `*.test.ts`, checked by `tsc`.
- **No real-time thresholds (#509, #523).** A test never compares real elapsed time with a fixed
  number (`expect(Date.now() - started).toBeLessThan(2000)`, a 300 ms floor): it asserts on the
  `Clock` — a `VirtualClock` it advances — or on the order of events; a "never hangs" bound is the
  test's own timeout. `npm run check:real-time` fails on one; a rewritten timing test is proven with
  `node scripts/flaky-probe.mjs <file> 50` (50/50).
- Real-model checks go to `tests/smoke/` and run only via `make smoke`.
- **A pull request's CI is the light set; the heavy rest runs on main, nightly and on demand** (2026-12-23): a PR runs `static`,
  the unit shards (`tests` unit 1..8), `packages` (cli 1..3, examples), `packages-coverage`, `packed-project`, `a2a-tck`, `changelog-fragments` and the `check` roll-up.
  `engines-floor` (Node 22.16: unit 1..4 and cli), the `faults` shards (1..3) and the merged `coverage` job run on every push to
  main, every night (`ci.yml`'s schedule) and on `gh workflow run ci.yml --ref <branch>`. `check` counts `coverage` and
  `engines-floor` skipped as passed on a PR only. Touching faults or engine-floor code: dispatch `ci.yml` on your branch before the merge.
- **Mutation testing runs on your machine before the merge and in the nightly run, never in a pull request's CI** (#1356):
  before you merge, run `npm run mutation:touched`: the shards your change touches since `origin/main` (a mutated src file,
  a test of the shard, its vitest config or its definition; `-- --base <ref>` takes another base; `scripts/mutation-changed.mjs`
  lists them), each as CI's shard job ran it: the reach check (`scripts/check-mutation-reach.mjs`: a shard's tests must run
  every file it mutates), the incremental Stryker run (its last run's results are kept in `reports/stryker-incremental-<shard>.json`,
  so a second run costs a few minutes), the equivalents gate (`scripts/stryker-equivalents.mjs --report`), and the Timeout check (`scripts/stryker-timeouts.mjs --rerun`). It exits 1 when a shard
  is below 100 % killed or justified, or a mutant is unjustified; with no shard touched it says so and exits 0. Changes to shared
  test helpers (`tests/helpers`, `src/testing`) are not followed: run those shards by hand
  (`MUTATION_SHARD=<shard> npm run test:mutation -w @agboss/core`, or `-w @agboss/cli` for `cli-<shard>`). A cold run in GitHub
  (`mutation-nightly.yml`) is dispatched in batches when merged work has gathered, and with every shard on the release
  head, where it is green. Any branch
  can run chosen shards there: `gh workflow run mutation-nightly.yml --ref <branch> -f shards=a,b`; read the result with
  `gh run view <id> --log` (every shard's survivors and lines no test runs, file:line, in its job summary and the `summary` job).
- Each spec test case → one test. Name tests by behaviour:
  `it("returns a fallback answer when the model output is empty")`.
- Arrange / Act / Assert, one behaviour per test, no logic in tests.
- Required per ticket: happy path, edge cases from the spec, regression for touched behaviour.
- **A suspected flake is probed, never re-run away (#509):**
  `node scripts/flaky-probe.mjs <test file> 50` runs the file 50 times, each cold (its own vitest
  process, `--no-cache`, one worker — `--max-workers <n>` for more), and prints each run's time and `flaky-probe: N/50 passed`; `.github/workflows/flaky-probe.yml` runs the same
  on a CI matrix (`gh workflow run flaky-probe.yml -f file=<test file> -f runs=50`). Fix the cause
  the timings show, not the timeout. A cold first execution loads modules lazily in real time: a
  test that moves the `VirtualClock` in a bounded loop while it runs spends its steps before the
  work reaches the clock — warm the path first in the file's `beforeAll` (one execution to its
  finish), and make the loop fail by name when the work never settles, not hang.
  Wait for background work in real time (`until` in `tests/helpers/until.ts`), never for a count
  of event-loop turns, which a loaded machine spends before slow work is done; a lever that freezes
  runs is disarmed when let go, so a late run does not freeze after the test. Vitest bounds no
  fixture's teardown: `testWith` bounds each app's close in real time (`AppCloseTimeoutError`,
  `test.close-timeout`), and CI's `check` job has a `timeout-minutes` backstop.

## Self-review checklist (before PR)

- [ ] Diff contains only what the issue asks for
- [ ] No file over 200 lines, no function over 50
- [ ] No duplicated logic introduced
- [ ] Every new concept has a named type; no anonymous object types in exported signatures
- [ ] Reusable code is generic, not duplicated per type; confusable primitives are branded
- [ ] Tool and MCP data are DTOs; external input the framework parses is validated
- [ ] No prompt strings in nodes, no real LLM in tests
- [ ] Every new model call records usage; new agents have a price and a prompt
- [ ] Names are intention-revealing; no dead code, no commented-out code
- [ ] Every spec test case has a matching test
