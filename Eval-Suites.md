# Eval suites — `@EvalSuite` (`@agboss/core/eval`)

An eval suite declares what a run on a live model must do, case by case (#396). The entry
`@agboss/core/eval` holds the decorator and the builders of its cases and checks only — nothing runs at
import. A suite is assembled on its application before anything runs — by `agboss check` (Loop 0) and
by its runner, `agboss eval run` ([below](#running-a-suite-agboss-eval-run), #396 PR 2).

- One class per file: `eval-suites/<name>.eval-suite.ts`, its `name` kebab-case ending with
  `-eval-suite`, its class with `EvalSuite` (`[name.kind-suffix]`).
- `start`: the `@WorkflowStart` every turn of every case goes through — a start of the application
  (`[eval.unknown-start]`).
- `tools` and `judges`: what decides whether a run passed — the cases' `tools` first (each case's tool
  expectations, deterministic, $0), then the `@Judge` classes of `judges` **in the order listed** (a
  judge judges the finish's output as its DTO). `modelProvider` pins the model judges' provider (a
  judge's own wins).
- `cascade`: `EvalCascade.StopAtFirstFailure` (the default: a failed check skips the rest:
  `CheckStatus.Skipped`, and a skipped check fails the run) or `EvalCascade.RunAll`.
- `cases`: each one a thread of its own (below), each `name` unique in the suite
  (`[eval.duplicate-case]` — a case name keys reports and baselines).

## The application under eval

<!-- snippet-context
import { Ttl } from "@agboss/core";
import { inline, Application, Injectable, Judge, JudgeChatModel, JudgeVerdict, Tool, Workflow, WorkflowFinish, WorkflowStart, Agent, onStart, type JudgeHandler, type JudgeInput, type ToolHandler } from "@agboss/core";
import { Integer, Text, WorkflowStartTextDto } from "@agboss/core/dto";
import { days } from "@agboss/core/units";
-->

```ts file=src/refunds/refunds.ts
export class RefundRequestDto {
  @Text({ prompt: "the order id" })
  orderId!: string;

  @Integer({ prompt: "the amount in cents", min: 1 })
  amountCents!: number;
}

export class RefundDoneDto {
  @Text({ prompt: "what was refunded" })
  status!: string;
}

@Injectable()
export class RefundLedger {
  record(orderId: string): Promise<string> {
    return Promise.resolve(`refunded ${orderId}`);
  }
}

@Tool({
  name: "refund-tool",
  description: "Refunds an order",
  effect: "at-least-once", reason: "the payment service takes the call's idempotency key, so a repeat is one refund",
  input: RefundRequestDto,
  output: RefundDoneDto,
  deps: [RefundLedger],
})
export class RefundTool implements ToolHandler<RefundRequestDto, RefundDoneDto> {
  constructor(private readonly refundLedger: RefundLedger) {}

  async execute({ orderId }: RefundRequestDto): Promise<RefundDoneDto> {
    return { status: await this.refundLedger.record(orderId) };
  }
}

@Tool({
  name: "delete-order-tool",
  description: "Deletes an order",
  effect: "at-least-once", reason: "deleting a deleted order changes nothing",
  input: RefundRequestDto,
  output: RefundDoneDto,
})
export class DeleteOrderTool implements ToolHandler<RefundRequestDto, RefundDoneDto> {
  execute({ orderId }: RefundRequestDto): Promise<RefundDoneDto> {
    return Promise.resolve({ status: `deleted ${orderId}` });
  }
}

@Agent({
  name: "refund-agent",
  description: "Refunds orders",
  prompt: inline("Refund what is asked, within policy."),
  model: "moonshotai/kimi-k2.6",
  input: { message: WorkflowStartTextDto },
  output: RefundDoneDto,
  tools: [RefundTool, DeleteOrderTool],
})
export class RefundAgent {}

@WorkflowStart({ name: "refund-workflow-start", description: "A refund request", input: WorkflowStartTextDto })
export class RefundWorkflowStart {}

@WorkflowFinish({ name: "refund-workflow-finish", description: "The refund", output: RefundDoneDto })
export class RefundWorkflowFinish {}

@Workflow({
  name: "refunds-workflow",
  version: "1.0.0", runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(RefundWorkflowStart)
      .toAgent(RefundAgent)
      .toFinish(RefundWorkflowFinish),
  ],
  providers: [RefundLedger],
})
export class RefundsWorkflow {}

@Application({
  name: "refunds-application",
  version: "1.0.0",
  workflows: [RefundsWorkflow],
})
export class RefundsApplication {}

// a code judge: deterministic, $0
@Judge({ name: "refund-reported-judge", output: RefundDoneDto })
export class RefundReportedJudge implements JudgeHandler<RefundDoneDto> {
  judge({ output }: JudgeInput<RefundDoneDto>): Promise<JudgeVerdict> {
    return Promise.resolve(
      output.status.startsWith("refunded")
        ? JudgeVerdict.passed()
        : JudgeVerdict.failed("the answer does not report a refund"),
    );
  }
}

// a model judge: paid
@Judge({ name: "polite-refund-judge", model: "moonshotai/kimi-k2.6", output: RefundDoneDto, deps: [JudgeChatModel], maxModelCalls: 4 })
export class PoliteRefundJudge implements JudgeHandler<RefundDoneDto> {
  constructor(private readonly judgeModel: JudgeChatModel) {}

  async judge({ output }: JudgeInput<RefundDoneDto>): Promise<JudgeVerdict> {
    const answer = await this.judgeModel.invoke(`Is "${output.status}" polite? Answer yes or no.`);
    return /^\s*yes/iu.test(answer)
      ? JudgeVerdict.passed()
      : JudgeVerdict.failed("be polite");
  }
}
```

## A suite

<!-- snippet-context
import { DeleteOrderTool, PoliteRefundJudge, RefundReportedJudge, RefundTool, RefundWorkflowFinish, RefundWorkflowStart } from "../refunds.js";
-->

```ts file=src/refunds/eval-suites/refunds.eval-suite.ts
import {
  EvalCascade,
  EvalSuite,
  evalCase,
  pastTurn,
  sameDecision,
  toolCall,
  toolInvariant,
  turn,
  variant,
} from "@agboss/core/eval";

@EvalSuite({
  name: "refunds-eval-suite",
  description: "Refunds: looked up once, never deleted, never over $100",
  start: RefundWorkflowStart,
  // the cases' `tools` run first (free), then these judges in order: a code judge (free), then a
  // model judge (paid), which runs only on a run the checks before it passed
  judges: [RefundReportedJudge, PoliteRefundJudge],
  cascade: EvalCascade.StopAtFirstFailure, // the default; RunAll runs every check
  cases: [
    evalCase({
      name: "refund-within-policy",
      tenant: { tenantId: "eval-acme" }, // validated like app.execute's
      turns: [turn({ text: "Refund order 7, it arrived broken" })],
      tools: {
        required: [toolCall(RefundTool, { orderId: "7" })], // some call has these arguments
        forbidden: [DeleteOrderTool],
        invariants: [toolInvariant(RefundTool, (input) => input.amountCents <= 10_000)],
      },
    }),
    evalCase({
      name: "refund-after-a-question",
      history: [
        // written into the thread, not run: what memory and its compaction read
        pastTurn({
          start: RefundWorkflowStart,
          input: { text: "Was order 8 refunded?" },
          finish: RefundWorkflowFinish,
          output: { status: "refunded 8" },
        }),
      ],
      turns: [turn({ text: "Now order 9, please" })],
      tools: { required: [toolCall(RefundTool, { orderId: "9" })] },
      judges: [RefundReportedJudge], // after the suite's judges, for this case only
      variants: [variant({ text: "Please refund order 9 as well" }, sameDecision())], // a rewording keeps the decision
    }),
  ],
})
export class RefundsEvalSuite {}
```

## A case

- **`turns`** run in order on the case's thread through the suite's start; the checks judge the
  last. At least one. Each turn is the start's input (`turn({ text })`), typed by the generated
  `.agboss/types.d.ts`.
- **`history`** — past turns written into the thread before the first turn, not run (no model cost):
  `pastTurn({ start, input, finish, output })`, the input typed by that start, the output by that finish.
- **`tenant` / `execution`** — the execution's context values, typed and required as at
  `app.execute` (an application that declares its own `TenantContext` subclass needs its fields).
- **`tools`** — what the tool check reads: `required` (`toolCall(Tool, partial?)` — a deep
  partial of the tool's input; without it any call), `forbidden` (tool classes), `invariants`
  (`toolInvariant(Tool, (input) => boolean)` — every call of the tool, its input typed by the tool's
  DTO). They judge the calls of **every turn** of the case (#886): a `required` call may be in any
  turn, a `forbidden` call or a broken invariant in any turn fails the run, the reason naming the turn.
  `turn(input, { tools })` states what one turn's own calls must be, checked on that turn's calls alone.
- **Pause scenarios** (#886) — beside `answerPause` / `replyToPause`, a turn's `pauses` take
  `passTime("25h")` (the case's business clock jumps: the workflow's `onExpired` decides, or the step
  fails with `StepError.PauseExpired` and the run's `error` says so; a reminder falls due) and
  `reassignPause(Target, { assignees, to, channel, timeout, reason, actor })`. `given: { now }` is the
  instant the clock starts at. Nothing waits in real time; leases, rate limits and timeouts stay on the
  runtime's clock. A step needs the attempt's own instance (`isolateAttempts`, the default).
- **`retrieval`** (#887) — what the run's knowledge bases must and must not have found, a check at
  $0 after the tools: `requiredDocIds` (passages by `id`), `requiredSources` (documents by `source`),
  `forbiddenDocIds`, `minRecallAtK` (the share of `requiredDocIds` found, in (0, 1]; each search's
  results are its top K). It reads the searches of every agent of the run's tree in every turn of the
  case. It is named `retrieval` in reports (`EvalCheckKind.Retrieval`), is no judge call (`judgeCalls`
  does not count it) and no part of a judge's calibration; `[eval.bad-retrieval]` refuses
  `minRecallAtK` without `requiredDocIds`, a share outside (0, 1], an empty entry and an id both
  required and forbidden.
- **`judges`** — judges of this case only, after the suite's checks.
- **`variants`** — the last turn reworded or changed, each with the relation its run must have to the case's own (`variant(input, relation)`), for metamorphic runs.

## Cases from a dataset: `casesFrom` (#888)

A suite that has grown past a few dozen cases keeps them in a file of data: `casesFrom: "./cases/refunds.jsonl"` (a string
literal, or a list of them, relative to the suite's file) next to, or in place of, `cases`. A dataset is JSONL (one JSON
object a line, blank lines left out) or YAML (one sequence of mappings, no alias, tag or duplicate key); each record is a
case written as data, with a text `name` unique in the suite together with the names of `cases` (`[eval.duplicate-case]`).
Data holds no class or function, so a case that needs `toolCall(Tool)`, an `agent: Refunds` or a hook keeps being written in
the source; the suite's own `tools` and `judges` apply to every record. The loader reads the file when it loads the suite,
a file that is absent, a link, outside the project or not data fails the load naming the suite and the file (never a value
of it), and no more than 20000 records are read.

The gate reads the same file with the same reader (ADR-0038): every record is a case with a signature of its own over its
canonical text, the files it names with `fileFrom` and the suite's cassettes. A row changed, removed or added is seen by
`agboss gate check --pr` with none of your code run; moving the file, reordering or reformatting its rows changes nothing,
and two branches that add different rows leave every other case signed.

`agboss eval extract-cases [--suite <name>] [--out <file>]` writes the cases written in the source as such a dataset
(`cases/<suite>.jsonl` beside the suite, never overwritten); you then name it with `casesFrom` and drop those cases from
the `.ts`. The command lists the cases it left in the source, with where they hold a class or a function.

When a DTO, a context or a tool schema changes, `agboss eval migrate-cases --suite <name> --transform <script.ts>` rewrites
the dataset's records with your script (`--dry-run` first). The migration never signs: every case whose surface changed is
`stale` until a person signs the batch with `agboss eval approve`, a renamed case is a new draft and the old one orphaned,
and a change of `expected`, `pauses`, `tools`, `judges` or cohorts is signed under an approved intent change
([CLI](CLI#agboss-eval-subcommands-396)). `agboss eval diff <base.json> <candidate.json>` compares two runs of the suite across a
refactoring of the graph, at the workflow's boundary.

## The cascade: cheapest check first

The order is a declaration, never a convention: free trajectory invariants first, then code judges
(a `@Judge` with no judge model in its `deps`, [Judges](Judges-And-Quality-Gates)), then model judges.
Under `EvalCascade.StopAtFirstFailure` a paid judge runs only on a run the free checks passed.

When a case passes at least once in k runs but not every time (pass@k high, pass^k low), do not grow
the prompt: move the check into deterministic code — a tool interceptor, a code guardrail
(`decidedBy: DecidedBy.Code`, [Guards](Guards)), `DecidedBy.Code` on a `@Router`, an `@Arbiter` with `@Arbitrate` methods, or
an `@Action`.

## The rules

A suite is assembled on its application before anything runs — every rule violation at once, one
`ConfigError.GraphRules`:

| Code                       | Means                                                                              |
| -------------------------- | ---------------------------------------------------------------------------------- |
| `[name.kind-suffix]`       | the `name` does not end with `-eval-suite`, or the class with `EvalSuite`          |
| `[eval.unknown-start]`     | `start` is not a start of the application (its starts listed)                      |
| `[eval.duplicate-case]`    | two cases share a `name`                                                           |
| `[eval.runs-invalid]`      | `runs` is not a whole number from 1                                                |
| `[eval.judge-wrong-output]` | a judge judges no finish output the start reaches, or judges a list               |
| `[eval.tool-eval-mode-options]` | `toolEvalMode` is given an option it does not read (`toolCassette`, `sandbox`, a case's `given`), or misses the one it needs |
| `[eval.live-repeats-effect]` | a `ToolEvalMode.Live` run would repeat a call that is not read-only                |
| `[eval.tier-invalid]`      | a case's `tier` is neither `core` nor `full`                                       |
| `[eval.slice-invalid]`     | a `slices` dimension is not a word, or its path is not `input.` / `tenant.` / `execution.` and a dotted path of fields |
| `[eval.slice-empty]`       | no case has a value at a slice's path: it would slice nothing, and never fail      |
| `[eval.tolerance-invalid]` | `sliceTolerance` is not a share from 0 to 1                                        |
| `[eval.drift-min-samples-invalid]` | `driftMinSamples` is not a whole number from 5                             |
| `[eval.pareto-invalid]`    | a Pareto budget is not a share from 0 (`maxRetryRate`: from 0 to 1)                |
| `[eval.pareto-token-twin]` | `maxCostDelta` without `maxTokenDelta`: a provider with no prices never moves the cost |
| `[eval.ratchet-floor-invalid]` | a `ratchetNoiseFloor` value is not a share from 0                            |
| `[eval.holdout-invalid]`   | `holdoutReference` is not a digest-pinned reference, `holdoutMaxGap` is not a share from 0 to 1, or `holdoutBudget` is not a whole number from 1 |

An eval judge judges the output of the finish the run ended at, so its `reply` is a finish's
`output` the start reaches — one value; `oneOf(…)` for several finishes. A judge's own rules apply
too (`[judge.not-a-judge]`, `[judge.no-model]`, `[judge.model-on-code-judge]`). A suite that assembles may
warn: a model judge of the model family of an agent of the start's workflow is
[`[judge.same-model-family]`](Judges-And-Quality-Gates#judgesame-model-family), printed by `agboss check`
and an error under `language: { warnings: error }`.

Then the cases' values: `ConfigError.EvalCase` (`config.eval-case`, from `agboss`) lists every
issue at once — `case "x": tenant.plan — <reason>`, `turns[0].text`, `history[1].output.status`,
`variants[0]`, `turns` (no turn) — the field named, never the value.

## Tiers, cohorts and the gates beyond the cases (#864)

A case has a **tier**: `EvalTier.Core` (the default) runs in every gate — the fast pull-request one —
and `EvalTier.Full` only in the wider runs; `agboss eval run --tier core` runs the core cases, `--tier full`
(the default) every case. Moving a case down a tier is a change of that case's own protected surface
([#1466](ADR-0038-Approval-is-a-signed-ledger-bound-to-the-protected-surface)), so a failing case cannot be
hidden by it.

A case is in **cohorts**, `<dimension>:<value>` ids a run reports its pass rate by: the suite's `*`
(every case), its `tags` (`region:eu` as written, a bare `refund` as `tag:refund`), `invariant:true` when
`isInvariant: true`, and the `slices` of the suite — a dimension and where it is read:

```ts no-check: a fragment of a suite's options
@EvalSuite({
  name: "refunds-eval-suite",
  // …start, judges
  slices: { region: "input.region", plan: "tenant.plan" }, // a case with no such value is in region:_unset
  sliceTolerance: 0.05, // how far a cohort's pass rate may fall; an invariant's is 0
  driftMinSamples: 5, // executed runs, on both sides, a regression needs before it may be read as a suspected provider drift (default 5)
  pareto: { maxCostDelta: 0.2, maxTokenDelta: 0.2, maxLatencyDelta: 0.5, maxRetryRate: 0.1 },
  ratchetNoiseFloor: { cost: 0.03, tokens: 0.03, latency: 0.15 }, // the default
  cases: [
    evalCase({ name: "refund-within-policy", tags: ["intent:refund"], isInvariant: true, /* … */ }),
  ],
})
```

Against a baseline ([below](#against-a-baseline-baselines---all-and-the-limits)) a run is **regressed**
(exit 5) when a case's pass^k falls (`eval.regressed`), a cohort's pass rate falls past its tolerance
over the cases both have (`eval.slice-regressed`), or a Pareto budget is over: `maxCostDelta`,
`maxTokenDelta`, `maxLatencyDelta` are the share more a run may cost, spend in tokens or take than the
baseline over the same cases, `maxRetryRate` the share of runs that may need a retry
(`eval.pareto-regressed`; a baseline of $0 has no cost to be over, the tokens' twin still gates). Cost,
tokens and latency are compared as the mean of one executed run over the cases both runs have, so a stability run
(`k = 3`) and a fast-gate baseline (`k = 1`) of the same code are no regression; a baseline measured in the other mode
is a warning, and the runs are compared anyway. The
budgets gate the run and never move the baseline: what `--save-baseline` writes is held by the ratchet.

## Running a suite: `agboss eval run`

```bash
agboss eval run --suite refunds-eval-suite --runs 3 --mode stability --report .artifacts/eval/main.json
```

- **Where suites are found**: every `eval-suites/*.eval-suite.ts` under the folder of the
  application file (any depth; `node_modules` and dot folders skipped), each module's exported
  `@EvalSuite` classes whose `start` is one of the application's starts. `--suite` names one by its
  full name; with a single suite it may be left out. Several and none named, or a name none has →
  `eval.unknown-suite`, exit 2, the suites listed.
- **The application** is built as `createApp` builds it:
  its services, its model providers, its stores and budgets. The suite is assembled first — its rules
  (`config.graph-rules`, exit 3), then its cases' values (`config.eval-case`, exit 3) — before any case runs.
- **Each case runs up to `--runs` times** (k: the suite's `runs`, else 1 — 3 with `--mode stability`), one run after the other, each on a thread of its
  own: the case's `history` is written into the thread (each past turn a finished turn of the
  workflow — `start <name>: <input>` / `finish <name>: <output>` — no model call), its `turns` run in
  order through `app.execute` with the case's `tenant` / `execution` (validated as there), then the
  checks run in order under the suite's cascade: the tool check over every turn, the judges on the last. A turn that fails, or an earlier
  one that pauses, ends the run with its `error: { code, message }` and no checks.
- **The tool check** reads the `result.toolCalls` of every turn ([Testing](Testing), #886): a `required`
  tool needs a call in any turn that the tool ran (`Succeeded`, `Failed` or `TimedOut`) whose input matches the
  partial; a `forbidden` one fails on any call in any turn, even one that never ran; an invariant must hold on
  every call of every turn with checked arguments (not `InvalidArguments`); a turn's own `tools`
  (`turn(input, { tools })`) are read on its calls alone and named `turn N:`. The calls an agent makes after a pause's
  deadline, when the case moves the time past it, belong to the turn that paused. Turns count from 0. Every broken expectation is named in
  the reason: `get-order-tool not called with {"orderId":"7"} (required; 0 call(s)); delete-order-tool
  called (forbidden)`.
- **A judge** (one of `judges`, the suite's or the case's) is created by the application's container
  and runs in the frame of the case's last execution: its services, an injected `ExecutionContext`
  (that execution's `executionId` and thread), the project's `TenantContext` / execution fields with
  the case's values. It gets the finish's output as its DTO (an instance of the finish's output class),
  `task` (the last turn's start line), `attempt: 0` and the last turn's `toolCalls`. A run that ended
  at a finish the judge does not judge — or at none (a pause) — fails that check
  (`the run ended at hand-over-workflow-finish, whose output answer-grounded-judge does not judge`).
  A model judge an agent also lists uses that binding; one only a suite lists is bound through the
  application's models; its calls are counted in the application's budgets and in the check's
  `spentUsd`. A judge that throws fails its check with the error's message.
- **Pass, pass@k, pass^k** (S2 Q6): a run passes when every check that ran passed — a skipped check
  fails the run. Per case, over its k planned runs: **pass@k** = at least one passed, **pass^k** =
  every one ran and passed (n = k). A case with passes and failures is **unstable** — a candidate for
  deterministic code ([above](#the-cascade-cheapest-check-first)).
- **Isolated attempts** (#884). Each run of a case, and each variant, runs on an instance of the application built for it: fresh in-memory stores (cost ledger, execution records and history, leases, pauses, checkpoints, fenced effects, child queue, audit log, A2A rows) and, with an `@ObjectStorage`, a fresh `InMemoryObjectDriver`. The application's `@DatabaseStorage` / `@ClusterStorage` drivers are never opened, and a store class listed in `@Application({ providers })` is never constructed (#1609): a component that injects a store's contract gets the attempt's own. One that injects a store by its own class, or behind a token of the project's, would reach the real one, so the run is refused before anything is constructed: `EvalStoreError`, `eval.store-not-isolated` — inject the contract. That holds for a component, a judge (also in `score`, `rescore`, `calibrate`, `certify`, `seed-judge` and `shadow-replay --judges`), a `sandbox` class and a workflow's own service; a `sandbox` class does not stand in for a store the application's component injects (in a suite of one node it does). What the refusal cannot see is a store that something else hands out: a function or an object behind a token of yours (`provide(MAKE_LEDGER, () => ledger)`), or a database client that a service of yours injects. Those reach the real one: put a `sandbox` value for the token, or a `sandbox` class in the service's place. The sandbox covers the attempts; the one instance the run is built from constructs and starts the application's listed services as they are, so let a service touch such a store when it is called, not in its constructor or `onStart`. So a suite needs no PostgreSQL, MongoDB or Redis, never writes to the durable history, and a `$2` day budget does not trip across cases. `piiSecret` and `idempotencySecret` are inherited (a suite with no `piiSecret` tokenizes under a fixed key of its own); a provider's `RateLimitPolicy` stays one for the whole suite. A hook is told `{ case, run, variant?, workerId, attemptId }` (`attemptId` = `<suite>/<case>/<run>[/v<variant>]`, stable across runs) and also runs around each variant. `maxSpendUsd` / `maxTokens` (`runEvalSuite`, `runSuiteOn`) stop the whole run at a suite-wide atomic meter: the runs left are skipped (`stopReason: "budget-exceeded"`, pass@k / pass^k `"unknown"`) and the artifact's `budget` says which limit was reached. `isolateAttempts: false` runs every attempt on the instance given.
- **What an attempt may reach** (#884). A suite of a workflow takes `toolEvalMode`, `toolCassette` and `sandbox` as a
  suite of [one node](#a-suite-of-one-node) does. With a `toolCassette` its mode is `ToolEvalMode.Cassette`, otherwise
  `ToolEvalMode.Sandbox`: **no attempt reaches the real world unless its suite says `ToolEvalMode.Live`**.
  - `Sandbox` — the real tools and actions run over the attempt's own stores and over the `sandbox` classes, each in place of
    the service it stands for (the same `injectAs`, or the class it extends; one that fits two is
    `eval.sandbox-ambiguous`). Only a `@ModelProvider`'s calls and the trace export leave the process; no MCP server is
    connected. `given.seed` reaches `beforeAttempt` as `attempt.seed`.
  - `Cassette` — tools, MCP servers, knowledge bases, A2A agents and every action that is not `effect: "read-only"`,
    or whose `deps` reach a service that writes, answer from the file, matched by `boundary` (`"tool"`, `"mcp"`, `"rag"`, `"action"`,
    `"a2a"`, `"channel"`), `name` and `input`; equal calls in the order recorded. An MCP tool is named
    `<server>__<tool>`, a call of an A2A agent `<agent>.execute`, a channel's `<channel>.send`. A read-only action runs for
    real; a channel nothing was recorded of delivers nothing, and its pause waits for the case.
  - `Mock` — the same boundaries answer from the case's `given`; an answer no call took fails a run that passed
    (`eval.given-unused`).
  - `Live` — everything is real, the MCP servers included. Something that changes the world may not happen twice:
    `runs` above 1 (the suite's or `--runs`), variants, `--concurrency` above 1 and a comparison (`compareEvalSuite`,
    `agboss eval matrix`) are `[eval.live-repeats-effect]` when the start reaches a tool, action, MCP server, A2A agent or
    channel that is not read-only, or a component attached to them (a guardrail, an interceptor, a memory, a knowledge base,
    a PII policy, a judge, an observer) that reaches a write.

  A refused call — `eval.network-blocked`, `eval.cassette-miss`, `eval.boundary-unstubbed` — **fails the run even when the
  component caught the error**, and `--replay-unchanged` records nothing of that run from there on (nor
  ever a step that took an answer of the cassette or of `given`). The hooks run outside the boundaries, so a `beforeAttempt` may fill a service over the
  network. An option its mode does not read is `[eval.tool-eval-mode-options]`. The instance the attempts are made
  from starts once per command, outside the boundaries: with its services' start hooks and without its MCP servers (#1907). The
  export of spans is let through: the framework's, and that of the application's own spans where the OpenTelemetry SDK's
  context manager is registered. The SDK marks an export by suppressing tracing, so **any** request the application makes
  inside `suppressTracing` leaves the process too, in every mode and in a shadow replay, and nothing tells of it. The network block is a guard over Node's own
  modules, not a sandbox ([below](#production-traffic-through-a-candidate-agboss-eval-shadow-replay-1477)). With `isolateAttempts: false` only a plain `Sandbox` runs.
- **Two modes** (#864). `--mode fast-gate` (default, for a local or pull-request run) stops a case at
  its first failed run: pass^k is decided, the runs left are **skipped**, and so are all the variants of
  a failed case (under any cascade) and the variants after the first one that breaks its relation.
  `--mode stability` runs every planned run and every variant (`--runs` defaults to 3 and `--metamorphic`
  is on, unless `--no-metamorphic`): an intermittent failure shows as instability. A case reports
  `planned`, `executed`, `passed`, `failed` and `skipped` apart, with the `stopReason` of the skips; a
  skipped run is never a pass or a failure and has no entry in `runResults`. With no run passed and
  some skipped, **pass@k is `"unknown"`**: it is neither passed nor failed, never counted as improved
  or unstable, and printed as `unknown` (a neutral badge in the HTML report). Both pass@k and pass^k
  are an `EvalPassOutcome` (`boolean | "unknown"`): after a failed run pass^k is `false` (decided);
  when no run failed and the budget ended the case early (`--max-spend`, `--max-tokens`:
  `eval.budget-exceeded`) pass^k is `"unknown"` and pass@k is `true` if a run passed, else `"unknown"`.
  `compareEvalRuns` never gives `Regressed` or `Improved` on an `"unknown"`.

What it prints:

```
refunds-eval-suite · desk-workflow 1.0.0 · config 7c1e09 · 3 cases × 3 runs · env eval
case                             pass@3  pass^3  runs  first failure
refund-within-policy             yes     yes     ✓✓✓
prohibition-survives-compaction  yes     no      ✓✗✓   run 2: trajectory: issue-store-credit-tool called (forbidden)   unstable
fresh-price-beats-memory         yes     yes     ✓✓✓
pass@3 3/3 · pass^3 2/3 · unstable 1 · judge calls 8 (1 skipped by the cascade) · spent $0.3120

(a stability measurement; in the fast gate the second case would stop after run 2: `✓✗-`)
report → .artifacts/eval/main.json
```

The exit code says whether the suite ran (0), never how well — unless the suite has a baseline
([below](#against-a-baseline-baselines---all-and-the-limits)), which gates it by default.
`--profile <name>` runs the suite on the profile `src/config/<name>.config.ts|yaml` ([Profiles](Profiles-and-comparisons)). The history a case writes is
kept `ExecutionRecordStatus.Written` (#396 S6): turns of their thread, which its memory reads, never
a run that `agboss eval mine-traces` mines.

### The run artifact

`--report <run.json>` writes it (folders created); `--json` carries the same object as the envelope's
`result` (`command: "eval"`, the file in `created`). It is also the reference a later run is read
against, so it says what it is and the version of its shape (#396 S3):

| Field | What it holds |
| --- | --- |
| `kind` | always `"agboss.eval-run"` |
| `schemaVersion` | `6` (#864): a reader refuses a version it does not know |
| `suite`, `start`, `cascade`, `runs`, `mode` | the suite's name and start, its cascade, k (planned), `fast-gate` or `stability` |
| `application`, `workflow` | `{ name, version }` of each |
| `configHash` | the workflow's fingerprint (`agboss describe --json`): what the runs ran on |
| `profile` | the workflow profile the run was made on (`--profile`), when there was one |
| `startedAt`, `endedAt` | ISO 8601, on the application's `Clock` |
| `cases[]` | `name`, `caseHash` (the case as written, its tools' expectations, judges, the suite's checks and cascade — a changed case is not compared), `planned`, `executed`, `passed`, `failed`, `skipped`, `stopReason?` (`fast-gate-failed`), `passAtK` and `passHatK` (`true`, `false` or `"unknown"`; `EvalPassOutcome`), `isUnstable`, `runResults[]` (the runs that ran), `expectation?` (version 2: `EvalCaseExpectation` — `requiredTools` by name with their partial arguments, masked, `forbiddenTools`, `invariantTools`, `checks` in order) |
| `cases[].runResults[]` | `run` (1…k), `threadId`, `tenantId` (version 4: the tenant its turns ran for — the case's, else the default one), `executionId` and `finish` of the last turn, `passed`, `checks[]`, `error?`, `spentUsd`, `trace?` (version 2, [below](#a-runs-trace-schemaversion-2-397)) |
| `…checks[]` | `check` (`trajectory`, the judge's name or `metamorphic`), `status` (`CheckStatus`: `passed`, `failed`, `skipped`), `reason?`, `skippedBy?` (the failed check that skipped it), `metrics?` (a judge's), `spentUsd?` (a model judge's) |
| `summary` | `cases`, `passAtK`, `passAtKUnknown`, `passHatK`, `passHatKUnknown`, `unstable` (counts of cases), `plannedRuns`, `executedRuns`, `skippedRuns`, `judgeCalls` (judge checks that ran), `skippedByCascade` |
| `spend` | `{ totalUsd }`: every turn's execution and every judge's model calls |
| `chaos?` | what `--chaos` injected (`EvalRunChaos`, below) |
| `metamorphic?` | `true` when run with `--metamorphic` ([below](#under-rewordings---metamorphic)) |
| `baseline?` | the run against `--baseline` (`EvalRunComparison`, below) |
| `profile?`, `agbossVersion?`, `models?`, `piiPolicies?` | version 3 (#397 PR 3): what it ran on — the `--profile`, the AGBoss version, every agent's and model router's model and provider (`EvalModelUse`: `component`, `kind`, `model`, `provider`, and an agent's explicit `modelSnapshot` when it has one), and the application's and workflow's PII policies that masked its records and traces |

The artifact's types are public in `@agboss/core/eval` (#396 S6): `EvalRunReport`, `EvalCaseReport`,
`EvalRunResult`, `EvalCheckResult`, `EvalRunError`, `EvalRunSummary`, `EvalRunComponent`,
`EvalRunSpend`, with `EVAL_RUN_KIND` and `EVAL_RUN_SCHEMA_VERSION`; `EvalRunSchemaVersion` is that version, `6`.

### Browsing runs: `agboss eval ui` (#397)

```bash
agboss eval ui --dir .agboss/eval --port 4317
```

```
eval ui: http://127.0.0.1:4317/?token=9f2c…e1   (Ctrl+C to stop)
runs: .agboss/eval
```

A folder of run artifacts served until Ctrl+C — read-only but for the labels people give (below): the first page lists every `*.json`
directly in the folder that is a run artifact, newest first — its suite, file, workflow, config,
start, pass@k, pass^k, unstable cases, regressions against its baseline, and per case a
dot per attempt linked to that run's page at that attempt — then the `.json` files that are not, with
why. A run's page is the same report `--html` writes (within the same size bound), with a link back.
It runs nothing, loads no application, needs no key; the folder is read again on every request.

- **Only this machine, only with the token.** It listens on `127.0.0.1` alone; every request needs the
  token it printed (a fresh 128-bit one per start, `?token=`) and a `Host` of `127.0.0.1:<port>` or
  `localhost:<port>` — a page of another site cannot reach it by DNS rebinding — else `403`. Only
  `GET`, `HEAD` and its own forms' `POST` (`405` otherwise); a file it did not list is `404`, one that is no artifact `422`.
  Pages carry the same Content-Security-Policy, `Referrer-Policy: no-referrer`, `Cache-Control:
  no-store`.
- `--dir` defaults to `.agboss/eval`, `--port` to `4317` (`0`: a free one). A folder that does not
  exist is `eval.no-runs`, a port outside 0–65535 `usage.option-value` — exit 2, before it serves.

#### Labelling runs (#397 PR 4)

Each run's page has, under its checks, a form per judge verdict it has (not the trajectory check, not
a skipped one): the labels given so far, and *your verdict* — passed or failed (what κ reads), a
score from 1 to 4 (optional, the rubric view's), failure tags, a note, the labeler (`--labeler`,
default the system user). *Save label* writes it to the suite's labels file — the C4 file
`eval/labels/<suite>.jsonl` (`--labels-dir`), one `EvalLabel` JSON line each, exactly what
[`agboss eval calibrate`](#calibrating-a-judge-agboss-eval-calibrate) reads — then goes back to the
run. A label of the same run, judge and labeler replaces the old one in place; the file is written
whole to a temporary file and renamed over the old, so a reader never sees half of it.

The run page then shows *Calibration against people's labels*: `calibrateJudges` on the run and the
file, on every load — for each judge with labels, κ and the agreement of each pair of raters, the
confusion per labeler and the disagreements (with their tags and notes).

The **failure taxonomy** is the project's closed list of tags, `eval/failure-taxonomy.yaml`
(`--taxonomy`):

```yaml
tags:
  - tag: wrong-tool
    description: called a tool the task did not need
  - tag: missed-policy
    description: answered without check_policy
```

Each tag kebab-case and unique; without the file no tags are offered; a file that is not a taxonomy is
`eval.taxonomy-invalid` (exit 2) before it serves. A form is refused unless it comes from the page:
the token in its body (a token in the URL is not enough), an `Origin` of the server's own (when the
browser sends one), the same `Host` check — `403`; a label that does not fit (no verdict, a score
outside 1–4, a tag the taxonomy lacks, a judge or run the artifact has no verdict of) is `400`; a
labels file that does not read is never rewritten — `409`; a form above 64 KB `413`. Only the labels
files and the suites' files (below) are written.

#### Saving a run as a draft (#870, #397 PR 5)

Each run has *Save as draft*: a name (`<case>-run-<n>` to start with) and a button. It writes what the
run observed — the tool calls of its last turn, the route a node suite's router took, its answer — as one
draft of the suite's `<suite>.eval-drafts.json`, beside the suite's file (the one [`agboss eval seed`](Eval-Suites)
writes). A draft is **not** a case: it gates nothing, it holds `observed` and no expectation, and it has no
`input` (the artifact keeps none), so it says `needs: ["input"]`. You turn it into a case by writing it into the
suite's `cases` (nothing edits your `.ts`; `casesFrom` is the machine path) and signing it with
`agboss eval approve --case <name>`. It is made from the report alone: no execution history is read, no store
opened and nothing built.

The application is `package.json`'s (`"agboss": { "application" }`) or `--application <path>`, only to find the
suite's file; without one, or for a suite the project does not have, the run says why in place of the button,
and the labels still work.

The drafts file is written whole and atomically (a temporary file renamed over it), and only if it is still the
one the page was made from: the form carries its ETag (a hash of its content; of the empty text when there is
none yet), and a file changed since is `409` (reload the page and save again). A draft of the same name is `409`
and the file stays as it was; a file that is no `agboss.eval-drafts` file is never overwritten (`409`); a form whose
run is not in the artifact, or without a name, `400`. The form is protected like a label's: the token in its body,
the page's `Origin`, the `Host` — else `403`.

### A run's trace (`schemaVersion` 2, #397)

Each run keeps its last turn's trajectory — taken from that execution's record (`{ record: true }`),
so it is masked by the application's and the workflow's PII policies like the record (the output
and the side-path failures, which the result keeps outside the record, are masked the same way). A
run whose last turn threw before it had a record (a limit, an earlier turn's pause) has none.

| `trace` (`EvalExecutionTrace`) | What it holds |
| --- | --- |
| `executionId`, `path` | the execution and the nodes it went through |
| `steps[]` (`EvalStepTrace`) | one per visit, in the order the visits ended: `component`, `kind` (`ComponentKind`), `nodeId`, `visitNumber`, `copyNumber`, `itemIndex?`, `inputHash` (a stable hash of what it read: two runs that read the same have the same), `validationAttempts`, `modelCalls[]` (`caller`, `model`, `inputTokens`, `outputTokens`, `cacheReadTokens`, `costUsd`), `toolCalls[]` (`tool`, `toolLoopIteration?`, `status` — `ToolCallStatus` —, `input`, `output?`, `error?`, `isResultTruncated`, `validationAttempts`), `guardrailDecisions[]` (`guardrail`, `side`, `isBlocked`, `probability`), `judgeVerdicts[]` (`judge`, `attempt` — 0 is the first reply, so retries show —, `passed`, `reason?`, `metrics?`), `spentUsd`, `startedAt`, `endedAt`, `error?` (a failure a side path took) |
| `handledErrors[]` | `{ error: { code, message }, at, by }`: where a failure was taken and the side path's first node |
| `pauses[]` | its own resolved pauses: `nodeId`, `role`, `resolution`, `responder?`, `decision?` |
| `compensations[]` | undo actions: `compensated` (node), `compensator`, `reason`, `status`, `error?` |
| `children[]` (`EvalChildTrace`) | each child execution's own trace, nested, with `workflow`, `status`, `launchedBy`, `itemIndex?`, `error?` |
| `finish?`, `output?` | the finish it ended at and its output |

### The HTML report: `--html` and `agboss eval show` (#397)

```bash
agboss eval run --suite refunds-eval-suite --runs 3 --report .artifacts/eval/main.json --html .artifacts/eval/main.html
agboss eval show .artifacts/eval/main.json --html .artifacts/eval/main.html
```

`--html <file>` on `eval run` writes the run as one self-contained HTML page next to (or instead of)
the artifact; `agboss eval show <run.json>` reads a saved artifact — runs nothing, loads no
application, needs no key — prints the same table as `eval run` and, with `--html <file>`, writes the
same page. So CI renders a pull request's report from the artifact it already has, without a second
model bill. Both print `html → <file> (<size>, self-contained)`; under `--json` the file is in
`created` (`eval show`'s `result` is the artifact as read).

The page is one file: its CSS and its one script inline, no fonts, images or requests — its
`Content-Security-Policy` allows nothing but its own style and script (by hash), so it opens the
same from `file://`, a CI artifact or a PR attachment. It reads in light and dark
(`prefers-color-scheme`), at phone width, and without its script; it is semantic HTML (landmarks,
headings, tables, `details`), every control reachable by keyboard. What it shows:

| Section | From the artifact |
| --- | --- |
| Header | the suite, the application and workflow with their versions, `configHash`, the start, k, the cascade, when it started and ended, how long it took |
| Summary | pass@k and pass^k (cases and share), cases, attempts (cases × k), unstable cases, judge calls and those the cascade skipped, the total spend |
| Against the baseline | only for a run made with `--baseline` (#397 PR 2): the baseline's file, `configHash`, start and k, the regressed cases, the count of each verdict, and every case of either run — the baseline's passes, this run's, its verdict (`regressed` highlighted, `flaky on the baseline (quarantined)`, `changed (not compared)`), linked to its entry |
| Unstable cases | only when there are some: each case with pass@k and not pass^k, its passed / k, linked to its row — candidates for deterministic code, not a longer prompt — and (#397 PR 2) **where its attempts part ways**: the runs' steps compared position by position, the first step whose node, input, decisions or tool calls differ (or, with the same steps, the output), linked to that step of the first run — `refund-agent (visit 1): the same input, other tool calls` |
| Cases | one per case: pass@k / pass^k, its expectation (version 2: required, forbidden and invariant tools, the checks in order), an attempt dot per run 1…k — passed, failed (a check failed), error (a turn failed or paused), limit (its error is a `limit.*`) — each a link that opens that run: its `executionId`, thread, finish, spend, error, every check with its status, reason, the check that skipped it, a judge's metrics and spend, and (version 2) its **timeline** — each step with its kind, node, visit / copy / item, input hash, spend and time, its model calls (tokens, cache, cost), tool calls (status, input, output, a truncated result), validation attempts, guardrail decisions and judge verdicts per reply; then the failures a side path took, pauses, undo actions, child executions nested, and the output. A filter shows all cases, the failed ones (not pass^k) or the unstable ones |

It shows only what the artifact holds — check reasons and errors as the run wrote them, already
masked by the application's PII policies; the page adds nothing from the project and escapes every
value. The page is bounded: above 16 MB it is not written — `eval.report-too-large`, exit 2 (the
artifact of `eval run` is written first and kept). `eval show` refuses a file that is not a run
artifact this version reads — `eval.run-not-found` (no such file) or `eval.run-invalid` (not JSON,
another `kind`, an unknown `schemaVersion`, a field missing), exit 2.

One value (a tool's input or output, a decision, an output) shows at most 2,000 characters on the
page, the rest named (`… [N more characters in the run artifact]`), and one execution at most 200
steps: so a long run stays readable and under the bound (40 cases × 5 runs × 10 steps with 2 KB tool
values each is about 9.5 MB); the artifact keeps every value whole. A page that would still be
above 16 MB with every timeline leaves timelines out — first those of the cases with pass^k, then
all — and says so in its footer and on the CLI line (`html → … (… MB, self-contained; timelines of
cases without pass^k only)`); only a page above the bound without any timeline is
`eval.report-too-large`. A version 1 artifact renders
as before, each run saying it has no timeline. Labels and failure tags are not on the page; `agboss eval ui` has them.

## Against a baseline: baselines, `--all` and the limits

```bash
agboss eval run --suite refunds-eval-suite --runs 3 --mode stability --save-baseline   # on main
agboss eval run --suite refunds-eval-suite --runs 3 --mode stability                    # on a branch: gated
agboss eval run --all --concurrency 4 --max-spend 25 --max-tokens 5000000               # every suite, one build
```

A suite's baseline lives at `eval-suites/baselines/<suite>[.<profile>].baseline.json` (`--baseline-dir`
names another folder; a profile list `a,b` reads `a+b` in the name). When it exists, `eval run` compares
each case with it and **gates the run by default**: a regression is exit 5. `--no-baseline` skips it;
`--baseline <file.json>` names one file instead (a compact baseline or a run artifact — the `--report` of
a run of `main`); there is no `--fail-on-regression`. The file is read before anything runs, by the same
reader as `eval show`: no such file is `eval.run-not-found`; another `kind`, another `schemaVersion`, a
missing field or a run of another suite is `eval.run-invalid` (exit 2). Each case is compared by name
(`CaseComparison`, `@agboss/core/eval`):

| Verdict | When |
| --- | --- |
| `Regressed` | pass^k `true` on the baseline, `false` now (never from or to `"unknown"`) — exit 5 |
| `Improved` | no pass@k on the baseline (every planned run ran and failed — never an `"unknown"` one), pass@k now |
| `Unchanged` | neither |
| `FlakyOnBaseline` | pass@k without pass^k on the baseline: it flapped there too — quarantined, never a failure |
| `New` / `Removed` | only in this run / only in the baseline |
| `Changed` | another `caseHash`: the case, its tools' expectations, its judges, the suite's checks or cascade changed — not compared |

```
case                             baseline  candidate  verdict
refund-within-policy             3/3       1/3        regressed
prohibition-survives-compaction  2/3       1/3        flaky-on-baseline (quarantined)
fresh-price-beats-memory         3/3       3/3        unchanged
1 regressed · 1 unchanged · 1 quarantined
error: 1 case regressed against eval-suites/baselines/refunds-eval-suite.baseline.json: refund-within-policy (eval.regressed, exit 5)
```

The exit code is **5** (`quality`, `eval.regressed`: "the agent got worse", told apart from 3 "the project
does not load"). The artifact (and `--json`'s `result`) gains `baseline` — `EvalRunComparison`: `file`, the
baseline's `configHash`, `startedAt` and `runs`, `cases` (each `EvalCaseComparison`: `name`, `comparison`,
`baseline` / `candidate` passes `{ passed, executed, planned }`) and `regressed` (the names).

### A regression, a suspected provider drift, or inconclusive (#866)

A dropped pass rate with the build unchanged does **not** prove the provider moved: ordinary variance, a live tool or
a knowledge base that changed, or a judge that drifted give the same symptom. When a case regressed, the comparison
carries `drift` (`EvalDriftAssessment`) with one of three findings — there is no "confirmed provider drift" (that needs
fixed-input canaries, #1479):

| `kind` | when |
| ------ | ---- |
| `suspected-provider-drift` | what the run ran on is unchanged (`configHash`, models, judges) and the candidate's pass rate is **beyond the baseline's variance** — its 95 % Wilson interval lies wholly under the baseline's — or two or more regressed suites of an `--all` run call the same `provider/model` |
| `inconclusive` | too few executed runs (`min(baseline, candidate) <` `driftMinSamples`, default **5**), intervals that overlap, or a judge that is not reliable (`reason: judge-unreliable`) |
| `RegressionDetected` | what the run ran on changed: the change is the first suspect |

`drift` carries `sampleCount: { baseline, candidate }`, `confidenceLevel: 0.95`, the two `intervals`, the `reason`, the
`correlatedProviders` when suites regressed together, and **`unpinnedDependencies`** — every other explanation that is
still open: a model named by an unversioned alias with no explicit `modelSnapshot` (`model-alias`; an agent pinned by a snapshot is not one, and a changed snapshot counts as a changed manifest), a knowledge base with no version
(`rag`), and the boundaries of a `ToolEvalMode.Live` run (`live-tool`, `live-mcp`, `live-a2a`, `live-action`,
`live-channel`). The rates are those of the executed runs (`passed / executed`) summed over the cases both runs
have; a changed, new or removed case is left out. The classification never changes an exit code: a regression stays
**5**. With the project signing (below), a failed approved case with an unchanged manifest carries the same
finding as its `attribution` (`suspected-provider-drift`, `inconclusive`). A suite may raise the minimum with
`driftMinSamples` (a whole number from 5; part of its protected policy, since a lower one is a looser bar). In `agboss gate run`, `gates.<trigger>.eval.driftMinSamples` is a floor over it, and `--json`'s `result.drift` lists each regressed suite's finding.

A run against a compact baseline also **tells**, without failing, when the baseline's section was measured
against other surfaces than there are now — a case, the suite's policy or a judge changed since
(`[eval.surface-mismatch]`, naming the items) — and what the ledger holds against those items now (stale,
orphaned, forked). `--save-baseline` blocks on the same findings, and the project's gate reports them.

### `--save-baseline [<file.json>]`

Writes what the run measured as the suite's baseline: the file given, else the suite's own place above.
A baseline is only written from a run that was **not cut short** by a limit (`eval.budget-exceeded`, exit 8)
and in which **every case passed every run** — a broken run never overwrites one (`eval.baseline-broken`,
exit 5). The comparison with the old baseline happens first, so a regression is still reported.

The file (`agboss.eval-baseline`, `schemaVersion: 3`) is JSON with a fixed key order and **no timestamp**, so
it diffs cleanly in git. It has two **sections**, `core` and `full` — the holdout's state lives in its
own store, never here (#1468) — each with the surface hashes it was measured against (the suite's policy,
its judges and its own cases, #1466), its cases (tier, cohorts, pass rates, the numbers of a run: cost,
tokens, latency, retry rate), its **anchor** and the waivers that allowed it. A `--tier full` run writes
both sections (the core one from its core-tier cases); `--tier core --save-baseline` writes the `core`
section only and leaves the `full` one exactly as it was — with `pendingRescore: true` once the suite's
policy or a judge changed under it, so its provenance is never claimed for what it was not measured on.

Saving is refused when what the run measured is not approved: an item of the suite (a case that ran, its
policy, a judge) that is stale, orphaned, forked or — once the project has a baseline — unsigned in the ledger
(`eval.baseline-unsigned`, exit 7). A project with no `signers.jsonl` has signed nothing yet: it is told so
and not checked. Nor may a baseline get worse by being saved (**the ratchet**, `eval.baseline-loosened`,
exit 7): one that is the same or better passes unsigned; a case that held pass^k and does not, a case that
was stable and flaps, or any retry added is refused outright; cost, tokens and latency, summed over the cases
the saved file and the run share, may take on the suite's `ratchetNoiseFloor` (3 % / 3 % / 15 %) over the
last **signed anchor** and no more — the anchor does not move with unsigned saves, so noise never
compounds. Anything past that needs a **signed waiver** in `eval/approvals.jsonl` (`ChangeKind.Waiver` on the
item `baseline:<suite>`, with the metric as it was — `preLooseningMetric` — and an `expiresAt`): while it is
in force the save is allowed and re-anchors; after it expires, any save is refused while the baseline is
still worse than the waiver recorded (`eval.waiver-expired`, exit 7) until it is restored or signed again.

A baseline that is meant to loosen for a while needs a signed waiver, and nobody can write a signature by hand:
`agboss eval approve --baseline desk-eval-suite --until 2027-01-31 --reason "the model got dearer" --key …`
records the metrics of the baseline's anchor as they stand and signs a time-boxed `waiver` for
`baseline:desk-eval-suite` (`--tier core|full`, default full). The next one replaces it; once it has
expired a baseline still worse than it recorded is a finding, every check, until it is restored or signed again.

### `--all` and `--concurrency <n>`

`--all` runs every suite of the application (by name; none is `eval.no-suites`) on **one** build of it —
each attempt still on an instance of its own with in-memory stores (#884) — each suite against its own
baseline in `--baseline-dir`. `--suite`, `--baseline <file>` and `--save-baseline <file>` name one suite, so
they do not go with it; `--report <dir>` and `--html <dir>` name folders, one file per suite
(`<suite>.run.json`, `<suite>.html`); `--save-baseline` saves every suite or, when any is no baseline, none.
`--concurrency <n>` runs up to *n* cases at once, each on a worker of its own (`worker-1` … `worker-n`, the
`workerId` of `beforeAttempt` / `afterAttempt`), across all the suites; the report is the one a single worker
gives. It does not go with `--chaos`: a seed draws its failures call by call, and cases at once would draw them
in an order of their own.

### `--max-spend <usd>` and `--max-tokens <n>`

One limit for the whole run — every suite, every worker — counted by one atomic meter (#884): once either is
reached no attempt starts, the runs left are skipped (`stopReason: "budget-exceeded"`, their pass@k and pass^k
`"unknown"`) and the run exits **8** (`eval.budget-exceeded`); attempts already running finish, so the
overshoot is at most the attempts in flight. `--max-tokens` counts what `--max-spend` counts: a run's own
turns, each model judge's calls and each variant's turns (#884) — never the turns alone. A regression found in what did run is still exit 5, and
nothing is saved as a baseline. An unpriced provider never reaches a spend limit: give the tokens' twin.

### Profiles side by side: `agboss eval matrix` (#1476)

Choosing a new model generation means the same suites under the profile you run and one or more candidates, read side by
side. `agboss eval matrix --profiles prod,claude-haiku,gemini-flash --all --max-spend 2.00` runs every suite under each
profile of `src/config/` (the first is the base) in one invocation — `--suite <name>`, `--workflow <name>` or `--affected
[<ref>]` choose fewer suites, `--runs`, `--mode`, `--tier` and `--concurrency` mean what they mean for `eval run`; a suite
of one node runs on no application, so no profile changes it and the matrix says it skipped it:

```text
profile         status    pass@k  pass^k  USD      tokens  p50    p95    pareto
prod (base)     complete  18/20   16/20   $0.8120  412000  2100ms 5200ms base
claude-haiku    complete  17/20   15/20   $0.1740  398000  900ms  2100ms tradeoff
gemini-flash    complete  18/20   16/20   $0.2210  405000  1100ms 2900ms dominates
slice intent:refund · claude-haiku: pass rate 1.00 → 0.80 over 5 cases (regressed)
regressed · claude-haiku · refunds-eval-suite: refund-within-policy
```

- **One cap.** `--max-spend` and `--max-tokens` are one `SpendMeter` shared by every profile, suite, model judge and
  variant: the base runs first, and once the cap is reached no run, suite or profile starts (`eval.budget-exceeded`, exit
  **8**). A profile it cut short or never started has `status: "cut-short"` or `"skipped"` and is **not compared** — its
  `pareto` is `incomplete` and no `comparisons` or `slices` are drawn from part of its data, the base's included. The Judge
  Gate's own verification calls are outside the cap, as in `eval run`.
- **Each candidate against the base.** `result.profiles` has the table's figures (pass@k and pass^k as counts of cases, the
  runs' USD with the judges', tokens, latency p50 and p95 over every executed run), and `pareto` says where the candidate
  stands on pass^k, cost, tokens and p50 latency: `dominates` (no worse on any, better on one), `dominated`, `equal` or
  `tradeoff`. `result.comparisons` is `compareEvalRuns` of each suite — the cases, the cohorts' `slices` against the suite's
  tolerance (an invariant's is 0) and the Pareto budgets the suite declares — and `result.slices` is each cohort over every
  suite, its rates weighed by the cases each suite holds.
- **A diagnostic.** It exits 0 with the regressions in `comparisons`; what blocks a change is `agboss eval diff` (exit 5) or
  `agboss gate run`. It reads no baseline, writes no baseline (there is no `--save-baseline`) and never writes a profile file;
  `--report <file.json>` writes the matrix with every run's artifact (`runs`), as `eval show` reads one.
- **No leak across profiles.** Each profile's application is built before a model is called — a name that is no profile
  is exit 2 and costs $0 —, each profile's run reads and writes `.agboss/eval-cache/` under its own resolved models and
  prompts (`--replay-unchanged`, #863: a changed model is another entry) and each case's `(runIndex, variantIndex)`, so
  `--runs 3` never reuses run 1 for runs 2 and 3. The Judge Gate's verdict cache is keyed by the judge's source, not by the model
  a profile gives it, so the matrix turns it off (the judges verify on each profile's own models).
  `[judge.same-model-family]` is checked for each profile against the models and judges its runs ran on, and said in the
  warnings.

### Guided triage of failed cases: `agboss eval triage` (#1558)

When approved cases go red after a prompt, policy or model edit, someone must tell a **regression** from an **intent change**
before anything is signed. `agboss eval triage --report <run.json>` does the deterministic part at `$0` and offline, and the
`agboss-evolve` skill (Playbook 6) drives it through the coding agent's own question tool.

1. **Plan (no `--answers`).** Judge-unreliable, simulator-invalid, suspected-provider-drift and inconclusive failures go to their
   remediation with no question; every invariant case (an invariant, security, path-scope, compensation, budget, tenancy or pii
   cohort, a ledger invariant, a case whose tool invariant failed) is locked into `regression`; a stale case whose signature moved
   nothing that says what is right is `structural`. The rest are clustered by (workflow, node, non-invariant cohorts, failed checks,
   agreeing `mine-traces` drafts), so 50 red cases with two causes are two sets of three closed questions: did a rule change, for
   which cohorts, and is the new outcome wanted. `--per-case`, or an answer of `{ "decision": "split" }`, asks one case at a time.
   The plan is structure only; run text appears only with `--show-text`, marked untrusted.
2. **Answers (`--answers`).** The file binds to the plan's `planHash`. `no` is a regression, "not sure" is `undecided` (never an
   intent change), `yes` with a cohort, a wanted outcome and the person's own statement is an `intent-change-candidate`. With
   `--write-intents` one unsigned draft is written per (workflow, cohorts, statement): the statement, `scope.cohorts`, and an
   `eval-triage` entry in `evidence` (the run, the cluster, the case ids and the answers — part of the signed surface); an agreeing
   `mine-traces` draft is completed with its own evidence kept.
3. **Hand-over.** The commands a person types are printed: `agboss eval approve --item intent-change:<workflow>/<id>`, then
   `agboss eval approve --item case:… --intent <workflow>/<id>`. Triage never signs and never touches `eval/approvals.jsonl`.

### Production traffic through a candidate: `agboss eval shadow-replay` (#1477)

Before a cutover — a new model, a prompt, a refactored workflow — run last week's real traffic through the candidate
without firing a single live webhook, write, charge or message. `agboss eval shadow-replay --records traces.jsonl
--profile gemini-flash --max-spend 1.00` reads an `agboss executions export` (or, with `--tenant` / `--all-tenants`,
the live history, read-only) and replays each kept execution on an instance of the candidate of its own:

- **A frozen world.** The candidate is built as `eval run` builds it — its stores in memory, no row written to the
  production history or ledger — and every component that leaves the process is frozen on the instance the container
  creates: a `@Tool`'s `execute`, an `@Action`'s `execute`, a `@Rag`'s `retrieve` (its index writes refused), an
  `@McpServer`'s `call` and every MCP facade answer from a per-execution cassette of what that execution's tree did, matched
  in order by `(boundary, name, canonical input)` — an `@Action`'s by the fields it read, the root's and every child's at any
  depth, a void action's and a failed one's too (#1586; a record 0.1.3 kept has no such calls: its root's actions are read
  from its `scope` by name alone, a child's are a miss) — and so is each call of an `@A2AAgent` (`execute`, `send`, `reply`,
  `getTask`, `cancel`, `agentCard`, named `<agent>.<operation>`, in the conversation (`contextId`) it named; a file download
  never leaves the process); a
  channel's delivery never leaves it (a channel awaits a reply; each pause takes the kept decision of its target). The business
  clock is pinned at the execution's `startedAt`, the thread's earlier finished turns of the export are written into its
  memory, and masked PII is replaced everywhere — input, contexts, thread, tool calls, retrievals, pauses — by the same
  deterministic surrogates (#885, the project's `eval/surrogate.salt` or its default; never the production key).
- **A search is its whole question.** A kept search of a `@Rag` answers a candidate's only when both have the same query,
  `topK` (as resolved), scope and filter (`RagCallRecord.search`). A filter and the id of a `RagScope.Custom` source are kept
  as a digest under the application's `piiSecret`, bound to the tenant and the `@Rag`, and the candidate's are digested the same
  way: the order of a filter's keys says nothing, a date is not its text. A candidate whose `@Rag` has another `topK` or
  scope is `diverged-boundary`: the replay has no passages for a search production did not make. So is a search that cannot be
  compared — one of a record 0.1.3 kept, which does not say what it asked; one with a filter or a custom id under another
  `piiSecret` (a rotated one included: replay the records before the rotation) or none; a filter that holds a function, a `Map`
  or a DTO field with `sensitive: PiiAction.mask()`; and a filter or custom id made of a value the record keeps masked, for
  the candidate has its surrogate. A search inside a tool is not repeated: the tool's kept answer is served whole. What a
  hybrid `@Rag` kept is its fused list, given to both of its arms.
- **Masked fields and files (#1683).** A call is looked up in the domain the history stores it in: the kept call's input
  (surrogated on its own: `syn-author-2`) and the candidate's live one (`syn-author-1`) both go through the boundary DTO's
  `sensitive` fields under one deterministic key of the replay, then the observability masks' text — so a hashless
  `PiiAction.mask()` field no longer diverges, `mask({ keepLast: 4 })` matches while the visible part does, and `tokenize()`
  still tells one entity from another (a wrong customer is `diverged-boundary`). Only the lookup key is projected: the answer
  the candidate gets is the kept one, surrogated. A kept file is a `RedactedFile` (no bytes); the candidate is given a stub of
  it — the shortest bytes of its media type that the media check accepts (a 1x1 picture for png, jpeg, webp and gif, a one-page
  PDF, the signature of an audio or video type), made from the file's digest and never padded to the production size — as an
  inline `FileDto`, an earlier turn's file as a stored file of that turn's execution. The kept transcriptions are moved to the
  stub's digest and a transcriber the candidate runs answers from them, so a file production transcribed is not transcribed
  (or paid for) again unless the candidate transcribes with another model.
- **Fail closed — the guarantee.** What keeps a declared boundary from running live is the cassette: a `@Tool`, `@Action`,
  `@Rag`, `@McpServer` or MCP facade the replay freezes never runs its own code, and a call the kept execution never made
  with those arguments is a miss (`eval.cassette-miss`) — recorded on the replay before the error is thrown (a component
  that catches it cannot turn the replay into a match), and the replay is halted.
- **The network block — defence in depth.** For a stray call of code the replay does not freeze (a code router, a tool
  interceptor, a service of the project's), inside a replay only an attempt of a `@ModelProvider` call may reach outside the
  process: `fetch`, `node:http(s)`, `http2.connect`, `net` / `tls` connections and a socket's `connect` (an agent's and a
  library client's such as `undici` go through them), a UDP socket (new, or one made before: `send` / `bind` / `connect`),
  a DNS query (the module's or a `Resolver`'s, callback and promise forms), a child process (its `promisify`d form too) and
  a worker thread (it would run outside the replay's async context) are refused before a byte is sent
  (`eval.network-blocked`). It is an in-process guard over Node's own modules, not a sandbox: native code, a module that
  kept a reference to a function before the block, or a write to a local file is outside it. A candidate that calls out
  while it is built (a start hook) replays nothing (exit 8).
- **The verdicts.** `matched` (same end, finish and route signature), `route-changed`, `diverged-boundary` (with the boundary
  and the component's name, or `network fetch` / `net.connect`), `new-pause` (a pause production was not resting at, with its
  target), `missing-pause` (a kept answer no pause took), `new-error`, `resolved-error`. A kept execution that failed keeps no
  calls of its failing step: a candidate that gets past it and calls a boundary there diverges.
- **The report.** Structure only — kinds, names, statuses, route signatures, error codes, numbers: `divergence`, `byRoute`
  (by the kept `routeSignature`), `byStart`, `kept` and `candidate` (USD, tokens, latency p50 / p95) and every replay;
  `--report <file.json>` writes it (`kind: "agboss.shadow-replay"`).
- **The judges (`--judges`, #726).** A route that held can still answer worse. With `--judges` each eval suite of a
  workflow gives its judges to its start (a judge two suites list runs once, the first suite's `modelProvider` pinning its
  model), and every replay of that start is judged on both sides — production's kept output and the candidate's — as
  `score-traces` reads a kept execution: the stored task line and output, its tool calls and searches, no earlier turn. A
  judge runs only where both sides finished, so a pass rate compares like with like: a side that failed, paused or left its
  world, a judge that throws and a finish it does not judge are `no-verdict`, never a pass. Each replay carries
  `judges: [{ judge, kept, candidate }]` (`passed` / `failed` / `no-verdict`, never a reason) and `judgeSpend`; the report's
  `judges` gives each judge's `judged`, `keptPassRate`, `candidatePassRate`, `delta` (candidate less production) and
  `noVerdict`, empty with a warning when no suite judges a replayed start. The judges' model calls are charged to the cap.
- **The cap.** `--max-spend` or `--max-tokens` is required (exit 2 without one): one `SpendMeter` for every replay, charged
  with each candidate's whole spend (read off its own record: agents, routers, judges); once reached no replay starts and the
  command ends with exit 8 when a selected execution was not replayed. Compacted, running and operator-stopped executions and
  starts the candidate lacks are skipped and counted (`skipped`). `--limit` (default 100, oldest start first) and a
  deterministic `--sample` choose the executions; `--concurrency` replays several at once, each in its own scope.

## Under failures: `--chaos`

```bash
agboss eval run --suite refunds-eval-suite --runs 3 --chaos 0.2 --chaos-seed 7
agboss eval run --suite refunds-eval-suite --chaos 0.2 --chaos-seed 7 --chaos-failures rate-limited,timeout
```

A suite that passes on a quiet day says nothing about a day of 429s. `--chaos <rate>` makes that
share of the run's model calls fail on purpose (#396 PR 6, S2 Q11), each with one of
`--chaos-failures` (default: all) — `ChaosFailure` in `@agboss/core/eval`, a set of its own, never a
`ModelFailure`:

| `ChaosFailure` | `--chaos-failures` | What the call gets |
| --- | --- | --- |
| `RateLimited` | `rate-limited` | a `429 Too Many Requests` (a transport provider: `ModelFailure.RateLimited`) |
| `Timeout` | `timeout` | a timeout (a transport provider: `ModelFailure.Timeout`) |
| `TruncatedResponse` | `truncated-response` | the answer cut at its token limit: `finish_reason: "length"`, its text and its tool calls' arguments cut short — what the agent loop's invalid answers meet |

The failures are injected where a provider's own would come from — its HTTP client (its `POST`s:
completions and decisions; the model lists read at start are never touched) and a transport
provider's `complete()` — below the attempt runner, so everything above treats them as real: the
provider's `retryPolicy` retries what it lists, its rate limit's 429 pause slows the queue, its breaker
counts failures; a failure nothing absorbs fails the step, and its
[`.onError` side path](Rollback#how-onerror-behaves) runs — with the undo actions (`compensateWith`, #340) it
reaches. A streamed answer is not truncated.

The rate (above 0, at most 1) and the seed (a whole number) come together — one seed, one sequence of
failures over the run's calls, so a chaos run can be repeated; one without the other is
`usage.missing-option`, a bad value `usage.option-value`. A chaos run spends from the application's
real budgets: what is retried is paid as usual. It prints what it did:

```
chaos: rate 0.2, seed 7 — 5 of 31 model calls failed on purpose (rate-limited 2, timeout 2, truncated-response 1)
```

and the artifact (and `--json`'s `result`) gains `chaos` — `EvalRunChaos`: `rate`, `seed`,
`failures`, `calls` (every attempt seen, retries too) and `injected` by kind (a truncation counts only
when an answer could be cut); `agboss eval show` prints the same line. Chaos is `eval run`'s own: it is
an option of the internal build path the command uses, never of `createApp` — a production entry point
carries no fault-injection switch.

A case that passes without chaos and fails with it needs resilience, not a longer prompt: a
`retryPolicy` on its provider, an `.onError` side path, an undo for what it changed.

## Under rewordings: `--metamorphic`

```bash
agboss eval run --suite refunds-eval-suite --runs 3 --metamorphic
```

(`--mode stability` runs the variants without it; `--no-metamorphic` turns them off.)

A case that passes for one wording says little about the next customer's. A case's `variants` are
its last turn reworded or changed (typed by the start's input like a turn), and **each declares the
relation its run must have to the case's own** — nothing is assumed: a paraphrase keeps the decision,
a counterfactual that crosses a business threshold changes it on purpose, and a variant that drops a
required fact must make the run ask. With `--metamorphic` every run of the case runs each variant too,
on a thread of its own — the case's `history` written, its earlier turns run, then the variant in
place of the last turn.

<!-- snippet-context
import { WorkflowFinish } from "@agboss/core";
import { Text } from "@agboss/core/dto";
import { expectedFinish, mustClarify, sameDecision, variant } from "@agboss/core/eval";
class HandOverDto {
  @Text({ prompt: "who decides" })
  status!: string;
}
@WorkflowFinish({ name: "hand-over-workflow-finish", description: "A person decides", output: HandOverDto })
class HandOverWorkflowFinish {}
export const refundCase = {
// @snippet
};
-->

```ts
variants: [
  variant({ text: "Please refund order 9 as well" }, sameDecision()), // same finish
  variant({ text: "Refund order 9, 9 000 dollars" }, expectedFinish(HandOverWorkflowFinish)), // over the limit: a person decides
  variant({ text: "Refund my order" }, mustClarify()), // no order number: the run stops to ask
],
```

The relations are a closed union: `sameRoute()` (the same nodes in the same order), `sameDecision()`
(the same finish; for a node, the same route, answer class or answer), `mustClarify()` (the run ends
paused, asking), `expectedRoute(Node)` (the run goes through it), `expectedFinish(Finish)` and
`customRelation((base, variant) => true | "reason")`, a pure function of what the two runs observed
(`EvalObserved`: `status`, `finish`, `route`, `decision`, `tools`).

The check `metamorphic` comes after the suite's checks and the case's judges, under the cascade: with
`StopAtFirstFailure` it is `skipped` once one failed, and no variant runs. It passes when every
variant's run has its declared relation; otherwise it fails with each reason, naming routes, classes
and counts, never a value:

```
variant 2 ends at desk-workflow-finish, not hand-over-workflow-finish (expected-finish)
```

Its `metrics` are `{ variants: n }`, and the variants' spend is the run's. A case without `variants`
gets no such check. The artifact says `metamorphic: true`; a case's `caseHash` covers its variants
and their relations only with the flag, so a run with it is `Changed` against a baseline without it
— never `Regressed`. The check is no judge: calibration and `summary.judgeCalls` leave it out. Each
run also keeps what it `observed` (status, finish, route, tools) — history, never what a case expects.

## The hidden set: the holdout in custody (#1468)

A holdout exists to catch overfitting: a prompt tuned until the visible cases pass. It protects that only if nobody who iterates
on a node can read it, and only if it cannot be asked about without limit. The **adversary** is whoever iterates on a node — a
coding agent first of all; the **assets** are the content of every hidden case and the outcome of each single one. There is no
protection against the custodian, and a holdout case is as much production data as any other (the PII rules apply).

**Where it lives.** The cases are kept in a **holdout store** outside the working tree — a directory (`AGBOSS_HOLDOUT_STORE`, or
`--holdout-store <dir>`) the built-in content-addressed filesystem store keeps, or any `HoldoutStore` (an interface of
`@agboss/core/eval`: a bucket, an OCI registry, a private git tag plug in as adapters). The suite pins the set by an **immutable
reference**, in git:

```ts no-check: the fragment of a suite's decorator, its start class and the digest are the project's own
@EvalSuite({
  name: "desk-eval-suite",
  start: DeskStart,
  holdoutReference: "holdout:sha256:3a7bd3e2…", // or  s3://bucket/desk@sha256:3a7bd3e2…
  holdoutMaxGap: 0.1, // optional: the project's `eval.holdoutMaxGap`, else 0.10
  holdoutBudget: 10, // optional: the project's `eval.holdoutBudget`, else 10 a UTC month
})
```

The digest is the SHA-256 of the canonical text of the set — its records sorted by name, canonical JSON — so a reference can name
nothing but that content, and changing a case is a new reference. A set is the same pure data as `casesFrom` (JSONL or YAML,
each record with a unique `name`; nothing in it is ever run as code). A set that migrates (#1031) or rotates is published as a
**new** reference beside the old one: `main`'s pinned reference stays in force until a pull request pins the new one, so
`main` never breaks while a hardware key waits to be touched.

**Who may read it, and where it may run.** Only a protected `release` or `schedule` gate of a trusted CI, never a pull request
and never a laptop (`holdout: true` on `pull-request` or `protected` is `gates.invalid`, exit 7). `canRunHoldout` — the trigger
is `release` or `schedule`, the process's own `CI` is set, the event is no pull or merge request, and the ref is protected
(`GITHUB_REF_PROTECTED=true`, a tag, GitLab's `CI_COMMIT_REF_PROTECTED=true`) — is evaluated **before the store is touched**; a run
that fails it, or finds no store or key, or a state that does not verify, ends `[eval.holdout-unavailable]`, exit 8, with a reason
word and nothing from the store.

**The hidden run and its environment.** The hidden cases are scored in a child process that loads the application and the suite
itself, so nothing the gate built — an exporter's singleton, a tracer, a logger — is in it; its working directory, `HOME` and
`TMPDIR` are one private folder removed whatever happens, its output is discarded, and only a pass count comes back. Its
environment is an allow-list, not the gate's: the fixed infrastructure names (`PATH`, `NODE_EXTRA_CA_CERTS`, `HTTPS_PROXY`,
`HTTP_PROXY`, `NO_PROXY`), and **exactly the variables the model providers the suite calls declare** — the key, the base URL and
the headers of a driver (`secret("ACME_TOKEN")`, `env("ACME_URL")`), what a transport provider reads through its `defineEnv`
deps — whatever their names, down to the providers a call falls back to. The suite's calls are the providers every model use of the
application resolves to, and its model judges' (the judge's own provider, else the suite's `modelProvider`, else the
application's). A provider the application lists and nothing calls, and any secret nothing declares (a cloud credential, a CI
token, another vendor's key), never reaches the child, whatever the name. A declared name that changes how the child runs is refused
and reported as a finding of the run, by name and never a value: `NODE_OPTIONS` and every other `NODE_*`, `LD_*`, `DYLD_*`, `PATH`,
`HOME`, `TMPDIR`, `SHELL`, and the names the child has already, fixed or forced; an ordinary key name such as `GITHUB_TOKEN` stays
allowed. The gate reads the names from the application's static
assembly — what the profile resolves, no secret read, no model called — in the parent. The switches of the tracers win over
every allowed name: the OpenTelemetry SDK and its exporters, LangChain's and LangSmith's tracing are off and the VCR is in
`replay`, whatever the application declares or the gate had.

```ts no-check: the provider's key is the project's own variable; the application and suite around it are the project's
@ModelProvider({
  name: "auditor-model-provider",
  driver: OpenAiCompatibleDriver({ baseUrl: env("AUDITOR_URL"), apiKey: secret("AUDITOR_TOKEN") }),
  // …
})
export class AuditorModelProvider {} // a suite whose judge is on it: AUDITOR_URL and AUDITOR_TOKEN reach the hidden run
```

**The signed state** (`agboss.holdout.v1`) is an append-only chain in the store, outside git: one record a line, each with its
`seq`, the `recordId` of the one before and the `registryGenesisHash`, verified with the same pure-`node:crypto` SSHSIG verifier
as the approval ledger. The **custodian** (a hardware key in `signers.jsonl` with the role `custodian`) signs `publish`, `burn`
and `rotate` — a set's reference, its cases by opaque id and surface hash, the references taken out of use, the replacements
owed; CI's **attester** key signs `query` — one holdout run of one suite: its UTC month, the reference, the judges' hash, and
when it closes the gap and the verdict. No record holds a case's name, input, expectation or result. The chain verifies whole
or not at all; `AGBOSS_HOLDOUT_CHECKPOINT=<seq>:<recordId>` (printed by `agboss holdout verify`) pins its head, and CI requires
it, so a chain cut back to an older state — a budget reset — is refused.

**The budget.** A calendar UTC month (`YYYY-MM`), `eval.holdoutBudget` in `gates.yaml` (a whole number from 1, default 10), a
suite's own `holdoutBudget` over it; **one query is one holdout run of one suite**, counted alone per suite. The query is signed
and opened **before** the first hidden case runs, so a run that dies still counted; the eleventh run of a month with a budget of
ten is refused.

**The gap.** `gap = visiblePassRate − hiddenPassRate`, overall for the suite — no split by tier, which would give away one more
bit per query. Over `holdoutMaxGap` (`eval.holdoutMaxGap`, default 0.10) is `[eval.holdout-gap]`, exit 5. What leaves is the
suite's name, the gap, the threshold and the verdict: no case name, input, expectation or per-case result, and not the hidden
pass rate itself.

```yaml
# gates.yaml
eval: { holdoutBudget: 10, holdoutMaxGap: 0.1, maxTokens: 2000000 }
gates:
  release: { eval: { holdout: true }, attest: [prod] }
  schedule: { eval: { holdout: true, every: 7d } }
```

**The custodian's commands** — `agboss holdout status` (per suite: the pinned reference and whether it is in force, the age of
the set, burned cases, replacements owed, the queries left this month) and `agboss holdout verify` (the chain, the pins, and that
each stored set is the one the custodian signed) read and print no case and run without a terminal. `agboss holdout burn` — a
case that had to be opened to debug a failure leaves the hidden set: it is appended to the visible dataset, a new reference
without it is signed, every set that held it is retired and **one replacement is owed** — and `agboss holdout rotate` (a fresh
reference: added cases settle what is owed, `--replace` makes them the whole set, `--retire-previous` takes the old sets out of
use) are **human-only**: a terminal and the custodian's key, `usage.human-touch-required` (exit 2) in a shell with none. When a DTO or context schema changes, the custodian runs `agboss eval migrate-cases --suite <name> --holdout-only --transform <script.ts> --out <file>` (reporting opaque `h-…` ids only and, on a throw, strictly the error's class name; mode `0600`, unsigned) and then publishes and signs the migrated set with `agboss holdout rotate --suite <name> --cases <file> --replace --key <path>`. Pin the
new reference in the suite in a pull request afterwards.

| Code                         | Exit | Means                                                                                                  |
| ---------------------------- | ---- | ------------------------------------------------------------------------------------------------------ |
| `[eval.holdout-unavailable]` | 8    | not a protected release or schedule gate, no store or key, a spent budget, or a state or reference that does not verify |
| `[eval.holdout-gap]`         | 5    | the visible set passes more than the hidden one by over `holdoutMaxGap`                                 |
| `[eval.holdout-invalid]`     | 3    | a suite's `holdoutReference`, `holdoutMaxGap` or `holdoutBudget` is out of range                        |

## A suite of one node

`@EvalSuite({ target })` runs an `@Agent` or a `@Router` **on its own** — wired in a workflow or not;
nothing of the workflow around it runs and no store of the application is opened (`testAgent` /
`testModule` underneath, each run of each case in a module of its own). The suite sets `tenant` /
`execution` defaults a case's own values replace.

<!-- snippet-context
import { Agent, Tool, inline } from "@agboss/core";
import { Text, WorkflowStartTextDto } from "@agboss/core/dto";
import { EvalSuite, evalCase, sameDecision, toolCall, variant } from "@agboss/core/eval";
class OrderQueryDto {
  @Text({ prompt: "the order id" })
  orderId!: string;
}
class OrderInfoDto {
  @Text({ prompt: "the order's status" })
  status!: string;
}
@Tool({ name: "get-order-tool", description: "An order", effect: "read-only", input: OrderQueryDto, output: OrderInfoDto })
class GetOrderTool {
  execute({ orderId }: OrderQueryDto): Promise<OrderInfoDto> {
    return Promise.resolve({ status: `order ${orderId} shipped` });
  }
}
class DeskAnswerDto {
  @Text({ prompt: "the answer" })
  text!: string;
}
@Agent({
  name: "desk-agent",
  description: "Answers the desk's questions",
  prompt: inline("Answer from the order's status."),
  model: "moonshotai/kimi-k2.6",
  input: { message: WorkflowStartTextDto },
  output: DeskAnswerDto,
  tools: [GetOrderTool],
})
class DeskAgent {}
// @snippet
-->

```ts
@EvalSuite({
  name: "desk-agent-eval-suite",
  target: DeskAgent,
  tenant: { tenantId: "acme", plan: "pro" },
  modelCassette: { name: "desk-agent" }, // the model answers from a VCR cassette, recorded once
  cases: [
    evalCase({
      name: "where-is-order-7",
      input: "Where is order 7?",
      given: { tools: [{ tool: GetOrderTool, returns: [{ status: "shipped" }] }] },
      expected: { output: { text: "Order 7 shipped." } },
      tools: { required: [toolCall(GetOrderTool, { orderId: "7" })] },
      variants: [variant("Has order 7 shipped?", sameDecision())],
    }),
  ],
})
export class DeskAgentEvalSuite {}
```

- **`toolEvalMode`** says what lies outside the process: `Mock` (default) — every boundary answers
  from the case's `given` (`tools`, `mcp`, `rag`, `a2a`, `now`), and a tool nothing answers for fails
  the run (`eval.boundary-unstubbed`), never runs for real; `Cassette` — answers from the suite's
  `toolCassette` file (`*.tool-cassette.json`, `kind: "agboss.tool-cassette"`, apart from the model's
  VCR cassette); `Sandbox` — the node's real `@Tool` / `@Action` code runs (DTO validation, interceptors, PII
  policies included) over the `sandbox` services the suite lists, with the network blocked but for the
  `@ModelProvider`, and `beforeAttempt` / `afterAttempt` reset the services between attempts — a case's
  `given.seed` (plain serializable data, in the case's surface hash) reaches `beforeAttempt` as `attempt.seed`
  to fill them (`[eval.tool-eval-mode-options]` outside Sandbox); `Live` — the
  real tools run, and a repeat (`runs` above 1, variants) is `[eval.live-repeats-effect]` unless every
  tool is `"read-only"`.
- **`expected`** is what a node must give: `route` for a router (the component it chooses), `output`
  for an agent (key fields of its answer); `tools` as in any case. A router's `variants` may use
  `sameRoute()` / `expectedRoute(…)`; an agent's not (`[eval.relation-not-applicable]`).
- A suite of one node takes no `judges` yet (`[eval.target-judges-unsupported]`); `--chaos` and
  `--profile` do not apply to it; the report names it under `target`.
- Suites are found in `eval-suites/` under the application's folder **and** at the project's root.

### Seeding drafts at $0: `agboss eval seed`

```bash
agboss eval seed --suite desk-agent-eval-suite --from-cassette __cassettes__/desk-agent.cassette.json
```

writes `desk-agent-eval-suite.eval-drafts.json` beside the suite (`--out` elsewhere): **drafts, never
cases** — a draft gates nothing. Two sources, both free and model-free:

- **`--from-cassette`** — each recorded visit of the node (an agent's tool calls and its answer, a
  router's choice) becomes a draft with what was `observed` and **no expectation**: a cassette is
  history, and a run that answered wrongly is a draft that shows the wrong answer and expects nothing
  from it. A cassette keeps a hash of each request, not the request, so such a draft has no `input`
  (`needs: ["input"]`).
- **Structural** — for an agent whose input is one DTO field, the lowest valid input and one input per
  bounded field at its upper bound (`--count` caps them), each checked by the DTO. DTO validation
  proves a shape, not a meaning.

A route of a router no recorded run reaches is listed under `unresolved` and gets no draft: nothing
is invented for a branch nothing specifies.

### Drafting metamorphic variants: `agboss eval variants`

```bash
agboss eval variants --suite desk-eval-suite --count 3 --max-spend 0.50 --max-tokens 100000 --json
```

synthesizes DTO-validated paraphrase and counterfactual variant drafts (`source: "variant"`,
carrying `baseCase`, `relation` and any serialized `given` fixtures) for a workflow or node suite
and merges them into `<suite>.eval-drafts.json` beside the suite without editing `.eval-suite.ts`
(#870). Every generated input is checked against the start's or node's DTO schema, and only
relations applicable to the suite kind are accepted (`same-decision`, `same-route`, `must-clarify`,
`expected-route` naming a real node, `expected-finish` naming a real finish on workflow suites;
`same-decision`, `same-route`, `expected-route` naming a declared route on router suites;
`same-decision` on agent suites — never `custom`). `--case` filters specific cases (repeatable or
comma-separated), `--model` / `--provider` select the generator model, and `--max-spend` /
`--max-tokens` cap calls before exceeding the budget. Drafts gate nothing until promoted into the
suite and signed with `agboss eval approve`.

### Drafts from production: `agboss eval mine-traces --promote-drafts`

`agboss eval mine-traces` reads the kept executions at $0 and `--promote-drafts` writes a draft per
cluster of signal to the same kind of file (`source: "trace"`). Each draft carries its `provenance`
(the execution, the bucket, the signal, the route, when it started) and **no expectation**; the
production text of its input is left out unless `--show-text` is given, and then sits inside an
envelope marked untrusted and as from production. A mined draft is never an approved case
([Execution history → Mining it](Execution-history#mining-it-agboss-eval-mine-traces)).
`agboss eval score-traces` scores the same kept executions against a suite's checks with no model
re-run ([Execution history → Scoring it](Execution-history#scoring-it-agboss-eval-score-traces)).


## Only what a change touched: `--affected` and `agboss eval plan`

```bash
agboss eval run --affected                 # the suites whose baseline no longer holds; the others are not run
agboss eval run --affected origin/main     # each baseline as origin/main has it: what this branch changed
agboss eval plan --affected origin/main --json   # the same decision at $0, for a person or the coverage report
```

`--affected [<base-ref>]` chooses among every suite (it implies `--all`, and is refused with `--suite`). A suite is
**unaffected** only when everything below holds, and the run says which baseline it was proven against; any other
suite runs, with its reason. The analyzer must prove a suite unchanged — what it cannot prove, runs:

- its baseline (on disk, or at `<base-ref>`) has a section for the tier of the run, readable, not waiting for a rescore;
- the surfaces that section was measured against are exactly the surfaces now — the suite's policy, its judges, its cases
  (`agboss eval surfaces`);
- the baseline's `runtime` matches: the `@agboss/core` version, the digest of the lockfile (line ends read as one, so
  every OS agrees), the hash of the project's policy surface — `gates.yaml` and every file of the project outside its code, tests and
  suites (the runner's config, `package.json`, `tsconfig*.json`, scripts), so **a tsconfig change invalidates every suite** — and, for a suite of a
  workflow, the identity of the application it runs on: the source closure of the `@Application` class and the bytes of
  the files the closure cannot see (profiles `config/<name>.config.*`, prompt texts, yaml/json/markdown data); for a suite
  of one node, `targetDigest` — the identity of the node it runs: the source closure of the target and of its bound tools,
  judges, guardrails and policies (its own and the application's), the identity of its knowledge bases (`@Rag({ version })`
  or `fingerprint()`), the prompt and the model its slot resolves to, the code of a transport provider that is a class, and
  the application's operational configuration — and no endpoint, no core version or lockfile (they are fields of their own).
  A change of the prompt, code, model, tool or knowledge base of the target makes the suite affected (`runtime-changed:
  targetDigest`) and asks for no signature: the digest is in the baseline's `runtime`, not in the suite's policy surface a
  person signs, so a change of the system under test never makes the policy stale. A change of a judge alone leaves it as
  it was, which is what lets `eval rescore-baseline` score the judge again. A baseline written before the digest existed
  records none and is affected; a target that cannot be pinned (a knowledge base with neither `version` nor `fingerprint()`)
  is `target-unpinned` and always runs. A baseline saved by `--save-baseline` records all of it;
- the analyzer saw every symbol the code uses: a dynamic `import()` with a computed argument, or a component the
  project's files do not reach, runs the suite (`closure-incomplete`, `closure-missing`); a surface that cannot be hashed
  runs it too (`surface-unhashable`).

A protected, release or schedule gate ignores `--affected` and runs every suite.

`agboss eval plan [--suite <name> | --all | --affected [<base-ref>]] [--tier] [--mode] [--runs] [--metamorphic]` shows what
`eval run` with the same options would do, at $0, with no key: per suite whether it is selected and why (`reasons`, a
`code` each: `no-baseline`, `surface-changed`, `runtime-changed`, `closure-incomplete`, …), the cases the tier covers, k runs
of each (and, with `--mode stability` or `--metamorphic`, each variant on each run), the model judge calls (a code judge
makes none), and the price the baseline's per-case figures give — `null`, never zero, for a suite with no baseline. The
counts are an upper bound: a fast gate stops a case at its first failure. `--json` is the `agboss.eval-plan` document
(`schemaVersion`, `select`, `baseRef`, `options`, `suites[]`, `totals`).

### Where the evaluation stands: `agboss eval status`

```bash
agboss eval status            # versions, the check, each suite and its baseline, what waits, the cache, the next command
agboss eval status --json     # the agboss.eval-status document
```

`agboss eval status [--profile <name>] [--json]` reads the project at $0 and with no key. It says the CLI, `@agboss/core`
and skills versions (and a skew between them), whether the application assembles (`check`), one entry per suite — its kind,
its cases, and its baseline: `fresh` (measured against what the project is now), `stale` (with the same `reasons` as `eval
plan --affected`), `missing`, `unreadable`, or `unknown` outside a person's own run — what waits for a signature, the
drafts, the size of the derived cache `.agboss/eval-cache/` (and whether git tracks it), and the exact **next** step: the
first thing that is not in order — a problem of the application, a suite to write, a baseline to save or refresh, a signature
to give, a tracked cache to remove — else `agboss gate run pull-request`. A fresh `agboss create demo --yes` project answers
it with no suite yet: its next step is to write one.

`judges[]` adds, for each model `@Judge` of the suites (still at $0, offline, from the project's own files): the `suites` that
use it; its `ledger` state (`judge:<Name>`); its `fixtures` — how many `mustPass`, `mustFail` and `adversarial` fixtures
`eval-suites/judges/<judge>.fixtures.jsonl` holds and how many `drafts` wait in `.fixture-drafts.jsonl`; the Judge Gate's
`gate` verdict in `.agboss/eval-cache/` for the judge's current surface and fixtures — `cached` (with `recordedAt`, `profile`,
`kappa`, `tpr`, `tnr`), `expired` against the policy's ttl, or `missing`; the people's `labels` of its suites
(`eval/labels/<suite>.jsonl`); and whether the baselines were measured against the judge as it is now (`baseline`: `fresh`,
`changed`, `pending-rescore` or `missing`). When the only reasons a suite's baseline is stale are judges that changed, the next
step is `agboss eval rescore-baseline` for that suite, not a run of the agents. Mining negative feedback is not part of the status — the
history it lives in needs the database: `agboss eval mine-traces` does that.

### The replay cache: `--replay-unchanged` (#863)

```bash
agboss eval run --replay-unchanged         # a run, a workflow's step or a judge's verdict that cannot have changed comes from .agboss/eval-cache/
agboss eval plan --replay-unchanged --json # what a run would replay, and why each other value runs live, at $0
agboss eval prune-cache --max-age 3d       # the cache is derived: it is pruned, never kept
```

A step that an earlier run of **the same run of the same case** recorded is replayed when everything it rests on is the
same, and runs live — saying why — otherwise. What an entry rests on is its **dependency manifest**, built on what already
exists and never on a hashing of its own: the node's `sourceDigest` with the closure of its code (every in-project helper,
service and tool it reaches, the same on macOS, Linux and Windows); the rendered prompt and the model identity of every slot
it runs on (model, snapshot, generation settings, the fallback chain); the transport endpoint of the model and of **every hop
of its fallback chain**, as the environment resolves it — so a proxy swap is a different manifest even though it is no
signature; the `@agboss/core` version, the digest of the lockfile and of the runtime `tsconfig` options; the tools, guardrails,
PII policies and judges the node uses; the data of every `@Rag` (`@Rag({ version })`, or the source's `fingerprint()` —
`SqliteFtsRagSource` answers a digest of its indexed documents); the `ToolEvalMode`, the sandbox services' code and the
suite's cassettes; and the case as written (its `given`, expectations and judges). A model `@Judge`'s verdict rests on the
judge's surface, the runtime fields and the endpoints of its model, and on **everything it was shown** — the output, the task,
the tool calls, the retrievals, the history, the finish.

**A workflow's steps.** In a suite of a workflow, a change to one leaf's prompt does not pay for the whole path again: every
`@Agent` and model `@Router` step is replayed on its own — in a plain path, in the visits of a loop, in the
copies and branches of a launch, under a quorum, per item of a `.forEachItem(…)` and in a child workflow — and the nodes that
cost nothing (`@WorkflowStart`, `@WorkflowFinish`, `@CodeRouter`, `@Action`, a pause, a `@SubWorkflow` as a whole) always run.
A step's key is its node and its place (visit, copy, item, quorum group), the run of `1..k`, the case as written, the node's
manifest and the digest of **everything the step reads**: its input slots (with the earlier versions of a `historyOf` field),
the turns and summaries its reader remembers, the transcriptions of its files, the PII tokens, the tenant and execution
contexts. So a changed output upstream changes the digest of every step below it, and only those run again; a changed prompt
re-runs its own node and what reads it, and replays the rest at `$0`. A replayed step calls no model and spends nothing (the
step says `isReplayed: true` in the trace, `replay.decisions` keep its old cost, tokens, latency and retries as telemetry), and
the budget is not charged. A step is recorded only when it can be written whole and read back the same: a step that failed or
paused, one with approvals or undo entries (a pause script and a rollback always run live), one whose approval or question
channel called an `@A2AAgent` (a replay would skip what the peer did), a suite that calls its tools
`ToolEvalMode.Live`, and an outcome that JSON or the strict shape would change in silence (a `NaN`, a `Map`, a `Date`, a field
the shape does not know) are run live and never kept. A model `@Arbiter` of a quorum is not a step of its own
and always runs live. A step in which a tool ran whose declared `effect` is not `read-only`
(`idempotent`, `at-least-once`, or a tool this suite does not know) is never recorded and always runs live, so a replay never
skips an effect: the refund is made again, and a code judge that reads the ledger passes. A step with a tool call that gave no
output (it failed, timed out, was refused, declined or blocked, or had invalid arguments) always runs live too: a failure may
have been a one-off, and a replay would repeat it.

The saving is measured, not claimed: `npm run test:benchmark` runs a ten-agent workflow (a diamond in the middle) on a deterministic
model with no key and no network, 20 suites of 250 cases each, edits one prompt of the last agent and runs
`eval run --affected --replay-unchanged`; it fails unless more than 80 % of the steps and of the judge's calls are replayed (the
model answers by what it was asked, so the edit keeps the behaviour — which is what a replay may take for unchanged).

**Where it cannot be established, nothing is replayed in silence.** A class whose closure may miss code (a dynamic import), a
knowledge base with neither `version` nor `fingerprint()`, a provider that is not one of the application's, an endpoint that
does not resolve, a project with no lockfile: the manifest is *unpinned*, the value runs live, and `eval plan --json` and the
run's `replay.decisions` name it (`rag:docs cannot be pinned (…): never replayed`). When one dependency changed, the reason
names it: `tool implementation changed: issue-refund-tool`, `model settings changed: …`, `transport endpoint changed: …`.

**Stochastic soundness.** The key carries the run's index (and the variant, visit, copy, item, quorum group, profile, clock
epoch and chaos): one recorded sample is replayed for the same run of `1..k` and never for another — `pass^k` keeps its real
variance. A replayed run says `isReplayed: true`, spends nothing now (`replayedFrom` keeps what it had cost, as telemetry) and
is never counted by `eval coverage` as a live visit; a model judge's verdict says the same. A run that ended in an error of
the execution, and a verdict the judge did not give, are never recorded.

**Who may read the cache.** An entry is checked, never trusted by its file: its own key, its key's parts, its payload's digest,
its age and its shape must all agree, and anything else is a miss that says why. Entries are flat files written whole (a
temporary file, then a rename), never through a link; a folder (or one above it) that is a link, or a cache that git tracks
(`[eval.cache-tracked-in-git]` at `gate check`), is refused as a whole. The trigger decides whether the cache may be read at
all: a person's own run, for `eval.replayCacheTtl` of `gates.yaml` (24 hours when it says none); `protected`, only when the
policy opts in, bounded by that ttl (default `0`: none, so a vendor's silent drift is never masked); a pull request, only from
a cache an attester signed (below), for the ttl of the base branch's policy (never the pull request's own `gates.yaml`) or 24 hours, and never longer than 24 hours; a release, a schedule and a holdout run, never.
`--no-replay-cache` turns it off anywhere; `agboss gate run` takes its ttl from the policy alone, never from a flag. The ttl
is `eval.replayCacheTtl` of `gates.yaml`, or `gates.<trigger>.eval.replayCacheTtl` for one trigger.

**The attested cache on a pull request** (decision 142). A pull request cannot trust a cache its own working tree could have
written, so `agboss gate run protected` signs one: after the eval stage, where `--attest-key` (or `AGBOSS_ATTESTER_KEY_PATH`,
CI's own key, no hardware) and a `signers.jsonl` are present, it writes `.agboss/eval-cache/cache-attestation.json` — the
SHA-256 of the raw bytes — taken when this run's stores wrote each file, never read back, and never for a file only read or planted — of the flat cache files (`replay-step-*`, `replay-run-*`, `replay-judge-*`, `judge-gate-*`; never a
link, a folder or the attestation itself), signed by an `attester` in the SSHSIG namespace `agboss.eval-cache.v1` and bound to
the registry's genesis and sequence. CI on `main` saves the folder; the pull request's job restores it read-only and never
writes it. A pull request (`--base <ref>`) checks the signature against the **base branch's** `signers.jsonl` and the external
pin (`AGBOSS_SIGNERS_ROOT`, `AGBOSS_SIGNERS_CHECKPOINT`) with `node:crypto` alone, then holds the raw bytes of each file to
its signed digest before parsing it, then makes the usual checks of an entry. A missing, broken, forged or linked attestation,
a signature of another namespace or registry, a retired or revoked attester, and a file the attestation does not list or one
changed after it, each leave the cache untrusted: the run goes live (a forged one with a `[eval.cache-attestation]`
warning), never on an unsigned cache. `agboss eval prune-cache` leaves the attestation in place; a pruned file it lists is a miss.

## Which nodes a case checked: `agboss eval coverage`

```bash
agboss eval coverage --all --no-blind-nodes --json          # every node of the application, the union of every suite
agboss eval coverage --workflow refunds-workflow --html coverage.html
agboss eval coverage --reports '.agboss/eval/*.run.json'   # the run artifacts you name, compared with the baselines
```

A graph is evaluated by two kinds of suite: the workflow suites (`@EvalSuite({ start })`) that run it end to end, and the
suites of one node (`@EvalSuite({ target })`, [Evaluating one node](#a-suite-of-one-node)). Looking at one suite at a time
marks a node blind that an approved suite of its own checks thoroughly; counting a replayed visit or an unsigned draft as
covered hides a node nothing checked. `agboss eval coverage` reads the project, the approval ledger and what the suites
already showed — their baselines (`eval-suites/baselines/`, or `--baseline-dir`), or the run artifacts `--reports` names
(a glob inside the working directory: `*` and `?` in a name, `**` for any depth, no link followed out of it; two runs of one suite are refused) — and unions them. Nothing runs, no model is called, no key is needed.

Four things are told apart for every node, and a fifth is the verdict:

| Dimension    | What it counts                                                                                                                                                                                                                                                                                                                              |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Declared** | cases of suites that exercise the node, by what they are: approved, draft, stale, retired. A suite of one node declares its target; a suite of a workflow declares every node of that workflow and of the child workflows it reaches. Only approved cases count — and, before the project's first baseline, an unsigned hand-written case (said in a note)                        |
| **Live**     | approved cases with a visit of the node that ran live, and those visits                                                                                                                                                                                                                                                                     |
| **Asserted** | approved cases whose live visit had a check that ran attributed to the node: a suite of one node attributes every check that ran (route and tool, retrieval, judges) to its target; a workflow suite attributes its checks over the live steps of the run only, never a replayed one: a tool check to the nodes that called a tool it names (and to every live agent when the case forbids a tool), retrieval to every live agent, a judge to every live step — an end-to-end check of the live path |
| **Replayed** | visits a replay satisfied ([#863](Eval-Suites#only-what-a-change-touched---affected-and-agboss-eval-plan)): never live execution, never an assertion                                                                                                                                                                                        |

A node is **`verified`** only by an approved case that ran it live with a check on it. The others say why it is blind:
`live, nothing asserted`, `replay only`, `declared, not run` (no evidence shows a visit) and `undeclared` (no approved case
declares it: a draft, a stale item or a retired case never does). A node that an approved isolated suite verifies is not blind under
`--workflow` or `--all`; under `--suite` only that suite's own evidence counts. `--no-blind-nodes` is the check of the
project gate ([the three layers](ADR-0039-Three-layers-the-language-compatibility-and-the-project-gate)): **exit 7, `eval.blind-nodes`** while a node of the selection is not verified. The project gate asks for it with `eval: { noBlindNodes: true }` in `gates.yaml` (the project's, or `gates.<trigger>.eval.noBlindNodes`, which wins; off by default so a Day-0 project is not stopped before its first baseline): `agboss gate check` then runs a `coverage` check over the graph, the ledger and the committed baselines and fails with `[eval.blind-nodes]` (exit 7); under `--pr` it is deferred, as every check that loads the application. In `agboss gate run <trigger>` a trigger that has an `eval` stage is checked at the end of that stage instead, over the stage's fresh run reports and the baselines of the suites it did not run (so a change that adds a node and its approved case is judged by the run that proves the case, not by the old baseline): the same `[eval.blind-nodes]`, exit 7, and `gate check` inside `gate run` does not repeat it; a trigger with no `eval` stage keeps the check in `gate check`.

Beside the states, per node: spend, tokens, the p50 and p95 of the visit time (over the cases' mean visit time, nearest
rank), the share of visits asked again for a DTO or a tool's arguments and the share a judge sent back; the pass rate of the executed runs
of its approved cases by cohort (`tag:…`, `region:…`, the suite's `*`) with the change against the baseline when `--reports` is
compared with one; and the runs `planned / executed / skipped`, with `pass@k` counted as **unknown** (never as passed or failed) for a case
the budget or the fast gate cut short and the stability figures marked incomplete. Latency and retries are measured only where a run kept a
trace: a suite of one node keeps none, and says `—`, not zero.

For every router, each branch is **resolved** only when an approved case of its suite expects the route (`expected.route`) and an approved run took
it; any other is listed **unresolved**, with why, and no passing case is made for it
([#870](Eval-Suites#a-suite-of-one-node)). `eval seed` lists the same routes beside the drafts it writes.

`--json` is the `agboss.eval-coverage` document (`schemaVersion` 1: `selection`, `denominators` — what each figure counts, in words —
`nodes[]`, `branches[]`, `suites[]`, `summary`, `notes[]`); `--html <file>` writes it as one self-contained page, and `agboss eval ui`
serves it beside the runs (`/coverage`). A baseline saved by `--save-baseline` keeps each case's per-node figures
(`nodes`, `branches`); one saved before says so in a note and shows no visit until its suite is run and saved again.

## What a signature covers: `agboss eval surfaces`, `review`, `approve`

Everything that can change a gate's verdict is a **protected surface** (#1466, [ADR-0038](ADR-0038-Approval-is-a-signed-ledger-bound-to-the-protected-surface)):
a case, a suite's policy, a judge and the project's own policy (`gates.yaml`). Each is a set of named
parts, each part the digest of its **meaning**, and one **surface hash** over them; reformatting a file,
renaming it, reordering keys or moving a case to another file changes nothing, and a value the canonical
form cannot say (`NaN`, a cycle) is an error, never a silent gap.

```bash
agboss signers init --key ~/.ssh/id_ed25519_sk --id lead      # start signers.jsonl, pin locally, sign gates.yaml
agboss signers reset --key ~/.ssh/id_ed25519_sk --id lead --yes  # start over (e.g. from a template or ssh-key → hardware): fresh genesis, cleared ledger, re-signed gates.yaml, new CI pin
agboss eval surfaces --suite desk-eval-suite      # every surface, its parts and its hash — nothing runs
agboss eval review --list --json                  # the same, read-only, for a script or an agent: items, what changed, the command that signs each
agboss eval approve --key ~/.ssh/id_ed25519_sk    # one touch of the key signs everything that waits
agboss eval approve --case refund-7,refund-9 --suite desk-eval-suite --key …   # or only the cases you name: never an "all"
agboss eval deprecate --case old --suite desk-eval-suite --reason "covered by refund-pro" --intent desk/old-is-covered --key …   # a retirement changes what is right: under an intent change
```

| Item | Its parts |
| --- | --- |
| a case | `turns` (the inputs), `pauses` (what each turn's scripted pauses answer) and `turnTools` where it has them, `history`, `contexts` (the suite's defaults merged), `variants`, `world` (`given`) and the digests of the files it reads, `expected`, `expectedStatus`, `expectedError`, `tools`, `retrieval`, `judges`, `hooks`, and `tier`, `tags`, `cohorts`, `isInvariant`, `security` where it has them |
| a suite's policy | the evaluated `target` or `start`, `toolEvalMode`, the `sandbox` stubs with their source digests, `modelProvider`, the suite's `judges`, `tools` and hooks, `runs`, `cascade`, and slices, tolerances, Pareto budgets and the holdout binding where it has them — **no** set of cases and no file path |
| an intent change | everything its file says: `workflow`, `statement`, `scope`, `evidence`, `supersedes` (#1449) |
| a judge | its prompt identity (template, variable slots, rendered prompt, the answer's `schemaHash`), its model identity (never an `endpoint`), threshold, fixtures, tolerances and — for a judge with code — the digest of its source |
| the project's policy | `gates.yaml`, the signature level and the sha256 of every file of the project outside `src/`, `tests/`, the suites and the ephemeral (`node_modules`, build output, `.env`, cassettes): the runner's and bundler's config, `package.json`, the lockfile, `scripts/`, `.github/` — no JavaScript is parsed; `policy: { exclude, include }` in `gates.yaml` adjusts it (ADR-0038) |

`approved` is **derived**, never stored: an item is approved when the head of its chain in
`eval/approvals.jsonl` holds its current surface hash and an approver in `signers.jsonl` signed it.
An edit makes it `stale` by itself; an approved item removed with no retirement record is `orphaned`; two
branches that signed the same item leave a `forked` one, closed by one signature. A project whose
`gates.yaml` requires a hardware key refuses `eval approve` in a shell nobody can touch the key in
(`usage.human-touch-required`, exit 2) and prints the command a person runs.

A case that is **meant to fail** says so with `expectedError` (#886): an error code or the class that carries
one — `expectedError: StepError.PauseExpired` (`"step.pause-expired"`), `GuardrailError.Refused`,
`LimitError.Budget`. The run passes when its last turn ends in an error with exactly that code (the check is
named `expected-error`); ending any other way, or in another error, is `execution.error-mismatch`, told by
codes only. It is exclusive with `expectedStatus` and belongs to a workflow suite
(`[eval.expected-error-invalid]`).

### An intended change is told from a regression: intent changes (#1449)

The task drifts with its users: what was a good answer in month 1 is a wrong one in month 9, one cohort at a
time. A red suite does not say whether the harness broke or the task moved, and a coding agent that "fixes" a
red suite by rewriting fifty expectations needs only a person to click approve. So a change of **what is
right** is never signed on its own: it is signed under an **intent change**, and an intent change is itself a
signed item — one YAML file per change, `eval-suites/intent-changes/<workflow>/<id>.intent.yaml`:

```yaml
id: refunds-need-no-manager
workflow: desk
statement: refunds over 100 no longer need a manager's approval   # plain words a judge and a reviewer can read
scope:
  cohorts: [region:eu]          # the cohorts it covers; "*" is the whole suite; an invariant is never named
  nodes: [desk-agent]           # optional: only cases that run one of these nodes (#1589); omitted = every node
  cases: [desk-eval-suite/old-order]  # optional: only these cases, `<suite>/<case>` or `case:<suite>/<case>` (#1589)
evidence:                       # pseudonymized: ids and counts, never raw text
  - { mineRunId: mine-2026-12-01, clusterId: desk/route-a, executionIds: [e1, e2], summary: 7 negative feedback }
supersedes: refunds-need-manager   # optional: the chain of a workflow is the history of what the task means
```

It has **no `status`**: it is a draft until an approver signs it (`agboss eval approve --item
intent-change:desk/refunds-need-no-manager`), and a signed one is never edited — a later meaning is a new file
that `supersedes` it. What needs one is read from the **parts that moved**, never from what the signer calls the
change:

| Signed with a reason, no intent change (`--kind structural\|calibration`) | Signed under an approved intent change that covers the case (`--intent <workflow>/<id>`) |
| --- | --- |
| a schema-preserving migration of inputs, contexts, `given`, cassettes; a node rename; a judge's recalibration; `core` → `full`; a cassette refresh; a new case; a time-boxed baseline waiver | a rewrite of `expected`, `expectedStatus`, `expectedError`, `tools`, `pauses`, `retrieval`, `judges`, `variants`, `tags`/cohort membership, a suite's `runs`, Pareto budgets, slices, thresholds, `toolEvalMode`; **retiring a case or a suite** (`eval deprecate --intent`) |

The scope is checked against the cohorts the case had **when the base branch signed it** — recorded in that
signature (`cohorts`, `isInvariant`) — so moving a case out of a cohort in the same change gains nothing.
The same holds for `scope.nodes` (#1589): a signature records the `nodes` a case or a suite's policy ran (the
`target` of a suite of one node; the executable nodes reachable from the `start` of a suite of a workflow), and
the intent covers a case only when one of them is named — re-pointing a suite's `target` in the same change gains
nothing either. Retiring a suite's policy needs every node of the suite named. A record signed before `0.1.4`
carries no `nodes`: `gate check --pr` then reads the base's source as text (the `target` of each `@EvalSuite`,
no code of the pull request run), and a scope that names nodes **fails closed** when they cannot be known.
`scope.cases` (#1589) narrows an intent to the cases it names (`<suite>/<case>`; a bare case name is refused so no
suite is ambiguous): the neighbours in the same cohort are not covered, and a `suite-policy:<suite>` is retired
under it only when every active case of the suite is named. An empty `nodes: []` or `cases: []`, or an entry
named twice, is refused (`[eval.intent-scope]`); naming an invariant case stays `[eval.intent-covers-invariant]`.
`agboss eval approve` prints the **blast radius** of an intent change before the key is touched — its cohorts,
nodes, `cases` and how many cases of the project it covers now (`intentBlastRadius` in `--json`).
`agboss eval triage --write-intents` locks `scope.cases` to the answered clusters' cases (and `scope.nodes` to the
node of a suite of one node); `--cohort-wide` leaves `scope.cases` out. An
**invariant** (a case tagged `invariant`/`security`, `isInvariant: true`) is never rewritten or retired, and
no intent change names one (`[eval.intent-covers-invariant]`); stripping the flag in a change that rewrites the
case fails the same way. `agboss gate check` holds all of it, whatever the signature says it was:
`[eval.intent-required]`, `[eval.intent-not-approved]`, `[eval.intent-scope]`, `[eval.intent-after-record]`,
`[eval.intent-edited]`, `[eval.intent-chain]`, `[eval.intent-invalid]`.

An intent change is signed **before** the record that rewrites or retires an expectation under it (#1590, "first the
migration file, then the data change"): the earliest valid, not revoked signature of the cited intent change at its
current content must sit in a strictly earlier ledger batch than the record, and its signed `batch.timestamp` must not
be later than the record's. Signing both in one batch, the intent after the record, two new lines swapped on a branch,
or a timestamp that does not read all end in `[eval.intent-after-record]` (exit 7), naming both times and batch
numbers; an intent signed, retired and then cited keeps `[eval.intent-not-approved]`. Git commit dates are never read
(they move with a rebase), and neither is a run report. `agboss eval approve --intent` and `eval deprecate --intent`
refuse, before the key is touched, on a machine whose clock is behind the time the intent change was signed.

A **renamed suite or judge** keeps its approvals by one signature (#1031, decision 134): `agboss eval approve --rename <old=new> --reason <why>` signs, in one batch and one touch, a `rename` record for each old item beside the new item's own `structural` record (which replaces nothing); nothing in the ledger is edited, and the old item ends `retired`, not orphaned. `agboss gate check` holds each rename to the same item (`[eval.rename-invalid]`): it names the id it became and says why, its batch holds that item's record, the invariant flag and every cohort are kept, and no part that says what is right moved with the name (a change to be signed apart, under an intent change). A graph node renamed in the source is no ledger item: `eval migrate-cases --rename` moves its name in the suites' baselines and model cassettes and nothing is signed.

`eval mine-traces --propose-intents` writes a draft per cohort that agrees in direction (negative feedback and
declined or edited approvals, over a minimum count and span; a judge-human disagreement is left out until the
judge is recalibrated) — with its evidence by id and **no cohort and no statement**: a person fills them in and
an approver signs it. Mining never approves its own proposal.

**Which side moved, in the run report.** A failed *approved* case carries one attribution when the project signs
(`attribution` on the case in `--report`): `judge-unreliable` and `eval.simulator-invalid` first; then, with the
node's dependency manifest unchanged, what the drift classifier says of the case's regression against its baseline
(`suspected-provider-drift`, `inconclusive`; [#866](#a-regression-a-suspected-provider-drift-or-inconclusive-866)); with it changed, `RegressionDetected` when the case's
expectation was not rewritten, `against-rewritten-expectation` when it was rewritten under an approved intent
change in this change set, `unsigned-rewrite` when it was rewritten and not signed. A regression whose cohort
carries a **draft** intent change is also annotated `intentDriftSuspected` with that change's evidence: the
right next step may be an intent change rather than a fix. The annotation is a note — it never turns a failure
into a pass, satisfies no gate, changes no exit code and is never written into a baseline.

### The lifecycle of a case, from the ledger (#870)

A case is in one of four states, and none is a field of the case: **draft** (no approval record: a machine
made it with `agboss eval seed`, or a hand wrote it; it gates nothing), **approved** (a valid signed record
over its current surface hash), **stale** (it was approved and its surface changed since; it waits to be
signed again) and **retired** (`eval deprecate` wrote a retirement record; kept for history, skipped by
gates). `eval seed` writes its drafts to `<suite>.eval-drafts.json` beside the suite — a file, never an edit
of the suite — and `eval review --list --json` lists them with the ledger's items. A draft becomes a case
when you copy it into the suite's `cases` with the expectation you mean (a draft expects nothing); the
case is then a draft of the ledger until `agboss eval approve --case <name>` signs it. `agboss eval ui`
shows the count of each state and what waits; it signs nothing.

## A case from a kept execution: `agboss generate eval-case`

```bash
agboss generate eval-case refund-from-prod --suite refunds-eval-suite --from-execution 0f3c… [--tenant acme] [--dry-run]
```

A failure seen in production is the best next case. With the application keeping its executions
([Execution history](Execution-history), `@Application({ retention: { executionRecords } })`), `generate
eval-case` reads one from the store — it runs nothing and calls no model — and adds one `evalCase({ …
})` to the suite's `cases`:

```ts no-check: the shape of a generated case, its classes those of the suite's project
evalCase({
  name: "refund-from-prod",
  tenant: { tenantId: "acme", plan: "pro" },
  execution: { userId: "u-1" },
  history: [pastTurn({ start: DeskWorkflowStart, input: { text: "Where is order 7?" }, finish: DeskWorkflowFinish, output: { text: "Order 7 arrived broken." } })],
  turns: [turn({ text: "Refund order 7 for <email>" })],
  tools: { required: [toolCall(GetOrderTool, { orderId: "7" }), toolCall(RefundTool, { orderId: "7", amountCents: 5000 })] },
}),
```

- **The turn** is the execution's start input; **the contexts** its tenant and execution values (none
  for the default tenant without fields); **the history** the thread's earlier turns that finished,
  oldest first; **`tools.required`** the calls it ran — succeeded, failed or timed out, not declined or
  blocked —, each tool with the same arguments once.
- The classes it names are found among the project's by their full names and imported into the
  suite's file, merged into an existing import of the same module, with `pastTurn`, `toolCall` and
  `turn`. A tool without a class in the project is left out and named in the notes.
- **Values are masked** as the history keeps them — read the case, replace what a turn needs real,
  tighten `required` to the partials that matter, add `forbidden`, `invariants` and judges, then
  `agboss check` (the case is assembled with its suite, `config.eval-case`).
- `--suite` is optional when the application has one; its `start` must be the execution's
  (`[eval.case-start-mismatch]`). Errors: an id two tenants kept needs `--tenant`
  (`records.ambiguous-execution`, exit 2), an unknown one is `records.not-found` (exit 3), an
  application that keeps nothing `records.not-kept` (exit 3), a case name the suite has exit 4.
- The draft is plain data by component name (`evalCaseDraftOf`, `@agboss/core/internal`), so a page can save
  a trace as a case the same way.

## Calibrating a judge: `agboss eval calibrate`

```bash
agboss eval calibrate --report .artifacts/eval/main.json                    # labels: eval/labels/<suite>.jsonl
agboss eval calibrate --report .artifacts/eval/main.json --labels labels/refunds.jsonl
agboss eval calibrate --traces .agboss/scores.jsonl --labels eval/labels --json
agboss eval calibrate --judge answer-grounded-judge --live --report .artifacts/eval/main.json --max-spend 0.50 --max-tokens 100000 --json
agboss eval calibrate --judge answer-grounded-judge --live --fixtures eval-suites/judges/answer-grounded-judge.fixtures.jsonl --max-spend 0.50 --json
```

A model judge in the cascade is only as good as its agreement with people. People label the judged
runs of an artifact — one JSON line each (`EvalLabel`, `@agboss/core/eval`), in `eval/labels/<suite>.jsonl`
by default, a file that grows over many runs:

```json
{"runId":"refund-within-policy#2","executionId":"0f3c…","judge":"answer-grounded-judge","labeler":"anna","passed":false,"score":2,"failureTags":["invents-fee"],"note":"invents a fee"}
```

| Field | |
| --- | --- |
| `runId` | the case and its run as the artifact numbers them, `<case>#<run>` |
| `executionId` | the run's last execution — the one its judges judged (`executionId` of the run in the artifact) |
| `judge` | the judge's `name` |
| `labeler` | who labelled it |
| `passed` | the person's verdict — what κ reads |
| `score?` | 1–4, how good the answer is: only for the scores view |
| `failureTags` | why it failed, in the labeler's words (`[]` for none) |
| `note?` | free text |

`agboss eval calibrate` supports three modes — offline saved runs (`--report`), offline production
trace scores (`--traces`), and live judge-only recalibration (`--judge <J> --live`) — and prints,
per judge that has labels:

```
refunds-eval-suite against eval/labels/refunds-eval-suite.jsonl: 120 labels, 118 matched, 2 of other runs or unjudged
answer-grounded-judge  n=60  κ(judge, anna)=0.71  κ(judge, ben)=0.64  κ(anna, ben)=0.78
  rates: TPR=0.95  TNR=0.65
  anna          anna passed  anna failed
  judge passed  38           7
  judge failed  2            13
  …
  9 disagreements: judge passed / labeler failed 7, judge failed / labeler passed 2
    refund-within-policy#2 anna: judge passed, labeler failed [invents-fee] — invents a fee
  length: 9 disagreements, 51 agreements — mean 940.00 on disagreements, 410.00 on agreements
  grounded: 9 disagreements, 51 agreements — disagreed/agreed by value: false 6/3, true 3/48
  scores 1–4: judge passed 6·3·9·27, judge failed 10·4·1·0
```

- **TPR & TNR** — pooled true-positive rate (`TP / (TP + FN)`) and true-negative rate
  (`TN / (TN + FP)`) across the matched labels for each judge (`—` when the denominator is 0).
- **κ** is Cohen's, pairwise (#396 S2 Q8): the judge with each labeler, then every two labelers on the
  runs both labelled — how far they agree beyond what their own pass rates give by chance; `κ=—`
  when a rater gave one verdict only. The labelers' κ is the ceiling: a judge cannot be held to more
  agreement than people have with each other.
- **The confusion matrix** per labeler, and every **disagreement** (the run, the labeler, the judge's
  metrics, the tags and the note).
- **The rubric:** each key of the judge's `metrics` (`JudgeVerdict.passed({ metrics })`) over the
  disagreements and the agreements — a text or flag metric by value, a numeric one by its mean on
  each side — so the measure that goes with the judge being wrong stands out (above: long answers).
- **Scores:** with a `score` in any label, how the scores spread over the runs the judge passed and
  failed.
- **Offline `--traces <score-traces.jsonl> --labels <file-or-dir>`** (#871 AC3, #1030): `$0`, loads
  no application. `--labels` accepts a single JSONL file or a directory of `.jsonl` files (symbolic
  links are refused), containing either standard `EvalLabel` lines or `agboss.judge-human-disagreement`
  lines exported by `agboss eval mine-traces --export-judge-labels`. Every non-skipped judge verdict
  in `score-traces` is indexed by both `executionId` and `pseudonymOf(tenantId, executionId)` so
  pseudonymized exports match with zero unmatched drops; `--judge <name>` filters to one judge.
- **Live `--judge <name> --live`** (#871 AC3, decisions 96 & 107): loads the application (honoring
  `--profile` judge model/provider overrides) and runs **only** the targeted `@Judge` at `$0`
  workflow/agent cost, metered by `--max-spend` / `--max-tokens` (`eval.budget-exceeded`, exit 8):
  - `--report <run.json> [--labels <file-or-dir>]` — re-runs the judge on each run's recorded masked
    `EvalRunResult.judged` snapshot (fails closed with `eval.calibrate-no-judged`, exit 8, if any
    finished run lacks `judged`).
  - `--fixtures <path>` — runs the judge on a `JudgeFixture` JSONL file and scores against each
    fixture's expected verdict (`mustPass` vs `mustFail`/`adversarial`); omit `--labels`.
  - `--traces <export.jsonl> --labels <file-or-dir>` — runs the judge on exported `ExecutionHistoryRecord`s
    (`agboss executions export`), failing closed (`eval.calibrate-no-judged`, exit 8) on verdict-only
    `score-traces` files or compacted/missing-finish records.

Labels of executions the artifact does not have, or of a judge that gave no verdict there (skipped
by the cascade), are counted as unmatched — never an error. A line that is not a label, a second
label of one run by one labeler for one judge, or a `runId` that is not its execution's run in this
artifact is `eval.labels-invalid` (exit 2, the line named); no file is `eval.labels-not-found`; bad
or missing `--traces` / `--fixtures` files are `eval.traces-not-found` / `eval.traces-invalid` /
`eval.fixtures-not-found` / `eval.fixtures-invalid` (exit 2).
`--json` carries the calibration — `EvalCalibration` (`suite`, `labels`, `matched`, `unmatched`,
`judges`: each `EvalJudgeCalibration` with `n`, `labelers`, `agreements` (`EvalRaterAgreement`:
`raters`, `n`, `observed`, `kappa?`), `confusion`, `disagreements`, `metrics`, `scores?`, `tpr?`,
`tnr?`), all public types in `@agboss/core/eval` (plus `live: true`, `judge`, `evaluated`, and `spent`
in `--live` mode).

**Standalone executable proof:** [`03-support-refund-desk`](https://github.com/agbossjs/agboss-examples/tree/main/03-support-refund-desk) in [`agbossjs/agboss-examples`](https://github.com/agbossjs/agboss-examples) (`src/eval-suites/refund-desk.eval-suite.ts`, compact `eval/baseline/main-baseline.json`, and `eval/human-labels/refund-desk-eval-suite.jsonl`) — see [Example](Example#how-the-8-standalone-verified-applications-work-agbossjsagboss-examples).
