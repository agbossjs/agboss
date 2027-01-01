# CLAUDE.md

Multi-agent project on LangGraph + LangChain (TypeScript). Built with a three-phase pipeline:
**triage → spec → implement**. Code is the only source of truth; tickets hold the reasoning.

## Stack

- Node 22.16+ (FTS5 in node:sqlite), TypeScript (strict, fully typed — see `QUALITY.md` → Types), ESM
- `@langchain/langgraph` (graph, and each agent's own loop as a subgraph), `@langchain/core`
  (messages, prompts, tools, test fakes), `zod` (inside the framework only — workflows use DTO
  classes, `@agboss/core/dto`)
- LLM access: **model providers** (#266, #1313) — `@ModelProvider` classes (`@agboss/core/models`) listed in
  `@Application({ providers })`, and **explicit**: there are no built-in providers and no default one — an
  application that lists none has none, and every model use (an agent, a router, an arbiter, a guardrail, a
  judge, a memory's compaction, a reply interpreter, a `detectWithModel` PII policy, a reranker) must reach one by
  `modelProvider`: its own, its `@Workflow`'s or its `@Application`'s (`Component → Workflow → Application`), else
  `[model.missing-provider]`; a provider whose driver is not the model's kind (a chat model on a decisions
  provider) is `[model.incompatible-provider]`; a component with no `model` takes the provider's `model` /
  `models.default` (`[model.missing]` when it has none), and a role alias (`model: "fast"`) is looked up in the
  provider's `models`. There is no regex over model names (`serves`, `[model.unserved]` and
  `[model.ambiguous-provider]` are gone); `agboss describe` prints `model: … → <provider>`.
  A **driver** provider holds its protocol: `@ModelProvider({ name?, description?, driver, timeout, cost?, model?,
models?, … })` with `OpenRouterDriver({ apiKey, baseUrl?, routing?, transforms? })` (chat),
  `OpenAiCompatibleDriver({ baseUrl, apiKey?, headers?, requestFields? })` (chat) or `DecisionsDriver({ baseUrl,
apiKey?, path?, knownModels? })` (decision models: `DECISION_MODELS` — Jev, `openai/gpt-6-luna-decisions`, pplx-decider,
  Clef, … — probabilities and exact cost); the class body is empty. The key is a reference
  (`secret("OPENROUTER_API_KEY")`, `secret.optional`) and the base URL a text one (`env("OPENROUTER_BASE_URL", { default })`),
  both read once when the application starts — never a literal. A
  provider's `name` is optional: kebab-case, the class name in kebab-case by default (`[name.not-kebab-case]`; #1343a).
  A **transport** provider (#385) `implements ModelProviderHandler` with `complete(request)` in place of `driver`
  (`driver` with `complete` → a compile error and `[model-provider.both-modes]`): `ModelProviderRequest` (`model`,
  `messages: ModelProviderMessage[]`, `tools: ModelProviderToolDefinition[]`, `temperature`, `maxTokens`,
  `reasoning`, `promptCaching` — automatic when unset: system prompt, tools and history at `FiveMinutes` where the
  model supports it, none where not —, `signal`) → `ModelProviderResponse` (`text`, `toolCalls?`, `usage`, `cost?`,
  `finishReason?`), a failure thrown as `new ModelProviderFailureError({ failure: ModelFailure.…, retryAfter?, cause? })`;
  a provider that only implements `decide(request: ModelProviderDecisionRequest)` is a decisions provider; its `deps`
  are injected by the application's container on its first call (one instance; `TenantContext` reads the calling
  execution; its `onInit` → `onStart` awaited before that call, once, a failure failing the call and retried by
  the next, `onStop` / `onDestroy` at `app.close()` only once created, #385 S4). `timeout` is required on both modes; `cost`, `retryPolicy` and `circuitBreakerPolicy` are optional — none: unpriced (`CostSource.Unpriced`,
  0 USD, the tokens still counted against token budgets), no retry, no breaker (#1313). `fallback` is a provider's option
  (a provider class or `{ provider, models }`, chained; it answers an open breaker and a call that failed after its
  retries). Every call of every provider goes through one attempt runner (`models/calls/attempt-runner.ts`: retries,
  the rate limit and its 429 pause, the breaker).
  Policies per provider, app-wide (#266 PR 2): `retryPolicy` retries one call (the only backoff);
  `rateLimitPolicy: RateLimitPolicy.of({ maxConcurrentCalls, perMinute: { calls, tokens }, balancing })` — one limit
  for every execution, tenant and instance (`RateLimitRepository`), a call without room waits in a tenant-fair queue
  (`QueueBalancingStrategy`), a 429 pauses the whole queue for `Retry-After` on every instance and halves the instance's
  concurrency (back by one a minute); `circuitBreakerPolicy: CircuitBreakerPolicy.fixed({ failureThreshold,
failureWindow, openDuration, halfOpenProbes? })` (or `.exponential`) — its state in `RateLimitRepository`, on the app's
  `Clock`. No `rateLimitPolicy` → no limit.
  - Routers: each `@Router` names its own `model` and `modelProvider` (or takes them from its workflow's /
    application's cascade; `defaults.router.model` is the model of a router that names none) — a **decision model**
    on a `DecisionsDriver` provider or any chat model on a chat provider. Guardrails use `defaults.guardrail.model`
    (Jev), never `defaults.router`. What a model is — chat or decisions (`ModelKind`) — follows its provider's
    driver, not its name. Judges on a decision model call `judgeModel.decide` with
    `Decision.boolean` / `Decision.choice` / `Decision.score` / `Decision.image` (typed answers), and a `@Tool` or
    `@Action` with `deps: [DecisionModel]` calls `decide({ state, questions }, { model?, modelProvider? })` the same way;
    `invoke` or `decide` on the wrong kind of model → `ConfigError.ModelKind`.
  - Agents: cheap chat models, each with `maxTokens` (through the cascade `defaults.models.maxTokens`: no built-in value, `[limits.max-tokens-required]`), `reasoning`
    (`Reasoning.off()` or `Reasoning.on({ budget, effort? })`, `@agboss/core/models`), `cache`, and `executionLimits: { maxVisits, maxModelCalls,
maxToolCalls, maxRetries, loopPolicy }` — `loopPolicy` (#1525, explicit only; also `defaults.tools.loopPolicy`):
    `identicalCalls` / `consecutiveErrors` `{ remindAt?, failAt }`, `windowSize`, `ignoreTools`; decided in the prepare node
    (identical calls, before any approval: the call at `remindAt` is answered with a trusted reminder, `failAt` throws
    `LimitError.ToolSpin`) and the collect node (error streaks), in `graph/agent-loop/loop-policy.ts`, loaded only for an
    agent that declares one (`[limits.loop-policy-invalid]`).
  - Everything is set in the workflow's components (`@Workflow` with its `flow` of paths,
    `@Router`, `@Agent`) and its application (`@Application`, its `@Budget`s) — reference: Architecture below (compiled by `make check`), then Wiki →
    Workflow, Routers, Components, Configuration (compiled by CI, see Quality gates).
- Observability: vendor-neutral OpenTelemetry tracing — `createApp(App, { tracerProvider })`, an OpenTelemetry provider or a `TracingAdapter` such as `LangfuseTracer` from `@agboss/langfuse` (#1324f); PII-masked before a span is set. FinOps: built-in cost
  accounting; `@Workflow({ executionLimits: { maxSteps } })` and each node's `maxVisits` count steps, money is the
  application's `@Budget`s — per execution, per tenant and for the whole application per
  `BudgetPeriod` (UTC); an exhausted one rejects an execution before its first step or stops it
  with `LimitError.Budget`, unless an `.onError(…)` takes it (`QUALITY.md` → FinOps).
- Vitest (+ v8 coverage), ESLint (`typescript-eslint` strict), Prettier,
  `@langchain/langgraph-api` (pinned) for LangGraph Studio — not `@langchain/langgraph-cli`, whose
  template download brings `extract-zip` (advisories, no fixed release; #791)

## Commands

| Command (repo root)                    | What it does                                                                             |
| -------------------------------------- | ---------------------------------------------------------------------------------------- |
| `make setup`                           | install dependencies (npm workspaces)                                                    |
| `make check`                           | **the gate**: build + API reports + compiled docs + format + lint + typecheck + coverage |
| `npm run dev`                          | rebuild the framework on change (watch)                                                  |
| `npm run check:docs`                   | typecheck the docs' ts blocks, check the commands they mention                           |
| `make smoke`                           | real-model smoke tests of the framework (needs `.env`), never in CI                      |
| `make fmt`                             | auto-format                                                                              |
| `npm run studio`                       | LangGraph Studio on flow-patterns (`agboss studio`: no `studio.ts` / `langgraph.json`)   |
| `scripts/langfuse.sh up\|down\|status` | local Langfuse for tracing; writes keys to `.env`                                        |

Every command is a `CommandSpec` (#1494, `packages/agboss-cli/src/cli/command-spec.ts`) and TypeScript requires
its documentation: a `category`, `description`, copyable `examples`, `layer`, `cost` (`free` | `llm`), `network`,
`mutates`, `interactive` (`humanOnly` for a hardware-key touch), `exitCodes`, and `environmentVariables?` /
`seeAlso?` — `agboss help` lists the commands by group, `agboss help <command>` prints all of it and
`agboss help --json` (`result: { versions, commands }`) is the schema for an agent. A command added by any
wave is a leaf `CommandSpec` or a `GroupCommandSpec` of them; `tests/cli/command-completeness.test.ts`
runs every example through `parseCommand` and fails on a missing field or a flag the help names and the
command does not take. `OptionSpec` has `multiple` (`--against a --against b`) and `choices` (checked, the
closest named); `--quiet` is a common option; `Envelope.error` is `{ code, exitCode, message, hint?,
nextCommand?, humanActionRequired?, explainCommand?, details? }` (a `CliError` takes the advice as its last
argument), every failure code a command can end with is in `cli/cli-codes.ts` (`agboss explain --list --json`
lists them with their layer and exit code; a test holds the list against the source), a hardware-key command
stops at once where nobody can touch one (`humanTouchError`), and a bulk change needs `--dry-run` or `--yes`
(`usage.confirmation-required`).

The CLI works on one application (#268): its path is set once in the project's `package.json` —
`"agboss": { "application": "src/flow-patterns.application.ts" }` — or given with `--application <path>`
(neither → exit 3 saying where to set it; there is no `--workflow <path>`). `chat` and `run` run one workflow, chosen by its start's full name —
`--start chat-workflow-start` (optional with one start; with several and none given, or an unknown
name, exit 2 with the starts listed and a `Did you mean "…"?`, nothing runs); `run` takes a text
(`"<task>"`, a start taking `WorkflowStartTextDto`), `--input '<json>'` or `--input-file <file>`,
checked against the start's `InputOf` field by field before anything starts; `describe`, `check`
and `rag index [--rag <name>]` cover every workflow of the application. `agboss check` draws a broken assembly rule as `rustc` does (#1325c) — the flow step or decorator in the user's own source under `^^^` / `---`, a `= note:` and `= help:` from the skills' catalog — and `agboss explain <code>` (no application needed; `--list`) explains any rule or error code; an `AGBossError` prints as a report — `error.chain()`, `Location:`, `Span trace:`, `Stack backtrace:` per `AGBOSS_BACKTRACE=0|1|full` — that never prints `details`, a field, a foreign cause's message or a stored/model text. `eval` is made of subcommands
(#396 S4): `agboss eval run [--suite <name>] [--runs <k>] [--report <run.json>]` runs an
`@EvalSuite` (found in the application's `eval-suites/*.eval-suite.ts`) on the application built as
`createApp` builds it — each case `--runs` times, its history written and its turns run on one thread
with the case's contexts, the checks under the cascade, pass@k / pass^k per case, `unstable` for pass@k
without pass^k — and writes the run artifact (`kind: "agboss.eval-run"`, `schemaVersion`; its types
`EvalRunReport` & co. public in `@agboss/core/eval`); `--baseline <run.json>` compares each case with the
same case of an earlier artifact (`CaseComparison`: `Regressed` = pass^k there and not now,
`FlakyOnBaseline` quarantined, `Changed` = another `caseHash`, not compared; `New`, `Removed`,
`Improved`, `Unchanged`), and a suite that has a baseline (`eval-suites/baselines/<suite>.baseline.json`) is
gated by it: a regression is exit 5 (`quality`, `eval.regressed`); `--all` runs every suite on one build,
`--concurrency` cases at once, `--max-spend` / `--max-tokens` end the run (exit 8, `eval.budget-exceeded`); `--profile <name>` runs it on the application's profiles (`src/config/`); the case's history turns are kept
`ExecutionRecordStatus.Written`, never read as a production run; the bare `agboss eval` lists its subcommands and
exits 2; `agboss eval run … --html <file>` and `agboss eval show <run.json> [--html <file>]` (#397 PR 1)
render a run artifact — `show` reads a saved one, runs nothing — as its table and one self-contained
HTML page (inline style and script, no request, a CSP by hash; header, summary, the baseline diff
when the artifact has one, unstable cases with the node where their attempts part ways
(`attemptDivergenceOf`, `@agboss/core/internal`), cases with their expectation, attempt dots, each run's
checks and timeline — #397 PR 2: `schemaVersion` 2 adds each run's `trace` (`EvalExecutionTrace`,
the last turn's record cut down and masked: steps with `inputHash`, model calls, tool calls,
guardrail decisions, judge verdicts; handled errors, pauses, undo actions, children, the output) and
each case's `expectation`; version 1 artifacts are still read by the one reader `evalRunReportOf`; bounded at 16 MB — timelines of cases with pass^k left out first, then all, before `eval.report-too-large`; `eval.run-not-found`
/ `eval.run-invalid` for a file that is not an artifact this version reads), `agboss eval ui [--dir <folder>] [--port N]` (#397 PR 3) serves a folder of run artifacts read-only on
127.0.0.1 behind a token it prints (the `Host` checked; the runs, their attempts, each run's page;
`eval.no-runs` for a missing folder; #397 PR 4: a form per judge verdict writes a label — passed / failed, a
1–4 score, tags of `eval/failure-taxonomy.yaml`, a note — to `eval/labels/<suite>.jsonl`, the same run, judge and
labeler replaced, atomically, and the page's calibration is `calibrateJudges` on every load; a POST needs
the token in its form and the page's own origin; `eval.taxonomy-invalid`; #870: "save as draft" on a run writes what it observed (no input, no expectation) into the suite's
`<suite>.eval-drafts.json` beside its file from the report alone — whole and atomically, only while the file's ETag is the page's (else 409), never over a draft of that name (409) or a file that is no drafts file; a draft gates nothing — a `schemaVersion` 3 artifact also names its `profile`,
`agbossVersion`, `models` and `piiPolicies` for the header, a version 4 each run's `tenantId` (#397 PR 5b); rendered in `agboss-cli`
(`src/eval/html/`, loaded on demand); `agboss eval calibrate --report <run.json> [--labels
<labels.jsonl>]` (#396 PR 4) reads a saved run's judges against people's labels (`EvalLabel`, one JSON
line each, `eval/labels/<suite>.jsonl` by default: `runId` `<case>#<run>`, `executionId`, `judge`,
`labeler`, `passed`, `score?` 1–4, `failureTags`, `note?`) — pairwise Cohen's κ (the judge with each
labeler, the labelers with each other), a confusion matrix per labeler, the disagreements and the
rubric (the judge's `metrics` keys over disagreements and agreements), `EvalCalibration` under
`--json`; runs nothing (`eval.labels-not-found` / `eval.labels-invalid`); `agboss eval run --chaos <rate> --chaos-seed <n> [--chaos-failures <list>]` (#396 PR 6) injects
`ChaosFailure`s (`rate-limited`, `timeout`, `truncated-response`) into the run's model calls at the
provider's HTTP client and a transport's `complete()`, under the retry policy, the rate limit and the
breaker, on the real budgets — seeded, the rate and the seed together; the artifact's `chaos`
(`EvalRunChaos`) says what was injected — the injection is an option of the internal build path
`eval run` uses (`builtApplicationOf`), never of `createApp`; `--metamorphic` (#396 PR 7) runs each
case's `variants` (its last turn reworded, on a thread of its own) and checks, as `metamorphic` after
the other checks under the cascade, that each calls the same set of tool classes as the case's last
turn and meets its `tools.required` again (the artifact's `metamorphic: true`; the `caseHash` covers
the variants only then); `agboss generate eval-case <name> --from-execution <executionId> [--suite
<name>] [--tenant <id>]` (#396 PR 8) drafts a case from a kept execution (#401) into its suite —
its input as the turn, its contexts, the thread's earlier finished turns as `history`, the calls it
ran as `tools.required`, masked as kept, its classes imported; the draft is `evalCaseDraftOf`
(`@agboss/core/internal`; `agboss eval ui`'s "save as golden case" calls it too, #397 PR 5); `agboss hub show <path…> [--html <file>]` (#401 PR 3,
`agboss-cli/src/hub/`) reads many applications' files — `describe --json` envelopes, `agboss.eval-run`
artifacts, `agboss.execution-record` exports, each by its marker (`hub.input-schema`,
`hub.duplicate-application`) — into the mesh: the applications, the calls between them seen in the
records (`remote` / `origin`, one per step `idempotencyKey`), each one's health from its records and
evals, the execution trees across applications stitched by each receiver's `origin` (#401 PR 4; a
missing receiver a stub), the crystallization radar — model steps ranked by spend × stability, the
share of the most frequent `steps[].decision` among calls with one `inputHash` (#401 PR 5: the step
record's `decision`, `route:` / `launch:` / `variant:` / `answer:<hash>`), a candidate at ≥ 50 calls,
≥ 0.95 and no failing eval —, one self-contained page in the eval report's shell; `agboss hub ui
<path…> [--port N]` (#401 PR 6) serves the same files read-only on `eval ui`'s server (`startLocalUi`,
its token, `Host` and CSP rules; `/records` search, `/api/mesh|applications|trees|records|radar|blast-radius`);
both draw each contract a snapshot declares as an edge consumer → producer and list `check --against`'s
problems with their blast radius — the same `checkFederation` over each application's newest snapshot —
and who calls an application whose latest eval run lost pass^k (#401 PR 7); no project, nothing runs; `agboss check` assembles the suites too (`eval-suites` in its checks). `agboss dev` reruns `agboss
check` in a short-lived child on every change of the application's `src/` (debounced);
`agboss studio [--profile <list>] [--port N]` builds every workflow (children too) with `studioOf`
(`@agboss/core/testing`, #818: public — a test renders the graphs with it; the CLI takes it from `@agboss/core/internal`), writes `.agboss/studio.ts` + `.agboss/langgraph.json` and starts the LangGraph
dev server on them — a child is a subgraph inside its parent (S37); a project has no `studio.ts` /
`langgraph.json` of its own. The server is `src/cli/studio-server.ts` (#791), a child process doing
what `langgraphjs dev --config … --port N` did on `@langchain/langgraph-api`'s `spawnServer` alone:
the config's `env` file read in, restarted when the config or that file changes, tsx reloading the
sources, Studio opened in the browser once it is up (`BROWSER=none`: not), no analytics sent; the
CLI installs no `@langchain/langgraph-cli` and no `extract-zip` (`scripts/packed/forbidden.mjs`: the
CLI's package test on the lockfile, `check:packed` on the packed install, which also runs `agboss
studio` and reads each graph from the server).
`agboss describe` (#268 PR 2)
prints the application's tree — the workflows it lists with their starts and the child workflows
they launch (`per item from vendor-finder-agent (maxItems 20, maxConcurrency 3)`, `recursive,
maxDepth 3`) —, each contract's implementation and why, the model providers and why, each
channel (its target's question → answer, who answers, its reply interpreter and its implementation),
the budgets by scope and the execution budget of each workflow, then every workflow: its guardrails
and PII policies with their refusals (the text, or `ClassName.refusal()`), flow, each node's inputs
with their producers, its limits (`maxSteps`, `maxVisits`, `maxDepth`,
`maxConcurrency`), `model → provider`, and each agent's memory, compaction and `uncompactedTurns`
with where they came from (`(own)`, `(<workflow>)`, `(<application>)`, `(built-in)`). `agboss check` prints its report from the
decorators only (no `maxSpend()`): per start the worst case of one call — executions, at the same
time, steps of the tree, nesting depth — each with how it is made up; with the
process variables of the application's `defineEnv` references, names marked `value` / `secret` (`optional`,
`has a default`), never a value. `describe --json` / `check --json` carry the same as data;
`describe --json` is also each workflow's declarative snapshot (#268 S93): `configHash` (the one join
key — the same in `WorkflowRecord`, every execution event and the records), `starts`, `finishes`,
`nodes` (each with `kind`, `promptHash`, `schemaHash`, its `input` / `output` by DTO hash, an agent's
model, provider, reasoning, limits, memory, tools, knowledge bases, guardrails and PII policies in
effect, judges and instructions, a router's `decidedBy` and routes with `spawn` / `failure`), `edges`,
the `onError` table, `launches` (quorum, arbiters with their hashes) and `schemas` — every DTO by
class and every tool by name, each with its `schemaHash` and JSON Schema.

job-scout — resume → search brief → Greenhouse jobs ranked by Jev, the full example of a real
multi-step agent (chat, eval, golden, compare, a knowledge base, the Greenhouse probe) — left this
repository (#489, Wiki → ADR-0025-Examples-live-in-agbossjs-agboss-examples): it is
[`08-job-scout`](https://github.com/agbossjs/agboss-examples/tree/main/08-job-scout) of agbossjs/agboss-examples, a standalone project on the published
`@agboss/core` whose `check`, `test` and `demo` scripts run offline at $0 in that repository's CI;
before a release the maintainer runs every example there against the candidate with real models
(`RELEASE_CHECKLIST.md` → Examples against the release candidate). Any run command takes
`--profile <name>` (`src/config/<name>.config.ts|yaml`, `a,b` layered left to right) and `--thread <id>`.

In `examples/flow-patterns/` (#295, the zero-cost harness of the public surface, #419; scripted tests,
no model key): `npm run check` (`agboss gate run pull-request` on its offline `src/desk.application.ts` under its
`gates.yaml` — `language: { warnings: error }`, its VCR cassette `tests/desk/workflows/desk/__snapshots__/desk-lookup.cassette.json` (recorded offline through the transport,
#439; replayed by `tests/desk/workflows/desk/desk-cassette.test.ts`) against its prompts and schemas — then
the compatibility stage of its `gates.yaml` (`compatibility: { against: [snapshots/] }`: its A2A export against its checked-in `describe --json`), and on its
application's workflows `agboss check --against` the desk's fresh `describe --json`, then
`gate check --models`, then `eslint .` with `@agboss/core/eslint`, then `npm run eval:check` — the desk's
eval suite run offline against its baseline `eval/runs/desk-eval-suite.json`
(a regression is exit 5), `eval show --html` and `eval calibrate` on `eval/labels/`, then `npm
run records:check` — the desk keeps its executions (`retention.executionRecords`, #401, in
`.agboss/desk-offline.sqlite`): one run, `agboss executions export`, `agboss generate
eval-case --from-execution --dry-run` (#396 PR 8, what `eval ui`'s "Save as golden case" writes,
#397 PR 5); `npm run snapshot` rewrites the desk's describe, `npm run eval` its baseline) ·
`npm run describe`
(each of them: `src/offer/` the review loop, `src/credit/` a code router, `src/review/` parallel
launches in waves, #273, `src/panel/` a quorum with a code and a model arbiter, #279, `src/vendor/` a
child workflow per vendor, #263, `src/topic/` a workflow launching itself, #264, `src/approvals/` two
approvals at once, `@ToolApproval` targets whose `@Channel` is answered in the terminal, #267, #1307, `src/hiring/`
an offer whose steps declare their undo, `compensateWith` / `committedBy`, #339, `src/travel/` two
bookings a failed join undoes automatically, #340, `src/desk/` the extension points — a custom
compaction, code guardrails, a tool interceptor — on a transport model provider that answers by the
request, and the operational contracts — a code judge on `toolCalls`, a `@Rag`, a `PiiPolicyHandler`,
an observer, a `@HealthCheck`, `maxConcurrentSteps` —, served over A2A (`@A2AEndpoint`, an `@HttpAuthenticator`) to `src/helpline/`, its consumer through an `@A2AAgent` contract (`a2aServer` in
`tests/desk/a2a/desk.a2a-expose.test.ts`, #398) that also reads policies through a stubbed `@McpServer` /
`@Tool` (`mockMcp`), and an
`@EvalSuite` with a code eval judge (#396); `src/intake/` a quorum by groups (`joinQuorumGroups`,
tested under `TestConcurrency.inOrder` and `failWith(ModelFailure.RateLimited)`); the review loop's
reviewer reads `historyOf(OfferDraftDto)`; `tests/approvals/workflows/offsite-booking/offsite-booking.workflow.test.ts` resumes a pause on a second
instance (`testWith(App, { instances: 2 })`, one SQLite file per test through `AGBOSS_SQLITE_PATH` — `tests/storages/support/instances-file.ts`, #550);
every unit runner runs on the patterns' components in the test that mirrors each
(`tests/credit/routers/credit-limit/credit-limit.router.test.ts`, …), `src/model-providers/`: the driver providers of OpenRouter (chat) and of the Decisions API, and the offline transport `HarnessModelProvider` the desk agent names, #382–#385, #1313) · `npm test`.
Real runs (#346, its README: the manual checks #263 M1, #264 M1, #267 M1): `dev` reads
`OPENROUTER_API_KEY` (`OPENROUTER_BASE_URL` optional) and `PII_PSEUDONYM_KEY`, every store is SQLite,
`tracerProvider` traces it (`LangfuseTracer` from `@agboss/langfuse`) — `npx agboss run --start <name> --input '<json>'`, and
`npm run answer -- <pauseId…> [--decline]` answers waiting pauses from another process.

## Architecture

Everything below is checked against the code: every ` ```ts ` block of this file compiles against
the built package (`npm run check:docs`, with the generated `.agboss/types.d.ts` of its workflows),
and the worked example is assembled and run by script in the framework's tests
(`tests/docs/claude-md.test.ts`). If a block here is wrong, `make check` fails.

### A workflow, end to end

A workflow is a folder of components, one class per file, wired by a `*.workflow.ts` module whose
`flow` is a list of **paths** (#272, Wiki → ADR-0019-Flow-as-paths-with-path-scope); an
**`@Application`** (`*.application.ts`, #261) lists its workflows, its infrastructure and its
budgets, and is what `createApp` and `testWith` take, and what the CLI works on — its path set once
in `package.json` (`"agboss": { "application": "src/desk/desk.application.ts" }`), a workflow chosen
by its start (`agboss chat --start chat-workflow-start`, #268); `agboss check` writes `.agboss/types.d.ts`, which types the paths, every node's input and
`app.execute`. It types every decorated class under `src/` (tests, `scripts/` and `bin/` left out), a
workflow reaches it or not — a component under test, a tool-only application's router; the tables are the one namespace
`AGBossTypes` (`AGBossTypes.Inputs`, `.Outputs`, …) and each class is branded `{ name, kind }`, which `NameOf` / `KindOf` read. The shape every workflow follows — a support desk with one tool, one injected
service, one agent and a router:

```ts file=src/desk/tools/order-status.dto.ts
// tools/order-status.dto.ts — data crossing a tool boundary are DTO classes, one decorator per field
import { Text } from "@agboss/core/dto";

export class OrderQuery {
  @Text({ prompt: "the order id" })
  orderId!: string;
}

export class OrderInfo {
  @Text({ prompt: "where the order is" })
  status!: string;
}
```

```ts file=src/desk/services/order-book.service.ts
// services/order-book.service.ts — a service: does the I/O, created by the container
import { Injectable } from "@agboss/core";

@Injectable()
export class OrderBook {
  statusOf(orderId: string): Promise<string> {
    return Promise.resolve(`order ${orderId} shipped`);
  }
}
```

```ts file=src/desk/tools/order-status.tool.ts
// tools/order-status.tool.ts — `deps` lists the constructor's dependencies, in order (compiler-checked)
import { ExecutionContext, Tool } from "@agboss/core";
import { OrderBook } from "../services/order-book.service.js";
import { OrderInfo, OrderQuery } from "./order-status.dto.js";

@Tool({
  name: "order-status-tool",
  description: "The status of an order",
  effect: "read-only",
  input: OrderQuery,
  output: OrderInfo,
  deps: [ExecutionContext, OrderBook],
})
export class OrderStatus {
  constructor(
    private readonly executionContext: ExecutionContext,
    private readonly orderBook: OrderBook,
  ) {}

  async execute({ orderId }: OrderQuery): Promise<OrderInfo> {
    this.executionContext.signal.throwIfAborted(); // the execution: executionId, threadId, step, …
    return { status: await this.orderBook.statusOf(orderId) };
  }
}
```

```ts file=src/desk/agents/support.agent.ts
// agents/support.agent.ts — the agent's own loop: its model, prompt and tools. No input/output:
// a text agent — it reads the message (WorkflowStartTextDto) and answers text
import { Agent } from "@agboss/core";
import { OrderStatus } from "../tools/order-status.tool.js";

@Agent({
  name: "support-agent",
  description: "Answers questions about orders",
  prompt: "./support.prompt.md",
  model: "moonshotai/kimi-k2.6",
  tools: [OrderStatus],
})
export class SupportAgent {}
```

```md file=src/desk/agents/support.prompt.md
You answer questions about orders. Look every order up with order-status-tool; never guess a status.
```

```ts file=src/desk/workflow-starts/chat.workflow-start.ts
// workflow-starts/chat.workflow-start.ts — where a run starts: its input DTO
import { WorkflowStart } from "@agboss/core";
import { WorkflowStartTextDto } from "@agboss/core/dto";

@WorkflowStart({
  name: "chat-workflow-start",
  description: "A customer's message",
  input: WorkflowStartTextDto,
})
export class ChatWorkflowStart {}
```

```ts file=src/desk/workflow-finishes/chat.workflow-finish.ts
// workflow-finishes/chat.workflow-finish.ts — where a run finishes: its output DTO
import { WorkflowFinish } from "@agboss/core";
import { WorkflowFinishTextDto } from "@agboss/core/dto";

@WorkflowFinish({
  name: "chat-workflow-finish",
  description: "The answer",
  output: WorkflowFinishTextDto,
})
export class ChatWorkflowFinish {}
```

```ts file=src/desk/workflow-finishes/hand-over.workflow-finish.ts
// workflow-finishes/hand-over.workflow-finish.ts — a second finish: the message, handed over as is
import { WorkflowFinish } from "@agboss/core";
import { WorkflowStartTextDto } from "@agboss/core/dto";

@WorkflowFinish({
  name: "hand-over-workflow-finish",
  description: "A message the desk does not answer, for the team",
  output: WorkflowStartTextDto,
})
export class HandOverWorkflowFinish {}
```

```ts file=src/desk/routers/main.router.ts
// routers/main.router.ts — `prompt` says how to choose, `routes` what each choice means, `input`
// what it decides on, `model` + `modelProvider` who decides
import { DecidedBy, Router, inline } from "@agboss/core";
import { WorkflowStartTextDto } from "@agboss/core/dto";
import { SupportAgent } from "../agents/support.agent.js";
import { DecisionsModelProvider } from "../model-providers/decisions.model-provider.js";
import { HandOverWorkflowFinish } from "../workflow-finishes/hand-over.workflow-finish.js";

@Router({
  name: "main-router",
  description: "Sends the message to the agent that answers it, or hands it over",
  decidedBy: DecidedBy.Model,
  prompt: inline("Pick who handles the customer's message."),
  modelProvider: DecisionsModelProvider, // a decision model needs a decisions provider
  model: "typesafe/jev-1.13",
  input: { message: WorkflowStartTextDto },
  maxVisits: 1,
  routes: [
    { prompt: "Questions about orders", target: SupportAgent },
    {
      prompt: "Stop and hand the message over: it is not about an order",
      target: HandOverWorkflowFinish,
    },
  ],
})
export class MainRouter {}
```

```ts file=src/desk/model-providers/openrouter.model-provider.ts
// model-providers/openrouter.model-provider.ts — a driver provider: the protocol is the driver's, the
// key and the base URL are references read once at start (`secret(…)`, `env(…)`), never literals
import { env, secret } from "@agboss/core";
import { ModelCost, ModelProvider, OpenRouterDriver } from "@agboss/core/models";
import { minutes } from "@agboss/core/units";

@ModelProvider({
  name: "openrouter-model-provider",
  description: "OpenRouter — many chat models behind one OpenAI-compatible API",
  driver: OpenRouterDriver({
    apiKey: secret("OPENROUTER_API_KEY"),
    baseUrl: env("OPENROUTER_BASE_URL", { default: "https://openrouter.ai/api/v1" }),
  }),
  timeout: minutes(2),
  maxStreamDuration: minutes(5), // per attempt
  cost: ModelCost.fromResponse(), // OpenRouter returns usage.cost; no cost → unpriced calls, no retry, no breaker
})
export class OpenRouterModelProvider {}
```

```ts file=src/desk/model-providers/decisions.model-provider.ts
// model-providers/decisions.model-provider.ts — decision models (Jev & co.) are a driver of their own
import { env, secret } from "@agboss/core";
import { DecisionsDriver, ModelCost, ModelProvider } from "@agboss/core/models";
import { seconds } from "@agboss/core/units";

@ModelProvider({
  name: "decisions-model-provider",
  description: "Decision models on OpenRouter's Decisions API",
  driver: DecisionsDriver({
    apiKey: secret("OPENROUTER_API_KEY"),
    baseUrl: env("OPENROUTER_BASE_URL", { default: "https://openrouter.ai/api/v1" }),
  }),
  timeout: seconds(30),
  cost: ModelCost.fromResponse(),
})
export class DecisionsModelProvider {}
```

```ts file=src/desk/desk.workflow.ts
// desk.workflow.ts — the module: the paths (`flow`), defaults, memory, providers; money: the application's budgets
import { Workflow, onStart, toRouter, toFinish, toAgent, Ttl } from "@agboss/core";
import { days } from "@agboss/core/units";
import { WorkflowStartTextDto } from "@agboss/core/dto";
import { SupportAgent } from "./agents/support.agent.js";
import { MainRouter } from "./routers/main.router.js";
import { OrderBook } from "./services/order-book.service.js";
import { ChatWorkflowFinish } from "./workflow-finishes/chat.workflow-finish.js";
import { HandOverWorkflowFinish } from "./workflow-finishes/hand-over.workflow-finish.js";
import { ChatWorkflowStart } from "./workflow-starts/chat.workflow-start.js";

@Workflow({
  name: "desk-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(ChatWorkflowStart) // what the step put on the path: its scope
      .toRouter(MainRouter)
      // one route per @Router route, each continued to its end
      .onRoute(
        toAgent(SupportAgent)
          .toFinish(ChatWorkflowFinish),
      )
      .onRoute(toFinish(HandOverWorkflowFinish)),
  ],
  defaults: { tools: { maxToolCalls: 4 } }, // over the application's
  executionLimits: { maxSteps: 4 },
  providers: [OrderBook],
})
export class DeskWorkflow {}
```

```ts file=src/desk/budgets/application.budgets.ts
// budgets/application.budgets.ts — every budget of the application, one template: what it limits, how much
import { Budget, BudgetPeriod, BudgetScope, type BudgetHandler } from "@agboss/core";
import { usd, type Usd } from "@agboss/core/units";

@Budget({
  name: "application-daily-budget",
  scope: BudgetScope.Application,
  period: BudgetPeriod.Day,
})
export class ApplicationDailyBudget implements BudgetHandler {
  maxSpend(): Usd {
    return usd(1);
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
    return usd(0.05);
  }
}
```

Budgets also limit **tokens** (#1318): `@Budget({ maxSpend, maxTokens, description })` declares the caps (constants or
`defineEnv` values), or `limit()` returns `{ maxSpend?, maxTokens? }`; `[budget.missing-limit]` / `[budget.conflicting-limit]`
check the one place. Both caps are enforced and fail closed; a `$0` call with tokens (`CostSource.Unpriced`) is ledger spend
counted by `maxTokens`. `@Workflow({ budget })` attaches a budget (found without listing it); a counter is keyed by the
budget's name, scope key and period, never by a workflow, so workflows sharing one budget share one cap. The ledger is
`findUsageByCounter` (`{ spent, tokens }`), `findLimitByAccount` / `saveLimit`; a prune never lowers a counter.

```ts file=src/desk/desk.application.ts
// desk.application.ts — the application: its workflows, infrastructure (`providers`; `storage` unset →
// the in-memory database), the explicit `modelProvider` of every model that names none, budgets,
// the defaults of every workflow
import { Application } from "@agboss/core";
import { ApplicationDailyBudget, ExecutionBudget, TenantDailyBudget } from "./budgets/application.budgets.js";
import { DeskWorkflow } from "./desk.workflow.js";
import { DecisionsModelProvider } from "./model-providers/decisions.model-provider.js";
import { OpenRouterModelProvider } from "./model-providers/openrouter.model-provider.js";

@Application({
  name: "desk-application",
  version: "1.0.0",
  workflows: [DeskWorkflow],
  modelProvider: OpenRouterModelProvider, // every chat model; the router names the decisions provider itself
  providers: [OpenRouterModelProvider, DecisionsModelProvider],
  defaults: { models: { temperature: 0, maxTokens: 1000 } },
  executionLimits: { maxConcurrentSteps: 16 }, // agent, router and action steps of one instance at once
  budgets: [ApplicationDailyBudget, TenantDailyBudget, ExecutionBudget],
})
export class DeskApplication {}
```

The test drives it by script — the whole application, no model, no network:

```ts file=tests/desk.test.ts
import { expect } from "vitest";
import { callTool, replyWith, routeTo, testWith } from "@agboss/core/testing";
import { DeskApplication } from "../src/desk/desk.application.js";
import { MainRouter } from "../src/desk/routers/main.router.js";
import { SupportAgent } from "../src/desk/agents/support.agent.js";
import { OrderBook } from "../src/desk/services/order-book.service.js";
import { OrderStatus } from "../src/desk/tools/order-status.tool.js";
import { ChatWorkflowStart } from "../src/desk/workflow-starts/chat.workflow-start.js";
import { ChatWorkflowFinish } from "../src/desk/workflow-finishes/chat.workflow-finish.js";

const test = testWith(DeskApplication); // the only form: testWith(DeskWorkflow) does not compile

test("an order question goes to support, which looks the order up", async ({ app, mockModel }) => {
  mockModel(MainRouter).thenReturn(routeTo(SupportAgent));
  mockModel(SupportAgent).thenReturn(
    callTool(OrderStatus, { orderId: "7" }),
    replyWith("Order 7 has shipped."),
  );

  const result = await app.execute(ChatWorkflowStart, { text: "where is order 7?" });

  expect(result).toFollowPath([ChatWorkflowStart, MainRouter, SupportAgent, ChatWorkflowFinish]);
  expect(result).toFinishWith(ChatWorkflowFinish, { text: "Order 7 has shipped." });
});

test("a service is replaced by a mock", async ({ app, mockModel, mockService }) => {
  mockService(OrderBook).statusOf.mockResolvedValue("order 7 lost");
  mockModel(MainRouter).thenReturn(routeTo(SupportAgent));
  mockModel(SupportAgent).thenReturn(callTool(OrderStatus, { orderId: "7" }), replyWith("Lost."));

  await app.execute(ChatWorkflowStart, { text: "where is order 7?" });

  expect(mockService(OrderBook).statusOf.mock.calls).toEqual([["7"]]);
});
```

```ts file=vitest.config.ts
// vitest.config.ts — agbossVitest() loads AGBoss through vite, in the test's module graph, and
// registers the workflow matchers (toFollowPath, toFinishWith, …)
import { defineConfig } from "vitest/config";
import { agbossVitest } from "@agboss/core/testing/vitest";

export default defineConfig({ test: agbossVitest({ include: ["tests/**/*.test.ts"] }) });
```

**Adding an agent** = its `agents/<name>.agent.ts` (+ `<name>.prompt.md`), one route in its
router's `routes`, and its path as an `.onRoute(…)` of the router (`.onRoute(toAgent(NewAgent).toFinish(…))`).
**Adding a tool** = `tools/<name>.dto.ts` + `tools/<name>.tool.ts`, listed in an agent's `tools`; a
service it needs goes in `providers`. `agboss generate <kind> <full name> --workflow <workflow's
full name>` writes and wires both, then regenerates the types (#268 AC8: `agboss generate agent
billing-agent --workflow desk-workflow`, `--agent billing-agent`; a name without its kind suffix is
rejected with a `Did you mean "…"?`, never completed; the workflow is found in the application of
`package.json`, or `--application`); `agboss generate workflow onboarding-workflow` writes a new
workflow beside the application file and lists it in `@Application({ workflows })`; `agboss create
<project>` writes the application (`src/<project>.application.ts`, its `src/config/app.env.ts` (`defineEnv`) and `src/config/test.config.ts`, budgets, model
provider and guardrail) and its first workflow `<project>-workflow` in `src/<project>/`. A project's `npm run types` (`agboss check`) writes
`.agboss/types.d.ts` (git-ignored, regenerated on install); its `tsconfig.json` includes it.

### The flow: paths

`@Workflow({ flow: [...] })` is a list of paths, each from a source to its finishes — built into
one LangGraph `StateGraph` and checked at assembly. `@Workflow({ historyTtl })` is required (#1318): a duration
(`days(90)`), `Ttl.Forever` or `Ttl.None` (no history is kept) — left out it is `[limits.history-ttl-required]`. A path reads left to right:

- **Sources:** `onStart(Start)` (where an execution begins); `onAgent(X)` / `onRouter(R)` / `onAction(A)` /
  `onWorkflow(W)` (#263) / `onExternalTask(Q)` (#659) — the path of a node reached from two places (a review loop), written once.
- **Steps:** `.toAgent(X)`, `.toRouter(R)`, `.toAction(A)`, `.toFinish(F)`, `.toWorkflow(W)`
  (#263), `.toExternalTask(Q)` (#659: an `@ExternalTask`'s step, Components → Pause targets and channels). What a step puts on the path
  (its **scope**: later nodes read their `input` fields from it, `[input.missing-on-path]` when no
  path brings one) is derived from its declaration (#1270; there is no `.returns`): a start its
  `input` (one value per field of a map), an agent, action, external task or child workflow its
  `output`, a text agent its reply as `WorkflowFinishTextDto`; `.onRoute(toAgent(X)…)` — the router's
  choice, one `.onRoute(…)` per `@Router` route; `.toOneOf([…])` — a branch
  per variant of a step's `oneOf(…)` output; `.onError(ErrorClass, toAction(…)… | toAgent(…)… | toExternalTask(…)… | toWorkflow(…)… | toFinish(…))` — the side
  path when the step before throws that class (its subclasses, or an error caused by it), written
  right after that step.
- **Parallel launches (#273):** `.inParallel([toAgent(A), toAgent(B), toAgent(B)], { maxConcurrency })` — each listed target runs once (a repeat is a copy), targets of that kind
  only; `.forEachItem(toAgent(A), { takeFirst | maxItems, maxConcurrency })` right after a step whose output is `listOf(XDto)` runs
  it once per item (the target reads an `XDto` field, `[launch.item-not-read]`; `takeFirst` drops the rest, recorded, `maxItems` throws `LimitError.Items` past it,
  handled by `.onError(LimitError.Items, …)` after the join).
  A launch is followed by `.join()` (else it does not compile; `.onError` is not offered between a
  launch and its join), then the join's `.onError(E, side path)`; the join gives one value per class the branches give —
  `listOf(XDto)` for copies, two agents with one `output` and per-item runs, `optional(XDto)` for a
  branch a router chooses or a `skip()` drops — derived from the branches
  (`[launch.unjoinable-output]` when none can carry it); actions without `output` give nothing, so
  `.join()` goes on with `.to…(…)`. A branch
  sees the scope at the launch, its siblings' values only after the join; a branch renewing what a
  sibling read is `[launch.branch-outdates-sibling]` (#271). A router in a launch is a branch,
  `toRouter(R).chooseMany([toAgent(A), …])`, the list R's routes (`[router.routes-mismatch]`; a model router's
  route has its prompt, `[router.no-prompt]`); a code router's `route()` returns the agents to launch as a
  list, `[]` included. At run time (#273 PR 2) each branch is one LangGraph `Send` of one superstep;
  `maxConcurrency` is a sliding window (a branch frees its slot when it ends, fails or pauses); a
  per-item launch with `takeFirst` takes the first items in list order — never an error: `result.launches`
  (`{ launch, items, taken, branches }`, `BranchStatus`) and `onLaunchItemsTruncated` show it. A
  copy is `critic-agent#2` in `result.path`, traces and events (`step.copyNumber` from 1, a per-item
  run's `step.itemIndex` from 0; every run of one launch is one visit of its node, so all share its
  `visitNumber` and `maxVisits` counts launches); the join's lists keep listed / item order. A failed branch aborts
  its siblings and the join takes `.onError(E, …)` (class and cause chain) or fails
  the execution with the branch's error; `.onError(E, skip())` on a branch drops only a `StepError`, a
  limit in a `skip()` branch fails the launch, and `app.cancel` cancels the whole execution — never a
  branch outcome, never taken by `.onError` (S21). A model router in a
  `chooseMany([…])` decides its routes in one call — a `Decision.boolean` per route on a decision
  model, one answer tool with a boolean per route on a chat model (tests: `decideWith({ "<target
name>": 0.9 })`); all no launches none of them (`[]` is an answer, S23).
- **Child workflows (#263):** a step may be an ordinary `@Workflow` of the application —
  `.toWorkflow(W)` (one child), `.onRoute(toWorkflow(W))`, or `.forEachItem(toWorkflow(W), { takeFirst, maxConcurrency })`
  (one child per item, right after a step whose output is `listOf(ItemDto)`, then `.join()`).
  Each edge picks the child's start by class, never by name: a child with one start is entered
  through it; else the start with a required field of the item's type (per item) or of the chain's
  current value (the step's output right before) — of several, the one whose other required
  fields are on the parent's path; none → `[graph.no-matching-start]` (the starts and their inputs
  listed), two → `[graph.ambiguous-start]` (fix: a subclass as one start's input) — both compile
  errors too, through the child's generated `Inputs` entry. `agboss describe` prints each edge's start.
  The child's scope starts with its start input only (`[input.missing-on-path]` per edge for the
  chosen start's required fields; its optional ones may be missing); its result is one of its
  finishes' outputs — one class continues the path, several are a `oneOf(…)` and `.onFinish(F, …)` per finish or `.toOneOf([…])` with one
  branch per class (two finishes of one class are one branch), and
  after a per-item launch the join gives `listOf(…)` (S53: one polymorphic list). Errors:
  `.onError(E, …)` right after `.toWorkflow(W)` or `onWorkflow(W)`, and right after the join (the
  join's own handler). A per-item child with no finish reachable from one of its
  `.onError` side paths warns `[graph.child-without-failure-finish]` (an error under `language: { warnings: error }`).
  Any side path that can catch a `LimitError` (the class, a subclass, a parent such as
  `AGBossError`) leads only to actions and finishes — `[graph.limit-handler-uses-model]`. A child
  may handle a failure too: `.onError(E, toWorkflow(W)…)` (S85), one more side-path starter. A
  child need not be listed in `@Application({ workflows })` — it belongs to its parent's
  application and runs alone through its own starts. At run time (#263 PR 2, S37; ADR-0022, #333
  PR 1) the child is a node of its parent whose subgraph is the child's compiled graph (Studio
  draws it inside) — a run of its own: its graph runs as a root graph on its own checkpoint thread
  `<parentThreadId>/child/<childExecutionId>` (never a thread of the API), awaited in its parent's
  step; the launching task's `checkpoint_ns` on the parent's thread holds only a marker (its
  identity and thread, `flow/runtime/child-thread.ts`); its end is read at the checkpoint its own
  run wrote last (a re-entry and a remote child's parent: its thread's leaf), never at the
  thread's greatest checkpoint id — a UUIDv6 of the wall clock, out of order once the host's clock
  steps back (#661, `child-thread.ts`); every read of a thread's latest checkpoint — a resume, a
  recovery, a re-entry — goes through `OrderedCheckpointSaver` over the listed saver
  (`app/leased-checkpointer.ts`, #682; the latest read of a marked thread is one `latestByStep` index read where the saver has it, #962): a `put` whose id sorts below its thread's greatest first
  marks the thread (namespace `agboss-out-of-order`), whose latest is then its highest LangGraph
  step; a child that rests at a pause makes its
  parent's node interrupt with a waiting marker (`child-own-thread.ts`, no pause), its pauses read
  through it and its answers forwarded by the node (`run/waiting-pauses.ts`, `run/resume-map.ts`);
  **On any instance (#333 PR 2–4, S6–S9):** `@Workflow({ placement:
ChildPlacement.AnyWorker })` on the child (#1286: never on the flow; else `@Application({ defaults: {
workflows: { placement } } })`, else `CurrentProcess`; `OtherWorker` is never claimed by the instance that
  queued it and fails the parent's step with `StepError.ChildWorkerUnavailable` (`step.child-worker-unavailable`) after `executionLimits.childClaimTimeout`;
  `IsolatedWorker` runs in a forked process of its own — `@Application({ isolatedWorker: { entry } })`, `app/remote/isolated-supervisor.ts` forks, the fork's one worker claims the child by its id with `claimIsolatedWorkerByTenantIdAndExecutionId`, `[application.isolated-worker-invalid]` — #1286b; a timed-out `OtherWorker` child's row is withdrawn atomically, `withdrawByTenantIdAndExecutionIdIfQueued`, #1286a) — the parent's node queues the child in the application's
  `ChildExecutionQueueRepository` (`flow/runtime/remote/`) and waits inside its step on its row
  (woken in-process by its worker, after the worker has completed the row and announced the child's
  end while still holding the child's lease and before the lease's cleanup, #917 — else every second
  on the `Clock`; only that in-process wake follows the announcement: a parent's fallback look or a
  parent on another instance can read the finished row first, so the child's end event and the
  parent's continuation have no promised order, #917; the parent yields its lease in
  `ExecutionLeaseRepository` while waiting and reclaims it before continuing, #333 PR 4 — yielded,
  not released: still its own there and renewed, so no other instance's sweep takes it over, #516);
  an instance with a free step slot (#332) claims it at once in-process or when the store's watch
  wakes it (#777: `ChildExecutionQueueRepository.watchQueued`, optional — a hint, opened before the
  sweep's first look, `app/remote/child-queue-watch.ts`; a wake-up lost costs at most a sweep), else
  at its sweep, every 30 s (`app/remote/child-workers.ts`), holds a 30 s lease under `(tenantId, childExecutionId)` in
  `ExecutionLeaseRepository`, runs it as a root graph on its own thread and completes the row —
  answered or failed, it retires the lease (#520: `retire`, never taken again, so a stale instance
  that resumes takes no lease of finished work; a paused one releases it);
  a crash or a graceful stop past `shutdownTimeout` (S7) leaves the row `Running` so a live worker
  reclaims only that child once its lease is free and continues it from its last checkpoint (the
  lease a reclaim takes is kept only for its own look's claim of the child, else given back, #720:
  a claim whose answer was lost never leaves a lease renewed with no pass behind it);
  a cancel or the tree's end stops it at its next look (10 s). Its depth and the root's budgets are
  checked where it runs, and each spend is written to the root's counters the moment it is made
  (`ledger: { state: LedgerState.RecordedElsewhere }`, #333 PR 3; #727: every tallied spend, its
  siblings' and its parent's too, the state's record marked `LedgerState.Written` with its
  `ledgerId` and `madeAt`, #817, and checkpointed only once written; the child
  queued only once its parent's spend is in the ledger, #732) — its parent's pass takes that spend
  in with a read of the counters before its state shows it, so it counts once (#685). A remote child that pauses completes its pass at `Paused` and
  interrupts the parent's node with `{ waitingForChild: { …, remote: true } }`, forwarding the
  child's resume map through the queue on `app.resume` (#333 PR 4); its failure is kept as its
  durable record and rebuilt as a `RecordedError` that `.onError` routes as the original (#598:
  a side path on the child's own error class is taken on every instance). Its own `executionId`
  (kept in its marker — a pause, a restart or a crash continues it with the same id, no second
  `onExecutionStart`), its own path, steps and `maxSteps`, no thread history; it inherits the
  thread, `ownerId`, tenant and the execution's own fields, and spends from the root's budgets (a
  child's own execution budget applies only when it runs as the root). An uncaught error of its
  own — a step's failure, its `maxSteps`, a node's `maxVisits` — fails the parent's step with
  `StepError.Child` (`step.child`, a `StepError`: `cause`, `childExecutionId`,
  `itemIndex`, `workflow`), so its handler may be an agent; an exhausted budget or a cancel stops
  the whole execution as it is (S25). A paused child does not stop its siblings; its pause is the
  root's — in `result.pending` with its `childExecutionId` (and `itemIndex` per item), answered by
  `app.resume({ pauseId, decision })` like any other. `result.children`
  (and `result.record.children`) are the nested records — `ChildExecutionStatus`, start and input,
  finish and output or error, path, own spend, own `pauses` (the resolved pauses its own steps asked,
  #267 S124), own children; `result.handledErrors` the failures
  a side path took; observer events carry `parentExecutionId` / `rootExecutionId`.
- **Recursion (#264, #1287):** a workflow launches itself by a thunk of its own class — a decorator's
  arguments are evaluated before its class exists, `() => Self` is read later, at assembly — a child
  like any other: `.toWorkflow(() => Self)`, `.onRoute(toWorkflow(() => Self))`, `.forEachItem(toWorkflow(() => Self),
{ maxItems })`, the node of the workflow's own name (one class = one node; its own path
  `onWorkflow(() => Self)…` from two places). `toWorkflow` / `onWorkflow` take `Class | (() => Class)`
  (`TargetRef`, `resolveTarget`, `UnwrapTarget` in `src/flow/target-ref.ts`, shared with `@Router` routes);
  the builder keeps the thunk unread (`withTarget`) and every reader of a step's `target` sees the
  class. `@Workflow` returns `void`, so a class's type never depends on its own decorator. It is the
  workflow's own compiled graph, run from the registry — never its own subgraph (Studio: the node
  of its own name, marked `recursive: maxDepth N` in its `getGraphAsync` metadata). `@Workflow({ executionLimits: { maxDepth } })` is required (`[graph.recursion-without-depth]`);
  `executionContext.depth` is 1 at the root, each child record has its `depth`, the last level is
  `depth === maxDepth` — no model sees the depth, a domain level is an `input` field (`TopicDto.level`).
  The **soft stop** on the last level: of a branch (`.toOneOf` / `.onRoute`) the options whose path
  launches the workflow itself before the next branch are not offered — an agent's variants leave its
  response schema (a second cache prefix for that level), a model router's routes are hidden, a code
  router returning one is `StepError.RouterDecision`; each such branch keeps one that does not recurse
  (`[graph.recursion-without-exit]`). A launch decided by code or data past `maxDepth` does not start:
  `StepError.Child` caused by `LimitError.Depth` (`limit.depth`: `workflow`,
  `maxDepth`, `depth`; a refused child record with an empty path) — `.onError(LimitError, …)`
  right after the launch, `.onError(…)` after a per-item join. Only direct recursion
  (`[graph.mutual-recursion]`, also for a class undefined by a circular import). Each level has its own
  `maxSteps`; the root's budgets count the tree. `agboss describe`: `recursive: maxDepth
3, on the last level: researcher-agent → TopicReportDto only`, a list's producers
  `topic-research-workflow ×0–5`. The launch is typed like any child's: `typeof Self` is branded by
  `.agboss/types.d.ts`, its `Inputs[name]` is the union of its starts' inputs (a path that cannot fill it
  is a compile error), what a child gives is derived by the analyser; no claim travels in the path's
  type, no `ThisWorkflowOutputs` table.
- **The tree's concurrency cap (#264 PR 2, S27):** `@Workflow({ executionLimits: { maxConcurrency } })` of the
  root (default 10, a whole number from 1 — `[limits.max-concurrent-executions-invalid]`) — how many
  executions of the tree work at once. An execution holds a slot while one of its working steps
  (agent, router, action — a branch too; starts and finishes take none) runs; its parallel branches
  share it; at a join, while its child runs or paused it holds none. A step without a slot waits in the
  queue (no error): a parent closing its branch (its step right after its child or its children's
  join) first, then the deepest, `seconds(10)` of waiting = one level deeper (`AGING_STEP`, the
  `Clock`). Both a launch's `maxConcurrency` and the cap hold; a child's own smaller cap limits its
  subtree (a larger one → `[limits.child-concurrency-above-parent]`, a warning). A quorum's deadline
  excludes the time its branches wait for a slot (`QueueTime`). In-process (`TreeSlots` per `rootExecutionId`
  in `runtime/launch/launch-registry.ts`, made per pass; the claim `inTreeSlot` in `runtime/step-frame.ts`),
  or in `RateLimitRepository` (`SharedTreeSlots`, `tree:<tenantId>:<rootExecutionId>` and
  `:subtree:<executionId>`, renewed while held, polled on the `Clock`) when the tree can launch on
  any instance (#333 PR 3, S8): a resume or a recovery rebuilds the queue from the
  unfinished tasks; a waiter whose signal aborts (a failed sibling, a cancel) leaves it. `agboss describe`
  prints `maxConcurrency 6 (set)` for a workflow that launches children.
- **The instance's cap on steps (#332):** `@Application({ executionLimits: { maxConcurrentSteps } })` (a whole number from
  1, `[limits.max-concurrent-steps-invalid]`; unset → no cap) — how many agent, router and action
  steps (branches too) one application instance runs at once, over every tree and tenant. A step
  takes its tree's slot, then one of the instance's (`StepSlots`, `src/app/step-slots.ts`, one per
  `createApp`, loaded lazily) with the same claim and queue order (`runtime/launch/slot-queue.ts`:
  closing a branch first, then the deepest, aged on the `Clock`); never an error. A step waiting in
  a provider's rate-limit queue keeps its slot; a waiter at `app.close()` is interrupted at the
  shutdown timeout and recovered elsewhere. A full instance reports `isBusy: true` (not `isReady`) on
  its `HealthReport`, orthogonal to `status`, and its recovery sweep starts at most its free slots' worth of recoveries per look;
  `agboss describe` prints `maxConcurrentSteps 32 (set)` (`--json`: `maxConcurrentSteps`).
- **Quorums (#279):** after `.inParallel([…])` a join may count answers instead of waiting for
  all — `.joinQuorum({ min, max, deadline })` (options always an object; `max` defaults to `min`,
  `deadline` in units: `seconds()`, `minutes()`, `hours()`) or `.joinQuorumGroups({ deadline })`
  followed by `.onGroup([A, B], { priority: 1 }, subPath)` per group (#1284: `.onError(E, …)` right after the
  join, never after an `.onGroup`), where every group continues its own path (1 is the highest priority;
  nothing follows the groups but `.onGroup(…)`). `@Arbiter`
  classes (`arbiters/*.arbiter.ts`, `-arbiter`) decide whether an answer counts, attached with
  `.arbitratedBy(X)` between the launch and the quorum (`.arbitratedBy(…).join()` does not compile):
  one arbiter per launch (#1282: no `anyOf`, no and / or — the rule and its escalation from code to a
  model live in the class), after `.inParallel([…])`, `.forEachItem(…)` (`.joinQuorum(…)` only) or
  `.inParallel([…])`. `criteria: [{ target, prompt }]` with `model` and `prompt` — a model arbiter, one
  entry per target of the launch; `@Arbitrate(A, B, …) isMeaningful(answer: XDto): boolean` — an
  arbiter of code, a method per one or more targets (copy / item through `deps: [ExecutionContext]`);
  `deps: [ArbiterChatModel]` (`invoke`) or `[ArbiterDecisionModel]` (`decide`), plus `model`, lets that code ask its own model where it must (the token names the kind; a provider of the other kind is `[model.incompatible-provider]`, #1463) (charged under
  `arbiter:<name>`, behind the budget check, partial spend kept); a missing target is
  `[arbiter.unhandled-target]`, an extra one `[arbiter.unknown-target]`, two `[arbiter.duplicate-target]`.
  What the counted answers give is derived from the launch (a repeated class or a shared
  `output` → `listOf(XDto)` in every form); after `.joinQuorum({ min })` with `min` below the
  agents launched a single answer is `optional(XDto)` (a step that requires it fails
  `[input.missing-on-path]`); a group's listed agents are required on its path. `[flow.quorum-impossible]`: `min` above the agents (or `maxItems`), a group
  that can never complete. `agboss describe` counts a list's producers (`critiques: critic-agent
×1–2`). At run time (#279 PR 2, S26) the quorum is decided inside the launch's superstep: after
  each branch's agent its arbiter chain runs in the same slot and frame, then the answer is
  recorded at once — `BranchVerdict.Counted` (with its `acceptedSequence`, the join's order),
  `Rejected` (`rejectedBy`: the arbiters) or `Surplus` (accepted after the quorum was decided); once
  `max` is counted, a group has won, or the quorum can no longer be reached, the rest is cancelled
  (`BranchStatus.Cancelled`, a running check too). Under a quorum a branch's own step failure only
  leaves its place empty. `deadlineAt` is taken from the `Clock` at dispatch and kept in the
  launch's ticket (a pause counts as time); after a resume or a crash the quorum is rebuilt from the
  finished branches' records and an expired deadline cancels the rest without running them. The
  join decides from the records only: the counted answers (the winning group's own path), or
  `StepError.QuorumNotReached` (`step.quorum`) into `.onError(…)`; an arbiter that throws or whose
  model does not answer is `StepError.Arbiter` (`step.arbiter`), both `StepError`s. A model
  arbiter makes one decision per answer under `arbiter:<name>` (tests: `mockModel(Arbiter)
.thenReturn(decideWith({ counts: 0.9 }))`; a code arbiter is created by the container).
  `result.launches` (`isQuorumReached`, `group`, each branch's verdict) and
  `onQuorumDecided` (`QuorumDecidedEvent`) show it. `agboss generate arbiter <name>-arbiter
--workflow <name>-workflow [--agent <name>-agent]` writes a code arbiter for a launch.
- **Node kinds:** `@WorkflowStart` (input: a DTO, a list or a map of fields),
  `@Router`, `@Agent` (`input` fields, `output` — answered through answer tools, or text without
  them; an agent whose only tools are its answer tools sends `parallel_tool_calls: false`, and a
  move of several answer calls is one answer when they repeat it exactly, refused when they differ,
  #649), `@Action` (code, no model: `execute(input)`; its execution through `deps: [ExecutionContext]`;
  `compensateWith: UndoAction` / `committedBy: CommitAction`, #339 — checked at assembly: the
  undo reads only what the path holds right after the action, `[action.invalid-compensator-input]`;
  an `.onError` side path after it reaches a finish only through its undo, newest
  first, `[flow.uncompensated-action]`, `[flow.compensation-out-of-order]`; with `committedBy` every
  path from it runs the committer or the undo, `[flow.uncommitted-action]`; `committedBy` without
  `compensateWith` has no effect, `[action.committer-without-compensator]`; `agboss describe`
  prints both. At run time (#340) each success opens a record in the execution's `compensations`
  (with a snapshot of what its undo reads) — committed by its committer or a finish (a child's
  finish commits none: it moves its open ones up to its parent, which commits or undoes them, #1281b — and a step of the parent that fails into an `.onError` undoes them first, before the side path, `CompensationReason.StepFailed`), closed by its undo on a side path (`CompensationReason.SidePath`);
  a failed join undoes its finished undoable branches before `.onError` or the failure
  (`JoinFailed`, newest first, after awaiting the launch's running branches), each in its own frame
  — key `<step key>:compensation`, `step.compensates`, a clean-up `signal` bounded by
  `@Application({ executionLimits: { compensationTimeout } })` (default `seconds(15)`) and a lost lease, no slot, no
  budget check, run only while its holder's own fence holds (#605: `assertHeld()` before the undo
  starts, so a holder already past its lease reports no `onCompensationStart`, and #640: again right
  before the undo action, after its awaited `onCompensationStart` / `onActionStart` — whose events are
  masked first, a model call with the policy's `model` — with nothing awaited between that check and
  `execute`; a holder past its lease, its tree taken over, undoes nothing: a hand-over; what is left is
  the undo action's own run up to its write, which only a fenced write closes; #662: every action's
  visit — a side path's undo action too, and a forward step — checks the same fence right before its
  `execute`, after its awaited `onActionStart`: a holder past its lease runs no action, a hand-over); an undo that fails → the rest still run, then `ExecutionError.CompensationFailed`
  (`execution.compensation-failed`, `failures`, `cause`), never taken by a side path; `result.compensations`,
  `onCompensationStart` / `onCompensationEnd`, `toHaveCompensated(A, { by, reason?, status? })`.
  An execution that ends without a finish (#340 PR 3) undoes its open records the same way, newest
  first, before it ends — `ExecutionFailed` for an uncaught failure or limit, `ExecutionCancelled`
  for a cancel or a failed sibling branch: a child in its parent's node before its error is raised, a
  root by the lease's holder after its pass fails (before its record is failed — `running` while
  the undo runs, #340 S7 —, its keys go and `onExecutionError`, whose `compensations` lists what
  ran), `app.cancel` of a paused tree after withdrawing its pauses and before it returns (an undo
  that failed → it rejects with `ExecutionError.CompensationFailed`), a cancel request (#360) found at lease
  take first; durable (#340 PR 4): `@agboss/unwinding` before a root's undo and
  `@agboss/compensated/<key>` after each success — the instance that takes the tree over
  (recovery, a resume) finishes the rest without a pass, a re-entered child its own before any
  step (`@agboss/unwinding:<childExecutionId>`); a failed join's undo is marked the same way
  (#607: each success marked before the next undo and before the join's update or error is
  written, the entries read through the marks first — a holder that runs the launch's superstep
  again, or undoes the root, skips it, and the join's update closes what an earlier pass undid, so
  a finish never commits it). So every automatic undo — a join's, a root's (failed, cancelled, out
  of budget), a child's on either placement, a recursion level's — runs to effect once across
  takeovers when its effect is fenced by its step key (an idempotent write, `Idempotency`): never
  again once marked done, never by a holder past its lease (#605); a holder that stops between
  its undo action and the mark leaves it to run again under the same key (at least once, as any
  step; `tests/app/undo-once.matrix.test.ts`); it awaits the tree's
  running step bodies up to `compensationTimeout` (one returning later is undone at once, in
  process), reads the records from the checkpoint and the instance's registry, writes the undo's
  spend to the ledger at once; `ExecutionError.CompensationFailed` passes a child's boundary as it is — the
  parent undoes its own), `@WorkflowFinish`
  (output DTO). `app.execute(Start, input)` is typed by the generated tables:
  `input` is the start's input, `result.output` the finishes' outputs.
- **Assembly rules** fail before any model call with **all** violations at once (`ConfigError.GraphRules`,
  stable codes `flow.*` / `graph.*` / `input.*` / `io.*` / `launch.*` / `router.*` / `arbiter.*` / `judge.*` / `eval.*`): names end with their kind
  (`-agent`, `-router`, `-action`, `-workflow-start`, `-workflow-finish`, `-workflow`, an
  `@ToolApproval`'s `-tool-approval`, an `@ExternalTask`'s `-external-task`) and are unique
  in the application (`[name.kind-suffix]`, `[graph.duplicate-node-name]`); DTO classes on paths
  end with `Dto` (`[dto.name]`) and never hold themselves through `@Nested` / `@List`, directly or
  via other DTOs (`[dto.cyclic]`, naming the component and `A → B → A`; #1080); an action's `oneOf` / `listOf(A, B, …)` output whose classes one plain value could all satisfy (`[dto.ambiguous-one-of]`, #1288); a path ends in a finish; a router's `.onRoute(…)` paths (or its `chooseMany([…])` list in a launch) name exactly its
  routes (`[router.routes-mismatch]`; a route's `target` is a class or a thunk `() => Class` for one
  declared below the router, #1271); a node on a cycle has `maxVisits`. No field reads an outdated
  value — one built from an older version of what was renewed since (`[input.outdated-on-path]`,
  #271; a loop of classes built from each other needs nothing written: a new value outdates what was built from the old one); a node reads the earlier versions of a value as
  `historyOf(OfferDraftDto, { maxPrevious: 2 })` — `{ current, previous }` (no tags). At run time the scope holds
  current values only: a write moves the older value and everything built from it to
  `outdatedValues` (`result.record`, `outdated: { byValueId, reason: OutdatedReason… }`), one
  `onValuesOutdated` event per cascade (Wiki → Path-scope).

<!-- snippet-context
import { Action, Agent, LimitError, Workflow, WorkflowFinish, WorkflowStart, onAgent, onStart, toAction, toAgent, toFinish, inline, Ttl } from "@agboss/core";
import { days } from "@agboss/core/units";
import { Bool, Text } from "@agboss/core/dto";
import { oneOf } from "@agboss/core";
import { seconds } from "@agboss/core/units";

export class ShortlistDto {
  @Text({ prompt: "the shortlisted candidates" })
  candidates!: string;
}
export class OfferDraftDto {
  @Text({ prompt: "the offer text" })
  text!: string;
}
export class ChangesRequestedDto {
  @Text({ prompt: "what to change" })
  notes!: string;
}
export class DraftApprovedDto {
  @Text({ prompt: "a note for the record", optional: true })
  note?: string;
}
export class OfferSentDto {
  @Bool({ prompt: "the offer was delivered" })
  delivered!: boolean;
}
@WorkflowStart({ name: "offer-workflow-start", description: "A shortlist", input: ShortlistDto })
export class OfferWorkflowStart {}
@Agent({ name: "draft-agent", description: "Drafts the offer", prompt: inline("Draft the offer."), model: "moonshotai/kimi-k2.6", input: { shortlist: ShortlistDto }, output: OfferDraftDto })
export class DraftAgent {}
@Agent({ name: "reviewer-agent", description: "Reviews the draft", prompt: inline("Review the draft."), model: "moonshotai/kimi-k2.6", input: { draft: OfferDraftDto }, output: oneOf(ChangesRequestedDto, DraftApprovedDto) })
export class ReviewerAgent {}
@Agent({ name: "editor-agent", description: "Rewrites the draft", prompt: inline("Rewrite the draft."), model: "moonshotai/kimi-k2.6", input: { draft: OfferDraftDto, changes: ChangesRequestedDto }, output: OfferDraftDto, executionLimits: { maxVisits: 2 } })
export class EditorAgent {}
@Action({ name: "notify-recruiter-action", description: "Tells the recruiter", effect: "at-least-once", reason: "a duplicate notice to the recruiter is acceptable", input: { draft: OfferDraftDto }, timeout: seconds(30) })
export class NotifyRecruiterAction {
  async execute(): Promise<void> {}
}
@Action({ name: "send-offer-action", description: "Sends the offer", effect: "at-least-once", reason: "a repeated offer mail is a duplicate the candidate can ignore", input: { draft: OfferDraftDto }, output: OfferSentDto, timeout: seconds(30) })
export class SendOfferAction {
  execute(): Promise<OfferSentDto> {
    return Promise.resolve({ delivered: true });
  }
}
@WorkflowFinish({ name: "offer-failed-workflow-finish", description: "No offer", output: OfferDraftDto })
export class OfferFailedWorkflowFinish {}
@WorkflowFinish({ name: "offer-sent-workflow-finish", description: "Sent", output: OfferSentDto })
export class OfferSentWorkflowFinish {}
// @snippet
@Workflow({ name: "offer-workflow", version: "1.0.0", runTtl: days(7), historyTtl: Ttl.Forever, flow: offerPaths })
export class OfferWorkflow {}
-->

```ts
// a review loop: the reviewer is reached from the draft and from the editor — its path is its own
export const offerPaths = [
  onStart(OfferWorkflowStart)
    .toAgent(DraftAgent)
    .toAgent(ReviewerAgent),

  onAgent(ReviewerAgent)
    .toOneOf([
      // the editor reads the requested changes: that tells this branch apart
      toAgent(EditorAgent)
        .onError(
          LimitError.Visits, // the editor's maxVisits spent: tell the recruiter, finish
          toAction(NotifyRecruiterAction)
            .toFinish(OfferFailedWorkflowFinish),
        )
        .toAgent(ReviewerAgent),
      toAction(SendOfferAction)
        .toFinish(OfferSentWorkflowFinish),
    ]),
] as const;
```

<!-- snippet-context
import { Agent, DecidedBy, Router, StepError, Workflow, WorkflowFinish, WorkflowStart, onStart, inline, skip, toAgent, toFinish, toRouter, Ttl } from "@agboss/core";
import { days } from "@agboss/core/units";
import { Bool, Text, WorkflowStartTextDto } from "@agboss/core/dto";
import { listOf, optional } from "@agboss/core";

export class CompanyDto {
  @Text({ prompt: "the company's name" })
  name!: string;
}
export class CompanyCheckDto {
  @Bool({ prompt: "whether the company passed" })
  passed!: boolean;
}
export class RankingDto {
  @Text({ prompt: "the companies, best first" })
  order!: string;
}
export class OrderStatusDto {
  @Text({ prompt: "where the order is" })
  status!: string;
}
export class RefundPolicyDto {
  @Text({ prompt: "the refund policy" })
  policy!: string;
}
export class LoyaltyOfferDto {
  @Text({ prompt: "an offer" })
  offer!: string;
}
export class CustomerReplyDto {
  @Text({ prompt: "the reply" })
  text!: string;
}
@WorkflowStart({ name: "screening-workflow-start", description: "What to look for", input: WorkflowStartTextDto })
export class ScreeningWorkflowStart {}
@WorkflowStart({ name: "support-workflow-start", description: "A customer's message", input: WorkflowStartTextDto })
export class SupportWorkflowStart {}
@Agent({ name: "screening-agent", description: "Finds companies", prompt: inline("Find them."), model: "moonshotai/kimi-k2.6", input: { message: WorkflowStartTextDto }, output: listOf(CompanyDto) })
export class ScreeningAgent {}
@Agent({ name: "company-check-agent", description: "Checks one company", prompt: inline("Check it."), model: "moonshotai/kimi-k2.6", input: { company: CompanyDto }, output: CompanyCheckDto })
export class CompanyCheckAgent {}
@Agent({ name: "ranker-agent", description: "Ranks", prompt: inline("Rank."), model: "moonshotai/kimi-k2.6", input: { checks: listOf(CompanyCheckDto) }, output: RankingDto })
export class RankerAgent {}
@WorkflowFinish({ name: "ranking-workflow-finish", description: "The ranking", output: RankingDto })
export class RankingWorkflowFinish {}
@Agent({ name: "order-agent", description: "Looks the order up", prompt: inline("Look it up."), model: "moonshotai/kimi-k2.6", input: { message: WorkflowStartTextDto }, output: OrderStatusDto })
export class OrderAgent {}
@Agent({ name: "refund-policy-agent", description: "Quotes the policy", prompt: inline("Quote it."), model: "moonshotai/kimi-k2.6", input: { message: WorkflowStartTextDto }, output: RefundPolicyDto })
export class RefundPolicyAgent {}
@Agent({ name: "loyalty-agent", description: "Finds an offer", prompt: inline("Find one."), model: "moonshotai/kimi-k2.6", input: { message: WorkflowStartTextDto }, output: LoyaltyOfferDto })
export class LoyaltyAgent {}
@Agent({ name: "answer-agent", description: "Replies", prompt: inline("Reply."), model: "moonshotai/kimi-k2.6", input: { message: WorkflowStartTextDto, order: OrderStatusDto, refund: optional(RefundPolicyDto), loyalty: optional(LoyaltyOfferDto) }, output: CustomerReplyDto })
export class AnswerAgent {}
@WorkflowFinish({ name: "support-workflow-finish", description: "The reply", output: CustomerReplyDto })
export class SupportWorkflowFinish {}
@Router({
  name: "support-router",
  description: "Picks everyone needed",
  decidedBy: DecidedBy.Model,
  model: "typesafe/jev-1.13",
  prompt: inline("Pick everyone needed for the customer's message."),
  input: { message: WorkflowStartTextDto },
  routes: [{ target: RefundPolicyAgent, prompt: "The message is about returns" }],
})
export class SupportRouter {}
// @snippet
@Workflow({ name: "launch-workflow", version: "1.0.0", runTtl: days(7), historyTtl: Ttl.Forever, flow: launchPaths, executionLimits: { maxSteps: 60 } })
export class LaunchWorkflow {}
-->

```ts
export const launchPaths = [
  // one agent per item of a list: its join gives one value per item
  onStart(ScreeningWorkflowStart)
    .toAgent(ScreeningAgent)
    .forEachItem(toAgent(CompanyCheckAgent), { takeFirst: 50, maxConcurrency: 3 })
    .join()
    .toAgent(RankerAgent)
    .toFinish(RankingWorkflowFinish),

  // a router decides which of its routes are launched, the rest run anyway; a chosen or skipped branch gives an optional(…) value
  onStart(SupportWorkflowStart)
    .inParallel([
      toAgent(OrderAgent),
      toAgent(LoyaltyAgent)
        .onError(StepError, skip()),
      toRouter(SupportRouter)
        .chooseMany([toAgent(RefundPolicyAgent)]),
    ])
    .join()
    .toAgent(AnswerAgent)
    .toFinish(SupportWorkflowFinish),
] as const;
```

<!-- snippet-context
import { Action, Agent, StepError, Workflow, WorkflowFinish, WorkflowStart, onStart, toAction, toAgent, toFinish, toWorkflow, inline, Ttl } from "@agboss/core";
import { Bool, Text, WorkflowStartTextDto } from "@agboss/core/dto";
import { listOf, oneOf } from "@agboss/core";
import { seconds } from "@agboss/core/units";
import { days } from "@agboss/core/units";

export class VendorDto {
  @Text({ prompt: "the vendor's name" })
  name!: string;
}
export class VendorScoreDto {
  @Text({ prompt: "how well the vendor fits" })
  score!: string;
}
export class VendorRejectedDto {
  @Text({ prompt: "why the vendor is not a fit" })
  reason!: string;
}
export class VendorCheckFailedDto {
  @Bool({ prompt: "the check could not be done" })
  failed!: boolean;
}
export class VendorRankingDto {
  @Text({ prompt: "the vendors, best first" })
  order!: string;
}
@WorkflowStart({ name: "vendor-check-workflow-start", description: "One vendor", input: VendorDto })
export class VendorCheckWorkflowStart {}
@Agent({ name: "vendor-checker-agent", description: "Checks a vendor", prompt: inline("Check it."), model: "moonshotai/kimi-k2.6", input: { vendor: VendorDto }, output: oneOf(VendorScoreDto, VendorRejectedDto) })
export class VendorCheckerAgent {}
@Action({ name: "mark-vendor-failed-action", description: "Records a failed check", effect: "read-only", input: { vendor: VendorDto }, output: VendorCheckFailedDto, timeout: seconds(30) })
export class MarkVendorFailedAction {
  execute(): Promise<VendorCheckFailedDto> {
    return Promise.resolve({ failed: true });
  }
}
@WorkflowFinish({ name: "vendor-scored-workflow-finish", description: "Scored", output: VendorScoreDto })
export class VendorScoredWorkflowFinish {}
@WorkflowFinish({ name: "vendor-rejected-workflow-finish", description: "Not a fit", output: VendorRejectedDto })
export class VendorRejectedWorkflowFinish {}
@WorkflowFinish({ name: "vendor-check-failed-workflow-finish", description: "Not checked", output: VendorCheckFailedDto })
export class VendorCheckFailedWorkflowFinish {}
@WorkflowStart({ name: "vendor-screening-workflow-start", description: "What to look for", input: WorkflowStartTextDto })
export class VendorScreeningWorkflowStart {}
@Agent({ name: "vendor-finder-agent", description: "Finds vendors", prompt: inline("Find them."), model: "moonshotai/kimi-k2.6", input: { message: WorkflowStartTextDto }, output: listOf(VendorDto) })
export class VendorFinderAgent {}
@Agent({ name: "vendor-ranker-agent", description: "Ranks", prompt: inline("Rank."), model: "moonshotai/kimi-k2.6", input: { checks: listOf(VendorScoreDto, VendorRejectedDto, VendorCheckFailedDto) }, output: VendorRankingDto })
export class VendorRankerAgent {}
@WorkflowFinish({ name: "vendor-ranking-workflow-finish", description: "The ranking", output: VendorRankingDto })
export class VendorRankingWorkflowFinish {}
// @snippet
@Workflow({ name: "vendor-screening-workflow", version: "1.0.0", runTtl: days(7), historyTtl: Ttl.Forever, flow: childPaths })
export class VendorScreeningWorkflow {}
-->

```ts
// the child: an ordinary @Workflow — one vendor, its own branches, a soft failure on its side path
@Workflow({
  name: "vendor-check-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(VendorCheckWorkflowStart)
      .toAgent(VendorCheckerAgent)
      .onError(
        StepError, // the child catches its own failure: one more class for its parent
        toAction(MarkVendorFailedAction)
          .toFinish(VendorCheckFailedWorkflowFinish),
      )
      .toOneOf([toFinish(VendorScoredWorkflowFinish), toFinish(VendorRejectedWorkflowFinish)]),
  ],
})
export class VendorCheckWorkflow {}

export const childPaths = [
  // one child per item: each VendorDto enters vendor-check-workflow-start; the join is the list
  // of the child's finish output classes
  onStart(VendorScreeningWorkflowStart)
    .toAgent(VendorFinderAgent)
    .forEachItem(toWorkflow(VendorCheckWorkflow), { takeFirst: 50, maxConcurrency: 3 })
    .join()
    .toAgent(VendorRankerAgent)
    .toFinish(VendorRankingWorkflowFinish),
] as const;
```

<!-- snippet-context
import { Agent, Arbiter, Arbitrate, Workflow, WorkflowFinish, WorkflowStart, onStart, toAgent, toFinish, inline, Ttl } from "@agboss/core";
import { days } from "@agboss/core/units";
import { Integer, Text } from "@agboss/core/dto";
import { listOf, optional } from "@agboss/core";
import { minutes, seconds } from "@agboss/core/units";

export class CandidateDto {
  @Text({ prompt: "the candidate" })
  name!: string;
}
export class ScoreDto {
  @Integer({ prompt: "the score, 1–10" })
  score!: number;
}
export class ScoreReviewDto {
  @Text({ prompt: "the review" })
  text!: string;
}
export class LegalReviewDto {
  @Text({ prompt: "the legal risks" })
  risks!: string;
}
export class CritiqueDto {
  @Text({ prompt: "an objection" })
  objection!: string;
}
export class FastScreenDto {
  @Text({ prompt: "why the deal is rejected" })
  reason!: string;
}
export class DealReportDto {
  @Text({ prompt: "the report" })
  text!: string;
}
@WorkflowStart({ name: "candidate-workflow-start", description: "A candidate", input: CandidateDto })
export class CandidateWorkflowStart {}
@Agent({ name: "score-a-agent", description: "Scores skills", prompt: inline("Score."), model: "moonshotai/kimi-k2.6", input: { candidate: CandidateDto }, output: ScoreDto })
export class ScoreAAgent {}
@Agent({ name: "score-b-agent", description: "Scores risks", prompt: inline("Score."), model: "moonshotai/kimi-k2.6", input: { candidate: CandidateDto }, output: ScoreDto })
export class ScoreBAgent {}
@Agent({ name: "score-c-agent", description: "Scores the hire", prompt: inline("Score."), model: "moonshotai/kimi-k2.6", input: { candidate: CandidateDto }, output: ScoreDto })
export class ScoreCAgent {}
@Agent({ name: "score-summary-agent", description: "Sums up", prompt: inline("Sum up."), model: "moonshotai/kimi-k2.6", input: { candidate: CandidateDto, scores: listOf(ScoreDto) }, output: ScoreReviewDto })
export class ScoreSummaryAgent {}
@WorkflowFinish({ name: "score-review-workflow-finish", description: "The review", output: ScoreReviewDto })
export class ScoreReviewWorkflowFinish {}
@WorkflowStart({ name: "deal-workflow-start", description: "A deal", input: CandidateDto })
export class DealWorkflowStart {}
@Agent({ name: "legal-agent", description: "Legal review", prompt: inline("Review."), model: "moonshotai/kimi-k2.6", input: { deal: CandidateDto }, output: LegalReviewDto })
export class LegalAgent {}
@Agent({ name: "critic-agent", description: "Objects", prompt: inline("Object."), model: "moonshotai/kimi-k2.6", input: { deal: CandidateDto }, output: CritiqueDto })
export class CriticAgent {}
@Agent({ name: "fast-screen-agent", description: "Screens", prompt: inline("Screen."), model: "moonshotai/kimi-k2.6", input: { deal: CandidateDto }, output: FastScreenDto })
export class FastScreenAgent {}
@Agent({ name: "full-review-agent", description: "Reports", prompt: inline("Report."), model: "moonshotai/kimi-k2.6", input: { legal: optional(LegalReviewDto), critiques: listOf(CritiqueDto) }, output: DealReportDto })
export class FullReviewAgent {}
@WorkflowFinish({ name: "deal-report-workflow-finish", description: "The report", output: DealReportDto })
export class DealReportWorkflowFinish {}
@WorkflowFinish({ name: "quick-reject-workflow-finish", description: "Rejected at once", output: FastScreenDto })
export class QuickRejectWorkflowFinish {}
// @snippet
@Workflow({ name: "quorum-workflow", version: "1.0.0", runTtl: days(7), historyTtl: Ttl.Forever, flow: quorumPaths })
export class QuorumWorkflow {}
-->

```ts
// arbiters/in-range.arbiter.ts — by code: one @Arbitrate(…targets) method per target of the launch
@Arbiter({ name: "in-range-arbiter" })
export class InRangeArbiter {
  @Arbitrate(ScoreAAgent)
  fromScoreA(answer: ScoreDto): boolean {
    return this.isInRange(answer);
  }

  @Arbitrate(ScoreBAgent)
  fromScoreB(answer: ScoreDto): boolean {
    return this.isInRange(answer);
  }

  @Arbitrate(ScoreCAgent)
  fromScoreC(answer: ScoreDto): boolean {
    return this.isInRange(answer);
  }

  private isInRange(answer: ScoreDto): boolean {
    return answer.score >= 1 && answer.score <= 10;
  }
}

// arbiters/valid-score.arbiter.ts — by model: a criterion for every agent of the launch
@Arbiter({
  name: "valid-score-arbiter",
  model: "typesafe/jev-1.13",
  prompt: inline("Count an answer only if it meets the criterion of the agent that gave it."),
  criteria: [
    { target: ScoreAAgent, prompt: "Gives a 1–10 score for technical skills, with a reason" },
    { target: ScoreBAgent, prompt: "Names at least two concrete risks" },
    { target: ScoreCAgent, prompt: "Ends with a clear hire / no hire" },
  ],
})
export class ValidScoreArbiter {}

export const quorumPaths = [
  // any two of three: the counted answers only, the third cancelled
  onStart(CandidateWorkflowStart)
    .inParallel([toAgent(ScoreAAgent), toAgent(ScoreBAgent), toAgent(ScoreCAgent)])
    .arbitratedBy(ValidScoreArbiter) // one arbiter; a hybrid one asks its own model only where its code cannot decide
    .joinQuorum({ min: 2, max: 3, deadline: seconds(30) })
    .toAgent(ScoreSummaryAgent)
    .toFinish(ScoreReviewWorkflowFinish),

  // groups: the first complete one (by priority) continues its own path
  onStart(DealWorkflowStart)
    .inParallel([
      toAgent(LegalAgent),
      toAgent(CriticAgent),
      toAgent(CriticAgent),
      toAgent(FastScreenAgent),
    ])
    .joinQuorumGroups({ deadline: minutes(1) })
    .onGroup(
      [LegalAgent, CriticAgent], // critic-agent is launched twice: a list, even of one
      { priority: 1 },
      toAgent(FullReviewAgent)
        .toFinish(DealReportWorkflowFinish),
    )
    .onGroup([FastScreenAgent], { priority: 2 }, toFinish(QuickRejectWorkflowFinish)),
] as const;
```

- **Routers:** a route **to a workflow finish** is worded as a stop instruction
  ("Stop and send the answer: …"), never "the answer is ready". `decidedBy` names who decides
  (#280): `DecidedBy.Model` — the router's `model` (a decision model like Jev, or a chat model)
  picks a route from its `input`; `DecidedBy.Code` — the class's `route(input: InputOf<Self>)`
  (`implements RouterHandler<Self>`, `deps` like an action, the execution through
  `deps: [ExecutionContext]`) returns `Route<Self>`, the generated union of its targets — no model
  call, cost 0, a target outside `routes` does not compile. Options are discriminated by
  `decidedBy` (`model` / `prompt` / a route `prompt` on a code router do not compile); both kinds
  take `input` (non-empty, `[router.empty-input]`) and `maxVisits`; a model router's route is `{ target, prompt }`, a code
  router's a class. In `.inParallel([…])` a router is a branch, `toRouter(R).chooseMany([…])`. A router that fails **fails the run** unless an
  `.onError(…)` right after it takes it: `StepError.Router` (`step.router`: `route()` threw or
  the model call failed, the original as `cause` — `.onError(DomainError, …)` catches it through
  the cause) or `StepError.RouterDecision` (`step.router.invalid-decision`, a sibling of `StepError.Router`, not its subclass: an
  answer outside its routes, never retried).
- `agboss describe` prints the flow in this grammar; Studio draws the same graph.

### Components and dependency injection

- **One class per file, folders by kind:** `workflow-starts/`, `routers/`, `agents/`, `actions/`,
  `workflow-finishes/`, `arbiters/`, `guardrails/`, `tool-interceptors/`, `memories/`, `tools/`,
  `services/`, `mcp/`, `rag/`, `rerankers/`, `a2a/`, `eval-suites/` (#396); files `*.workflow-start.ts`,
  `*.router.ts`, `*.agent.ts` (+ `*.prompt.md`), `*.action.ts`, `*.workflow-finish.ts`, `*.arbiter.ts`,
  `*.guardrail.ts`, `*.tool-interceptor.ts`, `*.memory.ts` (+
  `*.prompt.md`), `*.tool.ts`, `*.dto.ts`, `*.service.ts`, `*.server.ts` + `*.mcp.ts`, `*.rag.ts`, `*.reranker.ts`,
  `*.helper.ts`, `*.eval-suite.ts`, `*.a2a-agent.ts`, `*.a2a-expose.ts`.
- **Decorator = metadata, constructor = dependencies, methods = a contract:** `implements` for your
  own (`ActionHandler<Self>`, `RouterHandler<Self>`, `JudgeHandler<TReply>`), `extends` +
  `override` for a standard implementation (`McpServerClient`, `RagSource`, `SqliteFtsRagSource`). The check is
  on the decorator line, `implements` is documentation (#120 PR 4): every contract is a
  function-typed property (strict variance), so a method with a narrower parameter fails on
  `@Tool`, `@Rag`, `@Judge`, `@PiiPolicy`, `@ModelProvider`, … Prompts are
  `prompt` plus `promptVariables` — `prompt` is a `PromptSource` (#1347): a file path (`"./x.prompt.md"`; a string starting with `./`, `../` or `/` is a file, read next to the declaring file), `inline("…")` / `` inline`…` `` (the tagged form drops the common indentation) or a list of them; bare text does not compile (`[prompt.bare-text]` for a JavaScript caller) and there is no `promptUrls` — normalised
  at load — no BOM, `\n` line breaks, no blank lines at the edges, NFC; parts joined with one blank
  line — and sent and fingerprinted as normalised;
  `{{variables}}` are checked at assembly (`[prompt.unknown-variable]`); `promptVariables` is `Record<string, string | EnvRef<string>>` on `@Application`, `@Workflow` and every prompt-bearing component (the nearest wins; an `env(…)` reference is read once at assembly, from `createApp`'s `processEnv`): a `SecretRef` anywhere is `[prompt.secret-in-instructions]` (fails closed, a secret never reaches a model), a component's key no `{{key}}` of its prompt uses is `[prompt.unused-variable]`, a model reply interpreter's rendered instructions are in `promptVersion` (#1347c). What a node reads comes in
  its input message (`### field (from producer)`), never as `{{input.…}}` in instructions
  (`[prompt.input-in-instructions]`).
- **`deps`, one contract for every kind** (`@Injectable`, `@Tool`, `@Rag`, `@Judge`,
  `@Action`, a code `@Router`, `@InputGuardrail` / `@OutputGuardrail`, `@PiiPolicy`, `@Channel`): `deps` are checked
  against the constructor by the compiler and injected by the container. A token is a class or an
  `InjectionToken<T>`; values go in with `provide(TOKEN, value)` (a raw `{ provide, useValue }`
  does not compile), a class the container creates for a token with `provide(TOKEN, Class)` (#891:
  registered under that token only — `provide(EXECUTION_ID_STORE, PostgresExecutionLeaseRepository)`
  is the ids of a Redis lease store, never a second lease store; its instance the container's one of
  that class). A dependency without a provider fails at assembly (`Consumer: "TOKEN" is not
registered …`); a class in `providers` without a decorator fails with `[di.undecorated-provider]`.
- **One container per application instance, no scopes (#261):** one instance per class (a class
  listed by two workflows is one instance), created at start. A dependency on a contract gets the
  one listed class that `extends` it (two → `[di.ambiguous-implementation]`); one token with
  different values → `[di.conflicting-values]`; no `new`: `provide(Class, …)` fails with
  `[di.instance-provider]`. Hooks, each optional: `implements OnInit, OnStart, OnStop, OnDestroy` —
  `onInit` (dependencies first) → `onStart` at start (a failure stops it, naming the component and
  the hook); `app.close()` → `onStop` (no new executions) → the running ones awaited → `onDestroy`
  (dependants first; failures collected into one error); from `app.close()` on `execute` / `resume`
  reject with `ApplicationStoppingError` (`app.stopping`).
- **Infrastructure (#261):** a framework contract with a built-in in-memory default, one per
  application — `CostLedgerRepository`, `ExecutionRecordRepository`, `PausedExecutionRepository`,
  LangGraph's `BaseCheckpointSaver`, and the contracts shared by instances (#265):
  `ExecutionLeaseRepository` (one lease per tree, `acquire` / `renew` / `release`, `yield` /
  `reclaim` — #516: a yielded lease stays its holder's, renewed, refused to others until it expires —,
  `retire` — #520: a release for good, the work under it over; no `acquire` of the key gets it again —,
  `claimExecutionId` — #591: every execution id handed out, kept once, never removed —,
  `requestPause(tree, { mode, reason? }, transition?)` / `unpause` / `pauseOf` — #1341c: an operator's external pause on the same row and its `fencedThroughToken` (`GREATEST`, never cleared on the same token; an `Immediate` pause refuses writes of the root lease at that token or below with `ExecutionError.Fenced`, and a `reclaim` while it is set inherits the fence in its own atomic step); `markedOf(tree)` reads every mark in one read; `requestStop(tree, mode, transition?)` / `stopOf(tree)` — #1341b: the stop's durable mark beside the cancel's, on the same row, `InterruptMode.AfterStep` escalating to `Immediate`, an `Immediate` one fencing new writes with `ExecutionStopFencedError` unless a cancel is marked too (`Cancel > Stop`); `requestCancel(tree, transition?)` — #909: the tree's durable cancel mark (#1341d: with a `transition`, the thread's `thread_status_transitions` row is written in the mark's own transaction — `ExecutionRecordRepository.append` / `complete` / `completeIfStatus` write theirs in theirs, `app.getStatusHistory(threadId)` reads them, `statusHistory` / `forgetStatusHistory`), the fence the fencing stores of its backend read, permanent and on the tree's own lease row (#1117: a seed row before the first `acquire`, never lifted by a retention); on Redis, which writes no mark of its own, a delegation to the durable lease store under `EXECUTION_ID_STORE`, #1152 and #1198),
  `ExecutionTreeRepository` (`saveIfAbsent` / `findById` — the shared state of one request, removed
  when its tree ends), `RateLimitRepository` (slots as leases, windows and pauses — a provider's
  rate limit, 429 pause and circuit breaker, #266), `MeshRequestRepository` (the answers of trusted
  mesh requests by idempotency key, removed after `@Mesh({ deduplicationTtl })` by the recovery sweep,
  #398), `ChildExecutionQueueRepository` (#333 PR 2: children launched with
  `ChildPlacement.AnyWorker`, `saveIfAbsent` / `claimFirstByStatusQueuedOrderByDepthDesc` /
  `completeByTenantIdAndExecutionId`, rows removed with their tree; #777: the optional
  `watchQueued(onQueued)` → `ChildExecutionQueueWatch` wakes claimers when any instance queues a
  child — none on the in-memory and SQLite ones; on the in-memory one
  `[application.in-memory-child-queue]`), `ExecutionHistoryRepository` (#401: each root execution's `ExecutionHistoryRecord` — its
  `ExecutionRecord` with `executionId`, `rootExecutionId`, `threadId`, `tenantId`, `application`,
  `workflow`, `status` (`ExecutionHistoryStatus`), `startedAt` / `endedAt`, `start` + `input`,
  `finish` + `output`, `contexts`, `error` — masked like its traces, saved when its tree rests or
  ends, only with `@Application({ retention: { executionRecords } })` (unset → nothing kept; on the
  in-memory store `[application.in-memory-execution-history]`), removed by the recovery sweep once it
  ended longer ago; `agboss executions export (--tenant <id> | --all-tenants) --out <file.jsonl>
[--since] [--until]` writes it as JSON Lines, `kind: "agboss.execution-record"`, opening the stores
  only — `records.tenant-required`, `records.not-kept`), `ExecutionAuditLogRepository` (#501: the
  audit log, append-only — `save`, `findAllByTenantIdAndRootExecutionIdOrderByOccurredAt`,
  `deleteByOccurredAtBefore`; `ExecutionAuditEventRecord` = `LeaseTakeoverRecord` |
  `StepHandedOverRecord` (the step's `nodeId`, `visitNumber`, `idempotencyKey`) |
  `IdempotencyRunRecord` (`name`, `outcome`, the step, `writtenToken?`, `observedToken?`), identities and
  tokens only, masked like observer events; always written, whatever `retention.executionRecords` says,
  readable mid-run with `app.auditLogOf({ tenantId, rootExecutionId })`, removed by the recovery
  sweep after `@DatabaseStorage({ auditLogTtl })` (`Ttl.None` sweeps it at the next look, `Ttl.Forever` never); a kept
  `ExecutionHistoryRecord` carries its tree's rows as `auditLog`, so `agboss executions export` does)
  — and the
  `@ModelProvider` classes (#266; a driver one is not created by the container, a transport one
  is — on its first call, #385; a misplaced one in a workflow's `providers` is
  `[di.infrastructure-in-workflow]` too). Listed **only** at the application — `@Application({ providers })`
  (a class that `extends` the contract, `@Injectable`; in a workflow's
  `providers` → `[di.infrastructure-in-workflow]`), found by inheritance (two →
  `[di.ambiguous-implementation]`) — or, for the stores, given by **storage components** (#1321): `@Application({ storage:
AppDatabaseStorage })` or `storage: { database, cluster?, objects? }`, each a decorated class that holds its driver —
  `@DatabaseStorage({ name?, description?, driver: SqliteDriver({ path: env("…") }), auditLogTtl, ledgerEntriesTtl,
idempotencySecret?, piiSecret?, previousIdempotencySecret?, previousPiiSecret?, anonymisationSecret? })` (`SqliteDriver.inMemory()` for a
  test; the store packages bring `PostgresDriver`, `MongoDriver` — `defineStorageDriver` from `@agboss/core/stores` —;
  `InMemoryDatabaseStorage` is the built-in in-memory database an application with no `storage` gets), `@ClusterStorage({ driver:
RedisDriver(…) })` (the leases, the child queue and the rate limits; its lease keeps its execution ids in the
  database's lease row, which stays the authority for the fence token, the stop mark and the external pause — written
  before the cluster acknowledges) and `@ObjectStorage({ driver: S3Driver(…) | LocalDiskDriver(…) | InMemoryObjectDriver() })`
  (the files' bytes). Their `env(…)` / `secret(…)` references are read once when the application starts, never a
  literal. The stores come from the drivers: a store class listed in `providers` beside `storage` is
  `[storage.providers-conflict]`, `retention.auditLog` / `retention.costLedgerEntries` beside `auditLogTtl` /
  `ledgerEntriesTtl` is `[storage.retention-conflict]`, a secret shared by two keys `[storage.secret-shared]`;
  `agboss describe` prints each contract's implementation and why (the storage component, a listed class, or the
  in-memory default), each storage component, the budgets by scope and the count limits. Nothing is written to
  the home folder. The SQLite driver opens one `node:sqlite` connection per instance on its `path` (`:memory:` in tests;
  `SqliteConnection` is `@agboss/core/stores`'s), WAL + `busy_timeout`, atomic operations in
  `BEGIN IMMEDIATE`, time from the host's clock (`StoreClock`, #533: the test's clock in tests), and creates the whole 0.1.1
  schema when it opens (#1321c: one baseline in `agboss_schema`; a file an older build wrote is refused with
  `StoreError.SchemaMissing` and recreated, the CLI's `migrate` command moves a database to it with its `db` step, #1321f). The ready SQLite store classes
  (`SqliteExecutionRecordRepository`, `SqliteCostLedgerRepository`, `SqlitePausedExecutionRepository`,
  `SqliteExecutionLeaseRepository`, … #265) are what the driver builds; a project's own store for a backend no driver
  covers extends the contract and is listed in `providers` (no `storage`), through public tokens only, with `extends` +
  `override` and the class's own `deps` — `@Injectable({ deps: [SqliteConnection, Clock, ApplicationContext] })` (#265 S70) —
  a fencing store (the lease, fenced-effect and outbound-call stores) takes `StoreClock` in its place,
  `[SqliteConnection, StoreClock, ApplicationContext]` (#847: `StoreClock.now()` is a branded `StoreTime`, so a `Clock`
  there does not compile); `SqliteExecutionRecordRepository`
  adds `IdGenerator` (`[SqliteConnection, Clock, ApplicationContext, IdGenerator]`, the in-memory one
  `[Clock, IdGenerator, IN_MEMORY_DATABASE]` — it shares the thread status history with the in-memory lease store, #1341d —, #313). Every #265 store contract has `abstract ping(): Promise<void>`
  (#300: one fast round trip — the in-memory ones resolve, the SQLite ones `SELECT 1`; a project's
  own implementation adds it), what `app.checkReadiness()` calls. A store outside the core proves itself with
  the published contract suites (#481, `@agboss/core/testing/contracts`: `executionLeaseContract({
name, instance(seam), reset?, close? })`, one function per contract and the checkpoint saver),
  the same cases the in-memory and SQLite stores run — in one call, `storeConformance({ name,
reset?, stores: { executionLease, fencedEffect, outboundCall, executionAuditLog, rateLimit, … },
without? })` (#526 AC2: each claimed contract as `<contract> (<name>)` plus `store set (<name>)` —
  each fencing store's `static store` backend declared (#825: `{ backend, leaseCheck? }`), one with the set's lease store's — #542: and the
  leases its own contract ran on too —; a set with a lease
  store that leaves the fenced-effect, outbound-call or audit-log contract out, unless `without`
  says so, throws `StoreConformanceError` — `[store-conformance.missing-fencing-contract]`,
  `opted-out-store` (#543: a fencing store that declares `LeaseCheck.WithoutDoubleChargeProtection`
  fails every fencing case — a stale or expired lease refused, the zombie and lease races — and its
  `store set` case unless the call says `acceptWithoutDoubleChargeProtection: true`, which skips them
  with "store opted out of the lease check: no double-charge protection" and adds `gives NO
double-charge protection for …` — a fencing contract run on its own with the flag shows it in its own
  suite, failing `[store-conformance.opt-out-not-declared]` for a store that does not opt out —; every
  other case runs; the flag with no opted-out store fails),
  `lease-store-required`, `without-implemented`, `invalid-without`, `unknown-store` (#542: a key
  that names no contract), `empty`), which the core's own
  sets run (`tests/infrastructure/store-conformance.{in-memory,sqlite}.test.ts`, their targets in
  `tests/infrastructure/contracts/core-store-sets.ts`, `store-kinds.ts`); broken sets fail it
  (`tests/testing/contracts/broken-store-set.test.ts`: check-then-write, rows outside the
  transaction, a read-then-close `leaseStateOf`, a pre-#508 audit log, stores of no backend or
  another); and `interleavings (<name>)` (#533, `src/testing/contracts/explorer/`): a deterministic
  scheduler of simulated instances over the set's fencing stores (#694: its lease store alone, no
  `leaseStateOf` step, in a set without an outbound-call store) — every schedule of two up to
  `interleavings.depth` (default 8), seeded walks of three, the second's clock ± lease/2, ± lease,
  ± 10 × lease off the store's time, each operation sent once the one before was answered — checking
  one live holder, no write at a stale token, one effect per key, one charge per business key and no
  takeover of finished work after each step, a failure printing the minimal schedule, a search out
  of `interleavings.timeLimit` (default 8 min) or aborted with its case failing with the counts it
  explored and left (#590), never a pass — and one stopped while it cuts a violation down fails with
  the schedule as found, no store call after (#618); and AC7's
  two-outcome races forced in both orders (broken stores fail it,
  `tests/testing/contracts/explorer-sabotage.test.ts`). #799: nothing unchecked reads as a pass —
  `interleavings: false` is one skipped case, a `depth`, `walks` or `walkDepth` that is no whole number ≥ 1 (or a seed not whole, a `timeLimit` not positive) is
  `[store-conformance.invalid-interleavings]`, a set with fenced-effect or outbound-call stores
  below depth 4, 20 walks of 16 steps (or off) fails `store set`'s floor case
  (`[store-conformance.interleavings-below-floor]`), every contract not claimed is a skipped `does
not claim stores.<key>`, and `ragConnectorContract` reranks under `FailStep`
  (`tests/testing/contracts/visible-gaps.test.ts`, `rag-sabotage.test.ts`). #831: a store declares its
  optional capabilities on its entry or target — `childExecutionQueue: { instance, capabilities:
[StoreCapability.WatchQueued] }` (`StoreCapability`, `@agboss/core/testing/contracts`, with
  `VirtualClock`): a declared one's cases must pass, an undeclared one's are
  skipped with the reason on a store without it, a store that has `watchQueued` and does not declare
  it fails them (`[store-conformance.capability-not-declared]`, `capability-missing`; an unknown or
  foreign capability `[store-conformance.invalid-capabilities]`, `ContractCase.capability`); the set's
  entries are a `StoreSet` of `StoreEntry`s, each built from a `StoreInstanceContext`, the fencing
  contracts' bundles `FencedEffectTarget` / `OutboundCallTarget`. Wiki → Your-own-store. Under real faults (#484): `faultSuite({ name, storesModule: "<module
path>", database: { url, reset }, timeScale?, scenarios?, shard?, sabotages?, timeout? })` (`@agboss/core/testing/faults`, an
  entry of its own, never loaded by the root; #831: its public surface is the suite — `faultSuite`,
  `FaultSuiteOptions`, `FaultShard`, `FaultStoreSet`, `FaultStoreTime`, `FAULT_SCENARIOS` /
  `FAULT_SABOTAGE_SCENARIOS` (ids and titles), `FaultInvariant(Error)` — and the hold points —
  `withHoldPoints`, `StoreHoldPoint`, `processHoldPoints`, `reportHeldOperations({ instanceId,
onOperation, onHeld }) → undo`; the pods, the cluster (`FaultCluster`), the gateway, the proxy and
  the checkers are internal) runs the fixture application (`src/testing/faults/
fixture/`: reserve with an undo, a fenced charge, a payment through `Idempotency.sendOnce` to the test's
  gateway, a batch of `AnyWorker` children) in real `node` pods on one database (the module
  exports `faultStores`: providers, storage, business rows, and `storeTime` — #799:
  `FaultStoreTime.Database` for stores on the database's own clock, read at 1, `FaultStoreTime.Host`
  for the pods' clock, read at `timeScale`; none refuses the pod, `[fault-suite.store-time]`), with SIGTERM / SIGKILL / SIGSTOP /
  SIGCONT and a TCP proxy per pod (a file database: a store outage), 32 scenarios (#811 AC4: on a
  set that lists an `A2ATaskRepository` the pods serve the fixture over A2A — `a2aHttpListener` on
  127.0.0.1, its URL in the pod's `ready` — with an approved order, a question its caller answers;
  `s17-a2a-accept-crash` / `s17b-a2a-id-kept-crash`, a pod frozen after an A2A task's
  `saveIfAbsent` / after keeping its id — another pod's read settles it `FAILED a2a.start-lost`
  (fence won / a cancel request, then one start timeout later), the thawed start runs nothing;
  `s18-a2a-resume-vs-cancel` / `s18b-a2a-cancel-vs-resume` / `s18c-a2a-resumed-cancel-before-pass`,
  a follow-up's resume racing a `CancelTask` on two pods in both orders — `CANCELED`, undone once,
  nothing charged, the late resume `-32004`; `s18d-a2a-drain-took-answer-cancel` (#901), the
  answer taken by the first pass's drain, whose pass a cancel request stops, its pod killed before
  the tree's end marks that answer `Taken` — the waiting resume on the other pod reads the tree's
  failed record at its take and moves nothing (`-32004`, nothing charged), though its pause is
  still `Resolved` (a record store blind to the end no longer charges — the cancel's mark fences it, #909 — but never reads CANCELED); `s20-cancel-at-charge` / `s20b-cancel-at-payment` (#909), a live holder between its task's cancel request and its next renewal reaches the charge's fenced write / the payment's intent — refused, no gateway request, undone once, `CANCELED` (a lease store whose mark never lands fails them: `no-effect-after-cancel`); held at `StoreHoldPoint.LeaseRequestCancel`, `StoreHoldPoint.A2ATaskSaveIfAbsent`,
  `LeaseClaimExecutionId`, `PauseFind` (a resume before its mark, #850), `PauseResolve`,
  `A2ATaskStatusWrite`, `LeaseRenew`, `PauseMarkTaken`; a set that keeps no A2A tasks skips them with the reason; #720:
  `s16-claim-answer-lost`, a pod's claims of a child answered by the store and never heard, twice —
  the lease its reclaim kept goes back, the child runs once; `HoldRequest.loseAnswer` at
  `HoldPhase.After`, `StoreAnswerLostError`; #657, #658:
  `s14-ambiguous-answer-reconciled`, the gateway's answer lost after it charged, the key forgotten,
  the order paid again — recovered by lookup, not resent; `s15-key-expired-not-resent`, a replay-only gateway
  whose declared key retention passed before the takeover — nothing sent; #607:
  `s12b-marked-undo-not-again`, a pod frozen once its undo is marked done — the next pod ends the
  tree without undoing again, held at `StoreHoldPoint.TreeSaveIfAbsent`, a tree key by its family; #584: `s05c-zombie-reaches-payment-first`, a zombie at the payment's intent; #608: `s05d-zombie-recorded-not-sent`, a zombie between the payment's intent and its send — the new holder recovers and pays once, the zombie's `renewNow()` refused; #533: `s13-clock-ahead`
  / `s13-clock-behind` — a pod's clock ten leases off, `FaultPodOptions.clockSkew`; a pod's stores keep
  the run's time; #1059: bounded twins `s05*-bounded`, `s17-…-bounded`, `s17b-…-bounded` — the frozen pod keeps the store-call bound (`FaultPodOptions.isBounded`) and its held call is released only after its hand-over or its `store.call-timeout`; `s17c-a2a-claim-never-answers` (the task settles `FAILED store.call-timeout`), `s17d-a2a-accept-never-answers` (the accept answers `-32603`); `FaultPod.freeze()` is the pod's own SIGSTOP between two event-loop turns, never inside a SQLite transaction)
  (`tests/faults/s*.test.ts` on SQLite at `timeScale` 10, the `faults` vitest project, one file
  at a time), each checked by `faultViolationsOf` — `one-owner` (#840: a write accepted at a token no grant gave too; #876: a write never answered — its pod died — that the rows read at the end hold (an outbound call's row; a fenced effect's stored token as its next call read it back), checked as accepted), `finished-work-untouched`,
  `children-once` (each queue row completed once, each finished child's end heard at most once and never twice, #562 — a pod killed between a child's completion and its announcement leaves it unannounced, legitimately),
  `effects-once`, `no-undo-on-hand-over` (and a declined order released once, #607), `trees-finish`, `a2a-tasks-once` (#811, on every task id the run names: no state after a terminal one, told or written; the accepted status writes one version chain; the id kept once; nothing run by a task settled start-lost; no effect committed after a canceled task's cancel became durable — #909: no window, an undo's excluded), `no-effect-after-cancel` (#909, on every run: no fenced write that ran, intent recorded or attempt claimed by an operation invoked after a tree's `requestCancel` answered, but its undo's), `linearizable` (#533: the history
  against the sequential model of `src/testing/contracts/models/`, `linearizabilityOf`) — from the
  public API
  and the run's `OperationHistory` (every held store operation's invoke and complete, monotonic
  time); `withHoldPoints(Store)` (`StoreHoldPoint`, `processHoldPoints`) holds any store's
  operations before or after the store, the way scenarios force orders across processes; broken
  stores fail the scenario they target (`tests/faults/sabotage.test.ts`); #831: the suite's first
  case counts what it runs (`runs N of M cases: … (selected by scenarios:, shard k/n)`), every case
  it leaves out — not selected, another shard (`shard: { index, count }` or `"env"`, which reads
  `AGBOSS_FAULT_SHARD=k/n`; the scenarios then the sabotages, each in one shard), the sabotages
  off — is skipped with its reason, and after the scenarios it runs `FAULT_SABOTAGE_SCENARIOS`,
  each passing only when it breaks its invariant (`sabotages: false` skips them, visibly;
  `tests/faults/scenarios.test.ts`, `suite-registration.test.ts`); and a set whose fenced-effect or outbound-call store declares `LeaseCheck.WithoutDoubleChargeProtection` fails the suite's case `fences atomically …` (`[fault-suite.opted-out-store]`, #584). Wiki →
  Guarantees-across-processes; every guarantee of several instances with the assumptions it rests
  on and the checker that proves it: Wiki → Guarantees (#533). On the public surface alone
  (#511): every store call of a target is tracked on the case's `VirtualClock` (`clock.track`), so
  `advance` lets a database round trip finish; the checkpoint saver's `put` is given the versions
  LangGraph passes, so LangGraph's own savers (`MemorySaver`, `PostgresSaver`) pass as they are;
  every type a contract's members name is exported by the root entry (`Turn`, `ExecutionData`, …;
  #890: `Turn*`) or `@agboss/core/stores` (#890: the
  store-implementer entry — the contracts, every type they name, the rows at a store's boundary
  (`OutboundCallIntent`, …) and the core's store helpers (`assertEffectName`, `remainingOf`,
  `assertLedgerEntries`, …), none of which the root has; its report `api/agboss-stores.api.md`;
  `tests/public-api/contract-types.test.ts`, `stores-entry.test.ts`), with `totalCost(records)`, the sum a ledger adds
  (#521); every text and JSON value a store is handed comes back unchanged, a NUL character
  (U+0000) included — a NUL case in each JSON-storing suite (#521: the SQLite record store keeps
  free text as JSON text, migration 14; PostgreSQL's `jsonb` / `text` need JSON as text); a test
  signs mesh envelopes as a peer with `signedMeshEnvelope({ issuer, signingKey, body, issuedAt,
origin, callChain, … })` (`@agboss/core/testing`, the real client's `_meta["agboss.dev/mesh"]` value of an MCP call; an A2A call is signed by a test application's own `A2AClient`). A class reads its settings from a `defineEnv`
  (`deps: [appEnv]`); there are no declared environment fields.
- **Time is the application's `Clock` (#262):** infrastructure too — `now()` and
  `sleep(delay, signal?)`; the system's unless `@Application({ providers })` lists a class that
  `extends Clock` (created first: it may not depend on the contexts, whose `startedAt` it gives).
  Every time read and wait of the framework goes through it — the ledger's day, records, leases and
  their renewals, the recovery sweep, the shutdown timeout, a tool's `timeout`, a model call's
  timeout, retry backoff and `Retry-After` pauses; a component that needs the time injects it
  (`deps: [Clock]`). Lint `agboss/no-direct-time` fails `Date.now()`, `new Date()` / `Date()`
  without arguments, `performance.now()`, `setTimeout`, `setInterval`, `AbortSignal.timeout`,
  `Atomics.wait` (the one blocking pause, `pauseThread` — synchronous SQLite startup, bounded by the
  busy timeout, #911) and `node:timers` in `packages/agboss/src` (the real implementation, `src/infrastructure/clock.ts`,
  excepted) and in a project's `src/` outside its tests (the `eslint.config.js` `agboss create`
  writes, #388). Lint `agboss/no-internal-import` (#818) fails any import of `@agboss/core/internal`
  (the CLI's, no semver promise) and of `@agboss/core/channel-transport` (the channel packages', #1520: a message's reference
  unmasked) in every file of a project and of the examples.
- **Ids are the application's `IdGenerator` (#313):** infrastructure like the `Clock` (and in its
  module) — `newThreadId()` and `newExecutionId()`; every thread id the framework mints
  (`app.execute` without a `threadId`) and every execution id (roots, children, recursion levels)
  comes from it; a caller's own `threadId` is used as given, a recovered execution keeps its id. The
  built-in `RandomIdGenerator` (random UUIDs, the formats before #313) unless
  `@Application({ providers })` lists a class that `extends IdGenerator` (two →
  `[di.ambiguous-implementation]`, in a workflow's `providers` → `[di.infrastructure-in-workflow]`);
  created before the stores that inject it, so it may not depend on the contexts. Every id it mints
  is a key's text (#578, `keyTextRuleOf`: the framework mints through `CheckedIdGenerator`), else
  `ExecutionError.InvalidMintedId` (`execution.invalid-minted-id`: `generator`, `method`, `rule`, never the id)
  before the id is used or stored — `x\uD800` and `x\uDFFF` would be one tree in UTF-8;
  `app.resolve(IdGenerator)` gives that check, `app.resolve(<the listed class>)` the listed instance
  itself, unchecked (#614) — a component mints through `deps: [IdGenerator]`, never its own class. An id is
  never repeated over the life of the application's stores (#591): every execution id minted is kept
  by the lease store before anything else of it is written (`ExecutionLeaseRepository.claimExecutionId`,
  by the id alone, across tenants; `ExecutionIds` in `infrastructure/clock.ts`; the ids of before from the
  leases, the outbound calls' executions, #638, and the pauses' executions and trees, #663), and one any execution had —
  running, paused, finished, failed or cancelled — is `ExecutionError.DuplicateExecutionId`
  (`execution.duplicate-execution-id`: `generator`, never the id): a root refused, a child's or a level's
  launch failed before it starts; a resume or a recovery is not a create. A minted thread id the
  tenant has is minted again (#550), 100 times at most, then `ExecutionError.ThreadIdsExhausted`
  (`execution.thread-ids-exhausted`: `generator`, `tries`, never an id, #613 — #890: was
  `DuplicateThreadIdError`; `idGeneratorNameOf`, `@agboss/core/stores`, names
  the project's class for a store of your own). Never a `pauseId`
  (an answer credential: a random 128-bit token) and never a model call's id (the provider's).
- **Defaults cascade (#261):** `@Application({ defaults })` → `@Workflow({ defaults })` → the
  component's own field, merged field by field — the most specific level that sets a field wins,
  nothing set → the built-in. `defaults.router.model` is the model of `DecidedBy.Model` routers
  without their own (none anywhere: `[model.missing-provider]`), `defaults.guardrail.model` the guardrails' — separate, a
  guardrail never takes the router's (`[model.missing-provider]`); `agboss describe` shows each router's
  and agent's value and where it came from (`(own)`, `(desk-application)`, `(built-in)`).
- **Components keep no state:** another instance may continue an execution after a pause, so a
  component reads the execution from `ExecutionContext`, data that outlive a step live in the graph
  state, caches and deduplication are your own service over external storage. Lint
  (`agboss/no-component-state`) flags `this.x = …` outside the constructor of any component, and `agboss check` reads the source
  (`[state.instance-field]`, `[state.static-field]`, `[state.module-binding]`, #1460). The one
  escape hatch is `@AllowInProcessState({ reason })` (#1460, decision 79): a class decorator in the
  grammar of `@AllowAmbientEffects`, a non-empty reason, recorded in the `allowancesOf(cls)` list,
  printed by `agboss describe`/`--json` and covered by `configHash`; the statelessness check
  accepts the marked component (its fields, statics and the module-level state it or its helpers
  write) and nothing else — another component writing the same helper state is still reported.

<!-- snippet-context
import { Injectable } from "@agboss/core";
interface RedisClient {
  sAdd(key: string, member: string): Promise<number>;
}
@Injectable()
export class RedisClientProvider {
  readonly client: RedisClient = { sAdd: () => Promise.resolve(1) };
}
// @snippet
-->

```ts
@Injectable({ deps: [RedisClientProvider] })
export class SeenJobsRepository {
  constructor(private readonly redisClientProvider: RedisClientProvider) {}

  async markSeen(executionId: string, jobId: string): Promise<boolean> {
    const added: number = await this.redisClientProvider.client.sAdd(`seen:${executionId}`, jobId);
    return added === 1; // the state lives in Redis: any instance continues the execution
  }
}
```

- **Data are DTO classes** (`@agboss/core/dto`): `@Text`, `@Integer`, `@Bool`, `@Enum`,
  `@List`, `@Nested`, …; plain data, no methods; on paths wrapped as `listOf(Dto)`,
  `oneOf(A, B)`, `optional(Dto)`, `historyOf(Dto, { maxPrevious })` (an input: the current value and the
  earlier versions). Standard ones: `WorkflowStartTextDto`,
  `WorkflowFinishTextDto`, `ToolCallApprovalDecisionDto`, `RagSearchResultDto`, `PlainTextDto`
  (Wiki → Standard-DTOs). zod stays inside the framework.
- **Tool names** (#268 AC9): a project's `@Tool` is named like every component —
  kebab-case ending with `-tool` (`order-status-tool`, `[name.kind-suffix]`); a knowledge base has no
  tool of its own (a `@Tool` injects the `@Rag`); an MCP server's own
  tools keep the server's names (`read_text_file`, in `@McpServer({ tools })`). Every name a model
  sees fits `[a-zA-Z0-9_-]`, at most 64 characters (`[tool.name-too-long]`, `[tool.name-invalid]`),
  and is unique over local, MCP, knowledge-base and answer tools (`answer-<dto>`) — else
  `[tool.duplicate-name]`. A tool's `effect` is required (#1459): `"read-only"`, `"idempotent"` or `"at-least-once"` with a
  `reason` — the same option on `@Action`; `agboss check` verifies it against what the class reaches
  through `deps` (`[effect.undeclared]`, `[effect.read-only-reaches-write]`,
  `[effect.idempotent-unprotected]`, `[effect.undo-not-idempotent]`, …) and `readOnly` is gone. A
  service, an abstract `@Port`, an `InjectionToken`, an `@McpServer` and an `@A2AAgent` say what they do
  with the same option (`"pure"`, `"reads"`, `"writes-idempotent"` + `reason`, `"writes-db"`,
  `"writes-external"`): the one statement `check` takes on trust; `[effect.service-undeclared]`,
  `[effect.ambient-io]`, `[effect.read-only-kind]` and `[effect.unprotected-write]` read the source,
  and `@AllowAmbientEffects({ reason })` is the narrow hatch (it does not exempt a class from declaring `effect`). A run-time guard (ADR-0041, an `AsyncLocalStorage` scope stack and a per-port proxy the container puts on a service that says what it does) refuses, before the service runs, a call an `idempotent` step makes outside the `Idempotency` callback of its kind (`IdempotencyError.UnprotectedWrite`); `Idempotency.fenced(name, fn)` fences a `writes-idempotent` write. A tool's `timeout` has units: `@Tool({ timeout: seconds(5) })` (default
  30 s; there is no `timeoutMs`). What a model reads of one result is bounded (#336):
  `maxResultSize: kilobytes(256)` on `@Tool`, else `defaults.tools.maxResultSize`
  (application → workflow), else 128 KB, in bytes of UTF-8 — a longer rendered result (an error's,
  a knowledge base's search or context block too) is cut before PII masking with
  `\n[result truncated: N bytes, the first M kept]` (`onToolEnd`'s `isResultTruncated`;
  `[tools.max-result-size-invalid]`).
- **Tool interceptors (#384):** `@ToolInterceptor({ name, description, deps? })`
  (`tool-interceptors/*.tool-interceptor.ts`, `-tool-interceptor`) — a class with `@BeforeTool(Tool)`
  / `@AfterTool(Tool)` methods (`@BeforeTool(A, B)`: one method for several tools, the union of their
  inputs in, the intersection out) and / or plain `beforeAnyTool(call)` / `afterAnyTool(call)` (none:
  `[tool-interceptor.missing-handler]`; a non-tool target `[tool-interceptor.target-not-a-tool]`, two
  methods for one tool and phase `[tool-interceptor.duplicate-hook]`, a misspelt hook such as
  `beforeToolCall` `[tool-interceptor.unknown-hook]`), listed in `toolInterceptors` of `@Application` →
  `@Workflow` → `@Agent` → `@Tool` (lists add up, outer first; `excludeToolInterceptors`
  on an agent or a tool removes an inherited one, `[tool-interceptor.exclude-not-inherited]`,
  `[tool-interceptor.not-an-interceptor]`; `@Workflow({ excludeToolInterceptors })` removes an
  application-level one for the workflow). Runs in the tool call's frame (`step.callId`, its key and
  signal), after the arguments are checked against the tool's input and the PII block rules (#1295c: a call with invalid
  arguments, or a blocked value, meets no hook and no approval; the model reads the tool's own error or the refusal),
  before the tool's approval pause, its `onToolStart` and its stream `ToolCall` event, once — what was decided
  is kept by call id, so a resume at the approval reuses it and an approver's `overrideInput` are checked once more:
  `beforeAnyTool({ tool, agent, callId, input })` — arguments revealed; `ToolCall.typeOf(call)` is the tool class — then the tool's
  `@BeforeTool` method (the validated input DTO; a method taking no input runs before the validation), outer interceptor first,
  `ToolCallDecision.allow()` / `.allow({ input })` (the arguments the tool gets instead, validated
  against its input DTO again) / `.reply(message)` (the tool is not called, the model reads `message`
  as its result, bounded and masked, the step goes on) / `.block(reason)` (the step fails with
  `StepError.ToolBlocked`, `step.tool-blocked`, a `StepError`: `agent`, `tool`, `interceptor`,
  `reason`); `ToolCallDecision<out TInput = never>`; the tool's `@AfterTool(Tool)` method (output,
  input) and then `afterAnyTool({ tool, agent, callId, input, output })` on a successful result,
  inner interceptor first, each output validated against the tool's output — then `maxResultSize`
  and PII masking. One that throws, decides nothing or gives a wrong output
  fails the step (`StepError.Agent`, its error the `cause`). Never on answer tools, knowledge-base
  search tools or a tool called on its own. `agboss describe` prints `tool interceptors`, `--json`
  each agent's chains by tool, `configHash` covers them; `testUnit(I, options)` →
  `beforeToolCall(Tool, input)` / `afterToolCall(Tool, input, output)` → `{ output, spend }` (a phase with no hook at all: `TestSetupError`). **Guides and tool data (#1527):** a `@Tool` declines with `ToolRefusal.of({ reason, guide? })` (returned or thrown; `ToolCallStatus.Refused`) or attaches advice with `withToolGuide(output, guide)` (a non-enumerable symbol taken off before validation — the output stays a pure DTO); an interceptor adds `ToolCallDecision.allow({ guide })` (kept in `PreparedCall.guides` across an approval's pause) and reads failures with `@AfterToolError(Tool)` / `afterAnyToolError(error)` (`ToolErrorContext`: `kind`, `message`, `isRemote`) → `{ message, guide? }` or `block(reason)`. The collect node (`graph/agent-loop/reminder-envelope.ts`) mints the run's `reminderToken` at the first guide (`IdGenerator`-seeded) and frames each guide once as `<system-reminder token>` and every later result as `<tool-data origin status>`; frame tags inside tool data are always neutralized; no guide → nothing changes. `@Tool({ parameterPrompts, preferInstead })`: `[tool.unknown-parameter-prompt]`, `[tool.missing-preferred-tool]`, in `configHash`, the manifest's `<workflow>/tool:<name>` slot and `describe`.
- **Pause targets and channels (#267, #1307)**: a pause waits under a **target** — `@ToolApproval({ name, description,
respondent, timeout, remindBefore?, calendar?, channelInterpreter?, escalation…? })` for a tool call (a tool names it:
  `@Tool({ approval })`; its input is the tool's input) or `@ExternalTask({ name, description, input: AskDto, output:
AnswerDto, respondent, timeout, channelInterpreter?, maxVisits? })` for a question. `respondent` (`PauseRespondent.Owner` /
  `.Delegate`) and `timeout` are required, no defaults (`[limits.timeout-invalid]`); a target's `name` ends `-tool-approval` /
  `-external-task` (`[name.kind-suffix]`); one `channelInterpreter` belongs to one target (`[channel.shared-interpreter]`); a
  `@Tool` naming an `@ExternalTask` is `[channel.wrong-tool]`; a tool whose `input` is not its approval's `input` too. The
  **channel** is the transport: `@Channel({ name, description, target, ttl, timeout?, deps? })` — no `extends`, listed in
  `@Application({ channels })` (never in a workflow's `providers`: `[di.infrastructure-in-workflow]`), found through its target.
  An `Owner` target with no channel is channel-less: the pause waits for `app.resume` (no `send`); a `Delegate` target with none is
  `[channel.missing-for-target]`; several channels for one target need a `@ChannelSelector({ target })` whose
  `selectChannel(ctx)` picks one when the pause is made (`[channel.ambiguous-for-target]` without it) — the record keeps `target` and
  `channel`, a re-entry never asks the selector again, and a selector that fails or names a class serving no channel of the
  target makes no pause (`ChannelSelectError`). A pause record has `target`, `channel?`, `respondent`; `PauseKind.Approval` /
  `PauseKind.ExternalTask`. **External tasks (#659):** a workflow question asked by a flow step — `.toExternalTask(Task)`
  (`onExternalTask(Task)` for its own path; `ComponentKind.ExternalTask`, the task its node; `maxVisits` its limit on a cycle): the step
  reads one `AskDto` from the path (its field `ask`, #802), asks the task's channel through the pause seam like an
  approval (`result.pending[i].kind === PauseKind.ExternalTask`, `input` the masked question, `step` the step; the record's `kind` is
  `PauseKind.ExternalTask`, stored, its `component.kind` `external-task`, no `callId`), and puts the answer on the path —
  `app.resume({ pauseId, decision })` validated as `AnswerDto`, `{ reply }` read by its interpreter
  into it (a decision model there is `[channel-interpreter.decision-model]`), `decided(answer)` at
  once; a code node (no slot, no step of `maxSteps`, budget-checked like an action, its fence
  checked before `send`), a `send` that throws or an invalid `decided(…)` is `StepError.ExternalTask`
  (`step.external-task`, `externalTask` the step; `new StepError.ExternalTask({ externalTask, cause })`) for `.onError` right after it;
  `agboss describe` prints `asked at <step> (<workflow>)` for it. **An agent asks one as a tool (#712):** `@Agent({ tools: [SpendingLimitExternalTask] })` — its model sees a tool named the task (input = `input`, strict: invalid arguments — an undeclared field too — ask nobody, the model reads a tool error, counted against `maxVisits`), the call pauses at the loop's approval step (before the move's other tools; a move's question calls one after another), the validated `output` is the call's result (PII-masked, `maxResultSize`, `onToolStart` / `onToolEnd`, `result.toolCalls` with `component.kind` `external-task`; no tool interceptors), `result.pending[i].step` the asking agent; `maxVisits` bounds one visit's calls (`LimitError.Visits` before the ask), budgets and the fence checked before each ask, a failed `send` or invalid `decided(…)` is `StepError.Agent`; a `@ToolApproval` there is `[channel.approval-role-as-tool]`; `callTool(Task, input)` scripts it; describe: `asked at <agent>'s tool loop (<workflow>)`. A channel has
  one method, `send(ask: ChannelAsk<Target>): Promise<ChannelOutcome<Target>>` (`ask = { pauseId, input, toolCall?, expiresAt?, assignees?, trail }`,
  typed by the generated `AGBossTypes` tables): `ChannelOutcome.awaitReply()` pauses the execution until
  `app.resume({ pauseId, decision })`, `ChannelOutcome.decided(decision)` goes on at once (validated
  like a reply, its record closed at once: `Taken`, `PauseResolution.Decided`). The `pauseId` is made
  once per pause, before the first `send` — a retried `send` gets the same one (the channel's
  idempotency key). Tests: `AutoApproveChannel.for(Target)` / `AutoRejectChannel.for(Target)`
  (`@agboss/core/testing`) decide at once. **Deadlines (#1310a):** only the target sets them (`timeout`, `remindBefore`,
  `calendar`; a channel's own `timeout` may only shorten); a working duration needs a `@WorkingCalendar` named by the target's
  `calendar` (`[calendar.required-for-working-duration]`; no application-wide calendar).
  **Free-text replies (#267 PR 3):** a target's `channelInterpreter` is a
  `@ChannelInterpreter` (one per target) that reads `app.resume({ pauseId, reply })`
  with the pause's question — `{ ask, reply }` — into the target's answer, validated like a decision:
  a **model** interpreter (a class with a `prompt`, optional `model` / `modelProvider` through the cascade `@ChannelInterpreter` →
  `@Workflow` → `@Application`; a chat model, one answer tool — for an approval target its `overrideInput`
  described by the approved tool's input, every field optional: the fields the reply changes, laid
  over the call's own arguments before validation, #648 — and `answer-reply-interpreter-not-understood-dto`
  (`ReplyInterpreterNotUnderstoodDto { reason }`: the reply does not answer, never a refusal; #688: for an approval target
  the tool's decision is named — `approve` / `approve-with-changes` / `refuse` (`ReplyDecision`), mapped onto
  the DTO, a script's DTO-shaped answer as is — a yes with a limit below the call's value is a change in any
  language; an unknown decision, `approve-with-changes` without a correction, `approved` beside a decision or a
  correction that changes the call's shape (a new key at any depth, another kind of value, a list of another length)
  is not understood; every decision's `overrideInput` pass the tool's input strictly (an unknown key at any depth is
  refused, never dropped) — a reply interpreter may change approved arguments within the call's DTO; put money limits
  in a guardrail or the action (a tool interceptor's `@BeforeTool` / `beforeAnyTool` sees the corrected call before the tool runs);
  `PauseAnswerRecord.asked` keeps the call as asked beside the decision; an approval with no `input` (it gates any tool,
  #1656) reads `approve` / `refuse` only, no `overrideInput`: a yes with a limit is not understood), one
  call per move (`parallel_tool_calls: false`), static `prompt`; for an approval
  target a decision model too (an interpreter's model on a decisions provider) — approve / refuse only, one `Decision.boolean("approved")`, P(yes) > 0.5,
  no `reason` / `overrideInput` (#267 S124); the call checked against the tree's budgets, counted in their
  ledger at once and in the execution's spend when its step takes the answer, traced as
  `channel-interpreter:<name>`) or a **code** interpreter (`@ChannelInterpreter({ deps? })`, `implements ChannelInterpreterHandler<Self>` —
  `interpret(input: InputOf<Self>)` returns `ChannelInterpretation.understood(decision)` or
  `ChannelInterpretation.notUnderstood(reason)` (sync or a promise; a plain object does not
  compile; a `throw` is a crash only), `deps`, created by the container). Either kind reads in the pause's execution frame (its `ExecutionContext`:
  tenant, owner, the waiting step — the rate limits see the tenant); a model one reads the question
  and the reply through the application's and the workflow's PII policies, its answer revealed before
  validation (an unknown token is a decline, a block rule `PiiError.Refused`). Unreadable (not
  understood, no answer, an invalid one, a crash) → `PauseError.UninterpretableReply`
  (`pause.uninterpretable-reply`, `reason`, `cause` when an error is behind it), the
  pause stays pending; a target without one → `PauseError.ChannelInterpreterMissing`
  (`pause.channel-interpreter-missing`); `[channel-interpreter.not-an-interpreter]`,
  `[channel-interpreter.no-interpret-method]` at assembly.
- **Observers are registered only in `@Application({ observers: [...] })`** (#261), not discovered
  and never in `@Workflow`: an `@Observer({ name?, workflows?, agents?, deps? })` class with a
  method per hook (`onToolEnd(event: ToolEndEvent)`, no `implements`), one instance each, called for
  every execution of the application within its `workflows` / `agents` filter (`nameOf(C)` is the
  `name` of any decorated class); a listed class without `@Observer`, with no hook or a misspelled
  one, or with a repeated name fails assembly (`[observer.not-an-observer]`, `[observer.no-hooks]`,
  `[observer.unknown-hook]`, `[observer.duplicate-name]`), one that throws
  is a warning in the log (`observer.failed`). One event object per hook, plain data, never the
  internal state: every execution event (`ExecutionEvent`) has `executionId`, `parentExecutionId`,
  `rootExecutionId`, `threadId`, `tenantId`, `workflow` (`WorkflowRecord`: `name`, `version`,
  `startedVersion`, `configHash`, no class); node events (agent, router, tool, model, knowledge base, guardrail,
  action, channel, judge, `onValuesOutdated`, `onLaunchItemsTruncated`,
  `onQuorumDecided`) add `step`
  (`StepRecord`: `component` — its `ComponentRecord`, `{ name, kind, promptHash, schemaHash }`, `kind` a `ComponentKind`, the one enum of all 41 component kinds, each the kebab-case name of its decorator: `ExternalTask` is `external-task`, `ChannelInterpreter` `channel-interpreter`; `NodeKind` is gone, the flow engine's internal `FlowNodeKind` is the union of its seven flow kinds,
  the join keys of `describe --json` (#268 S93) —, `nodeId`, `visitNumber`, `copyNumber`,
  `itemIndex`, `idempotencyKey`, `callId`, `toolLoopIteration` (an agent's model call in the visit,
  from 1, during it and its move's tool calls), `validationAttempts` (its answers and tool arguments
  that failed validation so far)). Execution hooks: `onExecutionStart` once per execution,
  `onExecutionPause` (`pending`, when nothing else can move — again after a partial resume) /
  `onExecutionResume` (`reason: ResumeReason`, `decision`, `actor`) around a pause,
  `onExecutionEnd` once when it ends at a finish (`finish`, `spend`), `onExecutionError` when it
  fails — also after a resume (a cancel is `onExecutionCancel`, a stop `onExecutionStop`: outcomes, #1341; `onInterruptCleanupError` — a step's `executionContext.onInterrupted` cleanup threw, #1341b — is a node event, never `onExecutionError`); a root's end only
  while its pass still holds the tree's lease (#597, `observed-pass.ts`: a holder frozen after the
  end became durable, whose tree another instance recovered and ended, stops at its own fence —
  `ExecutionLeaseLostError`, no announcement — at most once, as a child's). A child's end
  (#562) is announced only by the pass that ended it and only while that pass holds the tree's
  lease (`assertAnnouncing`, `flow/runtime/child-failure.ts`): an `AnyWorker` child's finish by the worker whose
  completion of its queue row won (`app/remote/child-end-event.ts`, on that worker's instance), one
  its worker stopped for its tree's cancel or end, whose row went with the tree, by that worker; a
  `CurrentProcess` child by the parent's pass that ran it to its finish or failure; a remote child's
  failure by the parent's pass that saw it happen (the undo runs there) — never by a pass that
  re-enters the step after a takeover and only reads the end (an already finished child, a remote
  row already settled). A failure is claimed first in the tree's store (#596,
  `@agboss/child-failure:<childExecutionId>`, `saveIfAbsentInTree`, the fence checked again after it):
  of every pass that sees it — the first, one that finished its interrupted undo, a re-entry that ran
  the step again — the winner announces it, and a re-entry that finds the claim repeats the failure
  (by its durable record, #598, as #340's unwinding mark does) without running the step, so an announced
  failure never turns into a finish. So at most once: a holder that freezes or crashes between the
  child's durable end (a finish, a claimed failure) and the announcement leaves it unannounced. No
  order between a child's end event and its parent's continuation is promised (#917): on the
  worker's instance the in-process wake of a parent waiting on an `AnyWorker` child comes after
  the announcement, but the parent's 1 s fallback look and a parent on another instance can see the
  finished row and end the root first. A request refused
  before an execution starts or is located (another owner's thread, an unknown or answered pause,
  an unknown thread, invalid input, an exhausted budget) → `onExecutionRejected` (`operation:
ExecutionOperation`, `threadId?`, `tenantId`, `code`, `message` without input values, no
  `executionId`), still thrown; `ExecutionError.IncompatibleResume` → `onExecutionError` on the paused
  execution, which stays paused. `onValuesOutdated` (`trigger`, `outdated` — no DTO values) once
  per outdating cascade, never empty; `onLaunchItemsTruncated` (`launch`, `items`, `maxItems`) when
  a per-item launch dropped items (#273); `onQuorumDecided` (`launch`, `isReached`, `branches`,
  `group`) once per quorum (#279). `onExecutionLeaseTakeover` (#501, `ExecutionLeaseTakeoverEvent`:
  `tenantId`, `rootExecutionId`, `leaseExecutionId`, `scopeKey`, `token`, `holderInstanceId`,
  `previousHolderInstanceId?` / `previousToken?`, `checkpointId?`, `reason: LeaseTakeoverReason` —
  no workflow, like a rejection) once per takeover of a tree's lease, its row of the audit log written
  first; `onStepHandedOver` (#501, `StepHandedOverEvent`, a node event: `reason: HandOverReason` —
  `LeaseLost` / `Fenced` / `ApplicationStopping` —, `site: HandOverSite` — `Step`, `Tool`,
  `ToolInterceptor`, `Compensation`, `Branch`, `Child` —, `scopeKey`, `holderInstanceId`, `token`,
  `observedToken?`) once per hand-over error and lease scope, at the innermost site that found it
  (`recordedHandOver`, `src/app/handed-over.ts`), its row written before the lease is released;
  `onIdempotencyRun` (#501, `IdempotencyRunEvent`, a node event: `name`, `scopeKey`, `token`, `outcome:
IdempotencyRunEventOutcome` — `Ran` / `Replayed` / `Joined` / `Refused` —, `writtenToken?`,
  `observedToken?`, never the result) once per call of `FencedEffectRepository.runOnce`
  from a step, in the lease's order (a refusal before the hand-over it causes).
- **The framework's log (#261):** the `Logger` contract is infrastructure (`ConsoleLogger` — one
  line per entry on stderr — unless `@Application({ providers })` lists an `extends Logger`; silent
  in tests unless listed). At start, once, only what the decorators say: what started and the worst
  case of one call of each start, then the startup warnings — no `maxSpend()`, nothing per tenant;
  while running only problems (`LogLevel.Warn` / `Error`, a stable `code`, `executionId` /
  `tenantId`). Assembly warnings — tenant or application budgets on the built-in in-memory ledger
  (`[application.in-memory-cost-ledger]`), possible pauses on in-memory paused executions or
  checkpoints (`[application.in-memory-pauses]`), children on any instance on the in-memory child
  queue (`[application.in-memory-child-queue]`) — are in
  `app.warnings` and the start log, errors under `language: { warnings: error }`, silent in tests.
- **Memory (#1303, #120 PR 3):** a turn of a thread is a finished root execution
  (`start <name>: <input>` / `finish <name>: <output>`). What a workflow, an agent or a model router
  remembers of its thread is a `@Memory` class (`memories/*.memory.ts`, `-memory`), named by `memory: X`
  on `@Workflow`, `@Agent` and `@Router` (the lowest level that sets one wins; on a code router it does
  not compile): `ttl` (required: a duration, or `Ttl.Forever`), `uncompactedTurns` (how many recent
  turns a reader sees in full as a message of its own; default 5, `TurnLimit.All` = every turn),
  `turnsBetweenCompactions` (default 1) and what is older: `compaction: { strategy, … }` —
  `CompactionStrategy.SummaryQueue` (every `turnsBetweenCompactions` turns older than the window
  become one self-contained summary, the latest `summaryQueueLength` kept) or `SingleSummary` (one
  summary, rewritten from the previous one and the new turns), with `prompt` (a file, `inline(…)` or
  a list; none → the built-in one), `modelProvider` / `model` (cascade as for an agent) and
  `summaryMaxTokens` — or a `compact({ previousSummaries, turnsToCompact })` method on the class
  (sync or async, no `implements`; each turn is a `CompactionTurn`: `start`, `input`, `finish`,
  `output`, masked like a model's input) that returns the summaries readers see from now on, its
  services through `deps` (created by the container, run in the frame of the execution's start).
  `compaction` and `compact()` together do not compile and fail assembly
  (`[memory.conflicting-compaction]`); neither → the window only. `NoMemory` (built in) on an agent
  or a router sees no earlier turn. A workflow without `memory` is stateless (#1303b, D8).
  A memory summarises everything older than the **smallest** window among the agents and routers that
  use it (a profile may set an agent's own window), so no one loses a turn: a reader sees in full its
  window and every turn its memory has not summarised yet, and only the summaries its turns do not
  cover. `summaryMaxTokens` is the summary call's `max_tokens` (counted by the model's server,
  default `defaults.models.maxTokens`, reasoning off): cut there → one "shorter" retry, then
  `StepError.Memory` (`memory`; `details.summaryMaxTokens`; a failed call is one too, as its `cause`;
  a `compact()` that throws or gives no summary likewise) — never a cut summary. A compaction runs
  lazily, before a new execution's first read of its thread (#120 S132), never after a turn: a
  finished turn's answer is always kept, a thread that ends pays for none, and a `StepError.Memory`
  fails the new execution before any of its work (no model call, no step, no turn kept). It is
  observable: `onCompactionStart` / `onCompactionEnd` (`memory`, `turns`; the end adds `costUsd` and
  `summaries`). The memory's model reads the turns through the application's and the workflow's PII
  policies (masked, S84 i); the summary is revealed before it is stored
  (`ExecutionRecordRepository`, by `(tenantId, threadId, memory)`), and each reader's own policies
  mask it at its boundary. Spend `memory:<name>` (category `memory`); `result.compacted` lists what
  each memory did before the execution (`memory`, `fromTurn`, `toTurn`, `summaries`,
  `summaryQueueLength` for a queue); `[memory.not-a-memory]`, `[memory.invalid-setting]`,
  `[memory.uncompacted-turns-invalid]`, `[memory.conflicting-compaction]` at assembly; `keptHistory` (`{ maxSize, maxTurns }`,
  either or both, or `KeptHistory.Unlimited`; #1661) is required, `[memory.kept-history-required]`: the oldest turns past it go where
  the thread's next run begins, summarised first; `agboss describe`:
  `strategy: custom (GraphMemory.compact())`, the class in `configHash`. Tests:
  `mockModel(ConversationMemory).thenReturn(replyWith("…"))` (`{ truncated: true }` = cut at the limit) —
  unscripted, a fixed summary; `testUnit(Memory)` runs one compaction on its own.

```ts
import { Agent, Workflow, CompactionStrategy, KeptHistory, Memory, Ttl, TurnLimit, inline } from "@agboss/core";
import { days, megabytes } from "@agboss/core/units";

@Memory({
  name: "conversation-memory",
  description: "Remembers 8 turns in full and summarises the older ones",
  ttl: days(30),
  keptHistory: { maxSize: megabytes(8), maxTurns: 1000 },
  uncompactedTurns: 8,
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

@Memory({
  name: "archive-memory",
  description: "Every turn of the thread in full: no summaries needed",
  ttl: Ttl.Forever,
  keptHistory: KeptHistory.Unlimited,
  uncompactedTurns: TurnLimit.All,
})
export class ArchiveMemory {}

// @Workflow({ …, memory: ConversationMemory }) — its agents and routers
@Agent({
  name: "archive-agent",
  description: "Answers from the whole thread",
  prompt: inline("Answer from the thread."),
  model: "moonshotai/kimi-k2.6",
  memory: ArchiveMemory,
})
export class ArchiveAgent {}
```

- **Knowledge bases:** a `@Rag` class extending `RagSource` (`protected retrieve(query, { topK, signal,
scopeId?, filter? })`, optional `protected index`, `resolveScope?(context)` for `RagScope.Custom`);
  the one public way in is `search(query, { topK?, filter? })`, which runs the pipeline (scope,
  reranking, PII policies, `costUsd` and `tokens` into the budgets under `rag:<name>`, a reranker's
  under `reranker:<name>`) and returns a clean `RagSearchResultsDto`. `@Rag` and `@Tool` are
  orthogonal: `@Agent({ rag: [Docs] })` is a list of classes whose passages come with the input
  (a retrieval that fails fails the step); a `@Tool` / `@Action` injects the `@Rag` (`deps: [Docs]`)
  and calls `search` — with the ready-made `RagQueryDto` / `RagSearchResultsDto` of
  `@agboss/core/rag`. There is no `RagMode` and no synthesized search tool; one `@Rag` listed twice
  in an agent is `[agent.duplicate-rag]`. `@Rag({ scope })` is required (`[rag.scope-required]`):
  `Shared` (one corpus, the source is told no scope), `Tenant` (the execution's tenant), `Owner`
  (the call's owner), `Custom` (`resolveScope(context)`, `[rag.custom-scope-missing-resolver]`) — a
  data-isolation boundary: every non-global scope is keyed by the pair (`tenantId`, `scopeId`) — an owner id is unique within a tenant only — and a call that cannot name its scope reads nothing (`ConfigError.Component`), ids are
  key's text compared as given, `describe` and `configHash` carry the scope. `topK` stays on `@Rag`;
  `reranker: Class` names a `@RagReranker({ candidates, maxCandidateLength?, onFailure?, model?,
modelProvider? })` (an empty class is the LLM reranker on its provider's model through the cascade —
  no default model of the core's own, `[model.missing]`; a class with `rerank()` is code); `1 ≤ topK ≤
candidates` (`[rag.rerank-invalid]`); `onFailure` defaults to `RerankFailurePolicy.FailStep`.
  A search that finds nothing asks the source's `isEmpty` (required with `index`, `[rag.empty-check-missing]`): a scope
  with no documents fails the step (`StepError.RagIndexEmpty`, never a tool error) unless `@Rag({ onEmptyIndex:
EmptyIndexPolicy.Continue })`; documents that do not match stay an empty answer.
  `SqliteFtsRagSource({ directory, path, maxChunkLength? })` keys every chunk by its scope (a
  shared source has one copy; an index file of an older version is rebuilt, never migrated; a
  `node:sqlite` without FTS5, Node 22.13–22.15, is `rag.fts5-unavailable` on first use, #1226), a
  scope's index built whole by `index` in one transaction (#891), a scope never indexed indexed by
  its first retrieval on the instance, once and whole (#818: `OncePerScope`), its handle closed by
  `onDestroy`. `agboss rag index [--rag <name>] [--tenant <id>] [--scope <id>]`: `--tenant` is required for a
  knowledge base whose scope is not `Shared` (`rag.tenant-required`), `--scope` too for an Owner or
  Custom one (`rag.scope-required`; exit 2, nothing built); Ctrl+C
  aborts the source's signal (`rag.interrupted`, exit 1, #891). A source proves itself with
  `ragSourceContract({ name, source, documents, reset?, scope? })` (`@agboss/core/testing/contracts`),
  the cases of the reference source; bites in `tests/testing/contracts/rag-sabotage.test.ts`. **MCP:** `@McpServer`
  (`extends McpServerClient`) listed in the `deps` of the `@Tool`s that call it (connected at start, no `mcp: [...]`; `McpTransport`, `defineEnv` references, `call(name, args, { key, signal, timeout })`, `McpError`).
  **A2A (#387, #398 PR 3, #809) — declared contracts:** a call to an A2A v1.0 agent (another AGBoss
  application or a foreign one, on the official `@a2a-js/sdk`, exact pin) is an
  `@A2AAgent({ name: "-a2a-agent", url, target?: { application?, skill?, finishes? }, input?, output?, costPerCall?, mesh?, allowedOrigins?, deps })`
  on a `…A2AAgent` class that `extends A2AClient<In, Out>` (`a2a/*.a2a-agent.ts`; `[name.kind-suffix]`),
  in `providers` — `execute(input)` is typed and validated both ways (one data part, text for
  `WorkflowStartTextDto`; the COMPLETED task's artifact), `send(message)` untyped (`A2ATaskResult`),
  `reply(taskId, …)`, `getTask`, `cancel(taskId)`, `agentCard()`. The card
  (`<url>/.well-known/agent-card.json`, read on first use) is checked before anything is sent: an A2A
  1.0 interface (a v0.3-only card → `A2AError.Protocol` naming its version), the skill
  (`[a2a.unknown-skill]`), an AGBoss peer's skill schemas against the DTOs (`[a2a.schema-mismatch]`,
  `A2AError.Contract`; the output against every finish of the skill — or, #916, only the ones
  `target.finishes` names, each a finish of the skill, `[a2a.unknown-finish]`, also at assembly for
  a name no `@WorkflowFinish` could have, an empty list or an untyped agent; a task that ends at
  another finish is `A2AError.UnexpectedFinish`, `a2a.unexpected-finish`, for `.onError`, before its
  output is read; `describe` / `--json` show the list, `check --against` compares only those,
  `[federation.unknown-finish]`), every interface on the `url`'s origin or `allowedOrigins` (`A2AError.OriginRefused`;
  no request, no header goes elsewhere, a redirect elsewhere refused). Inside an execution the accept
  (`SendMessage`, `returnImmediately`, a messageId derived from the step's key) goes through
  `Idempotency.sendOnce` (`a2a.<agent>[.reply][.<call.key>]`; `[a2a.repeated-call]`): a send of unknown
  outcome is resent with the same messageId only to an AGBoss peer (its card's mesh extension
  declares `idempotencyRetention`: `OutboundRecovery.replayWithin(…)`, the trust as recorded with the intent —
  a card that changed since is unknown), never to a foreign one (`OutboundCallError.Unreconciled`; a
  reply is looked up only when the task's history holds its messageId); definite failures are an
  allowlist of codes that come before the agent acts; a step of no composed application (a unit
  runner's) is refused, `[a2a.outside-application]`; the price is charged at the accept — on every pass, a replayed one too (a task an AGBoss agent the mesh rode to `REJECTED` at the accept with a mesh limit — a loop, the hop limit, nothing run —: nothing charged on any pass, the accept storing the refusal, the tool call's record `remote.refused: true`; never waited on, its output never used, read back once by `GetTask` — no longer refused → the price charged and `A2AError.Protocol`, #849), and a verified run report's excess at the task's end, each under the call's own ledger identity (`UsageRecord.ledgerKey`, `a2a:<messageId>:price` / `:report`, #810 AC5: the ledger adds each once, so a takeover that replays the accept charges price + excess exactly once, `tests/a2a/mesh/a2a-mesh-takeover.test.ts`); then the task is waited for by `SubscribeToTask` (a dropped stream
  reopened) or `GetTask` polled on the `Clock`, to the execution's deadline or `call.timeout`
  (best-effort `CancelTask`, `A2AError.Deadline` with its `cancel: A2ACancelOutcome`). Outcomes: FAILED / REJECTED
  `A2AError.TaskFailed` (an AGBoss peer's mesh limit → the same `LimitError.MeshLoop` /
  `LimitError.Hops`), CANCELED `A2AError.TaskCancelled`, INPUT_REQUIRED
  `A2AError.TaskInterrupted`, a JSON-RPC error `A2AError.Protocol`, nothing usable
  `A2AError.Remote` — codes only, never a remote text. The mesh rides as the extension
  `https://agboss.dev/a2a/mesh/v1` (`A2AMesh.Required`, the default with a `target.application` →
  `A2AError.MeshUnsupported` without it, or `IfSupported`): the envelope in `message.metadata[uri]`,
  bound to the message by `meshBodyHashOf` (`src/a2a/a2a-mesh-message.ts`), signed only with an
  `audience` (`audienceRefusalOf`, `src/mesh/mesh-verification.ts`: a signed one without is
  `mesh.audience-missing`, another's `mesh.audience-mismatch`, before its signature is checked — on
  MCP's receiver and the A2A server's), a loop refused before sending; `costPerCall` charged when no
  verified run report says more (the report must name the call's task). The mesh is on only when
  the agent echoes the extension in its answer's `A2A-Extensions` (#810, spec §4.6); a call without
  it is said in the tool call's record (`remote: { application, executionId: <task>, mesh: false }`;
  a completed task of no run report it verifies is charged its price alone, recorded
  `report: false`, #844)
  and `agboss describe` lists every `@A2AAgent` (`a2a agents`: `mesh: required` / `mesh: not
guaranteed (foreign peer)`). The server's side (#810, `src/a2a/server/a2a-mesh-admission.ts`):
  the card declares the mesh extension (`params.idempotencyRetention` = the endpoint's `ttl.tasks`); a
  `SendMessage`'s envelope is read from the message as the SDK decodes it, before the
  authenticator — the audience first, against the application's own name whatever its mesh settings
  (fail closed), then a known issuer's signature, replay window and `meshBodyHashOf` of the decoded
  message — a refusal `401 { code }`, nothing run; a chain through the skill or as long as
  `maxMeshHops` is a `REJECTED` task (`metadata[mesh-uri] = { code, details }`, nothing started, a
  resend gets it); otherwise the execution runs with the chain and, for the authenticator's `peer` that
  signed it, its origin, budget (`caller-budget`, an action's remote call passing its own too) and
  deadline; that task keeps the message's `bodyHash` (`A2ATaskRecord.meshBodyHash`) and, completed,
  carries the signed run report in `task.metadata[mesh-uri].report` (and on the stream's last
  status update) — what it spent from its end event (`A2ATaskStatus.spentUsd`) or, when that
  event was lost and read repair completed it, from the tree's record — written after its agents'
  memory update, so it is the end event's spend (#844: never the price alone for a missed end,
  `tests/a2a/mesh/a2a-mesh-read-repair.test.ts`). What
  an application serves is an `@A2AEndpoint({ name: "-a2a-expose", version, description, ttl:
{ tasks, messages }, skills: [Start | { start, tags?, examples?, filePolicy?, reply?, cardFileFields? }], defaultSkill?, provider?,
cardFileFields? })` (`a2a/*.a2a-expose.ts`; one typed `skills` list, no `exports`) listed in
  `@Application({ endpoints })` with its `@McpEndpoint`s (`[application.endpoint-unknown-start]`,
  `[application.not-an-endpoint]`, `[application.duplicate-endpoint]`; `[a2a.ttl-invalid]`, `[a2a.duplicate-skill]`) and served as an **A2A v1.0 agent** (#808) by
  `a2aHttpListener(app, { endpoint, authenticator, publicUrl, base?, onError?, maxBodySize? })`
  (`[application.endpoint-unlisted]`) on the official SDK `@a2a-js/sdk` (exact pin; our own
  `A2ARequestHandler` over the app, never its `DefaultRequestHandler`): the Agent Card at
  `<base>/.well-known/agent-card.json` (one skill per exported start, `capabilities.streaming`, the
  skills extension `A2A_SKILLS_EXTENSION` with each skill's JSON Schemas, `securitySchemes` from the
  listener's `@HttpAuthenticator({ schemes: [HttpSecurity.bearer()] })`, i.e. `HttpSecurity.bearer()` / `.apiKey({ header })` / `.oauth2ClientCredentials(…)` / `.mtls()`, one
  JSONRPC 1.0 interface at `publicUrl` + `base`) and JSON-RPC 2.0 at `POST <base>` — `SendMessage`
  (blocking, or `returnImmediately`), `SendStreamingMessage`, `GetTask`, `ListTasks`, `CancelTask`,
  `SubscribeToTask` (server-sent events: the task first); push methods `-32003`, `GetExtendedAgentCard`
  `-32004` (none declared, spec §3.3.4, #811), the card's `Last-Modified` its first request's time, no or a `0.3`
  `A2A-Version` `-32009` (`src/a2a/server/`). The `@HttpAuthenticator` (`src/http/`, resolved from the container; `authenticate(request)` answers with `HttpAuthResult` only) runs after the body is read
  (`maxBodySize`, default 1 MB, else `413`) and decoded once, by the SDK's own decoder, for its
  `HttpAuthRequest { operation: A2AOperation, taskId?, http }` (a refusal is `401` / `403`); the
  handler refuses a decoded request that is not the admitted one (`-32602 a2a.request-mismatch`). A
  message names its skill in `metadata[A2A_SKILLS_EXTENSION].skill` (optional with one export) and
  carries text parts (a `WorkflowStartTextDto` start) or one `data` part, checked before anything is
  kept (`-32602`; files `-32005` — unless the start's input DTO holds `FileDto` fields, #859:
  `raw` / `url` parts fill them (each in the field its `metadata[A2A_SKILLS_EXTENSION].field` names,
  else in order; never from the data part, `a2a.file-field-in-data`), bounded by
  the workflow's `@FilePolicy` (`maxFileSize`, `maxTotalFileSize`, `maxFiles`, `allowedMediaTypes`, `allowedOrigins`, `fetchTimeout`, `fetchPool`; #1316), a skill's own `filePolicy` only tightening it (`[a2a.skill-file-policy-exceeds-workflow]`), each file's bytes
  checked against its media type, a url fetched once at the admission — `https:` on
  `allowedOrigins`, manual redirects ≤ 3, no special-purpose address (embedded IPv4 checked as IPv4) and no userinfo, #904, never through a proxy nor `node:http(s)` — its own connection and its own HTTP/1.1 `GET` on it (#1138: the name resolved once by the guarded resolver, every answer checked → a raw `net` socket to the vetted address, with a `lookup` that answers only it → its remote address checked at `connect`, before any byte, else destroyed → `tls.connect` on that socket (SNI and certificate for the host) → the request written on it, `Connection: close`, the response read by hand (`a2a-file-http.ts`: strict head, `chunked` / `Content-Length` / close framing; #1244: HTTP's blanks only, no control byte, one `Location`, a lone `chunked` never beside a length, `Accept-Encoding: identity` and no other coding on a 2xx, at most 4 bodiless `1xx` sharing the head's 16 KiB, a 2xx to the close refused — its truncation cannot be told); **one TCP connection per request, to the vetted address only, ever**: no `ClientRequest`, agent or global agent is constructed or asked, so a replaced `ClientRequest` / agent / `http.globalAgent` or an interceptor makes no lookup and no connection for it, whatever its resolver's timing (a same-tick answer too), nothing is pooled or reused, and each redirect hop goes through the same steps; **0 bytes to a denied peer** — no TCP payload, no ClientHello, no request —; the TLS socket is destroyed on every failure, #1022; what stays outside: a patch of `net` / `tls` itself acts on its own — one that connects elsewhere is refused at the peer check with nothing sent, though its TCP connection was made —, pass-through wrappers (APM) of `net` / `tls` work and `ClientRequest` wrappers never see the request; a `net` patch that lies about `remoteAddress` cannot be detected; one OpenTelemetry `CLIENT` span per request (an error status with `error.type` on any failure, after a 2xx status too: `a2a.file-too-large`, `ABORT_ERR`, `ECONNRESET`, #1139), no propagation header, `url.full` without query or fragment, a no-op without an SDK and never in Langfuse's isolated provider, #1021), whatever `NODE_USE_ENV_PROXY` / `HTTPS_PROXY` / the global agent / a replaced `https.Agent` / `global-agent` / a patched `https.request` say, and the deadline settling the fetch on its own timer, #916 —, the policy's `fetchTimeout`, in its `fetchPool` (16 at once, 4 per tenant, 2 per owner, 8 waiting per owner; a policy with none shares the application's; an ownerless execution uses its tenant's share directly; over the pool `FileError.Unavailable` with `FileUnavailableReason.FetchBusy`, the wire's `a2a.file-fetch-busy`), the request's
  end —; the card never asks for a file field in data, of the input or of a finish's output (#916) — `@A2AEndpoint({ cardFileFields })`, `A2ACardFileFields.Extension` (out of the data schemas, in the skills extension's `files` / `outputFiles` by finish) or `.Marker` (`x-agboss-file-part: { list, optional, mediaTypes }`, which the client's card check reads as it reads `files`), per skill too, #904; a finish with file fields answers with file parts; steps use `Files` (`read` / `save` /
  `fromUrl`); bytes ride inline with no `FileRepository` listed (`[a2a.inline-files-without-store]`
  above 64 KB, `[a2a.file-store-required]` above 256 KB) or in the store under the task
  (`@ObjectStorage` with `InMemoryObjectDriver()`, `LocalDiskDriver(…)` or `S3Driver(…)`;
  `fileContract`; `[a2a.file-store-not-shared]`), removed by their `@FilePolicy({ ttl })` after the task is over, never while it
  waits; the client's `FileDto.fromBytes` / `.fromUrl` (the wire's `A2APart.fromFile`), `downloadFile`). One task = one root execution under the task's id (P1's reserved
  id) in `A2ATaskRepository`: the same `messageId` (per tenant and owner) again gets the same task,
  other content `-32602` — on every instance, as the store declares its `static store` backend (#824, #825): an
  application serving A2A on leases its instances share (any but `in-memory`) keeps its tasks on
  their backend or on a kind known to be shared — an allow-list, `postgres`, `mongodb`
  (`PostgresA2ATaskRepository`, `MongoA2ATaskRepository`; Redis keeps none) —, else `[a2a.task-store-not-shared]` at assembly;
  **a direct reply (#860):** `@A2AEndpoint({ skills: [{ start, reply: A2AReply.Message }], defaultSkill? })`
  answers `SendMessage` with a `Message`, no task (its finish's parts, file parts too; `returnImmediately`
  ignored; `SendStreamingMessage` one frame, the message; `GetTask` / a follow-up naming it `-32001`; a
  message naming no skill runs `defaultSkill`) — a stateless workflow, checked on every node at assembly
  (`[a2a.message-skill-pause]`, `-effect` — an idempotent write, `Idempotency` or an `@A2AAgent` any `deps`
  reach —, `-tool` — only `@Tool({ effect: "read-only" })` —, `-compensation`, `-child`;
  `[a2a.unknown-skill-option]`); its reply kept in `A2ADirectMessageRepository` (in memory by default,
  `SqliteA2ADirectMessageRepository`, PostgreSQL / MongoDB ones; `a2aDirectMessageContract`) on its task
  store's backend (`[a2a.message-store-not-shared]`), its id claimed among the task store's messages in
  one atomic write (one `messageId`, one message across both modes: `-32602 a2a.message-id-reused`) — a
  resend within the endpoint's `ttl.messages` (the card's mesh
  `messageIdempotencyRetention`) gets it, a concurrent one waits (polling on the `Clock`, bounded), the
  model called once; an attempt runs at most 25 s (and stops at the caller's disconnect) inside its row's
  30 s, is never recovered (`withoutRecovery`, `app/tree-control.ts`: an instance taking its lease over
  ends it as cancelled, keeping in its record one call of unknown cost for a model skill,
  `spend.unknownCalls`, under `unknown:lost-run:<tenantId>:<runId>` — `app/lost-attempt.ts`, as
  #853's lost passes), a lost one's message taken over once — by a resend or the sweep — and only
  completed replies swept (an attempt in flight keeps its row and claim; a takeover accepts its
  message anew); the client
  trusts a resend to such a skill only within `messageIdempotencyRetention` (`callPeerOf`, 15 min by
  default); a pause's decision holding an `FileDto`-shaped object at any depth is `-32602
a2a.file-field-in-data` (#900);
  `ListTasks.totalSize` counts every task its filters match, `statusTimestampAfter` keeps a status at or after
  it (`>=`, a2a.proto's words; #811 — the store's own bound stays `>`, the server passes one ms before
  the time asked, #960); two listed A2A task stores are `[di.ambiguous-implementation]` naming both
  (#960); the sweep also removes a follow-up message whose task is gone, by its `savedAt` (#960), and a
  task store keeps a status key it does not know as written (#960); the official A2A TCK (`a2aproject/a2a-tck`, pinned) runs in CI
  (`a2a-tck`, `scripts/a2a-tck.mjs`) against the conformance agent `tests/a2a-tck/` — each requirement
  that does not pass named with why in `tests/a2a-tck/tck-expected.json` (Wiki → A2A-Conformance); a task outlives its connection — a disconnect never cancels it (#806);
  `CancelTask` cancels that task only, before its start too (its id fenced: `CANCELED`); a pause its
  caller answers is `INPUT_REQUIRED` (a follow-up with the `taskId` resumes it: `{ pauseId?,
decision }` or a text reply; another task's pause `-32602`; a resume that loses its pause to a
  cancel or another answer `-32004`), a channel-only pause `WORKING` "awaiting <channel> out of
  band"; reads repair from the records (a root's record by `findByTenantIdAndRunId`). Nothing of an
  error's own text reaches the wire: a failure's stable code (`status.message.metadata
[A2A_MESH_EXTENSION].code`) and that code's fixed text, anything unexpected `-32603` "the request
  failed". `agboss describe --json` lists both sides
  under `application.contracts` (`exports`, `imports` with `usedBy`, each DTO's `schemaHash`, `schemas`);
  `agboss check --against <path>` (repeatable; #398 PR 4; files or folders of neighbours' `describe
--json`, no network; `checkFederation` in `@agboss/core/internal`) compares every consumed contract whose
  target is among them, structurally — `[federation.missing-target]`,
  `[federation.incompatible-schema]` with its blast radius (the consumer's workflows and tools),
  `[federation.snapshot-schema]`, `[federation.duplicate-application]`, and with the project's own
  earlier snapshot `[federation.version-not-bumped]` (a warning, an error under `language: { warnings: error }`).
  **Federation is keyed by skill (#812):** an `@A2AAgent` is paired by `(target.application,
target.skill)` with the export whose `skill` — the exported start's name — it names
  (`A2AExportContract.skill`, `A2AImportContract.target.skill`; the Hub CLI's edges the same); a
  snapshot written before (exports and targets named `start`) is read as skills. An `@A2AAgent`
  without `target.application` (a foreign A2A agent) is listed in `imports` with `foreign: true`
  (`A2AForeignImportContract`: `target: null`, and `input` / `output` `null` when untyped), never
  compared — `check --against` skips it and `[federation.missing-target]` does not apply to it.
  The assembly rules of an A2A side: `[a2a.endpoint-description-required]` (a blank `description`),
  `[a2a.skill-tags]` (a warning: a skill with no `tags`, its card says the application's name),
  `[a2a.unpriced-foreign-peer]` (an error since #1455: a foreign `@A2AAgent` without `costPerCall`), with the store,
  file and direct-reply rules above; a resend of a follow-up whose reply was lost is told apart by
  its kept message and gets its task, not `a2a.task-over` (#939). The wire is A2A v1: `target.skill` names the
  callee's skill, `cancel(taskId)` cancels a task, `A2AOperation` names the call (`SendMessage` with a `taskId` is a
  resume), `publicUrl` is on `a2aHttpListener` and `@A2AEndpoint({ ttl })` is its task's lifetime.
- **PII policies (#120, S38):** a declarative `@PiiPolicy` — `name?` (kebab-case, default: the class name),
  `description?`, `rules: [PiiKind.X.mask() | .mask(part) | .tokenize() | .block(refusal?), PiiGroup.Y.…]` (each target once, `[pii.duplicate-target]`), `model?`, `modelProvider?`, `secret?` + `previousSecret?` (#1301) — or a
  project's own detector — `@PiiPolicy({ name, action, deps })` + `implements PiiPolicyHandler`
  (`findMatches(text)` → `PiiMatch { start, end }`). Only the kinds a rule names are found (formats
  validated: Luhn, IBAN, Israeli ID, SSN rules; names and addresses by the policy's `model`); a kind
  rule beats a group rule, the longest span wins. Actions: `mask()` → `<israeli-id>`,
  `mask({ keepLast } | { pattern })` → `•••• 4242`, `tokenize()` → `<email:7f3a91>`
  (HMAC-SHA256, the only reversible one), `block("…")` or `block()`
  with `implements PiiRefusal` (`[pii.missing-refusal]` / `[pii.unused-refusal]`). Listed in
  `piiPolicies` of `@Application` → `@Workflow` → `@Agent` / `@Router` — lists add up,
  `excludePiiPolicies` removes one for that element (`[pii.exclude-not-inherited]`), two actions
  for one kind are `[pii.conflicting-rules]`. Masked and revealed **only at the model boundary**:
  everything a model reads is masked, its move revealed before any DTO is validated (a tool gets
  `alice@example.com`; an unknown token is an invalid answer); a block rule in what comes in or in
  an answer fails the execution (`PiiError.Refused`, `pii.refused`), in tool arguments or a result it
  rejects that call. Scope, checkpoint and every step's code hold real values; the token map is
  the state's `piiTokens` channel. Logs, traces, events and `result.record` are masked by the
  application's and the workflow's lists, whatever an element excludes. A child workflow (#1150) is
  masked by its chain — the application's, the root's, every ancestor's and its own `@Workflow`
  lists — at its models and in everything observed of it (an `AnyWorker` child by the policy
  names its launch carries; an unknown name fails it); `excludePiiPolicies` on an agent, a router or
  the child's `@Workflow` removes an inherited one at the models only; assembly checks exclusions
  and `[pii.conflicting-rules]` on every static way in, `agboss describe` prints `pii chains`. A `sensitive` action on a
  DTO or a context field (masking actions only) applies to that field.
  `@DatabaseStorage({ piiSecret: secret("…"), previousPiiSecret? })` (#1321) is the application's HMAC
  key: of `tokenize()` fields, project detectors and policies without their own `secret` — one
  token per value on every instance (a policy's own `secret` wins; `testWith`: a fixed test key;
  no storage — `InMemoryDatabaseStorage` too — supplies one; the test key is refused under `NODE_ENV=production`). Anything that tokenizes —
  a `tokenize()` rule or action without its own `secret`, a `sensitive: PiiAction.tokenize()`
  field — with no key fails the start, `[pii.secret-required]`, naming the policy or `Dto.field`
  (the built-in `WorkflowStartTextDto.author` is `mask()`, so a text start needs no key); a durable database with any `@PiiPolicy`, `@Rag` or project `sensitive: PiiAction.*` field needs it too (#1401, the checkpoint is sealed under it). Nothing
  tokenizes and no key → a key of the instance masks its logs and traces. **Rotation (#1301):**
  `previousSecret` of a policy / `previousPiiSecret` of the storage is the key rotated out
  (`secret.optional(…)` may be unset): a value a thread already holds a token for under it keeps
  that token, a new value gets one under the new key, and every old token still reveals (the map is
  in `piiTokens`); `PiiPolicySet.previousFingerprint` / `previousRedactionDigestOf` /
  `previousMaskCacheKeyOf` are the digests under the old roots, for cache lookups. The `Logger` a
  component injects is the instance's with every message through the application's PII log mask.
  An image redactor's region with a target it was not asked for is painted and warned
  (`files.redactor-unknown-target`), never refused — only a region that cannot be painted refuses.
  The PII key makes tokens and
  business-key handles only — never a fingerprint (Business idempotency keys below). It is a root
  (#1269, Wiki → Guards → The PII key hierarchy): each use derives its own key by HKDF-SHA256 under a
  label of its own (`agboss/pii/pseudonym/v2` the tokens', `…/policy-hash/v2`, `agboss/files/cache-key/v2`,
  `…/mask-cache/v2`) and is an HMAC under it, never a plain hash; a digest kept in a checkpoint is under
  the application's (or the instance's) key, never an execution's own.

<!-- snippet-context
import { Agent, PiiAction, PiiKind, PiiPolicy, secret } from "@agboss/core";
-->

```ts
import { inline, optional } from "@agboss/core";
@PiiPolicy({
  name: "contact-pii-policy",
  description: "Hides contact details from models",
  rules: [
    PiiKind.Email.tokenize(), // the model sees <email:7f3a91>, a tool the address
    PiiKind.Phone.mask({ keepLast: 2 }),
  ],
  secret: secret("PII_PSEUDONYM_KEY"),
  previousSecret: secret.optional("PII_PSEUDONYM_KEY_PREVIOUS"),
})
export class ContactPiiPolicy {}

// @Application({ …, piiPolicies: [ContactPiiPolicy] }) — every agent and router of every workflow
@Agent({
  name: "order-agent",
  description: "Looks orders up",
  prompt: inline("Look the order up."),
  model: "moonshotai/kimi-k2.6",
  excludePiiPolicies: [ContactPiiPolicy], // its model sees contacts; logs and traces stay masked
})
export class OrderAgent {}
```

- **Guardrails (#120 PR 2)** block (safety); judges correct (quality). `@InputGuardrail` /
  `@OutputGuardrail({ name?, description?, prompt, model?, modelProvider?, threshold, refusal?, deps? })`
  (`guardrails/*.guardrail.ts`, `-guardrail`): a yes / no question on a decision model (one
  `Decision.boolean`) or a chat model (one answer tool), `model` else `defaults.guardrail.model`, else the default model of its provider (`modelProvider` of the guardrail, its workflow, its application; none anywhere:
  `[model.missing-provider]`), never the router's; P(yes) ≥ `threshold` fails the execution with
  `GuardrailError.Blocked` (`guardrail.blocked`; `guard`, `refusal` — the text to send instead —,
  `key: guardrails.<name>.threshold`, `probability`, `threshold`). An input guardrail reads what an
  agent's or a model router's model reads of the visit — its input message, **masked** by that
  element's PII policies (S84 i) — before the model is called (an agent's in its loop's input node:
  a resume never checks again); an output guardrail reads an agent's answer (its text or its
  answer's JSON, masked) as it leaves the loop. A model that does not answer fails closed
  (`StepError.Guardrail`). The refusal is the decorator's text or the class's `refusal(content)` (`GuardrailRefusal`, its services and the execution through `deps`) — never both
  (`[guardrail.refusal-twice]`), never neither (a compile error through the decorator's overloads,
  `[guardrail.missing-refusal]` at assembly); also `[guardrail.no-prompt]`,
  `[guardrail.threshold-invalid]`. Listed in `guardrails` of `@Application` → `@Workflow` →
  `@Agent` / `@Router` — lists add up, `excludeGuardrails` removes one for that element
  (`[guardrail.exclude-not-inherited]`, `[guardrail.not-a-guardrail]`); a model router takes the
  input ones (an `@OutputGuardrail` on a router is `[guardrail.output-on-router]`), a code router
  none (its own list: `[guardrail.no-model-call]`); a child workflow gets its own workflow's lists
  over the application's. Spend `guardrail:<name>` (category `guardrails`); events `onGuardrailStart`
  (`side`, `component` — a `ComponentRecord` —, `text`) / `onGuardrailEnd` (`isBlocked`, `probability`). Tests:
  `mockModel(G).thenReturn(decideWith({ blocks: 0.9 }))` — unscripted, a guardrail passes. **Code
  guardrails (#383):** a guardrail that sets no `prompt` / `model` / `threshold` (`@InputGuardrail()`; a
  `model` or a `prompt` without `threshold` does not compile, `decidedBy` is gone) decides by the
  class's `check(content)` (`GuardrailContent`: masked `text` with the text of text files appended, `files` — `[]` when none —, `component` — a `ComponentRecord` —, `side`) returning
  `GuardrailVerdict.passed()` / `.blocked(refusal?)` (the refusal of this call, thread-safe; else the decorator's text, else `refusal(content)`, else it fails closed) (nominal: a plain object does not compile) — no model
  call, cost 0, the same refusal (text or `refusal(content)`), `GuardrailError.Blocked` (`probability` 1,
  `threshold` 1), levels, `excludeGuardrails` and events (a pass `probability` 0); a `check` that
  throws or returns no verdict fails closed (`StepError.Guardrail`, its error the `cause`);
  `[guardrail.missing-handler]` without `check`; `agboss describe` prints `code`;
  `testUnit(G)` takes no `model`.

<!-- snippet-context
import { ExecutionContext, InputGuardrail, Injectable, OutputGuardrail, type GuardrailRefusal } from "@agboss/core";
import { Enum } from "@agboss/core/dto";
export class ClinicExecutionContext extends ExecutionContext {
  @Enum(["en", "he"])
  locale!: "en" | "he";
}
@Injectable()
export class RefusalTextService {
  legalAdvice(locale: "en" | "he"): Promise<string> {
    return Promise.resolve(locale === "he" ? "אין ייעוץ משפטי." : "No legal advice.");
  }
}
-->

```ts
import { inline } from "@agboss/core";
@InputGuardrail({
  name: "legal-advice-guardrail",
  description: "Blocks requests for legal advice",
  prompt: inline("Does the message ask for legal advice?"),
  model: "typesafe/jev-1.13",
  threshold: 0.8,
  deps: [ClinicExecutionContext, RefusalTextService], // the refusal in the sender's language
})
export class LegalAdviceGuardrail implements GuardrailRefusal {
  constructor(
    private readonly clinicExecutionContext: ClinicExecutionContext,
    private readonly refusalTextService: RefusalTextService,
  ) {}

  refusal(): Promise<string> {
    return this.refusalTextService.legalAdvice(this.clinicExecutionContext.locale);
  }
}

@OutputGuardrail({
  name: "no-legal-advice-guardrail",
  description: "Blocks answers that give legal advice",
  prompt: inline("Does the answer give legal advice?"),
  threshold: 0.8, // no model: defaults.guardrail.model
  refusal: "I can't give legal advice. Please contact a lawyer.",
})
export class NoLegalAdviceGuardrail {}

// @Application({ …, guardrails: [NoLegalAdviceGuardrail] }) — every agent of every workflow;
// @Agent({ …, guardrails: [LegalAdviceGuardrail] }) — this agent's model only
```

### Environments

The application's own settings are one `defineEnv` (#1324b) in a file next to the application
(`src/desk/desk.env.ts`): the one reader of the process's variables, no environment files and no
contract class. `export const appEnv = defineEnv({ region: env("REGION"),
port: env.integer("PORT", { default: 8080 }), deadline: env.duration("DEADLINE"), history: env.ttl("HISTORY_TTL", {
allowNone: true }), maxFile: env.bytes("MAX_FILE"), budget: env.usd("DAILY_BUDGET"), apiKey: secret("API_KEY"), token:
secret.optional("TOKEN") })`; `env` is `env.text`; the readers are
`env.text`, `.integer`, `.number`, `.boolean`, `.duration` (`30d`, `24h`, `15m`, `10s`),
`.ttl` (a duration or `forever`; `none` only with `{ allowNone: true }` → `Ttl.Forever` / `Ttl.None`, exported from the root
and `/units`), `.bytes` (`64kb`, `10mb`) and `.usd`, each with `{ default }` and `.optional("VAR")` (unset is
`undefined`). It returns a frozen,
method-free, prototype-less dictionary (a key `then`, `__proto__`, `constructor` or `prototype` fails to compile and at
definition) of references — `appEnv.apiKey` is a `SecretRef` that a component option takes — and a dependency token:
`deps: [appEnv]` injects `InferEnv<typeof appEnv>`, resolved once per container (every missing or unparsable variable at
once, named, never its value; a secret is a `Secret` read with `.reveal()`, printed as `***` everywhere else). `bearer(appEnv.apiKey)` is an
`Authorization: Bearer` source. A `Secret` has no default and no literal.

```ts file=src/desk/desk.env.ts
// desk.env.ts — the process variables of the application: references, never values
import { defineEnv, env, secret } from "@agboss/core";

export const appEnv = defineEnv({
  auditUrl: env("AUDIT_URL", { default: "http://localhost:4000" }),
  retries: env.integer("AUDIT_RETRIES", { default: 3 }),
  auditToken: secret.optional("AUDIT_TOKEN"),
});
```

Components read it with `deps: [appEnv]` (typed `InferEnv<typeof appEnv>`), never `process.env`
(`agboss/no-process-env`); in a test `testApp.get(appEnv)`:

```ts file=src/desk/services/audit.service.ts
import { Injectable, type InferEnv } from "@agboss/core";
import { appEnv } from "../desk.env.js";

@Injectable({ deps: [appEnv] })
export class AuditService {
  constructor(private readonly settings: InferEnv<typeof appEnv>) {}

  eventsUrl(): string {
    return `${this.settings.auditUrl}/events`;
  }
}
```

Values per deployment are a **profile** (Wiki → Configuration): `src/config/<name>.config.ts|yaml` next to the
application file, `export default defineConfig({ …, env: configureEnv(appEnv, { region: "us" }) })` —
`configureEnv` gives overrides tied to one dictionary, a key it leaves out is read from the process.
`createApp(App, { profile: "prod" })` (`"prod,economy"` or a list, layered left to right) and the CLI's
`--profile` select them (default `dev`); `testWith(App)` runs on `test`, so a test never reaches dev's
addresses. `testWith` / `testModule` / the unit runners take `env: configureEnv(appEnv, { auditUrl:
"http://audit.test" })` (one or a list — the only thing `env` takes; the variable map is `processEnv`). An override reaches every reference of that `defineEnv` — a storage driver's `path`, a provider's URL, `deps: [appEnv]` — and never a secret: a secret comes from its process variable only (a profile that sets one is refused). `testWith` copies the process's variables when it makes the test's app, so `vi.stubEnv` goes in a `beforeAll`, before the fixtures run (or the value goes in `env`):

```ts file=src/desk/config/test.config.ts
import { configureEnv, defineConfig } from "@agboss/core";
import { appEnv } from "../desk.env.js";

export default defineConfig({ env: configureEnv(appEnv, { auditUrl: "http://audit.test", retries: 0 }) });
```

A problem is `ConfigError.Environment` (`config.environment`), every one at once, the message naming the rule, the
variable and the key, never a value: `[environment.missing-variable] DATABASE_URL is not set (databaseUrl)`,
`[environment.invalid-value] PORT is not an integer (port)`. `agboss check` needs no variable and no key (it builds on
placeholders) and lists the process variables of the application's `defineEnv` references, by name, marked value / secret
(`optional`, `has a default`), never a value and never whether the process sets it; `agboss gate check` fails on a required one that is unset.
`ApplicationContext` has `name`, `version`, `instanceId`, `startedAt`, `profiles` and `host` — no settings.
Dev / prod parity: the same `providers` in every profile, only values differ. Model provider keys, a storage
driver's connection and its keys are references of the driver (`secret("OPENROUTER_API_KEY")`, #266, #1313), read when the
application starts; `agboss check` reads only the shape (`agboss gate check` verifies the variables, a secret's only with `--models`),
so `npm run types` needs no key. A base URL is
`env("OPENROUTER_BASE_URL", { default })`. README → Environments has more.

### Judges and decision models

`@Agent({ judges: [AnswerGroundedJudge], executionLimits: { maxRetries: 1 } })` runs each `@Judge({ output, deps })` (a class with `judge(input)`, sync or async, no `implements`) on the agent's answer **as its DTO** (#262 S115):
`judge({ output, task, attempt }: JudgeInput<Self>)` gets the validated answer object —
`JudgeInput<T>` takes the judge class (its `output` is read from the generated `AGBossTypes.JudgeOutputs`) or the output type (`JudgeInput<PlainTextDto>`);
`output` is a DTO class, `oneOf(A, B)` (`A | B`), `listOf(XDto)` (`readonly XDto[]`),
`listOf(A, B)` (`readonly (A | B)[]`, each item an instance of its class) or
`PlainTextDto` for a text agent (`{ text }`) — the shapes of `output`. `output` is an instance of the
class the answer validated as, from the answer tool the agent used (never guessed from its shape):
`input.output instanceof A` narrows it, an item of a list by `item instanceof A`; the input has no field that names
the class (#1290). An agent whose `output` its judge does not judge (a
text agent with a DTO judge, a `oneOf` variant it does not cover, a list agent with a judge of one
value or the other way round) fails assembly with `[judge.wrong-output]`. Verdicts are built only with
`JudgeVerdict.passed({ metrics? })` / `JudgeVerdict.failed(reason, { metrics? })`; a failed one's
`reason` goes back to the agent for its retry, and when retries are spent the run throws
`StepError.QualityGate` (`rejections: [{ judge, reason }]`). `testUnit(Judge, …)({ output,
task, attempt })` takes `output` as a plain object, typed by the judge (another shape does not compile). A judge's own model is a chat
model (`judgeModel.invoke`, `deps: [JudgeChatModel]`) or a **decision model**
(`judgeModel.decide({ state, questions })`, `deps: [JudgeDecisionModel]` — the token names the kind, and a provider of the other kind is `[model.incompatible-provider]` at assembly, #1463 — with
`Decision.boolean` / `Decision.choice` / `Decision.score`, answers typed by the questions; `DECISION_MODELS`
served by a `DecisionsDriver` provider). A call of the wrong kind (plain JavaScript or a cast) throws `ConfigError.ModelKind`.
Routers and guardrails use decision models too. README → Quality gates has a full judge. **Code
judges (#396):** a `@Judge` with no `JudgeChatModel` / `JudgeDecisionModel` in its `deps` (no `DecidedBy`; `model` / `modelProvider`
compile only with one of them in `deps` — then a hybrid, `model` left out = its provider's default role) decides by its `judge(input)` alone — no model call, cost 0, its services and the
execution through `deps`; a `model` without a judge model is `[judge.model-on-code-judge]` at
assembly (a judge model reached through a service throws it when called); `WorkflowFinishTextDto extends PlainTextDto`, so one `PlainTextDto` judge serves a text agent and a text finish; it works in an agent's
quality gate beside model judges, `mockModel(CodeJudge)` names why it has no script, `testUnit(J)`
takes no `model` (one is a `TestSetupError`). A model judge whose model has its judged agent's vendor prefix (`openai` of
`openai/gpt-6`; a suite's judge: any agent of its start's workflow) warns `[judge.same-model-family]`
(an error under `language: { warnings: error }`, #396 PR 5). **Eval suites (#396 PR 1, `@agboss/core/eval`):**
`@EvalSuite({ name: "-eval-suite", description?, start, judges?, tools?, modelProvider?, cascade?, cases })` — the
cases' `tools` first, then `judges` (`@Judge` classes) in order, `cascade?: EvalCascade.StopAtFirstFailure (default) | RunAll`
(skipped checks are `CheckStatus.Skipped`); `modelProvider` pins the model judges' provider (the judge's own wins), a run's `executionUsd` / `judgeUsd` / `totalUsd` are reported apart (schema 5); `evalCase({ name, tenant?, execution?, history?:
[pastTurn({ start, input, finish, output })], turns: [turn(input, { pauses? })] or input + pauses (`answerPause(Target, decision)`, `replyToPause(Target, reply)`), expectedStatus?, tools?: { required: [toolCall(Tool,
partial)], forbidden: [Tool], invariants: [toolInvariant(Tool, (input) => …)] }, judges?, variants? })`,
typed by the start's input, the application's contexts and each tool's input. Assembled on its
application by `checkEvalSuite` (`@agboss/core/internal`; run by `runEvalSuite`, PR 2 — `agboss eval run`):
`[name.kind-suffix]`
(name and class), `[eval.unknown-start]`, `[eval.duplicate-case]`, `[eval.judge-wrong-output]` (an
eval judge judges a finish output its start reaches, one value), then `ConfigError.EvalCase`
(`config.eval-case`: tenant / execution, turns, variants and history validated, every issue, no
value). At run time (#396 PR 2, `src/eval/run/`) the `tools` check reads the last turn's
`result.toolCalls` (a required tool: a call it ran with the partial's input; a forbidden one: any
call; an invariant: every call with checked input), and a judge runs in the frame of the case's last
execution, created by the application's container, on the finish's output as its DTO — a run ending at
a finish it does not judge fails that check; a model judge no agent lists is bound through the
application's models, counted in its application budgets. A run passes when every check that ran
passed (a skipped one fails it, S2 Q6).

### Runs: context, limits, errors

- `const app = await createApp(DeskApplication, { profile })` (#261: always an `@Application`;
  `createApp(Workflow)` does not compile; #834, #1324: its options are `profile`, `meterProvider`,
  `tracerProvider`, `handleSignals` and `processEnv` only — a JS caller's other key is refused; the seams —
  `gateway`, `providerFetch`, MCP transports, the container's hooks — are the internal build path's,
  `createAppWith` / `builtApplicationOf` in `@agboss/core/internal`, what `testWith` and the CLI use;
  `AppDeps`, `createAppDeps`, `GraphDeps` and `ExecutionObserverManager` are internal too). How long
  each kind of row is kept is one `@Application({ retention: { pauseRecords, executionRecords } })`
  (#834, `RetentionOptions`; each a positive duration, an unknown key refused — `[application.retention-invalid]`;
  `executionRecords` unset keeps nothing); the audit log's and the cost ledger's are the application's
  `@DatabaseStorage({ auditLogTtl, ledgerEntriesTtl })` (#1321, both required; `Ttl.Forever` is never swept; `[storage.retention-conflict]` when
  `retention.auditLog` / `retention.costLedgerEntries` is set beside it). `app.execute(Start, input, { threadId, ownerId, signal,
tenant, execution, onStream, deadline })` (`deadline`, #398: `LimitError.Deadline`, `limit.deadline`,
  before the next step or model call) runs the workflow of that start (any workflow of the
  application; one start in two workflows → `[application.ambiguous-start]`) → `ExecutionOutput`
  (`output` is the finish's DTO, `finish`, `path`, `spend`, `threadId`, `tenantId`, `executionId`);
  `app.resume({ pauseId, decision }, { tenantId, ownerId | actor })` answers one pause (#267) —
  by its id, never by thread, found by `(tenantId, pauseId)` anywhere in the tree (unknown or another
  tenant's → `PauseError.UnknownPause`); `result.pending: PendingPause[]` lists every waiting pause
  (parallel branches each pause on their own; the execution rests when nothing else can move) and
  an execution with others left pauses again with the rest. Who may answer is the target's `respondent`:
  `PauseRespondent.Owner` — `ownerId`, the id listed in `result.pending`; `PauseRespondent.Delegate` — `actor: { id, orgId? }` (`id` non-empty,
  recorded on the pause and in `onExecutionResume`), the id only in the channel's `ask.pauseId`; the
  other credential → `PauseError.PermissionDenied`; the target's `permitAnswer` is asked after the answer is read and validated and
  before it is recorded — only `true` lets it through, else `PauseError.PermissionDenied` and the pause stays pending. The decision (`ToolCallApprovalDecisionDto`: `approved`,
  `reason?`, `overrideInput?` only with `approved: true`) is validated before it is recorded.
  Each pause is a record (`PausedExecutionRepository`, S35) made by its step's idempotency key in
  its tree before `send` (#663: found by tenant, `rootExecutionId` and step key — never another
  tree's, so an id minted again asks again): `Pending` → `Resolved` (an answer) → `Taken` (its step went on), or `Cancelled`
  (withdrawn: a sibling branch failed, the thread was cancelled, the tree ended) — an answer to
  any but `Pending` → `PauseError.Closed` (`reason`; `NotPausedError` is the thread-level miss). `app.resume({ pauseId, reply }, …)` answers with free text
  instead (exactly one of `decision` / a non-empty `reply`, else `ValidationError.DtoInvalid`), read by the
  target's `@ChannelInterpreter` (Components above). Who answered each pause is in
  `result.record.pauses` (`{ includeRecord: true }`, #267 S107): every resolved pause of the tree in the order
  asked — `PauseAnswerRecord { pauseId (none for a Delegate pause), executionId, step, target, channel?,
respondent, actor (a `PauseActor`), input, toolCall, assignees, externalRef, trail, resolution: PauseResolution,
askedAt, resolvedAt, decision, asked }`, the decision PII-masked, none when withdrawn or cancelled, `asked` (#688) the call as
  asked — its own arguments before a reply's correction — or a question's ask, masked; each
  child's own in its `ChildExecutionRecord.pauses` (#267 S124) — written when the pause is
  resolved into the execution records (`ExecutionRecordRepository.savePauseAnswer` /
  `findPauseAnswersByTenantIdAndRootExecutionId`; once per pause of a tree — tenant,
  `rootExecutionId` and step key, #676), the permanent history; the pause records are
  operational state, never read for it. A resolved pause record (`Taken`,
  `Cancelled`) is kept `@Application({ retention: { pauseRecords } })` (default `hours(24)`), then removed by
  the recovery sweep (`PausedExecutionRepository.deleteByResolvedAtBefore(cutoff)`, on the `Clock`): a
  late answer is `PauseError.Closed` within it, `PauseError.UnknownPause` after; `Pending` is never removed. A
  `Resolved` pause no step took when its tree ends (finished, failed, cancelled — an answer a cancel
  won over, #811 s18c) is marked `Taken` then, its answer kept, so it is removed the same way (#890).
  **Pause notices (#940):** every change of a sent pause writes its notices — `opened` (to listeners), `closed`, `answerNotTaken` —
  into one ordered mailbox per pause and receiver, in the store transaction of the change (`PausedExecutionRepository`:
  `claimNoticesDue`, `ackNotice`, `retryNotice`, `setAsideNotices`, `setAsideStaleNoticesBefore`); every call site asks
  `PauseSeam.notices.recipientsOf(pause)` (`app/pause-notices.ts`: the channel only when its sender overrides `onPauseClosed` /
  `onPauseAnswerNotTaken`, and every `@ChannelListener`) and calls `notices.delivered()` right after the change returned. The delivery
  (`app/pause-notice-delivery.ts`, loaded with the first notice, looked for by the fast path and by the pause timers' tick,
  `application/pause-timers.ts`, every 5 s, each look isolated, `app.checkLiveness()` reports a stale tick as `pause-timers`) claims
  mailboxes, builds the event from the notice and the pause record (ask and answer masked by the pause's own workflow's observability
  policies), calls the hook in the pause's frame (rebuilt from the root's checkpoint) under a timeout and only then acknowledges —
  a crash before the ack delivers again, with the same `deliveryId` (`sha256(pauseKey:recipient:seq)`): at least once, never zero
  times; a failure retries at 1 s × 2^attempts (at most 5 min), logs `pause.notice-failed`, and past `retention.pauseRecords` sets the
  mailbox aside (`pause.notice-dead`); a mailbox nobody claims is set aside by the recovery sweep (`pause.notice-recipient-unknown`).
  A `@ChannelListener` gets `pauseKey`, never a channel pause's `pauseId` unless `includePauseIds`. `withdraw` is gone.
  **Pause limits (#1307, Q-D):** `newRecordOf` materializes `firstAskedAt`, `maxExpiresAt` (the target's `maxTotalTimeout` from the first asking, by its calendar) and `escalationLimits` (`maxExtensions`, `maxReassignments`; `{}` when none: never absent) on the record; every reader — `app/pause-limits.ts` `limitsOf`, the store's `reassignChange` / `timeoutChange` — takes them from the record, never from the live targets (a deploy that renames, removes or loosens a target changes nothing for an open pause). A move to another target (`planOf`, `isMove`) sends `to.limits` (`limitsOffered`: the destination's counts and its `maxTotalTimeout` from `firstAskedAt` by its calendar for the new assignees) and the store narrows by `narrowedLimits` (`infrastructure/pause-limits-stored.ts`: the smaller per field) in the same write as the replacement, judging the move against the narrowed counts; a change in place narrows nothing. `StoredPause` requires `firstAskedAt` and `escalationLimits` (a record without them is `StoreError.UnreadableRecord`, never "no limit").
  **Pause times are `Date`s on every public surface (#1307, G3, Q-A):** `result.pending[]` / `ListedPause` (`askedAt`, `expiresAt`, `closedAt`, `trail[].at`/`expiresAt`), every channel and listener event (`closedAt`, `at`, `expiresAt`, `previousExpiresAt`), `result.record.pauses` / `ChildExecutionRecord.pauses` (`PauseAnswerRecord`: `askedAt`, `resolvedAt`, `trail`), `StepError.PauseExpired.expiresAt`, `LimitError.Deadline.deadlineAt` and `PauseError.Closed.closedAt?` (`Date`; `details` and the A2A wire get ISO 8601 texts, `family-args.ts` `detailsOf` converts a `Date` fact). **The `@agboss/core/stores` contract is `Date` too (P6b, Q-A):** `PauseRecord` (`askedAt`, `firstAskedAt`, `maxExpiresAt`, `resolvedAt`, `expiresAt`, `remindAt`, `boundAt`, `closedFirst.resolvedAt`, `trail[]`: one `PauseTrailEntry`, `PauseTrailRecord` is gone), `PauseNotice` (`writtenAt`, `closedAt`, `expiresAt`, `previousExpiresAt`), `PauseMailbox.headWrittenAt`, `PauseSeen.expiresAt`, `PauseTimeoutChange`, `PauseDeadlineSet`, `PauseLimitsOffer`, `PauseScanAfter.at`, `PauseAnswerRecord` (the answer log and `ExecutionHistoryRecord.pauses`; `ExecutionPauseRecord` is gone, `result.record.pauses` is `PauseAnswerRecord[]`) and the Turn store's `PauseAnswerEntry.askedAt` are `Date`s in memory; `infrastructure/pause-record-instants.ts` is deleted. ISO 8601 text lives only in a store's raw column or JSON: a store writes `toISOString()` (SQLite: `JSON.stringify` of a record, `expires_at.toISOString()`), never hands a driver a `Date` for a text column, and reads back through `StoredInstant` / `instantOfText` (`stored-step.ts`, `instants.ts`) — **only the canonical `toISOString()` text** (four-digit year, milliseconds, `Z`) is read; any other spelling (no zone, an offset, no milliseconds, a year past 9999) is `StoreError.UnreadableRecord` naming the field, never the value, so the order of the texts a column indexes is the order of the instants. **Never compare two pause times with `===`/`!==`** (a reference compare): `infrastructure/instants.ts` (`sameInstant`, `isBefore`, `isAtOrBefore`, `isDeadlineDue`, `compareInstants`, `earliestOf`) is the one way — the store-level compare-and-sets (`isAsSeen`, `timeoutChange`'s `previousExpiresAt`, `isWithinCap`, `isOpenAt` / `isDueAt`, `effectiveBoundOf`, the scans) go through it, and `repo/no-date-identity-compare` fails an identity compare of Dates in core src and tests. **Copy at the surface (L2):** a `Date` of a record that user code sees (events, hook contexts, `ListedPause`, `result.pending[]`, `ExpiredContext`, `PauseTimeoutChangeResult`) is `copyOf(…)` / `copiedTrail(…)` (`pause-copies.ts`), never the record's own instance — a `setTime` there moves nothing stored; the in-memory store copies at every boundary (`copiedPause`, `copiedNotice`), a custom store's own instances are the author's to keep (the contract case "a Date handed to the store is copied" pins it). The pure transitions a store applies are exported from `@agboss/core/stores` (`PauseTransition`, `decideChange`, `resolveChange`, `cancelChange`, `expireChange`, `closeUntakenChange`, `remindChange`, `markSentChange`, `reassignChange`, `timeoutChange`, `isWithinCap`, `reassignedPause`, `openingNotices`, `inFirstSendNotices`, `isOpenAt`, `isDueAt`, `onceNotices`, `PlannedNotice`; and `sameInstant`, `isBefore`, `isAtOrBefore`, `instantOfText`, `assertValidInstant`, `assertPauseInstants`, `assertPauseAnswerInstants`), so a satellite store deletes its local copies of the rules. **An Invalid Date is refused before any write** (`StoreError.UnreadableRecord` naming the field: the SQLite `storedOf`, the in-memory book, the answer log's `assertPauseAnswerInstants`, and every exported rule for its `at` and the deadlines it sets); a notice appended to a mailbox row that does not read (a non-canonical time) is refused whole, never written over it. `paused-execution-instants.cases.ts` is the contract's part for instants (milliseconds kept, copies, compare-and-set by instant, the cap, due and open by the millisecond, notices).
  **Pause deadlines (#941):** a pause's record carries `expiresAt` / `expiryBound` (`Pause` | `RunDeadline` | `Quorum`) / `boundAt`, fixed
  when the record is made (`flow/runtime/pause-record-made.ts` `deadlineOf`: `min(askedAt + timeout, frame.execution.deadline.at)`, a
  tie → `RunDeadline`; the deadline is the target's own `timeout` (a working duration on its `@WorkingCalendar`; a channel's `timeout` may only shorten it), whatever step or tool asked). `app/resume.ts` refuses an answer at `expiresAt ≤ now`
  before the interpreter and before the mark; the store's `resolve` condition (`expires_at > at`) is the final word (I2). The expiry look
  (`application/pause-expiry-look.ts`, a look of the pause timers: `findPendingByExpiresAtBefore(now, 50)`, grouped by root, the root's
  workflow by its record's `bundle`, `BuiltApp.expire` = `app/expire-root.ts`) calls `TreeMoves.expired`: `leases.tryHold(…, Expired)` →
  `endedAtTake` (a cancel request ends the tree — a cancel beats an expiry) → the root's Turn (`running`: skipped, its drain expires the pause
  before it rests; ended: `forgetTree`) → `expiredPassOf` (`app/tree-expiry.ts`): the pauses due now re-read, the root `paused → running` (#850's
  order), each due pause expired by `expirePauses` (`app/pause-expiry.ts`: no handler for a `RunDeadline`/`Quorum` bound, else the target's
  `onExpired` (`ExpiredContext`, with `maxExpiresAt` and `firstAskedAt` read from the record) in the pause's frame under the tool's timeout — any problem is an `ExpiryProblem` kept on the record —, then
  `expireByTenantIdAndPauseId`, the CAS, I1/I5; a cancel request found before the handler or the CAS drops the decision), then the pass
  that takes them (`ResumeReason.Expired`, `TreeResume.reasons` / `hasUnansweredExpiry`, `announceResume`). The drain does the same at every
  rest (`TreeMover.afterRest`): a pass never rests on a due pause (I6). `settledAnswer` throws `PauseExpirySignal` for `Cancelled / Expired`;
  `questionRunner` and the agent's approval node turn it into `StepError.PauseExpired` (or, bound by the run, `LimitError.Deadline`:
  `flow/runtime/pause-expiry-failure.ts`). Fault scenarios `s24*` (`faults/scenarios/s24-pause-expiry.ts`) and the invariants
  `one-expiry-decision`, `no-paused-root-with-closed-pause`, `no-answer-after-deadline`.
  **Extension and reminder (#942):** `@ToolApproval({ remindBefore })` / `@ExternalTask({ remindBefore })` → the target's own `remindBefore` →
  `remindAtOf(expiresAt, remindBefore, askedAt)` in `newRecordOf` (`remindAt` only when after the ask; the effective `expiresAt`, so a
  run-bound pause is reminded before the run's deadline); rules `[pause.remind-before-invalid]` (`channels/pause-timing-rules.ts`) and the
  warning `[pause.remind-before-below-tick]` (`flow/analyse/remind-before.ts`: a target's `remindBefore` shorter than the
  pause timers' tick). `app.setPauseTimeout` (`app/pause-timeout.ts`, request checks `app/timeout-request.ts`; the workflow app's, routed by the composed app like `resume`; #1307):
  `{ pauseId, timeout: WorkingDuration | Milliseconds | Timeout.None, reason? }`, `actorOf` as an answer, then `PauseError.Closed` (closed or due), `assertNotInFirstSend` (`PauseError.UpdateContended`
  while `!isSent`, as a reassignment), `assertNotAnswerGuarded` (same file: a target with `permitAnswer` and no `permitTimeoutChange` / `permitReassign` refuses a change that is not a longer deadline / any reassignment with `PauseError.PermissionDenied` — H2, fail closed), `assertTimeoutChangePermitted` (`app/answer-permit.ts`: the target's `permitTimeoutChange`, fail closed to `PauseError.PermissionDenied`
  — `false`, a throw, an unresolvable target), the deadline `now + timeout` by the target's calendar (a shorter one is as good as a later one; `PauseError.InvalidTimeout` below `seconds(1)`), the
  limits (the record's `escalationLimits.maxExtensions`, `maxExpiresAt` — `maxTotalTimeout` from the first asking —, `boundAt`: `PauseError.EscalationLimitExceeded`; `Timeout.None` is past any of them), `reminderOf` recomputed (none when not after now or without a deadline),
  then `changeTimeoutByTenantIdAndPauseId` (`infrastructure/pause-transitions.ts` `timeoutChange`: its CAS over `previousExpiresAt`, absent for none, is the final word against the
  expiry look; a `timeout-changed` chain entry with the actor and the PII-masked `reason`) and `noticesWritten`; no lease, no tree move. Result `PauseTimeoutChangeResult { expiresAt?, previousExpiresAt? }` (`Date`s). The reminder look (`application/pause-reminder-look.ts`, a look of the
  timers, `ReminderLook`: a sweep of `findPendingByRemindAtBefore(now, 50, after)` pages with the keyset `PauseScanAfter` like the expiry
  look, only trees whose root record's `bundle` is a workflow of the instance, each pause's `remindByTenantIdAndPauseId` with
  `PauseNoticeHub.recipientsOf` started and not awaited — at most 50 in flight, `settled()` at stop) writes `expiring` once across instances. A pause set to exactly its `boundAt` expires
  as run-bound (`effectiveBoundOf`, `infrastructure/pause-record.ts`: a tie goes to the run). Notices `timeout-changed` /
  `expiring` reach a channel's `onPauseTimeoutChanged` / `onPauseExpiring` (`app/pause-notice-receive.ts`; a channel overriding any of the
  four hooks has a mailbox) and a listener's optional methods of the same names.
  **Working time (#944):** `workingHours` / `workingMinutes` (concise `workHours` / `workMin` / `workDays` and `bytes` / `kb` / `mb` / `gb` / `tb`, `ms` / `sec` / `min` / `days` since #1314b-add) (`units/index.ts`: `WorkingDuration`, a frozen `{ [Symbol.for("agboss.units.working-duration")]: true, unit: "ms" | "days", amount }` — `workDays` is `unit: "days"`, a working day of the resolved schedule, never 24 hours (#1310b);
  `units/working-time.ts`: `amountOf` (in the span's own unit), `unitOf`, `isSameSpan`, `spanText`) are accepted by a target's `timeout` / `remindBefore` and by `setPauseTimeout`. A calendar is a
  `WorkingCalendarHandler` (`calendar/working-calendar.ts`: `@WorkingCalendar`, `PauseError.WorkingCalendar`): `WorkingWeek.of` / `WorkingWeek.anyOf` (`calendar/working-week.ts`, the grid class; `working-grid.ts`: the `Grid` seam, the registry of problems / grids / reach (`weekReaches`) read at assembly as
  `[working-calendar.invalid]`; `working-walk.ts`: the walks — `walkMilliseconds` over the union of the grids a day at a time, `walkDays` per grid by local dates, both forward and (mirrored time) backward; `working-add.ts`: unit dispatch, `anyOf` days = earliest forward / latest back;
  `time-zones.ts` — `Intl` offsets with `hourCycle: "h23"`; per local date the UTC segments of `hours \ breaks` over the offset windows around it, merged), a declarative `@WorkingCalendar({ week })` class (a grid made once per class, no instance), a class with `resolveSchedule(ctx)` (the core walks the schedule it returns; an invalid or empty one is `WorkingCalendarProblem.InvalidSchedule`) or a class with `addWorkingTime(ctx)`, resolved by the container; `WorkingCalendarContext` is `{ from, amount: WorkingDuration, tenantId, target?, assignees? }`. A pause's calendar is its target's own `calendar` — there is no application-wide one (`calendar/calendar-source.ts`). `pauseStep` (`flow/runtime/pause.ts`) looks the
  step key up first when its `timeout` is working (`findByTenantIdAndRootExecutionIdAndStepKey`; a re-entry never calls the calendar), then
  `newRecordOf` (`flow/runtime/pause-record-made.ts`: `ownDeadlineOf`, `boundedDeadlineOf` — the run's deadline wall-clock, a tie to the run —,
  `reminderOf`: both working → `calendar.add(askedAt, timeout − remindBefore)`, kept only strictly between the ask and the clamped
  `expiresAt`) asks `workingTimeAfter` (`calendar/calendar-call.ts`: the step's frame, the calendar's own `timeout` (`sec(30)`) on the clock, `workingReminderAt` walks a working reminder back from the clamped deadline (a custom add-only calendar: forward, one unit, else `mixed-units`), a throw / timeout /
  non-`Date` / not-after-`from` → `PauseError.WorkingCalendar`, logged `pause.working-calendar-failed`) before `send`; the question runner and the agent
  approval wrap it in `StepError.ExternalTask` / `StepError.Agent`. `app.setPauseTimeout` (`app/pause-timeout.ts`) asks the same in `pauseFrameOf`.
  Rules: `channels/working-time-rules.ts`. `app.cancel(threadId, { tenantId, ownerId })` aborts a
  running execution (its `execute` resolves `ExecutionStatus.Cancelled`, `app/cancelled-output.ts`) or drops a paused one (its pauses withdrawn); **cancel is a hard fence for effects
  (#909):** every path that cancels a tree (a local `app.cancel`, a remote one, a paused tree's, A2A `CancelTask`) first writes the
  tree's durable mark with `ExecutionLeaseRepository.requestCancel(tree)` — in the lease store's database, keyed by the root, kept
  until its tree is over (its lease retired) and the fencing stores' retention lifts it — never by age alone: a tree not over stays fenced — and `app.cancel` resolves only once it is durable (it rejects with the store's
  error, nothing aborted, when it cannot be written); from then on every fencing store refuses, in the transaction that checks the
  lease, a new fenced effect (`runOnce`), a new intent (`saveIfAbsent`) and a new attempt (`markPending`) of the tree with
  `ExecutionError.CancelFenced` (`execution.cancelled.fenced`: a cancel, never a hand-over, unwound under the held lease — `isExecutionCancelled`, `cancelFencedOf(key)` in `@agboss/core/stores`, with `pauseFencedOf(key)` and `stopFencedOf(key)` for an `Immediate` pause's and stop's fence; nothing written or sent) — after the
  lease and mark checks and, for an effect, after the key's lookup: a stored result replays, an undo's key (`isCompensation`, set by
  `effectKeyOf` from `step.compensates`) is never refused, a child's key is fenced by its root's cancel (`rootExecutionId`,
  `cancelTreeOf(key)`), a stale token is still `ExecutionError.Fenced`; `markCompleted`/`markFailed`/`findByKey` are accepted. The
  step that met it stops the tree as cancelled at once (`lease.cancelFound`, audit outcome `cancelled`), not at the next renewal.
  The options are named like the
  `ExecutionContext` fields they fill — `threadId`, never `thread`. A thread with an `ownerId`
  rejects another owner (`ExecutionError.ThreadOwnerMismatch`).
- **Context levels (#261 PR 3):** `ApplicationContext` (`name`, `version`, `instanceId`,
  `startedAt`, `profiles`, `host`) → `TenantContext` (`tenantId`, `weight` —
  a positive integer, default 1, for #266's `TenantWeighted` — and the project's fields) →
  `ExecutionContext` (`executionContext.tenant`, `.tenant.application` — the same objects).
  Each is its type and its DI token; a component takes the one of its level. The project extends a
  level by subclassing with DTO field decorators (no `prompt`: `[context.prompt-unused]`) and
  declares it once, `@Application({ tenantContext, executionContext })`; the values come per
  execution, `tenant: { … }` / `execution: { … }` — `ContextValues<T>`, typed per start by the
  generated types, validated before the first step (invalid → `validation.dto-invalid`, `onExecutionRejected`, the
  field named, never the value), frozen, kept in the checkpoint (a resume runs on them). Nothing
  declared → `tenant: { tenantId }` optional (`"default"`), `execution` does not compile. A
  thread's key is `tenantId` + `threadId`: another tenant's thread does not exist for the caller —
  `execute` with an id the tenant does not have yet creates the caller's own thread (#262 Q4: an
  idempotent id; bound to `ownerId`; only once the budgets pass; a key's text — the business key's
  rules, #538 —, else `ExecutionError.InvalidThreadId` naming its `rule`, never the id, and kept out of
  `onExecutionRejected`; `cancel`'s thread id the same, #552), `cancel` of it is `ExecutionError.UnknownThread`;
  a tenant id is a key's text too (#552: at `execute`, `resume` and `cancel` — #568: and at
  `auditLogOf`, `outboundCallsOf`, `pendingOutboundCallsOf`, whose tree reads check `rootExecutionId` (#580)
  so too; `agboss executions export --tenant` and `generate eval-case --tenant`, `usage.option-value`; a
  trusted A2A / MCP request under another is never deduplicated —, else `validation.dto-invalid` naming
  `tenantId` and the rule, never the id — `t\uD800` and `t\uD801` would be one tenant in UTF-8; so is
  who calls, #589: `ownerId` at `execute`, `resume`, `cancel` and a `Channel` pause's `actor`); every
  record, lease and tree key carries `tenantId`, traces too (LangGraph `metadata` / `tags`,
  Langfuse `tenant:<id>`). Identity only — never secrets (a service gets a secret from the
  identity). Injecting a subclass the application does not declare → `[context.not-declared]`.

<!-- snippet-context
import { ExecutionContext, Injectable, PiiAction, TenantContext } from "@agboss/core";
import { Enum, Text } from "@agboss/core/dto";
-->

```ts
export class ShopTenantContext extends TenantContext {
  @Enum(["free", "pro"])
  plan!: "free" | "pro";
}

export class ShopExecutionContext extends ExecutionContext {
  @Text({ sensitive: PiiAction.tokenize() }) // identity, masked for models, logs, traces (#120)
  userId!: string;
}

// @Application({ …, tenantContext: ShopTenantContext, executionContext: ShopExecutionContext })
// app.execute(SupportWorkflowStart, message, {
//   threadId, ownerId: userId, tenant: { tenantId, plan }, execution: { userId } });

@Injectable({ deps: [ShopTenantContext] }) // inside an execution: its tenant; outside → context.unavailable
export class PlanService {
  constructor(private readonly shopTenantContext: ShopTenantContext) {}

  isPro(): boolean {
    return this.shopTenantContext.plan === "pro";
  }
}
```

- **The execution lease (#265, Q58):** `execute` / `resume` move a tree only while holding its lease
  (keyed by `tenantId` and `rootExecutionId`, `seconds(30)`, renewed every 7.5 s — `RENEW_EVERY`, a
  quarter of the lease — and before every checkpoint write, released when the pass ends; live while `expiresAt > now` and only then,
  for its holder too — at `now >= expiresAt` its `renew`, `yield`, `reclaim`, `renewNow()` and
  fenced writes are refused, taken or not, and the holder takes the tree again only by `acquire`, a
  takeover from itself, #534). A `resume` records its decision first — the root's record of a
  resting tree goes `paused → running` (#850), then the pause `Pending → Resolved` atomically, a
  second resume of one pause gets `PauseError.Closed` — then waits for the lease (a resume that dies
  between the two leaves a `running` root: recovery continues it with the recorded answer, once,
  under the lease; one that dies before the answer, or is refused, leaves it to recovery, which
  rests it at its pause again); the holder continues with one `Command({ resume })`
  mapping LangGraph's interrupt id of every answered pause, takes the decisions resolved meanwhile
  before the tree rests (the drain), and the waiting call returns the tree's current output. A holder that lost the lease stops: its call
  rejects with `ExecutionLeaseLostError` (`execution.lease-lost`) — no `.onError`, no `onExecutionError`, no
  failed record. Fencing is local too (#335): the holder trusts its lease until `sentAt + remaining
− LEASE_SAFETY_MARGIN` (1 s) of its last confirmed acquire or renewal (#533: `remaining` the time
  the store says is left — `ExecutionLease.remaining`, `renew`'s answer, `undefined` once over —,
  `sentAt` when it sent the request, counted on its `Clock.monotonicNow()` and on its wall clock
  — the earlier ends it, so an offset moves neither and the wall clock only ever ends it sooner; the
  store decides expiry by its own time, `StoreClock` (#847: `{ source: StoreTimeSource, now():
StoreTime }`) — with `StoreTimeSource.Database` a networked store's database clock in each
  statement, the host's for in-memory and SQLite; `Host` the application's clock for every store;
  `Test` the test's clock in `testWith` and the contract suites; the margin covers ρ_holder + ρ_store ≤ 1 s / 30 s) — a lease store error before then lets
  a checkpoint write go on, at that moment the execution's `signal` aborts with
  `ExecutionLeaseLostError`, so an agent's tool loop starts no further model or tool call; an
  outbound call's `send` starts only while it holds (`assertHeld()` right before). Tests skew an
  instance with `testWith(App, { instances: [{}, { clockSkew: ClockSkew.ahead(…) }] })` (#831: one
  `TestInstanceOptions` per instance)
  (`ClockSkew`, `SkewedClock`: wall time, monotonic time and sleeps; the stores keep the test's clock).
  While a parent node waits for `AnyWorker` children it yields the lease only when no other step
  of the tree runs (#471: a running sibling keeps it, a step starting meanwhile takes it back first)
  — in the store (#516, `yield` / `reclaim`): still its holder's, renewed on, so every instance sees
  the waiting tree held, a dead holder's lease expires and normal recovery takes the tree over, and a
  reclaim that finds it taken stops the holder (`ExecutionLeaseLostError`, "expired while it waited
  for remote children").
  A take of an expired lease names its holder (`ExecutionLease.takenOverFrom`, #501, optional for an
  external store); a takeover — that, or any take of the recovery sweep, an undo's takeover, a remote
  child's reclaim or its holder's reclaim after a yield (`LeaseTakeoverReason`) — is a `Takeover` row of the
  audit log and an `onExecutionLeaseTakeover`; a lease released and taken again is none. A take of
  work already over is none either (#520, `LeaseTake.isOver`): a remote child's claim whose queue row
  is no longer that claim, a sweep's take of a root whose record no longer runs — looked at before
  the store is asked and again once it gave the lease, which then goes back at once.
  Wiki → Several-instances.
- **Fencing external writes (#471, #1317c):** domain code has no `executionContext.fence`: the lease the
  current step runs under — the root's for a root, its `CurrentProcess` children and recursive levels,
  an `AnyWorker` child's own — is read by `Idempotency` (`runOnce`, `sendOnce`), which makes the key from
  its `scopeKey`, `tenantId`, `leaseExecutionId`, `token` and the step's `idempotencyKey`. The
  low-level `ExecutionFence` (`scopeKey`, `token`, `trustedUntil`, `assertHeld()`, `renewNow()`,
  `fencedError(observedToken)` → `ExecutionError.Fenced`) is a type of `@agboss/core/stores`; the framework and the
  tests read it with `fenceOf(context)` (`flow/context/execution-fence.ts`, internal). A write refused
  because the lease moved is `ExecutionError.Fenced` / `ExecutionError.Fenced` (`execution.lease-lost.fenced`, `extends
ExecutionLeaseLostError`: `scopeKey`, `tenantId`, `leaseExecutionId`, `token`, `observedToken`),
  found anywhere in a cause chain or an `AggregateError` and a hand-over at every site — no
  `.onError`, no undo, no `onToolEnd`, nothing to the model, the record stays `running`, no
  `onExecutionError`; the moving call rejects with the fenced error itself (`fencedErrorOf` before
  the signal's reason) — and a `HandedOver` row of the audit log with `onStepHandedOver` (#501): a
  zombie refused at a write leaves one, a zombie that never wrote again none. Frames with no lease
  (a reply interpreter, `maxSpend()`, an eval judge, an MCP-exported tool, a slice) the
  fence read there throws `ExecutionContextUnavailableError`. Wiki →
  Several-instances.
- **The idempotent write (#500, #1317):** `FencedEffectRepository` (the store contract, infrastructure, the
  built-in `InMemoryFencedEffectRepository`; `SqliteFencedEffectRepository` listed with
  `SqliteExecutionLeaseRepository` — #526: a listed idempotency store (fenced-effect or outbound-call) and the
  application's lease store declare one backend — #825: `static store: StoreDescriptor = { backend, leaseCheck? }` (`"in-memory"`, `"sqlite"`, `"postgres"`,
  `"<kind>:<database>"`), else `[application.store-backend-mismatch]` (#539: its hint names a lease store on
  the fencing store's backend, the core's when it has one) / `[application.store-backend-undeclared]`; two listed
  stores of one fencing contract, or two lease stores, are `[di.ambiguous-implementation]` at assembly (#539);
  the explicit opt-out `leaseCheck: LeaseCheck.WithoutDoubleChargeProtection` in it is not checked and
  warns `[application.lease-check-not-atomic]`; rate limits, the queue and the audit log are on any
  backend; a unit runner holds its lease in the lease store of the store's backend (its own, a listed one, the core's SQLite one); the
  unlisted default beside SQLite leases fails its first call, `IdempotencyError.StoreMismatch`) makes one protected write exactly once per step:
  a component injects the core service `Idempotency` (`deps: [Idempotency]`, #890, #1317: over the listed store, never a store's class) and calls
  `await idempotency.runOnce({ name, ttl, key?, fingerprint? | withoutFingerprint: true, timeout?, maxResultSize?, execute: (transaction) => … })`
  → `IdempotencyRunOutcome { status: IdempotencyRunStatus.Ran | Replayed | Joined, result, token, replayedFrom? }`. The execution is read from the step the call is made in — a component threads nothing through, and a call outside a step is refused. A store's key is marked by a private member (#825): a literal or a spread copy does not compile, a key the framework did not make is refused at run time; `effectKeyOf` and `effectKeyForTesting(fields, changes?)` are for a store's authors and tests only (`@agboss/core/stores`, `/testing/contracts`), not the root. `ttl` is required (`hours(24)`, or `Ttl.Forever`; a finite one above the lease's 30 s: how long the result and its scope's mark are kept), `timeout` bounds `execute` (default `seconds(15)`, below the lease's 30 s: a stalled one is rolled back before its lease can expire). One transaction — the
  key's lease (not its epoch, released, expired → `ExecutionError.Fenced`, a hand-over), the scope's
  high-water mark (a lower token refused before any key is read), the key (written → the stored
  result, `execute` not run), then `execute()` (#730, #1317c: possibly more than once per call — an aborted attempt run again, as on MongoDB — handed no transaction: a repository writes through its connection's `requireTransaction()`, a guarded handle closed when the attempt ends or times out and poisoned by a failed statement, `IdempotencyError.OutsideTransaction` / `TransactionPoisoned` / `NestedTransaction`) and its result (`JsonValue<T>`, JSON within
  the call's `maxResultSize`, default `kilobytes(64)`, else
  `IdempotencyError.ResultTooLarge`); a throw rolls everything back; concurrent calls on one key of
  one instance share the first's outcome (`Joined`), two instances serialize (`Replayed`). Nothing in `execute` may leave the process:
  `sendOnce`, `McpServerClient.call`, `A2AClient`, `Files.save` / `read`, a `@Rag`'s `search`, a model call and a recorded spend throw
  `IdempotencyError.ExternalCallInTransaction` before anything is sent, whatever store or cache is behind them (`assertOutsideRunOnce`). On SQLite
  the `runOnce` transaction is held behind the file's mutex (#1317c: every operation of every `Sqlite*Repository` waits for it, a lease renewal is served ahead, the hold is capped at 15 s — `IdempotencyError.HoldTooLong`). A bad option rejects (never throws synchronously): `ConfigError.Option`. Results and marks are removed by the recovery sweep
  after their `ttl` (`expires_at`; the scope's mark keeps the latest of every key's, `Ttl.Forever` first). There is no application retention for them.
  Unit runners hold their lease in the
  store's lease store. `fencedEffectContract` (`@agboss/core/testing/contracts`) for a store of your own;
  its key's rules are exported by `@agboss/core/stores` (#526 AC5, #890): `assertEffectName`, `assertBusinessKey`, `fingerprintErrorOf` (#825), `replayedFromOf` (a row's `null`s
  taken, a stored step checked), `storedKeyFactsOf`, `effectKeyIdentityOf`, `pendingOutboundCallOf`.
  A store's connection (`SqliteConnection`, `PostgresConnection`) need not be listed (#526 AC8): the
  workflow graph check takes an unlisted class under an infrastructure implementation as its own
  registration, as the container creates it.
- **Calls that leave the system (#505, #1317):** `Idempotency.sendOnce` (the same core service, `deps: [Idempotency]`) —
  `await idempotency.sendOnce({ name, key?, target, operation?, request, timeout, ttl, send, recovery, isDefiniteFailure?, maxPayloadSize? })`
  (`IdempotencySendOptions`; `timeout` and `ttl` required, `operation` is `name` when left out; #795: `recovery` required, built only by `OutboundRecovery`:
  `OutboundRecovery.permanentLookup(lookup => Reconciliation…)` when the lookup reads a record that does not expire,
  `OutboundRecovery.lookupWithin(window, lookup => …)` when its `Reconciliation.notExecuted()` is trusted only while the other system keeps the key,
  `OutboundRecovery.replayWithin(window)` (`hours(24)` for Stripe) when the other system replays the key and nothing is looked up; the window must exceed `timeout` and `ttl` must be at least the window,
  else `OutboundCallError.InvalidRecovery`, `outbound-call.invalid-recovery`, a rejection before anything is recorded or
  sent) records an intent before the call and settles it after, over the infrastructure
  contract `OutboundCallRepository` (`InMemoryOutboundCallRepository`; `SqliteOutboundCallRepository`
  listed with `SqliteExecutionLeaseRepository`, else `[application.store-backend-mismatch]`; every
  read and write of an intent fenced like an idempotent write — a zombie can neither record nor send):
  none → recorded `Pending`, `fence.renewNow()`, `send(call)` with `call.idempotencyKey` (the step's
  key and the name) and `call.signal` (the step's abort and `timeout`) → `Completed` (`Sent`); an error `send` throws → `Failed` only when the call's
  `isDefiniteFailure(error)` returns `true` (#657: the other system did not carry it out — a
  validation error, a decline), any other error (no predicate, `false`, a throw — a 5xx, a reset
  connection, the SDK's timeout) leaves it `Pending` (`Ambiguous`, a warning
  `outbound-call.outcome-unknown`), so the next call recovers it; `Completed` → its stored result
  (`Replayed`); `Pending` → the `recovery`: a lookup gets `lookup.attemptStartedAt` and `lookup.keyAge`
  (#658: the pending attempt's start and the key's age from its first attempt, on the store's clock;
  `undefined` for an intent recorded without them) and answers `Reconciliation.completed(result)`
  (`Reconciled`) / `Reconciliation.notExecuted()` (sent once more, the same key, attempt + 1 — a `permanentLookup`'s at any age,
  a `lookupWithin`'s and a `replayWithin`'s refused when `keyAge + timeout` is not below its window, or the age
  is unknown: `OutboundCallError.Unreconciled`, nothing sent) / `Reconciliation.unknown(reason)` (a plain string) →
  `OutboundCallError.Unreconciled` (`outbound-call.unreconciled`, the intent kept
  pending; also a lookup that throws or gives no verdict); `Failed` → sent again (no key-age check:
  nothing moved). Every attempt
  has an owner (`attemptOwner`, a random id per claim); a new attempt is a compare-and-set on status,
  attempt and owner (`markPending(key, expected, claim)`, `OutboundCallState`, `OutboundCallClaim`; #1843: the claim's
  `cost` is the price declared now, reserved before the claim, `null` removes the recorded one):
  the loser sends nothing and reads again; `markCompleted` / `markFailed` end an attempt only for its owner (a compare-and-set), the owner live from before its intent is recorded, nothing sent once the step aborted — the winner's result replayed, its pending attempt
  `OutboundCallError.InFlight` (`outbound-call.in-flight`), at most three reads; an attempt answered
  after a newer one took its intent over (both reached the other system) is
  `OutboundCallError.Superseded` (#795: `outbound-call.superseded` — `call`,
  `target`, `operation`, `idempotencyKey`, `attempt`, `supersededBy` —, never an outcome: the
  answer is not stored, the audit log and the log name both attempts); the same call this
  instance is making meanwhile is joined (`Joined`), never recovered or resent. Masked **when
  written** by the calling frame's mask (the application's and that workflow's PII policies; a
  child's own): the request, the result and a failure's text — every read shows what is stored; `send`
  and the step get real values, a replay the masked result, a lookup the stored request
  (`lookup.storedRequest`) and the key to look the call up by; no mask where policies exist →
  `OutboundCallError.Unmasked`. The largest request and result is the call's `maxPayloadSize` (default 64 KB; `OutboundCallError.PayloadTooLarge`);
  ended intents are removed by the sweep after the call's `ttl`,
  pending ones never. Read by `app.outboundCallsOf({ tenantId, rootExecutionId })` /
  `app.pendingOutboundCallsOf({ tenantId, limit?, after? })` (#825: `OutboundCallPage { calls, next? }`, default 100, at most
  1000, keyset-paged — the store's `findAllByTenantIdAndStatus({ tenantId, status, limit, after? })`,
  a call pending for the whole read listed exactly once), `ExecutionHistoryRecord.outboundCalls`, each move an
  `OutboundCall` row of the audit log and an `onOutboundCall` (`OutboundCallEventOutcome`: `Recorded`,
  `Sent`, `Replayed`, `Reconciled`, `NotSent`, `Unknown`, `Failed`, `Ambiguous`, `Joined`; never a payload);
  `outboundCallContract` for a store of your own. flow-patterns' travel desk books its flight with it.
- **Business idempotency keys (#508):** `runOnce({ name, ttl, key, fingerprint, … })` and
  `sendOnce({ name, key, … })` key an effect or a call by a business identity (`"order:42"`; a key's text,
  #538 — 1–200 characters, no C0 / C1 control (`Cc`), no format character (`Cf`: zero-width, bidi
  controls, U+FEFF, …), no lone surrogate, no space but U+0020 and that one single and inside (#547: `Zs`, U+2028, U+2029 refused, `space-separator`; none at an edge, never two in a row, `spacing`), no code point that renders as nothing (#556:
  `Default_Ignorable_Code_Point` — the combining grapheme joiner, Hangul fillers, every variation
  selector, the emoji ones too, so `order:❤️` is refused —, `ignorable`), no private use or noncharacter
  (`private-or-noncharacter`), no code point unassigned in the runtime's Unicode (`unassigned`), no
  U+2800 braille blank (`blank`), in NFC, never normalized silently, no `/child/` (#1321d: it joins a
  child's checkpoint thread to its parent's, `reserved-separator`): `keyTextRuleOf(text)`
  → `KeyTextRule`, the same for thread ids (a text breaking several named by the first in `KeyTextRule`'s
  order — `length`, `lone-surrogate`, `control-character`, `format-character`, `space-separator`,
  `spacing`, `ignorable`, `private-or-noncharacter`, `unassigned`, `blank`, `not-nfc`, `reserved-separator` —, wherever each
  breach stands); else `IdempotencyError.InvalidKey`,
  `idempotency.invalid-key`, its `rule` named, never the key — checked by
  `runOnce`, `sendOnce` and every store's entry, `assertBusinessKey` for a
  store of your own) —
  one row per tenant, name and key, whatever step, execution or thread makes it; without `key` the effect is one per step and name; fencing
  is unchanged (the caller's lease and scope mark first, so a zombie is refused before any lookup).
  What it does is said (#825): a keyed `runOnce` names its `fingerprint` or `withoutFingerprint: true`
  (on purpose: the key fixes the work) — a `sendOnce` under a key needs neither (its request is its fingerprint); a keyed `runOnce`
  with neither does not compile, and a JavaScript caller's or a cast's call is
  `IdempotencyError.FingerprintRequired` (`idempotency.fingerprint-required`, `reason`) before any transaction.
  The fingerprint is an HMAC of canonical JSON under a subkey (`"agboss/fingerprint/v1"`) of the
  application's **idempotency secret** — `@DatabaseStorage({ idempotencySecret })`, a `Secret` used
  for nothing else (never the PII key or a provider's), required once a component or a listed service
  reaches `Idempotency`, a fenced-effect store or the outbound-call store through its `deps`
  (`[application.idempotency-key-required]`; `testWith` gives an app with no storage test keys;
  a key made without it, outside a step too, is `IdempotencyError.SecretKeyMissing` — never an unkeyed
  digest); `previousIdempotencySecret` rotates it: compared under both keys (`EffectKey.previousFingerprint`,
  `isKeyFingerprint`, never stored), stored under the current one — a call recorded before the
  rotation and retried during it replays or is recovered, never a conflict or a second call; once
  the previous secret is removed what was stored under it is not found: no warning, the call is sent again, so remove it
  only when nothing stored under it is left; `testWith` and the unit runners give both a test key (`tests/app/idempotency-key-rotation.test.ts`). The same key and fingerprint →
  `Replayed` with the first result and `replayedFrom` (`FencedEffectOrigin`: the execution, node and
  visit that made it); another fingerprint (any text, `""` too, is one and none is none, #574) → `IdempotencyError.KeyConflict` (`idempotency.key-conflict`:
  `effect`, `businessKeyHash?` — a handle, HMAC-SHA256 of `business-key\0<key>` under a subkey of the execution's PII key (`HMAC(piiKey, "agboss/business-key-handle/v1")`: every other use of the PII key than its tokens derives a subkey of its own), none without one; never the key), nothing run or sent, also for a concurrent call of
  this instance (never joined). A pending call is in flight while its attempt's owner lives — sending in
  this instance, whatever the key (joined, `Joined`; a joiner shares only a success or the other
  system's own error, whatever was thrown, else makes its own call), or, under a key, under
  a lease still live on another instance (`OutboundCallRepository.leaseStateOf(lease)` →
  `OutboundCallLeaseState.Live`; `Ended` once released or its token moved on; an expired one is
  closed by the check itself in one atomic step, `LeaseClosed` (#825) — released at the token it was held
  at — marked as closed by a check, so the next take is a takeover from that holder and token —, so
  its holder can neither renew, yield, reclaim nor write under it again; a late renewal and the check never both win —,
  the close an `OutboundCall` row `LeaseClosed` with `closedLease` and a warning
  `outbound-call.lease-closed`; a holder releases its lease only once its attempts settled and
  never yields it under one, both bounded by the call's `timeout` (required, at most 24 hours, from the attempt's start) and its instance's stop: past it, it stops
  renewing without releasing, so the call is in flight for `timeout` plus up to the lease's
  30 s; a send still hung past this bound can coincide with a recovery and a resend; the provider must deduplicate on `call.idempotencyKey` (G1)) → `OutboundCallError.InFlight`; once its owner is gone, the next
  caller recovers it, by the compare-and-set. An answer that comes after its lease was handed over is fenced, not stored,
  and logged (`outbound-call.answered-after-hand-over`). An attempt answered after a newer one took
  the intent over — answered or a definite failure — fails with `OutboundCallError.Superseded` (#795:
  both reached the other system; a joined call shares it; the audit log's row `AttemptSuperseded` and an
  error `outbound-call.superseded` on the instance's log, the newer attempt named — "unknown" when
  the intent cannot be read, the read's code on the log). An
  answered call ends `Completed` even when its result cannot be stored (a marker in its place, a
  warning `outbound-call.result-not-stored`, never `Failed`, which would resend); a replay of it is
  `OutboundCallError.ResultNotStored` (`outbound-call.result-not-stored`,
  nothing sent). A fingerprint is kept in the store's row only — no read, record, export or event
  shows it; rotating the PII key changes no fingerprint (#825). Effect names are 1–100 of `[A-Za-z0-9._-]`
  (`IdempotencyError.InvalidName`, checked again at every store method for a key built by hand); the key sent with the call (`call.idempotencyKey`, `call.shortKey(16..43)`) is a 43-character base64url HMAC of its tenant, name and business key (or step) under `idempotencySecret`, minted when the intent is recorded and kept by it (a rotation never changes it); a store keeps a business key as its HMAC, never the text, and finds a row by the digest under the previous secret too (`previousIdempotencySecret`); an operator's read shows a business key by its handle only. SQLite: `fenced_effect_business_results` and the
  `outbound_calls` partial unique index on `(tenant_id, name, business_key)`. flow-patterns' credit
  desk charges under `credit:<applicationId>`. Tests: `callTools(callTool(A, …), callTool(B, …))` —
  one move calling several tools at once (each its own task under `TestConcurrency.Real`).
- **Recovery and the graceful stop (#265 S30 / S51):** a root's record is
  `ExecutionRecordStatus.Running` while its tree moves. Every instance looks for `running` roots at
  start and every 30 s (`ExecutionRecordRepository.findByStatus`), takes the lease of one whose
  holder died or stopped and continues it from its last checkpoint (a resolved pause first) — only
  the interrupted step runs again; another config's root is left to a compatible instance (logged
  once). Observers: `onExecutionResume` with `reason: ResumeReason.Recovered` (`Answered` for
  `app.resume`). `app.close()` stops the sweep, `onStop`, waits up to the shutdown timeout
  (`@Application({ executionLimits: { shutdownTimeout } })`, `app.close({ timeout })`, default `seconds(25)`), then
  interrupts what is left: its call rejects with `ApplicationStoppingError`, no `onExecutionError`, the lease
  released at once, the record stays `running`. `createApp({ handleSignals: true })` closes on SIGTERM / SIGINT
  (default `false`; the CLI passes `true`; listeners removed when `close()` finishes); `testWith` never listens.
- **Metrics (#485):** `createApp(App, { meterProvider })` (`CreateAppOptions.meterProvider`, an
  `@opentelemetry/api` `MeterProvider`; `testWith(App, { instances: [{ meterProvider }, …] })` by instance, #831)
  publishes the instance's metrics on its meter `@agboss/core` — loaded only then (`src/metrics/`,
  `lazyLoad`), none given → nothing loaded, no store read. Cluster gauges from the shared child
  queue (`ChildExecutionQueueRepository.countByStatus()` → `ChildExecutionQueueCounts { queued,
running, oldestQueuedAt? }`, one read per collection, a batch callback; a failed read reports
  none and warns `metrics.child-queue-unreadable` once per streak): `agboss.cluster.children.queued`
  / `.running` / `.oldest_queued.age` — the same on every instance, aggregated with `max`;
  per instance (`sum`): `agboss.instance.step_slots.limit` / `.busy` / `.free`,
  `agboss.instance.steps.waiting` (only with `maxConcurrentSteps`), `agboss.instance.leases.held`
  (the held leases' tally, `HeldLeases` on the audit log), counters `agboss.instance.leases.takeovers{reason}`,
  `.steps.handed_over{reason}`, `.executions.ended{workflow,outcome}`, `.compensations{workflow,outcome}`
  from a built-in observer the manager calls unmasked before the project's. Names, kinds, units and
  labels: `src/metrics/metric-catalog.ts`, Wiki → Metrics; the callbacks end at `onDestroy`. No gauge
  sees a root handed over by a stop or left by a crash until another instance's sweep takes it (#751:
  idle may read true meanwhile, `tests/metrics/hand-over-window.test.ts`).
- **Health checks (#300):** `app.checkLiveness()` / `app.checkReadiness()` → `HealthReport { status,
components }` (the worst component's `HealthStatus.Healthy | Degraded | Unhealthy`; each
  `HealthComponentReport { name, kind: HealthComponentKind.Application | RecoveryLoop | Storage |
ModelProvider | HealthCheck | StepSlots, status, reason?, duration }`) — the project's server exposes them, no
  endpoint of the framework. Liveness: no I/O — the application (`Unhealthy`, `stopping`, from
  `app.close()` on) and the recovery loop (`Unhealthy` when its last sweep ended more than three
  sweep intervals ago on the `Clock`). Readiness: liveness's components, one `ping()` per storage component
  (the #265 contracts, the checkpoint saver — one without `ping()` is read for a thread that does not
  exist), every model provider's circuit breaker from `RateLimitRepository` (open → `Degraded`, never
  a model call) and every `@HealthCheck` of `@Application({ healthChecks })` — at once, each under
  its timeout (stores and providers `seconds(2)`) on the `Clock`. A check that throws or times out
  is that component's `Unhealthy` (`reason`: the error's message, `timed out after 2 s`); neither
  call rejects. `HealthReport.isBusy` (every step slot taken, never without a cap), `isAlive` (`status` is not `Unhealthy`) and `isReady` (alive and not busy: 200, else 503) are orthogonal to `status`. `@HealthCheck({ name?, timeout?, deps? })` (`timeout` default `seconds(5)`; `[name.not-kebab-case]`;
  `[health.not-a-health-check]`, `[health.duplicate-name]`), no `implements`, created by the container;
  `check(ctx?: HealthCheckContext)` (sync or async; `ctx.signal` aborts at the timeout) returns `HealthCheckResult.healthy()` / `.degraded(reason)` / `.unhealthy(reason)` (branded: a plain object does not compile). The probes load on first
  use (`src/health/application-health.ts`); `testWith`'s `app` has both, also during and after
  `close()`.

<!-- snippet-context
import { HealthCheck, HealthCheckResult, Injectable, type App, type HealthReport } from "@agboss/core";
import { seconds } from "@agboss/core/units";
@Injectable()
export class CrmClient {
  ping(): Promise<boolean> {
    return Promise.resolve(true);
  }
}
declare const app: App;
-->

```ts
@HealthCheck({ name: "crm-health-check", timeout: seconds(2), deps: [CrmClient] })
export class CrmHealthCheck {
  constructor(private readonly crmClient: CrmClient) {}

  async check(): Promise<HealthCheckResult> {
    const isReachable: boolean = await this.crmClient.ping();
    return isReachable
      ? HealthCheckResult.healthy()
      : HealthCheckResult.unhealthy("CRM is unreachable");
  }
}

// listed in the application: healthChecks: [CrmHealthCheck]
const liveness: HealthReport = await app.checkLiveness();
const readiness: HealthReport = await app.checkReadiness();
```

- **`ExecutionContext` (#280)** is the one context of an execution, injected through the
  constructor (`deps: [ExecutionContext]`, a parameter named `executionContext`) into any component;
  there is no `ctx` parameter (tools, actions, judges get only their input). Read-only data:
  `executionId`, `threadId`, `ownerId`, `tenant`, `signal`, `workflow` (`type`, `name`, `version`,
  `startedVersion`, `configHash`), `step` (`component`, `nodeId`, `visitNumber`, `idempotencyKey` =
  `${executionId}:${nodeId}:${visitNumber}[:${itemIndex}][:${callId}]`, `callId` during a tool
  call, `itemIndex`, `copyNumber`), the tree (#263: `parent`, `root`, `depth`, `itemIndex` — a
  per-item child's index —, `executionOf(W)`, the nearest execution of `W` from this one up). Every read gives the current step (an `AsyncLocalStorage` frame per node visit and per
  tool call, closed when it ends); outside an execution or after its step ended a read throws
  `ExecutionContextUnavailableError` (`context.unavailable`). No input, no metadata in it: domain
  data come through `input`. Units: a unit runner (`testUnit`, …, Testing below)
  runs the component in its step's frame; a class created by hand takes `testExecutionContext()` —
  with `{ tenantContext, tenant, executionContext, execution, application: { profiles } }` for
  the levels. Framework code reads the
  run with the internal `extractRunContext` — never by parsing `configurable`.
- **Spend of services that are not models** (#280 S43): `deps: [SpendRecorder]` in a `@Tool` /
  `@Action`, `this.spendRecorder.record({ service: "serp-api", cost: usd(0.002) })` — into the
  current tool call's or step's spend (`tool:<name>` / `action:<name>`), counted in the
  execution's budgets; outside a frame `[spend.outside-step]`. In a tool call `executionContext.signal` is the
  call's: the execution's signal and the tool's `timeout` timer (S45).
- **Limits:** `@Workflow({ executionLimits: { maxSteps } })` — visits of agents, routers, actions and external tasks in one
  execution (#1278; default: (agents + routers + actions + external tasks) × 3; a side-path action
  that reacts to a limit or undoes an open entry is no step), checked at assembly: `[limits.max-steps-too-low]` (no finish fits in a
  hand-set `maxSteps`, or the default cannot hold the worst case of a per-item launch — set
  `maxSteps`), `[limits.branch-exceeds-max-steps]`, `[limits.max-steps-unused]`, and the warning
  `[limits.max-steps-above-0.1.0-default]` (#1278: a flow without `maxSteps` whose worst case takes
  more steps than 0.1.0's default — (agents + routers) × 3 — allowed), `[limits.max-steps-below-worst-case]` (#643, an error since #1455: a hand-set `maxSteps` below the worst case of a flow
  whose every loop `maxVisits` bounds — each component of a loop counted at its nodes' `maxVisits`
  and its other nodes between them —, which would end a run with `LimitError.Steps` before
  the loop's `.onError(LimitError.Visits, …)` does; not when a side path takes the steps
  limit); a node's `maxVisits`. **Money is `@Budget` components** (#261), all in `@Application({ budgets })`
  (`src/budgets/`): `@Budget({ name, scope, period?, workflow?, deps? })` +
  `implements BudgetHandler` (`maxSpend(): Usd | Promise<Usd>`) — `BudgetScope.Execution` (a
  workflow's own `workflow: X`, or the default), `Tenant` and `Application` per
  `BudgetPeriod.Day | Week | Month`; every workflow, a tenant and the application covered at assembly
  (`[budget.*-required]`, `[budget.duplicate-…]`). `maxSpend()` is read once per execution, at its
  start (its `ExecutionContext` readable), and kept for the whole execution; an exhausted budget
  rejects the execution before the first step (`onExecutionRejected`), and every model call's cost is
  counted in all of them the moment it is made (#338: a live tally of the tree's pass; #727: written to
  the ledger at once, a checkpoint only after) — the first exhausted stops it before the next step or call (#634:
  every step that can spend or reach out — an agent, a router, an action, a child workflow, a level of
  a recursion, a launch's branch, an action of a side path; never a start, a finish, an undo (a side
  path's undo action of an entry open when the side path was entered too), nor an
  action of the side path that took a limit, `.onError(LimitError.Budget, toAction(…))`, the
  application's reaction to it, and what it leads to step by step — its spend counted; #656: both
  only on that side path, which a launch ends, never an action by its name alone; #675: a step of
  the main path that is some entry's undo, held back with its own `.onError` taking the error,
  undoes that entry at once as an undo — `<step key>:compensation`, unchecked, marked done —, so the
  money still goes back; the deadline is checked there too) and
  aborts the calls in flight of its parallel branches (`executionContext.signal`; the launch fails
  with `LimitError.Budget`). Nothing is reserved: a small overrun on a race between executions is
  accepted, and a budget is exceeded by at most (#664) the calls in flight when it was exhausted, plus
  the spend of the steps it never holds back — the undos (automatic or a side path's) and the actions
  of the side path that took a limit, step by step: a paid notice there overruns by what it costs —,
  plus, across instances, what the steps spend — other trees' and the tree's own on another instance
  — that read the counters before that spend was in the ledger (one write after it was made, #727,
  #732; each entry under its `ledgerId` — the pass's own, so a step run again after a crash bills
  and counts again — and the lost pass is an Unknown-cost entry, below —, while a record kept in a durable state counts once —, added once by
  `CostLedgerRepository.saveAll`, so a write retried after a lost answer counts once; #771: each
  entry dated by its record's `madeAt`, pruned by the recovery sweep after
  `@DatabaseStorage({ ledgerEntriesTtl })` — required, above the lease (`Ttl.Forever` never prunes),
  `[storage.ttl-invalid]` — through `deleteByMadeAtBefore(cutoff)`,
  which raises the store's pruning mark; a save of an entry made before the mark that the store does
  not hold is refused, `StoreError.LedgerEntryExpired`, nothing added and the pass's reads failing
  with it, so a retry that late never counts twice; #817: `saveAll` takes `LedgerEntry` values
  only — a `UsageRecord` with its `ledgerId`, `madeAt: Date` and `costUsd: Usd`, every save of the
  core one, a step's end too —, a JS caller's record without them refused,
  `StoreError.LedgerEntryInvalid`, by `assertLedgerEntries` that every store calls first — a prune's
  cutoff that is no valid `Date` likewise, `StoreError.LedgerCutoffInvalid` by `assertLedgerCutoff`
  (#869); a record's
  one ledger state is `UsageRecord.ledger`, read by `ledgerMarkOf`, which also reads a state kept
  before 0.1.1). The terms (#817): **cost** is what one call cost (`costUsd`, `CostLine`,
  `CostSource`, `CostCategory`); **spend** what was consumed against a budget (`spend`,
  `findSpentByCounter`, `spentUsd`); **usage** tokens only (`TokenUsage`) — `UsageRecord` keeps its
  name, a call's record with its cost. Every amount that crosses a store boundary is `Usd`; a
  `CostReport` (JSON) keeps `…Usd: number`. Hitting a limit **fails the
  execution** — unless an `.onError(…)` takes it — one class per limit, all `LimitError`s:
  `LimitError.Steps` (`workflow`, `maxSteps`, `steps`), `LimitError.Visits`,
  `LimitError.Budget` (`budget`, `scope`, `key`, `maxSpend`, `spent`: `tenant acme spent $40.05
today; tenant-daily-budget allows $40`).
  **A lost pass's cost is not known (#853):** a model call sent by a pass that dies before its answer (a `kill -9`, a frozen instance) leaves no amount — the recovery or the resume that takes the tree over and runs the step again records one ledger entry per lost pass first: `CostSource.Unknown`, `costUsd` 0, under `unknown:<rootExecutionId>:<step>:<task>:<lease token of the lost pass>` (`UsageRecord.ledgerKey`), so two takers, or a re-run lost in turn, write it once, and a second lost pass gets its own; a budget counts it as nothing. `result.spend.unknownCalls` (and the CLI's total, `… of unknown cost`) counts them next to `totalUsd` / `calls`, which hold only known costs; `agboss.instance.costs.unknown` (`{pass}`, `workflow`) adds them as the pass records them — whether the execution then finishes, fails or is cancelled (#875; a pass lost again before its checkpoint has its taker record them again, counted again) — and a takeover whose read of the lost passes fails (logged `cost.unknown-unrecorded`, none recorded) adds one to `agboss.instance.costs.unknown_unrecorded` (`{read}`, `workflow`). Found from the tree's audit log (a takeover at the head checkpoint from a lease that expired) and the checkpoint (no write there finished the step's task — a pause's, its resume's or an error's does not): nothing is written on a pass that takes no tree over. Limits: Unknown is "maybe nothing" — a taker that died before it ran the step is a lost pass too; only an agent's or a model router's step of the root workflow (a branch too, one cancelled before it runs included) records one — a call inside a child workflow and a lease released by a graceful stop past `shutdownTimeout` are not counted.
- **Error families (#1325):** `StepError`, `LimitError`, `GuardrailError`, `PiiError`, `PauseError`,
  `IdempotencyError`, `OutboundCallError`, `FileError`, `ExecutionError`, `ConfigError`, `ValidationError`,
  `DecisionError` (root), `StoreError` (`/stores`, built by the store packages with `StoreError.of(kind,
options)`), `A2AError` (`/a2a`), `McpError` (`/mcp`) — each a union type discriminated by `kind` (`LimitErrorKind`)
  and by the literal `code`, a namespace of variants (`LimitError.Budget`) and a constructor: `err instanceof
LimitError` narrows to the union, `switch (err.kind)` is exhaustive, `.onError(LimitError, …)` takes the
  family and `.onError(LimitError.Budget, …)` one variant (the nearest class in the error's line wins). A variant
  is named `Family.Variant`, takes its own facts and `{ message?, cause?, details? }`, and its default sentence
  holds no fact. A family of a step, a limit, a guardrail or PII carries `usage` and `spend`. `ExecutionError`'s
  `Fenced` and the standalone `ExecutionLeaseLostError` and `ApplicationStoppingError` are hand-overs: no `.onError` takes them; `CancelFenced` is a cancel (no `.onError` takes it either, but the lease is still held and the tree unwinds). A
  class's code is its own `static code` — a project class without one is caught by its name, never by an inherited
  `agboss`. **`Result<T, E = AGBossError>`** is a utility: `Result.ok`, `Result.err`,
  `Result.try(fn)` (sync or async; keeps only an `AGBossError` as `{ ok: false, error }`, any other throw is a bug
  and goes on), `Result.tryAll(fn)` (keeps anything), `.unwrap()`, `.unwrapOr()`, `.map()`, `.mapErr()`; no `App`
  method returns one and none has a `try…` twin — every public async method rejects, never throws at the call.
- **Errors** (root entry) are `AGBossError`s with stable `code`s (`config.eval-case` —
  `ConfigError.EvalCase`, #396; `limit` ⊃ `limit.budget`,
  `limit.steps`, `limit.visits`, `limit.mesh-loop` / `limit.hops` (`LimitError.MeshLoop` /
  `LimitError.Hops`, #398: an A2A or MCP call chain — the mesh envelope every call
  made inside an execution carries (`message.metadata[A2A_MESH_EXTENSION].envelope` over A2A,
  `_meta["agboss.dev/mesh"]` over MCP) — that comes back to an application's start or is longer than
  its `@Mesh({ maxHops })`, default 8: the receiver refuses it before it runs (MCP `409`,
  A2A a `REJECTED` task), and
  the calling tool's step fails with it, never read by the model; with `@Application({ mesh: MyMesh })` (`@Mesh({ signingKey, peers, inboundMode, deduplicationTtl, maxHops, … })`, #1320; every HTTP request also carries a signed `X-AGBoss-Mesh` header, verified before anything else, each `jti` once, a verified peer owns its tasks as `mesh:<peer>`) the envelope is a signed JWS and a peer whose
  header and signature verify is trusted: its budget becomes `caller-budget`, its deadline the execution's
  — `limit.deadline`, `LimitError.Deadline` —, its origin `executionContext.origin`, and its
  answer a signed run report the caller records as `ToolCallRecord.remote` and `a2a:<issuer>`
  spend — the larger of it and the `@A2AAgent`'s `costPerCall`; the envelope's `audience` is the client's
  `target.application`, another receiver refuses it, `401 mesh.audience-mismatch`), `step` — `StepError`, a step's own failure naming it (`component`, `nodeId`,
  `visitNumber`, `itemIndex`, #273 S22) — ⊃ `step.agent` / `step.action` (`StepError.Action`, the
  action's error as `cause`) / `step.guardrail` (`StepError.Guardrail`: a guardrail's model did not answer —
  fails closed) / `step.router` ⊃ `step.router.invalid-decision` /
  `step.arbiter` (`StepError.Arbiter`) / `step.quorum` (`StepError.QuorumNotReached`, #279) /
  `step.child` (`StepError.Child`, #263) / `step.tool-blocked` (`StepError.ToolBlocked`, #384),
  `limit.depth` (`LimitError.Depth`, #264),
  `step.memory` (`StepError.Memory`, #1303),
  `pause.unknown-pause`, `pause.permission-denied`, `pause.uninterpretable-reply`, `pause.channel-interpreter-missing`,
  `execution.cancelled`, `app.stopping` — `ApplicationStoppingError`, `execute` / `resume` after
  `app.close()`, an `onExecutionRejected`, …); a new error
  class gets a `static code`, and **one shape (#906, #890 G8)**: it is made from one options object
  whose keys are its own properties — `new IdempotencyError.KeyConflict({ effect, businessKeyHash, cause })`,
  an error with only its text `new PauseError.UnknownPause({ message, cause })` — and every one takes a
  `cause` (kept as `.cause`; `tests/public-api/error-options.test.ts` walks every entry of
  `package.json#exports` for every `Error` subclass — `AGBossError` or not, the `/testing` ones and
  the platform's `RangeError` ones included (`{ message, cause }`,
  `PlainErrorOptions`, a literal `code`) — and fails for a class without a fixture, with positional
  facts, or one that drops its `cause`; only the base `new AGBossError(message, { cause, details })`
  is positional). Its instance `code` is its
  class's literal — `static override readonly code = "…" as const;` and `declare readonly code:
typeof X.code;` — so `switch (error.code)` over a union of errors narrows
  (`tests/public-api/error-codes.test-d.ts`); an error family (`StepError`, `LimitError`, `ExecutionError`, …) is a base class with one sibling class per variant, each declaring its own literal `code` on the instance, so `error instanceof Family` and `.onError(Family, …)` take every variant while `.onError(Family.Variant, …)` takes that one only — a variant is never the subclass of another. Of your own classes `.onError` matches by class, so a subclass is caught by its parent's
  side path — by the class's code line (its `static code`, else its class name — give a routed class a
  `static code`: a name may change with a bundler), so a failure that crosses a takeover or an instance routes the same
  way on every holder (#598): a child's claimed failure (#596), an undo's mark (#340) and a remote
  child's queue row keep the error's durable record (`errorRecordOf` without `details`: name, code,
  class line, message, causes, at most `MAX_ERROR_CAUSES` = 32 deep, a looping chain cut at its
  first repeat — the same cut wherever a record is made) and rebuild it as a `RecordedError`
  (internal: its `errorRecordOf` is that record, `instanceof` the project's class does not hold; a
  budget's or a failed undo's still passes a child's boundary as it is); a record that cannot be
  read routes as an `AGBossError` with the message — never the child's own class.

### Testing

- The whole application: `testWith(Application, options?)` from `@agboss/core/testing` — the only form
  (`testWith(Workflow)` does not compile, #261); one workflow is tested through its start with
  `app.execute`. Each test assembles the application anew on the implementations it lists (else
  the in-memory defaults) and, like production, on **explicit model providers** (#1313, #1328): `/testing` makes none of its own, so an
  application or workflow that names none is `[model.missing-provider]` — the test app names `modelProvider: TestModelProvider` (a decisions
  component, `TestDecisionsModelProvider`) or its production providers (the worked example's: its script answers before
  a provider is reached, and no key is read); `app` is built on first use (`await app.ready()` for a test that
  executes nothing). Vitest fixtures `app`, `mockModel`, `mockAction`, `mockTool`, `mockService` (budgets
  too), `mockMcp`,
  `recoverApp`, `clock` — the test's `VirtualClock` (`@agboss/core/testing`), the application's `Clock`
  in every test whatever it lists: fixed at `2026-01-05T09:00:00Z`, moved only by
  `await clock.advance(seconds(31))` (or `"25h"`), which first lets the work already started reach its
  next wait — the core's lazy loads included (#646: every dynamic import of the core is
  `lazyLoad(import(…))`, lint-enforced, so `app.execute(…)` then
  `advance` at once is deterministic, no fixture needed) —, sets the time and then wakes every due wait in time order, each
  one's work before the next, without real waiting — so one advance of a whole lease (30 s) or more is a running
  execution's holder frozen that long, its lease over (#534, #551; let time pass for a live holder in steps of
  `seconds(10)`) — and work registered with `clock.track(promise)`
  (a store's round trip, #511) settled first, up to `new VirtualClock(start, { settleTimeout })`
  of real time (default 2 s, then `UnsettledWorkError`, `test.unsettled-work`); deterministic ids — `thread-1`, `thread-2`, …,
  `execution-1`, … in the order made, per test and shared by its instances (`SequentialIdGenerator`,
  `@agboss/core/testing`, #313), unless the application lists its own `IdGenerator` — and, with
  `testWith(App, { instances: 2 })`, `apps` (each instance its own container, one set of stores and
  one clock: a lease, a pause resumed on the other instance, a rate-limit slot — the in-memory
  defaults are shared; the SQLite storage on `SqliteDriver.inMemory()` is **not**, each instance
  opens its own database, so a multi-instance test names one file, e.g. flow-patterns'
  the `AGBOSS_SQLITE_PATH` of a temp file, #458) and `leases` (#471: `leases.freeze(apps[0])` freezes
  that instance's lease store calls and lease timers while its steps run on, `leases.thaw(…)`
  lets them go — a zombie writer on the `VirtualClock`); models answer by script — `replyWith(text)` or
  `replyWith(Dto, value, { cost })` (a structured answer, a class of the agent's output: checked by
  the generated types, #262), `callTool(Tool, args)` (args typed by the tool's input DTO),
  `routeTo(...targets)` (`Route<R>`: exactly one target after `.onRoute(…)`, the launched ones in
  `toRouter(R).chooseMany([…])`, `routeTo()` for none), `decideWith(answers)` (a decision judge),
  `failWith(ModelFailure.Timeout)`, `waitFor(seconds(31))` (the next turn after that long on the
  clock); the network is blocked. `mockModel(X).when(PartialValues<InputOf<X>>)` binds turns to the
  input values (agents, model routers and chat-model reply interpreters — `{ ask, reply }`, #267; a
  decision-model interpreter answers `decideWith({ approved: 0.9 })`;
  `undefined` = absent, lists by length and position,
  `expect.any(XDto)` for the class of a polymorphic element); a call no script matches fails naming its input
  (`test.no-matching-script`). A script is an expectation: an unused `thenReturn` turn or `when(…)`
  fails a passing test at its end (`test.unused-script`; never `thenReturnAlways`) — a test that
  failed reports its own failure. Matchers by class: `toFollowPath`, `toFinishWith`,
  `rejects.toFailWith(ErrorClass, { …fields, cause })` (through the cause chain), for child workflows
  (#263) `toHaveChildExecutions(W, [{ item, finish | failedWith | cancelled }, …])` and
  `toHaveHandledError(E, { at, by })`, and the call
  matchers on `mockModel(X)` / `mockAction(A)` (the action runs): `.inputs`,
  `toHaveBeenCalledWith(partial)`, `toHaveBeenCalledTimes(n)`, `toHaveReturned(XDto, fields?)` —
  Vitest's own on anything else. The project's `vitest.config.ts` wraps its `test` options in
  `agbossVitest()` (`@agboss/core/testing/vitest`, #497): `server.deps.inline` gains `/@agboss\//`
  (#891: every `@agboss` package — a store package external to vitest loads a core of its own, its
  classes undecorated for the test's) — installed from npm the core is external to vitest, and every file it loads by path (the
  application `testWith(W)` finds next to `W`, profile configs, eval suites) would bypass vite: no
  decorators, a second module graph — and `setupFiles` gains `@agboss/core/testing/setup` (once;
  the user's arrays merged, the rest passed through). Without it `testWith(W)` throws
  `TestSetupError` naming the fix when the application's import fails or lists another class named
  `W`; `npm run check:packed` (CI's `packed-project` job) proves both on the packed tarballs in a
  project of its own — and that the packages ship the `src/` their source maps name (#645: no
  "points to missing source files", a stack trace inside the core names lines of the package). Errors only the real way:
  `failWith`, a rejecting `mockService`, `mockTool(Tool).thenFail(ToolFailure.Timeout)`, scripts that
  reach a limit (a budget: `mockService(Budget).maxSpend` + a scripted cost), `app.cancel` / `signal`.
- A recorded run instead of scripts: `testWith(App, { vcr: { cassetteName, dir, mode: VcrMode.Replay } })`
  — an unrecorded call throws `CassetteMissingError` (REPLAY by default under `CI`). Recording builds
  the providers' gateway as `createApp` does (#439: `BuildOptions.gatewayOverProviders`, internal — the
  chat extensions loaded, a transport `@ModelProvider` created by the test app's container on its
  first call, its hooks first), so an offline transport records with no key; a replay creates none.
  Under `CI` a mode that would call real models (`Record`, `RecordStale`, `Auto` with no cassette;
  `vcr.mode` or `AGBOSS_VCR_MODE`) fails the test app's start, `[vcr.record-in-ci]`, unless
  `AGBOSS_VCR_RECORD_IN_CI=1` (#839).
- Replacing a class in the application (#267 S104): `testWith(App, { services:
[AutoApproveChannel.for(RefundToolApproval)] })` — the same `Replacement`
  as the unit runners, a class created instead of another over any listed one; a channel's
  replacement need not extend it, but its `send` must fit the target's `ChannelAsk` →
  `ChannelOutcome` (else it does not compile). There is no `channels` option.
- Parallel branches (#262 S33): `testWith(App, { concurrency })` — `TestConcurrency.Sequential`
  (the default: one branch at a time, in listed / item order), `TestConcurrency.Real` (as in
  production, within `maxConcurrency`) or `TestConcurrency.inOrder([step(SkillsAgent),
step(CheckAgent, { company: { name: "Acme" } })])` — completions in that order through gates
  (`step(Node, partial)` is the matcher of `when`): a failing branch, a quorum or a cancel reproduced
  on every run; a step waiting at its gate is cancelled at once by a failing sibling, a decided quorum or
  `app.cancel`; no branch can move and the next step is not waiting → `test.unreachable-step` at
  once; a step never reached fails the test at its end.
- Units — one component on its own container (#262 S55, S62, S89), no `new`: `testUnit(Tool, {
services: [FakeSearchClient], env: configureEnv(appEnv, { … }) })` → `await run(input, {
timeout: seconds(1) })` → `{ output, spend }` (a tool call's frame: `executionContext.signal`
  with the timeout, `SpendRecorder` into `spend`; input and output validated); the same shape for
  `testUnit` (a code router's `route()`, or a model router with `model: routeTo(X)`
  / `decideWith(…)`), `testUnit(A)(Agent, answer)`, `testUnit(R)(query, { topK })`,
  `testUnit(Interpreter, { model })` (#644: the target's `@ChannelInterpreter` on `{ ask, reply }` → `{ isUnderstood: true, answer }` | `{ isUnderstood: false, reason }`, as `app.resume({ reply })` reads it), `testUnit(I)` (#384: `.beforeToolCall(Tool, input)` → the `ToolCallDecision`,
  `.afterToolCall(Tool, input, output)`), `testUnit(J, { model: decideWith(…) | replyWith(…) })` (`{ output, task, attempt }`, its `output` a plain object of the judge's DTO), `testUnit(G, { model: decideWith({ blocks: 0.9 }) })(text, { element })` → `{ isBlocked,
probability, refusal? }`
  and `testUnit([Policies])` → `mask(text)` / `reveal(text)` (rules checked first);
  `run.clock` is the runner's `VirtualClock`; the calls run for `{ tenantContext, tenant,
executionContext, execution }` as `testExecutionContext` takes them (checked by the classes'
  decorators), else the default tenant; with a held lease (a held lease: token 1, the
  execution's own scope, confirmed for 30 s on the runner's clock), set by `fence: { token,
leaseExecutionId, trustedUntil, isLost, renewNowFails }` (#471). `testExecutionContext({ … })` stays for a class created
  by hand (a budget's `maxSpend()`), fakes from `@langchain/core/utils/testing`. Tests never call a
  real model; real-model checks are `make smoke`.
- A payment gateway's guarantees (#508, Wiki → Payment-gateways): `FakePaymentGateway({ clock,
capabilities })` — a gateway in memory with `idempotencyKeys` (G1), `lookupByKey` (G2),
  `keyRetention` on the clock (G3), `firstResponseOnRepeat` (G4), `conflictOnMismatch` (G5), all on
  by default (`FULL_GATEWAY_CAPABILITIES`), `charge` / `lookup` / `payments`, faults by
  `injectFault(FakeGatewayFault.AnswerThenDrop | FailBeforeProcessing | Slow, { times, delay })`;
  `paymentGatewayChecklist({ send, lookup?, clock?, requiredRetention?, keyPrefix? })` probes G1–G5
  through a team's adapter → `{ results: [{ requirement, status: GatewayCheckStatus, evidence }],
isPassed }` (#799: every requirement probed and passed — G3 skipped without a clock is not) —
  offline against the fake, by hand against a sandbox.

### Imports

An example (and any project) imports only the public entries: the root `@agboss/core` (decorators,
DI, the path builder, settings, profiles, observers, judges and decisions, `createApp`, errors,
types), `@agboss/core/dto` (+ the DTO wrappers), `/units`, `/models`, `/stores` (#890: the store-implementer entry), `/describe` (the `agboss describe` report types), `/testing` (+ `/testing/setup`; `/testing/faults`, the fault suite; `/testing/vitest`, #497, the vitest preset `agbossVitest()`; `/testing/contracts`, #481, the store
contract suites), and
the integrations `/mcp`, `/rag`, `/a2a`, `/eval` (#396: `@EvalSuite` and the builders of
its cases and checks — no runner at import), and `/eslint` (#388: the lint rules for a
project's ESLint config; types from `@typescript-eslint/utils`, an optional peer). ESLint enforces it from
`packages/agboss/package.json#exports` minus `internalExports` (`scripts/public-entries.mjs`): a
new entry is allowed by adding it there, never by an `eslint-disable`; a project and agbossjs/agboss-examples
get the same refusal of `@agboss/core/internal` from `agboss/no-internal-import` (`@agboss/core/eslint`, #818). `/core`, `/graph`, `/router`,
`/tool`, `/channels` are removed (#1324d: import from the root; `agboss migrate imports` rewrites old imports). The root
import has no side effects (load tracing, MCP, SQLite lazily), and each name has one meaning across
entries. A public surface change updates the api-extractor reports (`npm run api:update` →
`packages/agboss/api/*.api.md`). A public signature names only types a public entry exports (`npm run
check:api` fails on one no entry exports, or one `@internal` that `stripInternal` removed, #895); the
type machinery the DSL computes with (`Same`, `Member`, `KindOf`, …) is not spread over an entry: it is
one `@beta` type namespace per entry — `FlowTypes` (root), `TestingTypes`, `DtoTypes`, `EvalTypes` —
re-exported with `export type * as`. Zod schemas are internal; a settings type is written out as an
interface (`config/settings-types.ts`), and `tests/config/settings-types.test-d.ts` keeps each equal to
its schema's `z.infer`. The framework never imports `examples/` (ESLint-enforced).

### Quality gates

`make check` = `npm run check`: the root allowlist (`.root-allowlist`), the suppression budget
(`.suppressions.json`), the install policy (`npm run check:installs`, #523: a workflow installs with
`npm ci`, an `npx` is pinned to an exact version, a script resolves ranges only with `--before` —
`RELEASE_CHECKLIST.md` → Dependency installs), no real-time threshold in a test (`npm run
check:real-time`), the generated `.agboss/types.d.ts` of the framework's test fixtures
(`npm run check:types`, #272 — before lint and `tsc`), build, the API reports, **compiled docs**,
prettier, ESLint, `tsc` (tests included; the examples' types written first), tests with coverage
(the core's held against `packages/agboss/test-run.json` by `scripts/check-test-run.mjs`, #630: every
file of each project — `unit`, `faults` — ran a test, at least its `minFiles`, else it fails by name;
vitest 3 skips a `singleFork` project whole when another fork of the pool rejects, as one held 60 s by
a synchronous child process does — so the package's tests await theirs, `tests/helpers/process.ts`,
ESLint refusing `spawnSync` / `execFileSync` / `execSync` there),
`agboss gate run pull-request` on flow-patterns' two applications (`gates.yaml`: warnings are errors; `agboss check --against`
between them) and its own lint and `agboss gate check --models` on flow-patterns (`npm run check:models`). A shard that outgrew the four-hour job is split into parts named `<shard>-<part>` (`fencing-leases`, `undo-core`, `erasure-engine`, …): `SHARDS` in `packages/agboss/stryker.config.mjs` is the list, and a name below without a suffix means all its parts. The mutation shards (#533, #626; run locally before a merge with `npm run mutation:touched`, in GitHub only by the nightly, never on a pull request) run Stryker per shard of `packages/agboss/stryker.config.mjs` (`MUTATION_SHARD`): `fencing` (the leases, the fence, the held lease, the fenced effect, the outbound call's protocol and in-memory store, the store's clock; `vitest.mutation.config.ts`), `sqlite-stores` (the SQLite lease and fenced-effect stores, the attempt and the cancel mark), `sqlite-tx` (the file's mutex, the hold, the transaction handle), `sqlite-gate` (the gate, the guard, the open and the cluster's lease mirror) and `sqlite-calls` (the lock wait, the outbound-call store and its tables, the queue's claim; all four `vitest.mutation-sqlite.config.ts`, split by file in #1356) `keys-and-calls` (the business-key identity, `keyTextRuleOf` and its rules, the outbound call's runtime; `vitest.mutation-calls.config.ts`), `takeover` (the lease's yields, attempts and takes, the hand-over) and `recovery` (the sweep, a root taken over, a tree's end and moves; both `vitest.mutation-takeover.config.ts`), `undo` (the undo entries, marks and their undo once) and `unwind` (a step's, a child's, a join's and the root's unwind; both `vitest.mutation-undo.config.ts`) and `money` (the budget meter, the cost ledgers and the checkpoint write that waits for the pass's spend, `SettledSpendCheckpointSaver`; `vitest.mutation-money.config.ts`, #633, #776) and `spend` (the usage record and its multiset key, a call's and a service's cost, the usage a checkpoint restores and a response reports, a queued child's spend, the budget's rules, periods and deadline, the run's budgets; `vitest.mutation-spend.config.ts`, #1356), `cancel` (the cancel of a thread and of a resting tree, what a lease reports and releases when it is lost; `vitest.mutation-takeover.config.ts`) and `fenced-reach` (the fenced effects a component injects, the fence a step reads, the components that reach a writer under business keys; `vitest.mutation-fenced-reach.config.ts`, #1356), `pauses` (the built-in in-memory pause store: its transitions, closers, mailboxes, scans and reassignment; `vitest.mutation-pauses.config.ts`), `pauses-sqlite` (the SQLite pause store and its migrations; `vitest.mutation-pauses-sqlite.config.ts`), `pause-notices` (the delivery of a pause's notices; `vitest.mutation-pause-notices.config.ts`) and `rate-limits` (the built-in rate limit stores and the policy; `vitest.mutation-rate-limits.config.ts`, #1356), `cancel-stores` (the cancel fence, mark and seed row of the in-memory and SQLite stores, the lease table's schema; `vitest.mutation-cancel-stores.config.ts`, #1356), `money-runtime` (which visits the budgets check, a service's and a router's spend counted at once, a child's own spend and its failure, the ledger ids of lost passes, the spend a failure carries; `vitest.mutation-money-runtime.config.ts`, #1356) `mesh-charge` (what a call across the mesh is charged and under which ledger identity; `vitest.mutation-mesh-charge.config.ts`, #1356), `fence-checkpoint` (the checkpoint written only after the lease was renewed, the thread's latest checkpoint after a clock step back, a leg announced only while its lease is held; `vitest.mutation-fence-checkpoint.config.ts`, #1366, #1165), `fence-tree` (the end of a tree whose instance died, the pause deadline's move and drain, a child's failure announced by the pass that holds the tree; `vitest.mutation-fence-tree.config.ts`, #1366, #1065), `fence-workers` (the queued children's workers under a lease each, the lease and slots a step runs under; `vitest.mutation-fence-workers.config.ts`, #1366), `fence-config` (the pairing of a fencing store with the lease store at assembly, the retentions above the lease; `vitest.mutation-fence-config.config.ts`, #1366), `cancel-x-runs` (the runs a cancel aborts by thread and by tree, a branch's cancelled end, the remote task cancelled at its deadline; `vitest.mutation-cancel-x-runs.config.ts`, #1366) and `cancel-x-pauses` (a tree's end that closes its pauses, the expiry a cancel beats, the pauses a launch withdraws, the pause step's answer; `vitest.mutation-cancel-x-pauses.config.ts`, #1366), `once-state` (the channels of an execution's and of an agent loop's state: the spend appended and the counters added; `vitest.mutation-once-state.config.ts`, #1366), `once-child` (a child's step in its parent, a child on any instance as its parent waits for it, the queued child's pass and the end its worker announces; `vitest.mutation-once-child.config.ts`, #1366) and `once-mesh` (an outbound call's envelope, a trusted MCP call that runs once and the once-only claim of the in-memory and SQLite mesh request stores under it; `vitest.mutation-once-mesh.config.ts`, #1366, #1374), `ledger-run` (the spend a run records as it is made and a turn's cost, what a recovered or resumed pass starts from; `vitest.mutation-ledger-run.config.ts`), `ledger-memory` (the spend of a thread's memory: the strategies' update and the compactions; `vitest.mutation-ledger-memory.config.ts`), `ledger-branch` (the spend of one branch of a launch; `vitest.mutation-ledger-branch.config.ts`), `ledger-a2a-client` (what one call of the A2A client charges and settles; `vitest.mutation-ledger-a2a-client.config.ts`) and `ledger-retention` (what the sweep removes past its retention, the ledger's entries and a knowledge base's search spend; `vitest.mutation-ledger-retention.config.ts`, #1366), `budget-loop` (an agent's loop and its budgets: the checks around a model call, the limits, the exhausted signal, the spend counted at once, the check before a question; `vitest.mutation-budget-loop.config.ts`), `budget-flow` (a visit's limits and spend, the exhausted signal of a branch, an arbiter's check before its call, the guardrails' check of an answer's files; `vitest.mutation-budget-flow.config.ts`) and `budget-reply` (the reading of a free-text reply against the tree's budgets; `vitest.mutation-budget-reply.config.ts`, #1366), `channel-answers` (the pause a channel's message is matched to and a reply to the ask for missing inputs, read literally; `vitest.mutation-channel-answers.config.ts`), `assembly-rules` (the assembly's rules on a limit and a deadline, each file mutated whole: the application's rule list and limits, the count limits, a question's deadline and working time, a tool's expiry; `vitest.mutation-assembly-rules.config.ts`, #1366), `assembly-flow` (a flow's step and concurrency limits, the limit handler that may not spend; `vitest.mutation-assembly-flow.config.ts`), `assembly-infra` (a provider's price, timeout and mode, the health check's timers, the storage assembly, the tenant gate; `vitest.mutation-assembly-infra.config.ts`), `assembly-options` (the rule that refuses an option a decorator does not take; `vitest.mutation-assembly-options.config.ts`) and `assembly-option-lists` (the key lists of the decorators' options; `vitest.mutation-assembly-option-lists.config.ts`, #1356: the one shard hit the 4 h limit of a CI job in a cold run) — a file of `src/` that no shard mutates is named, with its reason, in `tests/docs/non-sharded-src.ts` (a file that holds a rule of money, a lease or a cancel and is not mutated says so in its reason), and `tests/docs/mutation-shard-coverage.test.ts` fails one that is in neither (#1356), and fails a file named there that declares or registers an assembly rule on a money or limit code (`*.price-invalid`, `limits.*`, `budget*` of `RuleCode`, #1366); a file that holds a number, a limit, a deadline, a step count, spend, a ledger id, a fence or a cancel is mutated whole — a declaration left out is named in `wholeFile(file, { name: reason })` (`scripts/stryker-ranges-whole.mjs`) as plumbing with its reason, never a range cut by what looks like bookkeeping (#1366) — each incremental from its last run locally, every shard cold nightly (`mutation-nightly.yml`), failing below 100 %: every mutant killed, or justified where it stands (`// Stryker disable next-line <mutator>: <reason>`, one mutator, exactly one mutant under it and it equivalent — no `disable all`, no range, no `restore`, no disable that hides nothing; `scripts/stryker-disables.mjs`, run by `npm run check:suppressions` on the instrumenter Stryker itself uses, #619, #1353) or listed in `scripts/stryker-equivalent-mutants.json` when a disable comment cannot isolate it (`scripts/stryker-equivalents.mjs`, static check in `check:suppressions` and `--report` gate in mutation shards with `thresholds.break: null`, #1609); locally `MUTATION_SHARD=<shard> npm run test:mutation -w @agboss/core`. The CLI's trust-model code has its shards the same way (#1485): `packages/agboss-cli/stryker-shards.mjs` (`stream`, `supply-chain`, `source-digest-grammar`, `source-digest-closure`, `source-digest`), run as `cli-<shard>` in the same jobs, plan, nightly and timeout check (`scripts/stryker-timeouts-ms.mjs` has their `cli-<shard>` entries), locally `MUTATION_SHARD=<shard> npm run test:mutation -w @agboss/cli`; a file of the CLI's `src/` no shard mutates is named, with its reason, in `packages/agboss-cli/tests/docs/non-sharded-src.ts`, and `packages/agboss-cli/tests/docs/mutation-shard-coverage.test.ts` fails one that is in neither. Compiled docs (`scripts/check-docs.mjs`) typecheck
every ` ```ts ` block of README, CLAUDE, QUALITY and WORKFLOW (and `docs/`) against the built
package — a doc whose snippets declare a `@Workflow` gets its `.agboss/types.d.ts` written first —
and check that every `scripts/…`, `npm run …`, `make …` and `agboss …` they mention — and every
`agboss …` the CLI prints — exists. CI also runs `node scripts/check-docs.mjs --wiki wiki` on the
Wiki that goes with the code (#341, #1026: `docs/wiki-pending`, which holds only pages for code on
main, plus the PR's own pages from its `wiki/` folder; `sync-wiki.yml` publishes them after the merge;
WORKFLOW.md): the same checks for every Wiki page, plus every link between pages names an existing
page. Locally: `scripts/wiki.sh check`. Snippet conventions (README, CLAUDE, Wiki alike):

- ` ```ts file=src/x.ts ` — written at that path, so other blocks of the same doc import it.
- A hidden `<!-- snippet-context … -->` comment right before a block supplies imports and
  declarations; a line `// @snippet` in it marks where the block goes (to wrap a fragment). A
  workflow snippet is loaded to write its types: its classes are real (exported), not `declare`d.
- ` ```ts no-check: <reason> ` opts a block out — the reason is required; use it sparingly.
- **One call per line in flow chains** (#289): `onStart(A)` / `.toAgent(B)` / `.toFinish(C)`, also
  `.onRoute(toAgent(X))` / `.toFinish(F)`. `*.workflow.ts` and the flow fixtures (`FLOW_FILES` in
  `scripts/flow-style.mjs` = `.prettierignore`) are formatted by `make fmt`
  (`node scripts/format-flows.mjs`), not Prettier, and checked by ESLint
  (`@stylistic/newline-per-chained-call` + the formatting rules Prettier no longer applies there);
  a doc's ts block that builds a path is checked by `check:docs` (`doc:line: … (rule)`).

## Naming grammar (#127)

Names repeat the same patterns everywhere, so one name lets you guess the others (Wiki →
Components):

- **Kind as the suffix, qualifier in front**: `MainRouter`, `CoderAgent`, `ChatWorkflowFinish`;
  a component's `name` the same in kebab-case, its kind last (`main-router`, `coder-agent`,
  `chat-workflow-finish`, `charge-action`, `desk-workflow` — `[name.kind-suffix]`), unique in the
  application. DTO classes end with `Dto` (`OrderRequestDto`, `[dto.name]`); tool DTOs are noun
  pairs from one root (`FileRead` → `FileContent`, `FileWrite` → `FileWritten`).
- **Hierarchy rule (#141)**: a DTO that belongs to a component kind starts with that kind
  (`WorkflowStartTextDto`, `ToolCallApprovalDecisionDto`, `RagSearchResultDto`); paired concepts get paired
  names (`@WorkflowStart` / `@WorkflowFinish`, `WorkflowPauseQuestionDto` / `WorkflowPauseAnswerDto`);
  nothing "chat", "user", "human" or "person" in framework names — a run may be a CI pipeline, an
  approval may come from a system.
- **When + what** for things tied to a moment: `BeforeToolCallJudge`, `AfterToolCallJudge`,
  `BeforeAgentAnswerJudge`.
- **One limit → flat `max…`** (`maxVisits`); **several related → an object** named by what they
  are, the scope stated once (`circuitBreakerPolicy: CircuitBreakerPolicy.fixed({ failureThreshold, failureWindow, openDuration })`).
- **Closed sets are enums**, not string unions, in the public API.
- **One field name per meaning** across variants (`reason` for every verdict).
- **Full words.** Kept abbreviations: DTO, PII, MCP, RAG, JSON, CSV, CLI, URL, ID, API and the
  command `agboss`.
- Getting something for a component is `…Of` (`schemaOf`, `modelOf`); attaching is
  `<verb>(what).on(target)`; storage contracts are `…Repository` with Spring Data method names.
- **Values with units** — `usd(0.5)`, `seconds(30)`, `minutes(5)` (`@agboss/core/units`), no `Ms` /
  `Usd` in names; every timeout is one (`timeout: seconds(5)`), a join's waiting limit is its
  `deadline`.
- **`Workflow…` is the definition, `Execution…` one execution** (#268 AC10): `@Workflow`,
  `@WorkflowStart`, `WorkflowRecord` vs `app.execute`, `ExecutionOutput` (`executionId`),
  `ExecutionContext`, `ExecutionId`, `PausedExecution`, `ExecutionStatus`, the `onExecution…` hooks,
  `ExecutionCancelledError`; nothing execution-time is named `run…`.
- **The CLI takes full names** (#268): `--start chat-workflow-start`, `--workflow desk-workflow`,
  `agboss generate agent billing-agent` — the same string as `name`, traces and records. Inheritance (#120): lists add up, `exclude…` removes explicitly, a single setting
  has the same name on every level — no `override…` settings (`overrideInput` is a corrected
  tool call, not inheritance).

## Conveyor

Stage = the `status:*` label: **Triage → Backlog → In progress → Test → Done** (Done: a human closes the issue).

| Stage              | Skill          | Output                                                                                                                     |
| ------------------ | -------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Triage             | `triage`       | business side (why / does / does not / constraints / acceptance criteria AC1…) in the issue; parent + sub-issues if needed |
| Backlog            | `spec-session` | spec, plan, tests + manual checks mapped to every AC, test cases in the issue                                              |
| In progress → Test | `implement`    | parallel waves; branch + PR (`Refs #N`) per issue, merged to `main`; manual-test handoff                                   |

Quizzes: `.claude/skills/QUIZ.md`. Stages: `scripts/ticket.sh status <N> <Status>`.

## Hard rules

- Read `WORKFLOW.md` (tracker, wiki, branches, PRs) and `QUALITY.md` (code, types, agents, FinOps,
  tests) before writing code.
- Tracker is GitHub Issues via `gh`. Every change belongs to an issue.
- **Changelog: a fragment, never `CHANGELOG.md`** (#981). A PR that changes behaviour adds
  `changes/<issue>-<slug>.md` — a `---` header with `section:` (Breaking, Changed, Added, Fixed,
  Deprecated, Security) and `issue:`, then the entry text mentioning `#<issue>` (format and example:
  `changes/README.md`). CI fails a PR that edits `CHANGELOG.md` unless its branch is `release/*`;
  `scripts/changelog-assemble.mjs` folds the fragments in at release.
- Never commit to `main` directly. Branch from `main`: `<type>/<issue>-<slug>`.
- Every domain concept gets a named type; reusable code is generic.
- Every model call records usage; models come only from the registry.
- Never lower coverage thresholds, disable lint rules, or add `eslint-disable` / `@ts-ignore`
  to get green. Fix the code or stop and report.
- The gate enforces it (#180): `.suppressions.json` is a budget of every `eslint-disable`,
  `@ts-ignore`, `as any` and `as unknown as` — `make check` fails when a count goes up, and when it
  goes down until the budget is lowered (`node scripts/check-suppressions.mjs --write`). No
  file-scope `/* eslint-disable */`, ever. Tests must assert (`requireAssertions`) and must not fake
  framework failures (e.g. an interrupt by its name). The repo root is allow-listed
  (`.root-allowlist`): notes and specs go to Issues / Wiki.
- Tests never call a real LLM. An application is tested with `@agboss/core/testing` (`testWith`: models
  by script, MCP servers stubbed, network blocked); units use fakes from `@langchain/core/utils/testing`.
- Read existing code before planning — the spec may be stale, the code is not.
- **No specs, plans or docs as files.** Specs and implementation plans → GitHub Issues (bodies via
  stdin). Docs → GitHub Wiki via `scripts/wiki.sh`. **ALWAYS update the Wiki pages in the same PR whenever making API, DSL, or architectural changes so that the wiki is always up-to-date** — `scripts/wiki.sh stage <Page.md>`, edit `wiki/<Page>.md`, `scripts/wiki.sh check`, commit with the code; CI checks them, Sync Wiki publishes after the merge (never push `docs/wiki-pending` or the Wiki early, #1026). Decisions → wiki pages `ADR-NNNN-Title`.
- Inside the framework, `src/routers` never imports graph/agents/prompts, and the rest imports it
  only via `src/routers/index.ts` (ESLint-enforced; the same for `src/tools` and `src/turns`).
- **Example code before spec**: a new decorator or a new parameter enters a spec only after example
  code using it is agreed.
- New names follow the naming grammar (above, #127).
- Screenshots and scratch output go to `.artifacts/` (git-ignored).

## Layout

```
packages/agboss/        the framework (npm package `@agboss/core`; builds to dist/; no command — see -cli)
  src/
    index.ts        the root entry `@agboss/core` (public/: components, flow, observers, app) + errors.ts
    application/    @Application, createApp(App) → app.execute / resume / cancel / close / checkLiveness /
                    checkReadiness over every workflow,
                    the application's assembly rules, its one container
    app/            one workflow of an application at run time; app-deps.ts — its wiring (model gateway,
                    MCP, tracing) on the application's infrastructure
    infrastructure/ the contracts + in-memory defaults (ledger, records, paused executions, leases,
                    tree keys, rate-limit slots); sqlite/ — the connection and every Sqlite* one
    models/         @ModelProvider (a driver or a transport class), OpenRouterDriver / OpenAiCompatibleDriver /
                    DecisionsDriver, the model cascade (resolution.ts), the attempt runner (calls/); `@agboss/core/models`
    storage/        @DatabaseStorage, @ClusterStorage, @ObjectStorage and their drivers (SqliteDriver, S3Driver, …,
                    #1321); the stores the application is built on come from them; `@agboss/core/stores` holds the
                    store-implementer entry (src/stores/)
    budgets/        @Budget, BudgetScope, BudgetPeriod, BudgetHandler; the rules; at run time: the checks,
                    the counting and the live tally (execution-budgets.ts; maxSpend() once per
                    execution in run/run-budgets.ts)
    health/         @HealthCheck, HealthCheckResult, HealthReport + the rules (health-check.ts, in the
                    root import); the probes, loaded on first use (application-health.ts, #300)
    testing/        `@agboss/core/testing`: testWith(App) (Vitest fixtures), scripted gateway, matchers, setup.ts
                    contracts/ — `@agboss/core/testing/contracts`: the published store contract suites (#481)
    components/     @Tool @Agent @McpServer @Rag @Injectable @Workflow, DI container, workflowOf
    dto/            `@agboss/core/dto`: field decorators, DTO schemas and validation, standard/ DTOs
    units/          `@agboss/core/units`: usd(), seconds(), minutes(), kilobytes()
    workflow.ts     the assembled workflow type
    config/         typed config schema, profiles (YAML overlays), defaults resolution
    rag/            knowledge-base source (RagSource) + reference SQLite FTS5 source
    flow/           the paths (#272): builder.ts (onStart/onAgent/onRouter/onAction/to…), ast.ts,
                    decorators/ (@WorkflowStart @Router @Agent @Action @WorkflowFinish @Workflow),
                    dto-wrappers.ts, handlers.ts, print.ts (the grammar printed); analyse/ (path walk,
                    scope and data flow, rules/), types/ (`.agboss/types.d.ts` generation),
                    runtime/ (the StateGraph per workflow: build.ts, state.ts, scope, runners/,
                    limits, onError, input messages, records)
    graph/          the agent loop (agent-loop/: its subgraph, tools, approval, judges), knowledge,
                    rule-error.ts + rule-codes.ts, limits.ts, settings.ts, studio-graph.ts
    llm/  routers/  tools/  guardrails/  compaction/  turns/  run/  pause/  finops/  tracing/
    prompts/  types/
    loader/, describe/   loadWorkflow (tsx); describeApplication (`agboss describe`, through @agboss/core/internal)
                    and its parts — the tree, channels, PII policies, the worst-case report;
                    describeWorkflow (internal: one workflow's part); studio.ts (studioOf: the graphs of agboss studio, public in /testing)
    federation/     `agboss check --against` (#398 PR 4): the snapshots read, the contracts compared
                    (federation.ts) and JSON Schemas compared structurally (schema-compat.ts), through @agboss/core/internal
    eval/           `@agboss/core/eval` (index.ts, #396): suite/ — @EvalSuite, the case and check builders, their
                    assembly (check-suite.ts, through @agboss/core/internal); run/ — `agboss eval run`'s
                    runner (run-suite.ts) and its artifact (report.ts); eval.ts — the evaluation
                    dependencies of an app's parts (through @agboss/core/internal)
    eslint/         `@agboss/core/eslint` (#388): `agbossPlugin` (`agboss/no-component-state`,
                    `agboss/no-direct-time`) and `FLOW_CHAIN_RULE` — for the eslint.config.js `agboss
                    create` writes and for this repo's own config (so lint runs on the build)
    internal.ts     `@agboss/core/internal`: what the CLI is built on — not public, not for projects
    channel-transport.ts  `@agboss/core/channel-transport`: what @agboss/slack, /telegram and /github are built on — not for projects
  tests/            unit tests (helpers.ts = fakes; fixtures/ = test workflows); routers/ alone; smoke/ = real
packages/agboss-cli/    the `agboss` command (#205, npm package `@agboss/cli`; depends on @agboss/core, same version)
  src/
    cli/            main.ts → run-cli.ts (argv → exit code 0/1/2 usage/3 project/4 conflict/5 quality, --json
                    envelope), commands.ts (one option schema per command: parser + help), terminal helpers
    scaffold/       `agboss create` / `agboss generate` (templates/ next to src/)
    migrate/        `agboss migrate imports` (#195): rewrites the old entries' imports to the new ones
    chat.ts, cli.ts, check.ts, describe.ts, dev.ts, studio.ts, rag-index.ts, eval/   command handlers
  tests/            CLI tests; workflows come from the framework's tests/fixtures
  bin/              the CLI launcher (bin names `agboss` and `agboss-cli`)
examples/flow-patterns/      the one in-repo example (#489: job-scout is agbossjs/agboss-examples' 08-job-scout) —
                    the flow's patterns (package flow-patterns-example, #295): src/offer/ (a review loop),
                    src/credit/ (a code router beside a model router), src/review/ (parallel launches
                    in waves, #273), src/panel/ (a quorum, #279), src/vendor/ (a child workflow per
                    item, #263), src/topic/ (recursion, #264), src/approvals/ (two approvals at once,
                    #267), src/hiring/ (declared compensation, #339), src/travel/ (a failed join's undo, #340),
                    src/desk/ (the extension points, #382–#385), src/helpline/ (its A2A consumer, #398,
                    with an MCP server), src/intake/ (quorum groups, #279),
                    each domain only kind folders (#474): workflows/<w>/ (the *.workflow.ts with its
                    starts and finishes), dto/, agents/<n>/ (+ <n>.prompt.md) and the other prompted
                    kinds in their own folders; tests/ mirrors src/; model-providers/; desk.application.ts (offline, served over
                    A2A); snapshots/ (its describe --json); eval/ (its eval baseline, labels and
                    failure tags); data/policies/ (what the MCP server reads); scripts/ (npm run
                    answer); README.md (real runs,
                    #346); tests/
scripts/        the gate's checks (check-root, check-suppressions, check-docs + docs/, api-report,
                public-entries, eslint-agboss-plugin: `@agboss/core/eslint` on the repo's files),
                bootstrap-repo, bootstrap-labels, ticket, wiki,
                langfuse, coverage-badge
../<repo>.wiki  GitHub Wiki working copy (separate git repo, never inside this repo)
```
