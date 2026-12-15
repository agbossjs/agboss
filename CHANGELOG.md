# Changelog

All notable changes to the `@agboss/core` and `@agboss/cli` packages, one section per release, in the
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) form; versions follow
[Semantic Versioning](https://semver.org/) (before 1.0 a minor release may break the API).

This file is the summary of each release. The detailed log — one entry per merged pull request,
with every breaking change, its reason and the migration — is the Wiki's
[Changelog](https://github.com/agbossjs/agboss/wiki/Changelog); the exact public surface of each
entry point is in `packages/agboss/api/*.api.md`. Security fixes are announced here too
([`SECURITY.md`](SECURITY.md)).

## [0.1.3] — 2026-12-15

### Changed

- **`agboss generate openapi` writes code that passes the 0.1.2 effect, timeout and test gates** (#1526):
  the client is one `@AllowAmbientEffects @Injectable({ effect: "writes-external", injectAs })` class
  served through up to three abstract ports — `<Name>ApiReadPort` (`reads`), `<Name>ApiIdempotentWritePort`
  (`writes-idempotent`) and `<Name>ApiExternalWritePort` (`writes-external`) — and each tool injects the one
  port its method needs, with `timeout: seconds(30)`. `GET` / `HEAD` / `OPTIONS` are `effect: "read-only"`;
  `PUT` / `DELETE` are `effect: "idempotent"` behind `Idempotency.fenced`; a `POST` / `PATCH` whose operation
  declares an `Idempotency-Key` / `X-Idempotency-Key` header (or the new `--idempotency-header <Name>`) is
  `effect: "idempotent"` behind `Idempotency.sendOnce` with `OutboundRecovery.replayWithin(hours(24))` and the
  step's `call.idempotencyKey` as the header; any other write is `effect: "at-least-once"` with a `reason` and a
  commented upgrade to `sendOnce` + `OutboundRecovery.permanentLookup`. A bare write is never called
  idempotent. The document's global `security` (`http` bearer / basic, `apiKey` in a header or the query)
  becomes a `secret("<NAME>_API_KEY")` key of the application's `defineEnv` (`src/config/app.env.ts`), read by
  the client. The generator also writes the client's service test beside each tool's test. Re-generate an
  earlier client with `--force`. No other migration.
- **A cancel of a held tree is bound to its hold, in the lease store** (#1552): `ExecutionLeaseRepository.requestCancel`
  takes a third argument, `CancelRequestOptions { expectedHoldEpoch? }`, and resolves a `boolean`. With
  `expectedHoldEpoch` the cancel mark (and its status-history row) is written only while, under the row's lock, the tree
  is held at exactly that epoch with no lift latched (`hold_reason IS NOT NULL AND lift_at IS NULL AND hold_epoch =
  :expected`); otherwise it resolves `false` and writes nothing. `app.cancelHeld` / `agboss holds cancel` and the hold
  policy's `ttl` pass it, so a tree an operator or the policy lifted — or a later pass held again — is never cancelled by
  a cancel decided on the hold before. Without the option it marks as before and resolves `true`. Migration for a store
  of your own: accept the third argument (`CancelRequestArgs`), apply the predicate in the mark's transaction and return
  whether the mark is set; the lease contract (`executionLeaseContract`) checks it. No column changes.

### Added

- **The eval discipline's last gates: `model-switch`, a limit per period and notifications** (#726). `agboss gate run
  model-switch --base-profile <A> --candidate-profile <B> [--shadow-report <file>]` compares two profiles of one build: the
  candidate's `agboss.shadow-replay` report first, at $0, against `gates.model-switch.shadow` (`maxNewErrorRate`,
  `maxDivergedBoundaryRate`, `maxRouteChangedRate`, `maxJudgePassRateDrop` over `shadow-replay --judges`, `minReplayed`) — a
  missing report is `gate.shadow-report-missing`, one of another profile, cut short, too small or committed to the
  repository `gate.shadow-report-invalid` (exit 7) — then the suites under both profiles through `eval matrix`'s machinery
  (no replay cache): a regressed case or cohort, a Pareto budget or `maxCostIncreasePct` passed is exit 5
  (`eval.model-switch-regressed`). `maxSpendPerPeriod` (a gate's, or `eval.maxSpendPerPeriod` for every gate; `calendar-day |
  calendar-week | calendar-month` or a rolling `48h` / `7d`) is kept in `spendStore` (`local-disk` under `.agboss/`, or `s3`
  with the process's `AWS_*` credentials): one immutable reservation and settlement per run attempt (`GITHUB_RUN_ID`,
  `GITHUB_RUN_ATTEMPT`), the stage's limits clamped to what the window has left, nothing left exit 8 at $0
  (`eval.period-budget-exceeded`), an unreadable ledger exit 8 (`eval.spend-ledger-unavailable`), a limit with no store
  `[gate.period-budget-needs-store]` (exit 7). `notify: { channel: github | slack | telegram, dedupeBy }` tells a failed gate:
  on GitHub one issue per gate and suite, commented on while open; an inconclusive run (exit 8) is never told. Wiki:
  Eval-Discipline. No migration.
- **`agboss eval matrix --profiles <base,cand…>` compares profiles across suites in one run** (#1476, part of #861,
  prerequisite of #726): the same `@EvalSuite`s under a base profile and one or more candidates, on one `SpendMeter` shared by
  every profile, suite, judge and variant (`--max-spend`, `--max-tokens`; the cap reached is exit 8, `eval.budget-exceeded`, and
  a profile it cut short or never started is never compared). Prints and returns pass@k, pass^k, USD, tokens and latency p50 /
  p95 per profile, each candidate's Pareto standing against the base and each cohort's pass rate, with `compareEvalRuns` per
  suite; a diagnostic (exit 0, the regressions in `result.comparisons`) that reads and writes no baseline and no profile file.
  Each profile's judges are verified on its own models (the Judge Gate's verdict cache is off for the matrix) and
  `[judge.same-model-family]` is checked per profile. `modelFamilyOf` joins `@agboss/core/internal`. The `agboss-evolve` skill
  documents it (Playbook 5). No migration.
- **`agboss eval shadow-replay` replays kept production executions through a candidate build in a frozen world** (#1477, part
  of #861): an `agboss executions export` (`--records`) or the live history, read-only (`--tenant`, `--all-tenants`), through
  `--profile <candidate>` — every `@Tool`, `@Action`, `@Rag`, `@McpServer` call and MCP facade answers from a per-execution
  cassette of what that execution did (a call it never made with those arguments halts the replay, `eval.cassette-miss`), A2A
  and channel delivery never leave the process, each pause takes its kept answer, only a `@ModelProvider`'s own requests reach
  the network (`eval.network-blocked`: `fetch`, `node:http(s)`, `net`, `tls`, UDP, DNS, a child process), the stores are in memory, the business clock is
  pinned at each execution's start, and masked PII becomes deterministic surrogates under the project's salt (#885). Each replay
  is a `ShadowDivergenceKind` — `matched`, `route-changed`, `diverged-boundary`, `new-pause`, `missing-pause`, `new-error`,
  `resolved-error` — and the report (`agboss.shadow-replay`, structure only) adds the shifts by route and start and both sides'
  USD, tokens and latency. A cap is required (`--max-spend` or `--max-tokens`, exit 2 without one); reaching it before every
  selected execution ran is exit 8. Compacted, running and operator-stopped executions are skipped and counted. The
  `agboss-evolve` skill documents it (Playbook 5). `shadowReplay` and the `Shadow*` types join `@agboss/core/internal`. No
  migration.
- **`AnthropicDriver`: Anthropic's own API, with no SDK** (#1517): `AnthropicDriver({ apiKey: secret("ANTHROPIC_API_KEY"), baseUrl?, anthropicVersion?, betas?, headers? })`
  speaks `POST /v1/messages` (JSON and server-sent events) and `GET /v1/models` over the provider's connection, so
  every call runs under its timeout, retry policy, rate limit and breaker. What the OpenAI-compatible shims lose it
  keeps: up to four automatic `cache_control` breakpoints under `PromptCaching.on()` (the last tool, the system
  prompt, the last two turns; `ttl: "1h"` for `CacheRetention.OneHour`), `thinking` blocks with their signatures
  across a tool loop (stripped when a `fallback` of another dialect takes the conversation over), native image and
  PDF blocks, and the served model (`message.model`) for the snapshot guard. `Reasoning.on({ budget })` sends
  `thinking: { type: "enabled", budget_tokens }` with `max_tokens = maxTokens + budget.tokens`; `Reasoning.on({ effort })`
  sends `thinking: { type: "adaptive" }` and `output_config.effort` (`xhigh` is the API's `max`). `TokenUsage.inputTokens`
  counts the cached tokens (`input_tokens + cache_read + cache_creation`), a stream that fails mid-way charges what
  `message_start` reported, and `ModelPrice.cacheWrite1hPerMillion` prices the one-hour cache writes (a call that wrote
  to the one-hour cache with no such price fails closed). The stream guard and the provider's `perMinute.tokens`
  read Anthropic's events and usage. Fail-closed readings: `Reasoning.on` with a budget and an effort together is refused
  (the API takes one), a budget under 1024 tokens is refused, a call that wrote to the one-hour cache with no
  `cacheWrite1hPerMillion` fails instead of pricing it as a five-minute write, and a tool turn another provider began
  (a fallback took over mid-turn, so there is no signed thinking block to continue) goes on without thinking and with
  `max_tokens = maxTokens`; no `temperature` is sent beside thinking, which the API does not take. No migration.
- **`GeminiDriver` and `VertexGeminiDriver`: Gemini's own API, on no SDK** (#1518): `GeminiDriver({ apiKey,
  baseUrl?, headers? })` speaks Google AI Studio and `VertexGeminiDriver({ project, location, credentials,
  tokenUrl?, headers? })` the same wire on Vertex AI (a region or `global`), authenticated by a
  service-account key exchanged for an OAuth2 token with an RS256 assertion signed by `node:crypto` — no
  `@google/genai`, no `google-auth-library`, nothing read from the machine's own credentials. Tool calls
  (with Gemini 3's `thoughtSignature` kept on the call for the model that signed it), `Reasoning.on({ budget })`
  as `thinkingBudget` and `Reasoning.on({ effort })` as `thinkingLevel`, images, PDFs, audio and video as
  `inlineData`, a JSON-schema `response_format` as `responseJsonSchema`, streamed and plain calls, the observed
  `modelVersion` for the sealed `modelSnapshot`, and exact usage: the thinking tokens are billed as output
  (`candidatesTokenCount + thoughtsTokenCount`) and the cached ones read from `cachedContentTokenCount`.
  The token is refreshed single-flight on the runtime clock; a malformed key fails the start and
  `agboss gate check --models` without showing any of it. The streamed-answer guard now reads Gemini's events
  (a candidate's `finishReason` ends them, an `{ error }` is classified by Google's status word), the
  provider's token rate limit reads `totalTokenCount`, and `PromptCaching.on(…)` set on purpose on a model
  that has no caching to set is now `model.unsupported-setting` (the provider's automatic caching stays
  silent). No migration.
- **`ModelKind.Embeddings`: embeddings drivers, the injectable `Embeddings`, and `@Rag({ embeddingModel, dimensions })`**
  (#1519): three zero-SDK drivers — `OpenAiCompatibleEmbeddingsDriver` (`/embeddings`: OpenAI, Ollama, vLLM, TEI,
  LiteLLM), `GeminiEmbeddingsDriver` (AI Studio's `batchEmbedContents`) and `VertexGeminiEmbeddingsDriver` (Vertex AI's
  `predict`, signed in as the Gemini driver is) — serve a `ModelKind.Embeddings` `@ModelProvider`, which takes
  `timeout` and no `maxStreamDuration` (and no `fallback`). `deps: [Embeddings]` gives `embed(model, texts, options)`,
  `embedQuery` and `embedDocuments`: texts split into requests of the driver's `maxBatchSize` (default 100), every
  request under the provider's retry policy, rate limit and breaker, its vectors checked (order, finite numbers, the
  `dimensions` asked), its input tokens priced from the provider's table and charged to the step or the tool call at
  once — inside a `@Rag`'s `retrieve` / `index`, by the pipeline, once. Each request's worst case (one token per UTF-8
  byte) is checked against the budgets before it is sent, so the request that would exhaust one is never sent
  (`LimitError.Budget`); a model with no price is never sent either (`ConfigError.ModelCost`, `model.no-price` at
  start). `@Rag({ embeddingModel, dimensions, embeddingProvider? })` is checked at assembly — the one embeddings
  provider that serves the model, else `[model.unserved-embedding-model]`; a chat provider named for it
  `[model.incompatible-provider]`; `[rag.invalid-dimensions]` — and is a model use `ragEmbeddings.<rag>`, in
  `describe`, `configHash` and the build manifest (`<workflow>/embeddings:<rag>`). Tests: `mockEmbeddings(model,
  deterministicHashVector(n))` and VCR cassettes that record and replay embeddings batches. `ragSourceContract` adds
  three cases: deterministic `${source}#${chunkIndex}` ids, and `deleteScope` of one scope and of a whole tenant. A
  source of a `Tenant`, `Owner` or `Custom` scope without `deleteScope`, or whose results carry no such ids, now fails
  those cases.
- **A channel's `poll()` can say who answered, and hand on a person's reply** (#1520): `ChannelOutcome.decided(value, { actor })`
  and the new `ChannelOutcome.replied(text, { actor? })` (`ChannelPollOutcome`, the return type of `ChannelHandler.poll`) carry
  the person the channel's system verified. The actor is checked before anything reads or writes it — key texts only, a
  delegate's pause only, the target's `permitAnswer` asked, fail closed — and a refusal (or a reply the `@ChannelInterpreter`
  cannot read) leaves the pause pending and logs `pause.poll-rejected`. A recorded actor lives only in the actor-indexed pause and
  history rows, under the `agboss_actor_rewrites` write guard, and `app.eraseData({ actorId })` reaches it; an approval's `by` stays
  `"an approver"`, and a polled reply's interpreter spend reaches the step. `PausedExecutionRepository.resolveOnPollByTenantIdAndPauseId`
  (and `resolveOnPollChange` of `@agboss/core/stores`) take an optional trailing `actor`, the answer's own `actor` never read; a
  store of your own keeps it as the answer's actor, guarded and indexed like any other. `app.listPauses({ pauseId })` (and
  `PauseFilter.pauseId`) finds a pause by its id, across tenants with `allTenants: true`, on a new SQLite index
  `pauses_by_pause_id`. `channelTransportContract` in `@agboss/core/testing/contracts` is the published suite of a channel
  transport package, and `@agboss/{mysql,github,telegram,slack}` are in the CLI's provenance table and the release train.
- **Explicit spin protection of an agent's tool loop** (#1525): `@Agent({ executionLimits: { loopPolicy } })`
  (or `defaults.tools.loopPolicy` on `@Workflow` / `@Application`, replaced whole by an agent's own) with
  `identicalCalls` and `consecutiveErrors` thresholds (`{ remindAt?, failAt }`), `windowSize` and
  `ignoreTools`. A call of the same tool with the same arguments — after the `before` hooks, key order
  ignored, among the visit's latest `windowSize` calls: `A → A`, `A → B → A` and duplicates inside one
  move alike — is not run at `remindAt`: the model reads a trusted `<system-reminder>` instead (the
  call's record is `ToolCallStatus.Replied`); at `failAt` the run fails with `LimitError.ToolSpin`
  (`limit.tool-spin`: `agent`, `tool`, `reason` — `ToolSpinReason.IdenticalCall` /
  `ConsecutiveErrors` —, `count`, the loop's spend in `usage`) before any approval is asked, so a spinning
  agent never pages an approver. A tool refused, failing or given invalid arguments call after call gets a
  reminder beside its own guide from `consecutiveErrors.remindAt` and fails the run at `failAt`. An agent
  that declares no policy runs exactly as before. `agboss check` refuses a policy whose thresholds are no
  whole numbers from 2, whose `remindAt` is not below its `failAt`, whose `failAt` is above the agent's
  `maxToolCalls`, whose `windowSize` is below 1 or that ignores a tool the agent does not list
  (`[limits.loop-policy-invalid]`); the policy is in `agboss describe` (`loopPolicy: …`), `configHash`
  and the resume contract — adding or tightening it on a resting agent is `[resume.tightened-limit]`.
  `agboss eval mine-traces`, `eval score-traces` (with `--mark-anomalies`: the anomaly
  `agent.tool-spin`) and `eval run` flag spin patterns in kept executions and eval cases at $0, even for
  agents without a policy, and name `loopPolicy`. The agent loop's frame texts changed, so every
  workflow's `configHash` changes once on upgrade.
- **Trusted mid-loop guidance and untrusted tool data in an agent's loop** (#1527): a `@Tool` declines
  a call with `ToolRefusal.of({ reason, guide? })` (returned or thrown; `ToolCallStatus.Refused`, never
  an error) or attaches advice to a valid output with `withToolGuide(output, guide)` — the output DTO
  stays pure for every reader; a `@ToolInterceptor` adds `ToolCallDecision.allow({ guide })` (kept with
  the prepared call across an approval's pause and a resume on another instance) and reads failures and
  refusals with `@AfterToolError(Tool)` / `afterAnyToolError(error)` (`ToolErrorContext`: `kind`,
  `message`, `isRemote`), returning `{ message, guide? }` or `ToolCallDecision.block(reason)`. The model
  reads each guide once, inside `<system-reminder token="…">` with the run's own token (minted from the
  application's `IdGenerator` at the first guide and announced in the system prompt from then on), and
  every tool result after it as `<tool-data origin status>`; frame tags inside tool data are always
  neutralized. A loop with no guide reads byte for byte as before. `@Tool({ parameterPrompts,
  preferInstead })` lays the tool's own words over a shared input DTO's parameter descriptions and names
  sibling tools to prefer; `agboss check` refuses a sibling the agent does not bind
  (`[tool.missing-preferred-tool]`) and a key no input field has (`[tool.unknown-parameter-prompt]`);
  both are in `configHash`, the manifest's `<workflow>/tool:<name>` prompt slot and `agboss describe`.
  The agent loop's frame texts changed, so every workflow's `configHash` changes once on upgrade.
  A tool's outcome (`app.runTool`, `ToolOutput`) gains the variant `{ kind: "refused", reason, guide? }`:
  code that narrows on `kind` handles it beside `ok` and `error`.
- **Audited mid-flight steering of an execution** (#1529): `app.steer(threadId, { actor, instruction, agent?,
  unpause? })` and `agboss steer <threadId> "<instruction>" --actor <id> [--agent <name>] [--unpause]` record an
  operator's directive on a paused (`app.pause`, `@ToolApproval`, `@ExternalTask`) or running execution, on any instance.
  The next `@Agent` model call of the tree — or only the agent named — reads it once inside the run's trusted
  `<system-reminder token="…">` (`Operator directive: …`); a model call that answered while a directive for its agent
  waited is asked again (never past `maxModelCalls`). The directive is kept on the tree's fence row
  (`agboss_tree_fences.pending_steer`: masked by the workflow's PII policies, AES-GCM sealed under `piiSecret`, no actor);
  who steered goes to the thread's status history (`StatusTrigger.Steer`) and the execution history's `steers[]` under
  the actor write guard, anonymised by `app.eraseData({ actorId })`. A directive no agent read is cleared at the tree's end
  and recorded `missed-target-agent` — never delivered to another agent. Observers get `onExecutionSteered`
  (`SteerOutcome`); refusals (no actor, another owner's thread, an ended, cancelled, held or erased tree, an erasure in
  progress) write nothing. Store contracts: `ExecutionLeaseRepository.recordSteer` / `pendingSteerOf` / `claimSteer` /
  `clearSteer` and `ExecutionHistoryRepository.recordSteer` (a store of your own implements them; the contract suites
  cover them). SQLite files of 0.1.2 (schema 107) are migrated in place to 108. The agent loop's frame texts gained the
  directive's, so every workflow's `configHash` changes once on upgrade.
- **Expected cost and latency by percentile beside the worst case** (#1550): every ended root execution's history
  record keeps an `ExecutionTreeSummary` (`treeSummary`: the whole tree's spend and tokens, `activeDurationMs` — wall
  time without the union of its pauses —, `wallDurationMs`, `pauseWaitMs`, build, snapshot and profile; numbers only,
  kept by a payload compaction, none in a store column) and each instance keeps the latest 1,000 per start in memory.
  `app.executionExpectations(query?)` and `agboss executions stats [--window 7d] [--max-samples 1000]
  [--build current|<id>|all] [--profile] (--tenant <id> | --all-tenants) [--output <file>]` report the p50, p95 and p99 of
  the active time, wall time, output tokens and spend of the finished runs of each `(workflow, start, profile,
  snapshot)` — a percentile below 10, 20 and 100 samples is `null` / `unknown (n=…, need ≥…)`, never extrapolated, and a
  failed or cancelled run is counted apart. `agboss check --stats <path>` and `agboss describe --stats <path>` (an
  `executions stats` file, an `executions export` JSONL or an eval baseline / run) print the rows under `Worst case of
  one <start> call` with the share of the worst case, and `[stats.mixed-builds]` for a file of another build; without
  `--stats` they read nothing but the source. `@Workflow({ softLimits })` / `@Application({ defaults: { softLimits } })`
  (`exceedP99Factor`, `maxExpectedDuration`, `maxExpectedOutputTokens`, `maxExpectedUsd`, `markAnomaly`) mark a finished
  run past `p99 × factor` (from 100 samples) or a ceiling — `execution.soft-limit-exceeded`, the observer hook
  `onExecutionSoftLimitExceeded`, the counter `agboss.instance.executions.soft_limit_exceeded`, the anomaly
  `soft-limit.p99-exceeded` — and never fail a run; `[soft-limits.invalid-threshold]`. New histograms
  `agboss.instance.executions.{active_duration,output_tokens,spend}`, a non-degrading `execution-expectations`
  readiness component, and the opt-in eval-only gate lines `maxLatencyP95IncreasePct` / `maxCostP95IncreasePct`
  (`eval.percentile-regressed`, exit 5). Hard bounds are unchanged. Stores need no change: the summary lives in the
  record's JSON.
- **Provider-neutral hybrid retrieval: `@Rag({ retrieval })`, `RagCapabilities`, `fuseRetrievals` and
  `CompositeHybridRagSource`** (#1551): a knowledge base retrieves by words (`{ mode: "lexical" }`, the default — a
  `@Rag` that declares nothing is unchanged), by meaning (`{ mode: "dense", dense: { embeddingModel, dimensions,
  similarity? } }`; `@Rag({ embeddingModel, dimensions })` is its shorthand) or both fused (`{ mode: "hybrid", lexical?,
  dense, fusion?, candidatesPerArm? }`: `rrf` with `k = 60` and weights 1 / 1 by default, or `weighted` with `min-max` /
  `rank` normalization). The core embeds the query once (`RagRetrieveOptions.queryVector`, charged once under
  `rag:<name>`, budget-checked before it is sent, refused without a price) and hands the resolved policy to the source
  (`retrieval`); an index build gets `embedDocuments`, so a backend embeds only its changed chunks. A source declares
  `static readonly capabilities: RagCapabilities` (`SqliteFtsRagSource`: `{ lexical: ["bm25", "full-text"], dense:
  false, metadataFilter: false }`); `agboss check` refuses what it does not serve — `[rag.unsupported-capability]`,
  `[rag.invalid-fusion]`, `[rag.invalid-retrieval]` (exit 3) — so a hybrid `@Rag` is never run lexical-only, and a
  `filter` on a source without `metadataFilter` is refused at run time. A source that fuses natively runs the fusion in
  `retrieve`; otherwise the core fuses its `retrieveArms` with the deterministic `fuseRetrievals` (exported from
  `@agboss/core/rag`), and `CompositeHybridRagSource({ lexical, dense })` combines two single-modality sources that way.
  The `@RagReranker` reranks the fused list. `describe` prints the retrieval, the config entry and `configHash` carry
  it, the dense arm is a model use (`ragEmbeddings.<rag>`), and a search's `RagCallRecord` adds `retrievalMode` and
  `fusion`. `ragSourceContract` adds capability-gated dense and hybrid cases (hybrid recall, cross-tenant isolation at
  cosine 1.0, both fusions' weights, the `$0` unchanged re-index, `RetrievalExpectation` parity, `deleteScope` of the
  vectors) on the suite's own vectors, and `InMemoryVectorRagSource` (`@agboss/core/testing`) passes them at `$0`.
  A source that injected `Embeddings` to embed the query itself should read `options.queryVector` instead.
- **A per-reason hold policy for held trees** (#1552): `@Application({ holdPolicy })` and `@Workflow({ holdPolicy })`
  say per `HoldReason` what the framework does on its own about a tree it holds. The defaults never cancel: a tree held for
  `restored-value-invalid`, `no-compatible-build` or `model-snapshot-mismatch` is lifted only onto a build proven to
  continue it (another build id, manifest and `configHash` than the one that held it, a rank not below its last, its
  snapshot read, every resting point continuing, its checkpoint opening and its values fitting; `maxAttempts` stops a
  re-hold loop), under the tree's own lease and attributed to `system:hold-policy`; every reason is escalated — the
  `initial` notice, then the `escalated` one after `escalateAfter` (4 hours) — to a `@Channel({ target:
  HoldEscalationNotice })` once across the cluster through `OutboundCallRepository` (no store schema change), else to the
  log `hold.escalation-due`; an opt-in `ttl` cancels with the full undo and stays held on `ExecutionError.HoldUndoBlocked`.
  `agboss check` adds `[hold-policy.ttl-on-unreadable]`, `[hold-policy.ttl-without-undo]`, `[hold-policy.invalid-channel]`
  and `[hold-policy.invalid-duration]`. New metrics `agboss.cluster.executions.held.by_reason`,
  `agboss.cluster.executions.oldest_held.age` and `agboss.instance.holds.policy_actions`; the `held-executions` readiness
  component names the oldest hold's age, reason and instant. `agboss holds list|lift|cancel --reason` takes all five
  reasons, and `agboss holds list` groups by `(reason, heldByBuildId)` with the recommended action and command (`--json`
  adds `groups` beside `items`). No migration (Wiki → Held-executions).
- **Supported LangGraph / LangChain versions, one adapter, tested on both ends** (#1553): `langchain-matrix.json`
  declares the floor `@agboss/core` supports (`@langchain/core` 1.2.12, `@langchain/langgraph` 1.4.17,
  `@langchain/langgraph-checkpoint` 1.2.0, `@langchain/openai` 1.5.13 — the package's ranges are `^<floor>`) and the
  ceiling its lockfile resolves and pull requests run (core 1.5.4, langgraph 1.8.0, checkpoint 1.2.3, openai 1.8.8); a
  nightly job runs the unit, checkpoint-conformance and fault suites on both, a weekly job opens a pull request that
  moves the ceiling (never the floor), and a test keeps the README's supported-versions table equal to the matrix.
  Every `@langchain/*` import of the core goes through `src/langchain-adapter/` (lint refuses one anywhere else).
  `@langchain/langgraph-checkpoint` is now a direct dependency, and `@agboss/core/stores` re-exports the checkpoint
  saver contract — `BaseCheckpointSaver`, `copyCheckpoint`, `emptyCheckpoint`, `Checkpoint`, `CheckpointTuple`,
  `CheckpointMetadata`, `CheckpointListOptions`, `ChannelVersions`, `PendingWrite`, `RunnableConfig` — so a store
  package writes its saver against `@agboss/core/stores` and names no `@langchain/*` package of its own (a store's
  direct imports keep working). The root API names no LangChain type. `createApp` now loads the workflows' runtime with
  the instance rather than with the root entry, which keeps the root's cold start within its module budget on
  LangChain core 1.5.
- **A SQLite child queue wakes its waiting workers across processes** (#1555): instances on one SQLite
  file learned of a child queued — or queued again — by another process only at their next sweep
  (30 s), so the timing of a takeover depended on the poll interval. `SqliteChildExecutionQueueRepository`
  now implements `watchQueued`: it reads the file's `PRAGMA data_version` every 100 ms and wakes the
  claimers when another connection committed and a child is queued, so the child is claimed within a
  fraction of a second. The wake-up is a hint: it is fail-closed (a look that fails is made again, a
  missed wake-up delays a child and never loses or duplicates it, the sweep still claims everything),
  an idle file costs one counter read per period and the in-memory database polls nothing. No
  migration; `StoreCapability.WatchQueued` is declared by the SQLite store in the contract suite.
- **`agboss eval triage` sorts the failed approved cases of a run into regression and intent change before anything is signed** (#1558):
  at `$0` and offline it routes judge-unreliable, simulator-invalid, suspected-provider-drift and inconclusive failures to their
  remediation, locks every invariant case into `regression`, calls a signature with no semantic change `structural`, and clusters the
  rest by (workflow, node, cohorts, failed checks, agreeing drafts) into three closed questions per cluster. Answers (bound to the
  plan's hash; `eval.triage-stale-plan`, `eval.triage-invariant-forbidden`) sort every case — "not sure" is always `undecided` — and
  with `--write-intents` draft one unsigned `.intent.yaml` per (workflow, cohorts, statement), recording the person's statement and
  answers as `eval-triage` evidence (`IntentEvidence` is now `mine-traces` | `eval-triage`; existing files read and hash as before).
  It never signs and never writes `eval/approvals.jsonl`. `agboss-evolve` Playbook 6 drives it through the agent's question tool.
  `TriagePlan`, `TriageAnswers`, `TriageResult` and `TriageIntentEvidence` join `@agboss/core/internal`. No migration.
- **Every notice a channel is told carries the pause's `externalRef`; the transport contract proves it** (#1565, follow-up of
  #1520): `ChannelPauseClosedEvent`, `…AnswerNotTakenEvent`, `…TimeoutChangedEvent`, `…ExpiringEvent` and `…JoinFailedEvent`
  (and `…ReassignedEvent`, as before) carry `externalRef` — the ref the channel's `send` returned — so a pod that did not send the
  card finds it from the event alone; a pause with no ref (or an empty one) is told with no `externalRef` key, and the channel
  makes the notice a no-op. `@agboss/core/testing/contracts` exports `FakeTransportApp` (now with `resolve(Clock | Logger |
  RateLimitRepository)` and `recordExternalRef`), `TRANSPORT_PAUSE`, `TRANSPORT_TENANT` and `TransportDelivery`;
  `channelTransportContract` adds the binding check (an answer off the pause's card is not resumed, by webhook and NAT-free),
  the notice on a second pod by `externalRef`, a notice with no ref as a no-op, and, for a vendor with a shared-secret header
  (`secretHeader`), a missing or wrong secret refused `401` before the body is read. `ChannelTransportHarness` has two required
  members, `externalRef` and `anotherPod()`. `@agboss/core/testing` exports `testSecret(value)`, a resolved `Secret` for a test.
  `RUNTIME_CLOCK` stays the stores' token: satellites inject `Clock`. No migration for an
  application; a transport package's harness adds `externalRef` and `anotherPod`.
- **The store contracts prove a cluster lease store across both of its backends** (#1596, found by agbossjs/redis#59):
  `ClusterExecutionLeaseRepository.databaseDataMap()` (inherited from `ClusterFenceRows`) gives the data map of the database lease
  store it hands its fence rows to, and the erasure contract declares it beside the cluster store's own `dataMap` — a cluster
  store that declares only what its cluster holds (Redis) needs no test-side subclass; its world's `rawRows()` reads the
  database's fence rows beside its keys. The core runs the erasure contract on a cluster lease store over SQLite. The cluster
  lease contract gains two cases: a refused bound cancel (#1552) writes nothing, and — with the new optional
  `ClusterLeaseSet.marksPublishedDuring(tree, act)` hook — publishes nothing to the cluster while a granted one publishes once;
  without the hook that case is skipped with its reason, never passed. `InMemoryCluster.pushesOf(tree)`
  counts the pushes. No migration: existing targets compile and pass as they are.
- **`@agboss/core/stores` exports what a store author's saver and late-write refusal were restating** (#1599): `WRITES_IDX_MAP`
  (LangGraph's own map of the special write channels to their negative write indexes, re-exported through the adapter, not a
  second copy), the `LatestByStepCheckpointSaver` capability type (still on `@agboss/core/internal` too) and `erasedWriteOf`
  with its `WrittenTree` argument (the `ExecutionError.Erased` a store throws for a late write into an erased tree, #1604).
  Additive: nothing is renamed or changed, and `@agboss/postgres`, `@agboss/mongodb` and `@agboss/mysql` switch to them when
  they repin.

### Fixed

- **The statelessness checks know every lifecycle hook the container calls** (#1557): the lint rule
  `agboss/no-component-state` and the `agboss check` rule `[state.instance-field]` allowed a field to
  be set in `onInit`, `onReady`, `onBeforeDestroy` and `onDestroy` but reported one set in `onStart`
  or `onStop`, and an observer with `onStart` or `onStop` was refused as `[observer.unknown-hook]`.
  All six hooks (`onInit`, `onStart`, `onReady`, `onStop`, `onBeforeDestroy`, `onDestroy`) are hooks
  for all of them now, and the SQLite gate and the bounded store calls no longer queue `onReady` or
  `onBeforeDestroy` as store operations. No migration.
- **A service can depend on `RateLimitRepository` (and the child queue) and pass `agboss check`** (#1559):
  the stores wait and fence on the runtime's clock (#884), which the application's container registers,
  but the assembly check did not know it and refused the service with `[di.unregistered-token]
  SqliteRateLimitRepository: "RuntimeClock"` — with the in-memory stores and the SQLite ones alike. The
  check now knows the runtime clock; it stays internal (no public token: a component injects `Clock`,
  the business time). No migration.
- **A channel under `testUnit` can use `#private` members** (#1565): `testUnit(Channel)` handed the channel out behind a proxy and
  ran every method but `poll` on it, so a method touching a `#private` member of the channel's class threw. Every method now runs
  on the channel itself (`poll` still under the read-only effect guard). No migration.
- **`SqliteFtsRagSource` waits for another process's lock when it opens its index** (#1576): its reader
  connection ran the FTS5 probe and the schema check with no busy timeout, so a first retrieval (or
  `index`, `fingerprint`, a scope's erasure) while another process — another worker of the same test run,
  another instance — was writing the index file failed at once with "database is locked". The open now
  waits for the lock on the event loop, as the index's writer already did (up to the lock deadline, then
  `StoreError.LockTimeout`), one open per source however many calls wait for it. No migration.
- **The faults kit cuts a MySQL COMMIT sent with query attributes, and the lease contract checks a directive's
  erasure** (#1597): `mysql2` 3.26 talking to MySQL 8.0.23+ (CLIENT_QUERY_ATTRIBUTES) puts the empty attributes'
  prefix `0x00 0x01` between COM_QUERY's `0x03` and the statement, so the kit's COMMIT matcher never matched and
  the commit-answer scenarios (s23, s23c and its sabotage) cut nothing on MySQL. The matcher now takes that exact
  prefix or none, nothing else. `executionLeaseContract` now runs the erasure's side of an operator's pending
  directive (#1529), which it defined but never ran: a steer is refused while an erasure blocks the tree's keys
  (`ErasureInProgressError`) and for good once it is erased (`ExecutionError.Erased`), and `markErased` clears the
  pending directive. Migration for a store of your own: none if it already clears the directive in `markErased`
  and checks the erasure's block in `recordSteer`; the three cases now fail a store that does not.
- **The fault kit's wait for pause notices ends when the notices of a reassignment are told** (#1598): it asked `opened` and
  `closed` of every pause, where a replacement is told `reassigned` in place of `opened` and a replaced pause is not told
  `closed`, so scenario 28 waited out the whole wait bound (24 s at scale 10, 240 s on a real clock) after every
  assertion held. It now asks what the invariant `notices-once-each-in-order` checks; scenario 28 runs in 8 s, not 30 s, on SQLite.
- **An erasure clears the pause reason a cluster cached** (#1601, found by #1596): `ClusterExecutionLeaseRepository.markErased`
  cleared only the database, so the cluster kept the last pushed pause reason — free text, possibly personal data — after the
  tree was erased (the core's `InMemoryCluster` did; Redis cleared it by overriding `markErased`). `ClusterLeaseCoordinator` has
  a new **required** method, `markErased(tree: ExecutionTree): Promise<void>`: it drops the tree's cached reason and marks the
  tree erased for good, so a later `publishMarks` never writes the reason again. The wrapper commits the database's
  `erased_at` first, then erases the cluster whatever the database answered, and rejects when the cluster fails, so the
  erasure runs again. `InMemoryCluster.keptRows()` lets a test sweep what the double keeps; the core's erasure target on a
  cluster lease store now reads it. **Migration:** a coordinator of your own implements `markErased` (a no-op if it caches no
  reason); a `ClusterExecutionLeaseRepository` subclass that erased its cluster in its own `markErased` override drops it.
  `ClusterFenceRows` no longer implements `markErased` (the database-only erasure it gave is what left the cluster's text
  behind): `ClusterExecutionLeaseRepository` does, and a class that extends `ClusterFenceRows` directly implements it.
- **An erased tree refuses every lease mark that can carry a person's data** (#1604, found by #1601): SQLite's
  `requestPause` did not look at `erased_at`, so an operator's pause of a tree already erased wrote its free-text reason
  (and the thread's history row, its actor and reason) back after the erasure. Now `requestPause`, `requestCancel`,
  `requestStop`, `unpause`, `raiseFrameworkHold`, `latchHoldLift`, `clearFrameworkHold` and `clearSteer` on the in-memory
  and SQLite lease stores — and so through `ClusterExecutionLeaseRepository`, which pushes nothing to the cluster for a
  refused mark — check the tree's `erased_at` first, in the mark's own write, and refuse with `ExecutionError.Erased`,
  writing nothing (the refusal `recordSteer` already gave, #1529): an `app.pause`, `app.cancel`, `app.stop`,
  `app.unpause`, `app.liftHold` or `app.cancelHeld` that reaches the lease store for an erased tree rejects with it where
  it used to write the mark. `markErased`, the one write an erased row takes, now also clears the framework's hold in the
  same write (its reason, build and instants; `hold_epoch` and the fence stay): an erased held tree is held by nobody, so
  `app.listHeld`, the held gauge and the readiness report's `held-executions` stop counting it, and `InMemoryCluster`'s
  coordinator drops the hold it cached and keeps none from a later push. The erasure's phase 1 skips a tree another
  erasure marked erased since its page was read (its cancel refused with `ExecutionError.Erased`) instead of failing the
  request. The contracts check it: the lease contract (an erased tree's marks), the cluster lease contract and the erasure
  contract's late writers (the lease store's pause, cancel, stop and hold with their history rows). **Migration for a
  lease store of your own:** refuse those eight writes of an erased tree with `ExecutionError.Erased` before writing
  anything, clear the hold's columns in `markErased`, and have a cluster coordinator's `markErased` drop a cached hold;
  the new cases fail a store that does not.
- **A test without `allowNetwork` can no longer reach the network while another call of its runner is
  still running** (#1606): the network guard counted its holders as a set, so one runner's policy, held
  by two overlapping calls, was dropped by the first call to end; once the other runner's calls had ended
  too the guard was lifted and `fetch` / `node:http(s)` of a still-running call went out unchecked. Every
  call now holds the guard for its own lifetime (a count per policy, a release that acts once), and a request
  whose test is unknown — two `testWith` tests running at once, a timer a finished test left — gets no
  test's hosts, only a loopback server's that a test started (before, the hosts of every running test).
  A `testWith` test's body, which runs outside its own async scope, still answers to its test while that
  test runs alone. Migration: none; a `test.concurrent` body that fetched a host only its own
  `allowNetwork` opens is now blocked — make the request inside `app` calls, or run those tests in sequence.
- **The CLI's skills lock no longer spawns `ps` at every 25 ms poll while it waits** (#1635): within one wait it asks `ps`
  about a live holder's start at most once a second (its `etime` counts whole seconds), so a 12 s wait spawns about a dozen
  processes instead of 480. Whether the holder's pid is alive is still checked at every poll, so a dead holder is taken at
  once as before.

## [0.1.2] — 2026-12-10

### Changed — breaking

- **The turn-by-turn scorer, golden sets and profile comparison are gone** (#863, spec decision 24, clean slate): `agboss eval score`, `agboss replay`, `agboss golden add` and `agboss compare` are unknown commands (`usage.unknown-command`, exit 2), and `@agboss/core` no longer exports `compareProfiles`, `CompareProfilesOptions`, `ProfileComparison`, `ProfileReport` and `PairwiseResult` (nor the internals behind them: `evaluate`, `replay`, `goldenFromRecent`, `compareProfilesWith`, `formatComparison`). **Migration:** judge quality with an `@EvalSuite` and its signed baseline (`agboss eval run`); turn real traffic into draft cases with `agboss eval mine-traces --promote-drafts` (a person signs them); compare configurations by running the suite under each profile — `agboss eval run --profile <name>` or `compareEvalSuite(App, Suite, { variants })` from `@agboss/core/eval`. The stores' turn-scoring methods went with it (see the fragment on the turn-scoring store contract).
- **The turn-scoring store contract is gone** (#863, spec decision 109, clean slate): `ExecutionRecordRepository` no longer has `saveScore`, `meanScore`, `summary`, `unscored`, `byVersion` or `recentOriginals`; the types `VersionScore` and `OriginalsStore` are removed from `@agboss/core/stores` and `@agboss/core`; `EvalDeps` has no `judge` field; the SQLite turn store drops the `scores` table (a database made by 0.1.1 keeps its old table unread; 0.1.1 data is not migrated). **Store follow-up:** a store of your own, PostgreSQL, MongoDB and Redis drop the six methods and the table or collection that held the scores; nothing replaces them: judge quality lives in an `@EvalSuite` and its signed baseline.
- **The `tools` of a multi-turn eval case judge every turn, not the last** (#886, decision 24): `required` is met by a call in any turn, a `forbidden` call or a broken invariant in any turn fails the run — an earlier turn's forbidden call no longer hides behind a clean last turn, and an earlier turn's required call no longer fails as "not called". A failure of a later turn names it (`delete-order-tool called (forbidden) in turn 0`). A single-turn case reads the same as before. Added: `turn(input, { tools })` and `EvalTurn.tools` — what one turn's own calls must be, read on that turn's calls alone. The turn's `tools` and its pause scripts are part of the case's protected surface (#1466) and of its `caseHash`. A multi-turn case signed under the old meaning must be re-approved.
- **An eval case and a test state what a retrieval must show with one contract** (#887, #996, decision 84): `evalCase({ retrieval })` takes `RetrievalExpectation` (`requiredDocIds`, `requiredSources`, `forbiddenDocIds`, `minRecallAtK`, `k`) and is judged by the same pure `evaluateRetrieval` as `expect(run).toMatchRetrieval(…)`. `k` cuts each search of the run to its own top K; `minRecallAtK` is the share of `requiredDocIds` found over the case's searches, and when it is given a missing id alone is no failure, only a share under it. The case hash and the report's `retrieval` carry `k`; `[eval.bad-retrieval]` also refuses a `k` that is no positive integer. Removed public name: `EvalRetrievalExpectations`. Added to `@agboss/core/eval`: the type `RetrievalExpectation` (still exported with `evaluateRetrieval` from `@agboss/core/testing`).
- **`ComponentKind.FileMasker` is `ComponentKind.FileRedactor` (`"file-redactor"`), and a version 1 VCR cassette is no longer read** (#996): the component kind, its cost category (`file-redactor:*`, which the gateway and the registry already reported) and every in-repo use follow the `@FileRedactor` decorator's name; a stored `"file-masker"` is not read as a kind any more. A cassette of format version 1 (recorded before #395, no prompt or schema hashes) fails a replay with `CassetteMissingError`, `agboss check --cassettes` lists it as `[test.cassette-missing]` (no `hint:` line any more), and `CassetteCheck.hints` and `v1HintOf` are gone — re-record it once with `AGBOSS_VCR_MODE=record npm test`.
- **The skills sync covers every skill of the bundle and keeps a newer compatible revision** (#999): `@agboss/core` ships one folder per skill under `skills/` (`agboss`, `agboss-pipeline`, `agboss-evolve`), and the sync writes each to `.agents/skills/<name>/` with its own manifest, atomic swap and `.claude/skills/<name>` link, under one lock; folders of other skills in `.agents/skills/` are never touched. `.agboss-skills.json` now carries the version, its API line, the skills `revision` and the sha256 of each file; versions are compared as versions, not strings. A hash-verified newer revision of the same version (`0.1.2+r3`) is kept; `[skills.unverified]` (a complete install with no hashes, kept), `[skills.corrupt-revision]` (a newer revision whose files no longer match, kept untouched with the way to recover) and `[skills.newer-than-core]` (skills for a newer core, kept) are new warnings; upgrading `@agboss/core` upgrades the skills to the new version at revision 0. New: `agboss skills sync`, `agboss skills status` (read-only), `agboss --version` (`-v`, `--json`: `{ cliVersion, coreVersion, skills }`), `[skills.cli-version-mismatch]`, and a `versions` object in `agboss help --json` and `agboss skills status --json`. Breaking: `result.skills` of `--json` is `{ status, folder, skills: [{ name, status, … }] }` (it was one skill's result); `agboss help --json` has `result: { versions, commands }` (it was the list of commands); the swap's temporary folders are `.agents/.agboss-skills-<skill>-<random>`; `agboss create` writes every skill and `.gitattributes` / `.gitignore` cover `agboss*`; a 0.1.0 or 0.1.1 manifest is read as a revision-0 manifest of its version and replaced from the bundle. Migration: read `result.skills.skills[]` instead of `result.skills`; run `npx agboss skills sync`.
- **The skills sync reads one manifest format and no longer moves a 0.1.x folder** (#999, #1453 decision 24): the move of a real `.claude/skills/agboss/` into `.agents/skills/agboss/` is gone (`[skills.moved]` and `result.skills[].moved` with it); a `.claude/skills/agboss/` folder is the project's own and is `[skills.link-blocked]`. A `.agboss-skills.json` without `revision` or `files` (an older one, or a broken one) is not read: `agboss skills status` shows its folder as `needs-sync`, and `agboss skills sync` or `agboss check --sync-only` rewrites it (reported as `updated`); an install without hashes is no longer kept (`[skills.unverified]` is gone). `agboss skills status|sync` outside an AGBoss project is exit `2` with the code `usage.not-in-project` (it was `skills.no-project`). Migration: move `.claude/skills/agboss/` to `.agents/skills/agboss/` by hand, or delete it and run `npx agboss skills sync`.
- **The execution history pages by a keyset, takes feedback atomically, and `eval mine-traces` reads it at $0** (#1030):
  `ExecutionHistoryRepository.query(search)` replaces `findAllByStartedAtBetween` and
  `findAllByTenantIdAndStartedAtBetween` (and `ExecutionHistoryQuery` / `TenantExecutionHistoryQuery`, now
  `ExecutionHistorySearch`): the filters — tenant, period, workflow, route signature, status, feedback, anomaly —
  run in the store over its indexes, and the cursor is the position `(startedAt in UTC milliseconds, tenantId,
executionId)` of the last record, so a page is as full as its limit and a record written or removed between two
  pages never makes another skipped or repeated. `app.listExecutions` filters by workflow and status in the store.
  A record has `feedback` and `anomalies`; `ExecutionHistoryRepository.appendFeedback(tenantId, executionId, entry)`
  appends one entry atomically (`false`, no row made, for an execution it does not hold) and `save` keeps the
  feedback, the anomaly marks and the first `startedAt` of the row it replaces, so feedback is never lost to the
  save that finishes its execution, in either order. `ExecutionHistoryStatus.Running` is the header row written
  before the first step (identity and time, no input, no step); the retention sweep prunes a header whose root is
  ended or gone (`deleteRunning`). `agboss executions export` and `eval mine-traces` leave `Running` rows out unless
  `--include-running`. New: `app.recordFeedback({ tenantId, executionId, score, kind, tags, comment, outcome })`
  masks `comment` and `tags` by the workflow's PII policies and rejects with `HistoryError.NotConfigured`
  (`history.not-configured`) when no workflow keeps a history; `agboss eval mine-traces` clusters kept executions
  into judge-human disagreements, negative feedback, tool-approval declines and edits, incidents and abandoned
  threads — structure only by default, free text only with `--show-text` inside an envelope marked untrusted and as
  from production — proposes draft intent changes for cohorts that agree in direction, and `--promote-drafts` writes
  drafts (`source: trace`, with provenance) that are never approved cases. A store outside the core implements `query`,
  `appendFeedback` and `deleteRunning` and stores `feedback` and `anomalies` (the store contract suite has the cases);
  a SQLite file made before this build must be recreated. Migration: call `query({ from, to, tenantId, limit, cursor })`
  where the two finders were called.
- **A tree's marks have a row of their own, `agboss_tree_fences`** (#1336, ADR-0037): the cancel mark, the stop, the external pause and its fence moved off the lease row, and the row carries `erased_at` (irreversible; every write of the tree is refused with the new `ExecutionError.Erased` (`execution.erased`) — no hand-over, no cancel, no `.onError` — an undo's and a call's ending too) and the framework hold's columns from the start. No lease operation writes it, so a root's renewal never meets a fence check, and a tree cancelled before its first acquire has no seed lease row. In-memory and SQLite stores; the PostgreSQL and MongoDB stores follow. Breaking: the SQLite schema is version 101, and a file of 0.1.1 is refused (`StoreError.SchemaMissing`) and must be recreated; no stored data is migrated. For the Upgrade Guide.
- **An opt-out of the atomic lease check says why** (#1455, Decision 104): `LeaseCheck.WithoutDoubleChargeProtection` in a store's `static store` needs a non-empty `leaseCheckReason` — without one, assembly fails `[application.lease-check-not-atomic]` (exit 3); with one the store assembles, the start still warns (an error under `language: { warnings: error }`) and `agboss describe` prints the reason. `StoreDescriptor` is now a union: an opt-out carries a text `leaseCheckReason`, an atomic store takes none. P2 and P3 do not hold on an opted-out store. The rule-set policy reads "a minor release during `0.x`, a major one from `1.0`". Write: `static store = { backend, leaseCheck: LeaseCheck.WithoutDoubleChargeProtection, leaseCheckReason: "…" }`.
- **A limit's handler cannot spend through the `deps` of its actions either** (#1455 S7, #1453 decision 43): `[graph.limit-handler-uses-model]` now also refuses an `@Action` on a side path that can catch a `LimitError` when the action reaches, through its `deps` and theirs to any depth, an `@Agent`, a model `@Router`, `@Judge` or `@Arbiter`, an `@A2AAgent`, a priced `@McpServer`, a model-reranked `@Rag`, `DecisionModel`, a judge or arbiter model, `SpendRecorder` or a service that injects one of those. Before, only the nodes of the path were checked, so S7 was false for a spending action. A `@WorkflowFinish` has no `deps`, so it has nothing to walk. Migration: end the side path with an action that spends nothing, or catch a narrower class.
- **Three warnings a guarantee rests on are errors** (#1455, #1453 decision 32): `[flow.committer-unreachable]` (S6: a `committedBy` no path reaches), `[limits.max-steps-below-worst-case]` (S5: a hand-set `maxSteps` below the worst case of a flow whose cycles are bounded; it is not reported again where `[limits.max-steps-too-low]` or `[limits.branch-exceeds-max-steps]` already refuses the bound) and `[a2a.unpriced-foreign-peer]` (an `@A2AAgent` that is no AGBoss application and has no `costPerCall`; it is now refused at assembly with the agent's other declarations, not logged at start). Migration: reach the committer or drop `committedBy`; raise `maxSteps` to the worst case the message names; set `@A2AAgent({ costPerCall: usd(…) })`, `usd(0)` for a free peer. `[application.lease-check-not-atomic]` stays a warning (open question in the report of #1455).
- **Every `@Tool` and `@Action` declares `effect`; `@Tool({ readOnly })` is removed** (#1459, #1453 decisions 24, 31 & 41): `effect: "read-only"` (it changes nothing outside the run), `effect: "idempotent"` (every write goes through `Idempotency`, or a mesh `@A2AAgent`) or `effect: "at-least-once", reason: "…"` (a repeat after a takeover or a timeout is accepted, in words `agboss describe` prints). A tool or action that says nothing does not compile, and a JS project gets `[effect.undeclared]`. `agboss check` verifies the statement against what the class reaches through `deps`: `[effect.read-only-reaches-write]`, `[effect.idempotent-unprotected]`, `[effect.reason-required]`, `[effect.invalid]`; an undo named by `compensateWith` must be `"idempotent"` (`[effect.undo-not-idempotent]`) and a `"read-only"` action has none (`[effect.read-only-with-undo]`). The direct-reply A2A rule `[a2a.message-skill-tool]` reads the same option. Migration: replace `readOnly: true` with `effect: "read-only"` and give every other tool and action its class; there is no codemod. `agboss describe` prints every effect with its reason (`describe --json`: `effects`) and `configHash` covers them. New public types: `StepEffectOptions`, `StepEffectClass`, `ToolBaseOptions`, `ActionBaseOptions`, `EffectSnapshot`; `ToolOptions` and `ActionOptions` are now those options with the effect statement.
- **A build has a manifest, and start verifies it** (#1461, ADR-0042): `agboss build` writes `agboss.manifest.json` into the output directory — per-component source digests, the lockfile and runtime compiler-option digests, the executable files with their sha256, and per profile each workflow's `configHash`, a `runtimeConfigHash` of what `configHash` strips, each model slot's identity and each prompt's rendered digest. Its hash is the build's `buildId`: a framework hold's `heldByBuildId` is the manifest hash for an attested build (the workflow's `configHash` otherwise). At start, where `AGBOSS_SIGNERS_ROOT` is set a missing manifest or an unattested active profile fails closed with `[build.*]` naming what differs (files, workflows, slots — never a value); `AGBOSS_UNATTESTED_START_REASON=<reason>` starts an unattested build on purpose, recorded in the start log and the health report (`build` component, `Degraded`). A provider that serves another `modelSnapshot` than the attested manifest sealed has its reply discarded and the tree held (`HoldReason.ModelSnapshotMismatch`, `[model.snapshot-mismatch]`). New: `HealthComponentKind.Build`, `HoldReason.ModelSnapshotMismatch`, `StreamDiscardReason.ModelSnapshotMismatch`, the CLI command `agboss build`. No migration: a project with no manifest starts as before.
- **Every action and code step has a wall-clock bound, from the cascade** (#1462): an `@Action` takes its own `timeout`, else `@Workflow({ defaults: { actions: { timeout } } })`, else `@Application({ defaults: { actions: { timeout } } })` (`ActionDefaults`, a profile may change it); there is no built-in value, and an action that has none is `[limits.timeout-required]`, naming the action and both places of the cascade. The same default is required of the other code the workflow runs: a code `@Router`, a code `@Arbiter`, a code `@Judge`, a code guardrail, `@ChannelSelector.selectChannel` and the async hooks of `@ToolApproval` / `@ExternalTask`. An action past its timeout fails as before with `StepError.ActionOutcomeUnknown`. A timeout that is no duration above 0 up to 24 hours is `[limits.timeout-invalid]` (an action's own too, which was not checked before). `ActionDefaults` is exported from `@agboss/core/flow`. Migration: add `defaults: { actions: { timeout: seconds(30) } }` to your `@Application`, or a `timeout` to each action.
- **A component that asks its own model bounds its calls: `maxModelCalls`** (#1462): a code `@Judge` that injects `JudgeChatModel` / `JudgeDecisionModel`, a code `@Arbiter` that injects `ArbiterChatModel` / `ArbiterDecisionModel` and a `@Tool` that injects `DecisionModel` declare `maxModelCalls`, a whole number from 1 — the model calls one `judge()`, one `@Arbitrate` method or one tool call may make (a component with no model of its own does not take it). Left out it is `[limits.max-model-calls-required]` (a type error for TypeScript); a value that is no whole number from 1 is `[limits.max-model-calls-invalid]`; the call past the limit throws `LimitError.Agent` (key `judges.<name>.maxModelCalls`, `arbiters.<name>.maxModelCalls`, `<tool>.maxModelCalls`) before any request is made. A `DecisionsDriver` provider takes `timeout` as every provider does. Migration: add `maxModelCalls` to each such judge, arbiter and tool.
- **A model call always has an output ceiling and a bounded thinking** (#1462): `DEFAULT_MAX_TOKENS` (8192), `TokenLimit.ModelMax` (`"max"`) and `Reasoning.modelDecides()` are removed. `maxTokens` is a whole number from 1 through the cascade — the component's own, `@Workflow({ defaults: { models: { maxTokens } } })`, `@Application({ defaults: { models: { maxTokens } } })` — and every model use of a workflow without one (an agent, a model router, arbiter or guardrail, a judge, a reranker, a reply interpreter, a PII policy's model, a compaction, the built-in file transcriber and redactor) is `[limits.max-tokens-required]`, naming the use; a value that is no whole number from 1 is `[limits.max-tokens-invalid]`. `@Memory({ compaction: { summaryMaxTokens } })` and `transcriptionMaxTokens` take `defaults.models.maxTokens` when left out (`DEFAULT_TRANSCRIPTION_MAX_TOKENS` is removed too); a decisions model needs none. Thinking is `Reasoning.off()` or `Reasoning.on({ budget: { tokens }, effort? })` with a whole budget from 1 — an effort alone, `"default"` and the effort strings of a profile's `thinking` are gone (`thinking` is `"none"`, `{ budgetTokens }` or a `Reasoning` value); a reasoning that leaves it to the model, or has no budget, is `[limits.reasoning-unbounded]`. A `@ModelProvider` with no `reasoning` is `Reasoning.off()` (a driver's default was `modelDecides()`). `ModelProviderRequest.maxTokens` is always a number. Only workflow-free `testUnit` / `testAgent` supply a default (1024) of their own. Migration: add `defaults: { models: { maxTokens: 4096 } }` to your `@Application`; replace `TokenLimit.ModelMax` with a number and `Reasoning.modelDecides()` with `Reasoning.off()`; give every `Reasoning.on` a `budget`.
- **A judge and an arbiter name the kind of model their code calls, and assembly checks it** (#1463): `JudgeModel` and `ArbiterModel` are removed. A code judge or arbiter that asks its own model injects `JudgeChatModel` / `ArbiterChatModel` (`invoke`, a chat model) or `JudgeDecisionModel` / `ArbiterDecisionModel` (`decide`, a decision model), so a call of the other kind does not compile. A provider of the other kind is `[model.incompatible-provider]` at `agboss check` and at assembly, naming the judge, the model and the provider's kind, instead of `ConfigError.ModelKind` on the first answer; the error stays as the run-time check for plain JavaScript and casts. A judge or arbiter that injects both tokens is `[judge.both-model-kinds]` / `[arbiter.both-model-kinds]`. `ModelSettings` of a judge in `AgentsConfig` carries the optional `kind`. Declarative judges and arbiters are unchanged. Migration: `deps: [JudgeModel]` becomes `deps: [JudgeChatModel]` (or `[JudgeDecisionModel]` where the class calls `decide`), likewise for `ArbiterModel`.
- **`--against` is a repeatable string option, the compatibility stage is wired into `agboss gate run`, and `AnalyseOptions.strict` is gone** (#1464): `agboss check --against <path>` takes one file or folder of `agboss describe --json` snapshots per option and repeats (`--against a.json --against dir/`); a snapshot path with no `--against` before it is a usage error (`usage.unexpected-argument`, exit `2`), as is `--against` with no value. `gates.yaml` names the same snapshots as `compatibility: { warnings: error, against: [snapshots/] }`, and `agboss gate run <trigger>` runs them between the language and `gate check`: an incompatible contract is exit `6`, `[federation.version-not-bumped]` (a warning of that layer) is exit `7` under `warnings: error`. `agboss gate check <trigger> --cassettes` checks the VCR cassettes once, without `cassettes: {}` in the policy. The `strict` option of `checkWorkflow` / `analyseWorkflow` (`AnalyseOptions`, internal) is removed: the analyser has one verdict (`errors`, `warnings`), and only the gate promotes a warning. Migration: pass each snapshot with its own `--against`; read `result.warnings` where `{ strict: true }` moved warnings into `errors`.
- **`agboss check` is the language, and the rest of what it did has a command of its own** (#1464, ADR-0039): three layers, each defined by what it reads, with one exit-code table so CI tells from the code alone which layer failed — `3` language, `6` compatibility, `7` project gate (`4` conflict and `5` quality keep their meaning; `8` is reserved for an eval a judge, a budget or a holdout blocked). `agboss check` is a pure function of the source: no `process.env`, no `.env`, no git, no network, no skills written; it fails on errors only. There is no migration script (clean slate): rewrite the calls.

  | 0.1.1                                                                    | 0.1.2                                                                                                                                   |
  | ------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
  | `agboss check --strict`                                                  | `agboss check`, and `language: { warnings: error }` in `gates.yaml` for `agboss gate run <trigger>` (a warning then ends with exit `7`) |
  | `agboss check --strict` for a required variable the process does not set | `agboss gate check <trigger>` (`[environment.missing-variable]`, exit `7`)                                                              |
  | `agboss check --models`                                                  | `agboss gate check <trigger> --models`                                                                                                  |
  | `agboss check --cassettes`                                               | `agboss gate check <trigger>` with `cassettes: {}` in `gates.yaml`, or `agboss gate check <trigger> --cassettes` once                   |
  | `agboss check --federation <snapshot…>`                                  | `agboss check --against <path>` (a repeatable string option: `--against a.json --against dir/`; exit `6`, not `3`)                      |
  | `agboss check --prompts`                                                 | `agboss check` (prompts were always checked)                                                                                            |
  | `agboss dev --strict`                                                    | `agboss dev`                                                                                                                            |
  | the skills synced by every `agboss check`                                | `agboss check --sync-only` (and `postinstall`)                                                                                          |
  | exit `3` "invalid project"                                               | exit `3` "language"                                                                                                                     |

  **Added** `agboss gate check <trigger>` and `agboss gate run <trigger>` over the new `gates.yaml` (`pull-request`, `protected`, `release`, `schedule`; unknown lines are an error), and `layer` / `exitCode` in `agboss explain <code>` and `agboss explain --list --json` (whose `codes` are objects now). `agboss check`'s `--json` result has `warnings` beside `problems`, and its report no longer says whether a variable is set. The stages of `gate run` that later waves bring (compatibility, supply-chain, tests, eval, build and attest) are named in `result.pending`, never silently passed.

- **An agent loop's checkpoint names its answer by variant, not by position** (#1465): `AgentLoopState.answeredWith` holds the names of the answer tools a value was answered with (`answer-draft-dto`), no longer their positions in the agent's answer list, so a checkpoint is read by a build that reordered or extended a `oneOf`. A checkpoint written by an earlier 0.1.2 development build is not read (no migration, decision 24). For the Upgrade Guide.
- **`ExecutionRecordRepository` has a build store** (#1465, store follow-up): `registerBuild`, `activateBuild`, `heartbeatBuild`, `retireInstance`, `liveBuilds`, `buildSequenceOf`, `findSnapshot`, `listSnapshots`, `stampExecution`, `executionBuild`, `strandedRoots`, `restingCounts` and `sweepSnapshots` and `listBuilds` (every build of an application by rank) are abstract: a store of your own, and the PostgreSQL, MongoDB and Redis stores, implement them (the contract cases are `execution-record-builds.cases.ts`, run by `storeConformance`); the in-memory and SQLite stores have them. The SQLite Turn tables gain migration 2 (the four build tables). A run paused or running under a build with no recorded build, or under another application name, keeps the 0.1.1 rule. `HoldReason` gains `NoCompatibleBuild`. The resume default changed with the guarantee that a prompt edit strands nobody: code that relied on `IncompatibleResume` after a prompt edit must say so in `onIncompatibleResume`. For the Upgrade Guide.
- **`agboss_config_versions`, `rememberConfig` and `configSnapshots` are gone** (#1465 part 2, clean slate, decision 33): the build store replaces them. `agboss_builds` keeps each workflow's `(version, configHash)` (`workflow_configs`), and `BuildStore.registerBuild` takes `workflowConfigs` and answers `drift` — the workflows whose version another build of the application registered with another config hash — which is where the warning "config … changed without a version bump" in `app.warnings` and the start log now comes from. `ExecutionRecordRepository.rememberConfig` and `configSnapshots`, `ConfigStore` and `ConfigSnapshot` are removed (`OriginalsStore` keeps `recentOriginals`); a store of your own, and PostgreSQL, MongoDB and Redis, drop them and implement `workflowConfigs` / `drift` on the build store. A workflow started on its own (no application) registers no build and no longer warns. 0.1.1 data is not migrated. For the Upgrade Guide. New public names: `BuildDrift`, `BuildWorkflowConfig`; `BuildRegistration` gains the required `workflowConfigs`, `RegisteredBuild` the `drift`.
- **The project policy surface is a fail-closed digest of the project's files, with no JavaScript parsed** (#1466, ADR-0038, decision 113): the surface's parts are now `policy` (the parsed `gates.yaml`), `signature` and one `file:<path>` part per file of the project, each the sha256 of its raw bytes (no line-ending normalisation). Everything outside `src/**`, `tests/**`, `eval-suites/**`, the trust files (`signers.jsonl`, `eval/approvals.jsonl`, `eval/labels/**`, and the paths of `--ledger`, `--signers`, `--baseline-dir`) and the ephemeral (`.git`, `node_modules`, `.agboss`, the build output folder, `coverage`, untracked `.env`/`.env.local`/`.env.*.local`, cassettes) is in: `vitest.config.*`, `vite.config.*`, `tsconfig*.json`, `eslint.config.*`, `package.json`, the lockfile, `scripts/**`, `.github/**`. The files are those `git ls-files --cached --others --exclude-standard` lists (a sanitised `PATH` and environment, an absolute `git`); outside git a walk with the same exclusions. A symbolic link in the area, and a tracked file under `node_modules`, `.agboss`, the build output or `coverage`, fail closed (`eval.surface-uncanonical`). `gates.yaml` takes `policy: { exclude?, include? }` (path patterns of names, `*` and `**`; changing them needs the project-policy signature; `gates.yaml` itself is never excludable). `agboss eval review` and `agboss eval surfaces --policy` show the exact changed paths. Removed: the parts `scripts`, `runnerConfig` and `compiler` of the project policy and the static reader of test-runner configs (`runner-config-*`); `ProjectPolicyEvidence` is now `{ policy?, files?, signatureLevel? }`. Every project policy signed before this change is stale and needs one new signature. A helper the runner loads (`setupFiles`) must live outside `tests/` or be named in `policy.include`.
  Runner and bundler configs (`vitest.config.*`, `vitest.workspace.*`, `vite.config.*`, `eslint.config.*`, `tsconfig*.json`) are in wherever they are, even under `src/**` or `tests/**`. A tracked `.env`, `.env.local` or `.env.*.local` fails closed. In git, the files directly in each folder above the project up to the git top-level are in as `file:../x` (outside git the scan stops at the project root). The options `--ledger`, `--signers` and `--baseline-dir` no longer exclude anything from the area: a non-default location is declared in `policy.exclude`, which refuses patterns taking out `gates.yaml`, `.github`, `scripts`, `package.json` or a lockfile. `eval surfaces --policy` and `gate check` warn that setup files under `tests/` are not protected while a runner config exists and `policy.include` is absent.
- **One variable pins the registry's checkpoint** (#1467, #1466, ADR-0038, decision 111): `AGBOSS_SIGNERS_MINIMUM_SEQUENCE` and `AGBOSS_SIGNERS_HEAD` are gone; the checkpoint is `AGBOSS_SIGNERS_CHECKPOINT=<seq>:<recordHash>` (`agboss signers init` and `agboss signers pin` print it), so the sequence and the hash of its record can no longer be pinned apart. A value that is not that shape (empty, `5x:…`, a short or upper-case hash) pins nothing and fails closed. `agboss start` and the gate read the same variable. In the gate workflow template, step 1 runs `./node_modules/.bin/agboss` (never `npx`, which could go to the network) and step 2 installs with `npm ci --ignore-scripts`. Upgrade: replace the two repository variables with `AGBOSS_SIGNERS_CHECKPOINT`.
- **The static source digest of an approval no longer has the holes an adversarial review found** (#1467, ADR-0038, decision 117). A file that enters a closure of a case, a suite's policy or a judge now enters whole: a variable's initialiser, a class with a decorator or a static block, an enum, a namespace, `export … from`, `export *` and an import none of whose names is used all run when it loads, and are part of the digest. A suite file is one strict shape: TypeScript (`.js` and `.mjs` are `eval.source-digest-incomplete`), at least one `@EvalSuite` class, every suite class exported where it is declared (the `export` is part of the policy text), nothing else exported (no `export const`, re-export or `export *`), and `EvalSuite(…)` only as a decorator. Where the compiler and the runtime may resolve an import differently the closure is incomplete: a `package.json` under the project's root, a `#` import through an `imports` map with a `types` condition, a bare specifier that lands in the project's own source with no `paths` entry, a `./x.js` that stands beside its `x.ts` or is JavaScript only, a URL. A component class used as more than a name in a case, a judge or a suite's policy (`Tool.validate(x)`, `Agent.EXPECTED`, `new Agent()`) is incomplete — a bare class is allowed in a slot (`start`, `agent`, `target`, `tool`, `judges`…), as an argument of a framework helper and in a type. A closure is incomplete (`ambient-io`) when it reaches, by default, any Node built-in but the pure ones (`path`, `url`, `util`, `assert`, `events`, `buffer`, `crypto`…), a known HTTP client, `process`, `Reflect`, `eval`, `new Function`, `fetch` and the network globals, or a global object other than to read a safe property. A bare class is a slot only by its place in the options of an `@EvalSuite` or `@Judge`, and an `@EvalSuite` class outside a suite file is a problem. A path import that leaves the project's root, and a tsconfig that sets `paths`, `baseUrl`, `moduleSuffixes`, `customConditions` or `rootDirs`, are incomplete; the framework's own fixtures name their shared code `@agboss/fixtures/…` (a vitest alias and a tsconfig path). The analyzer reads the project's own `tsconfig.json` only (none above the checkout, none at the root is incomplete), refuses more than 500 suite files, 5000 cases of a suite or 3000 files, and turns a crash on a tree nested too deep into a problem of the gate (exit 7). The gate workflow template has a `timeout-minutes`, a `cache-dependency-path`, and `--base` pinned to the pull request's base commit, fetched into the checkout from the trusted one. Upgrade: a project needs a `tsconfig.json` at its root, and an approval whose digest changes is stale once — run `agboss eval approve`.
- **An approval of a case, a suite's policy or a judge binds two hashes, so the gate of a pull request can check it with none of the pull request's code run** (#1467, #1466, ADR-0038, decision 117). `ApprovalLedgerEntry` has a signed `sourceDigest` beside `surfaceHash` for those three kinds — the digest of their TypeScript source read as text, with the closure of what it refers to and the data files it names (cassettes, judge prompt files and fixtures, `fileFrom` attachments) — and `recordIdOf` and the batch signature cover both. `eval approve` signs both and refuses (`eval.source-digest-incomplete`) an item whose digest the analyzer cannot vouch for; `eval review` and the full `gate check` hold an item to both (a source change is stale, `its source code changed`); `gate check --pr` computes only the source digest, statically, and compares it with the active heads, fails on a fork of any item (a baseline's waivers included), and no longer leaves the approvals of cases, suites and judges to the pull request's own run. A reference to a component class other than `@EvalSuite` and `@Injectable` is an opaque marker in the digest, so a fix in the code under test re-signs no suite; a case written out in the source has a digest of its own, a suite whose cases are computed gives every case the digest of the whole class, and a dataset (`casesFrom`) is refused until #888 digests its records. The shared analyzer has `closureOfNodes` and the `opaque` option of `closureOfStatement`; `deriveStates` takes `compare: "source"`, `CurrentItem.sourceDigest`, and `forkFindingsOf` and `evalSuiteFilesOf` are internal. The gate workflow template and ADR-0038 say what the repository must require so the workflow file cannot be edited away (a ruleset with a required workflow, or branch protection with CODEOWNERS on `.github/**`). Upgrade: every existing approval of a case, a suite's policy or a judge is stale once — run `agboss eval approve` (one touch) to sign them again with both hashes.
- **The trust model after the spec review** (#1467, #1466, ADR-0038, decisions 92, 93 and 97). A `revoke` record now pins a `ledgerCutoffDigest` — for the revoked key and, in `coRevokedCutoffs`, for each key it revokes with it — and a batch the revoked key signs after it is refused (`[eval.approval-signer-revoked]`) before the chains are read, whatever date it carries: a compromised key can no longer push an honest approver's head out by naming it as the one it replaces; a revocation with no cutoff refuses every batch of its key. The timestamp rule is gone. The registry carries the hardware ratchet in its signed chain: a hardware first key, or a `require-hardware` record (`agboss signers require-hardware --key <approver>`, signed with the touch once no software approver is active, pinning the ledger's batches as `ledgerCutoffDigest`), asks the touch of a hardware key for every later record and batch and refuses a software approver added after it (`[signers.approver-not-hardware]`, `[signers.hardware-ratchet-invalid]`, `[signers.hardware-cutoff-missing]`); `gates.yaml` can raise the level, never lower it. An entry that carries `parts` is refused unless they give its `surfaceHash` (`[eval.approval-parts-mismatch]`). A function's source digest reads a platform's line ending as one. The test runner's configuration is followed through every relative import to its end (no depth cap), and a module loaded by a computed name (`import(expr)`, `require(expr)`) is refused (`[eval.surface-uncanonical]`). `agboss gate check` and `gate run` now hold the approvals (exit 7): the registry against its pin, the ledger against the registry, every protected surface against its approval, and — with `--base <ref>` — the ledger against the base branch's, where the project signs (`signers.jsonl`, `AGBOSS_SIGNERS_ROOT`) or has a baseline on disk or on the base branch; `eval review` reads the same baseline for `hasBaseline`. `eval surfaces` assembles the application without the idempotency and PII secrets. `signing.mode` of `gates.yaml` accepts `hardware`, `ssh-key` and `none`. A registry that began with a hardware key and a ledger that holds a software approver's batch are refused: re-sign with a hardware key or start the registry with `agboss signers init`. No migration of 0.1.1 files.
- **`ApprovalRecord.by` names no person** (#1471, #1453 decisions 85 and 118): for a delegate pause the decision's `by` is the fixed label `"an approver"` (the thread's owner for an owner's pause, the channel's name for a decision a channel made at once), never `actor.id`. The actor's id lives only in the pause's own records (`PauseRecord.answer.actor`, the trail, the answer log and the history's `pauses[]`), where an anonymisation reaches it; it no longer enters `AgentLoopState.approvals` or `messages`, the checkpoints or the model's prompt (`approved by an approver and DONE`). For the Upgrade Guide: read the answerer from the pause's records, not from `ApprovalRecord.by`.
- **An erasure reaches every tree of its selector, and a claim is checked against the tree's fence row** (#1471, ADR-0037; the security review of part 1): the fence row of a root is born with its execution id, keys or none, and `markErased(tree)` records the `ownerId` and `threadId` a tree is known by where its row has none. The trees of an owner or a thread are those whose fence row carries the key and — through `reachOfScope` of the record store — the runs its thread and turn tables tie to it, so a tree claimed before its owner or thread was known (a thread minted later, an A2A task fenced unstarted) is erased and keeps its keys; a thread an owner holds that no tree carries goes with the owner; a tree no key and no record reaches is counted in `report.trees.notSelected` with a notice (only a tenant erasure reaches it). `claimExecutionId` refuses a start when the keys it is given OR the keys of the root's fence row are blocked (`ErasureInProgressError`), and every claim of an erased tree with `ExecutionError.Erased`. `DataKey.Root` is the column that holds the root execution id; `DataKey.Execution` is any execution of a tree (a child, an attempt), resolved from `execution_ids.root_execution_id` before an erasure selects by it. The SQLite schema is version 105. Breaking for a lease store written outside the core: `markErased` takes the keys, and the store keeps `root_execution_id` with each claimed id; for a record store: `reachOfScope` (optional). For the Upgrade Guide.
- **The lease store keeps the state of an erasure, and a claim carries its keys** (#1471, ADR-0037): `ExecutionLeaseRepository` has `openErasure`, `erasureJobOf`, `unfinishedErasures`, `claimErasure`, `saveErasureState`, `finishErasure`, `treesOfScope` and `markErased`; `claimExecutionId` takes the tree's `ownerId`, `threadId` and (for a child) `rootExecutionId`, records them on the tree's `agboss_tree_fences` row (new columns `owner_id`, `thread_id`, indexed) and is refused with `ExecutionError.ErasureInProgress` (`execution.erasure-in-progress`) while an unfinished erasure blocks the tenant, owner or thread, in the claim's own transaction. A job names an actor only by the one-way hash of its id. In-memory and SQLite stores; the SQLite schema is version 103 and a file of an earlier build is refused and must be recreated. Breaking for a lease store written outside the core: implement the eight methods (the PostgreSQL, MongoDB and Redis stores follow). For the Upgrade Guide.
- **A tree's fence row is born by a claim that carries a key** (#1471): a root claimed with neither owner nor thread (its thread id is minted afterwards) keeps its execution id in `execution_ids` and writes no `agboss_tree_fences` row, so a refused or exhausted minted thread id leaves no tree row; the claim that names the thread births it. A tenant erasure reads the tenant's roots from `execution_ids` as well as from the fence rows, so a tree with no row (a crash between the first claim and the thread-bound claim) is still found and marked erased. A lease store written outside the core: write the fence row only for a claim with `ownerId` or `threadId`, and let `treesOfScope` of a tenant scope also return the roots of `execution_ids` that have no fence row.
- **`PausedExecutionRepository` has the poll of a pause** (#1492, store follow-up): `markSentByTenantIdAndPauseId(tenantId, pauseId, recipients, externalRef?, nextPollAt?)` schedules the first poll of a pending pause in the write that marks it sent; `findDuePolls(at, limit, after?)`, `claimPoll(tenantId, pauseId, now, claimUntil, claimToken)`, `reschedulePoll(tenantId, pauseId, claimToken, schedule)`, `releasePoll(tenantId, pauseId, claimToken)` and `resolveOnPollByTenantIdAndPauseId(tenantId, pauseId, answer, at, recipients, claimToken)` are abstract: a store of your own, and the PostgreSQL, MongoDB and Redis stores, implement them (the contract cases are `paused-execution-poll.cases.ts`, run by `storeConformance`; the in-memory and SQLite stores have them). `PauseRecord` gains `nextPollAt`, `pollClaimedUntil`, `pollClaimToken`, `pollAttempts`, `pollConsecutiveFailures` and `lastPolledAt` (timer metadata, no personal data) and `PauseResolution` gains `DecidedOnPoll` (`"decided-on-poll"`). The SQLite `pauses` table gains the columns `next_poll_at` and `poll_claimed_until` and a partial index of the pending due polls (no migration of a 0.1.1 database, decision 24); a store keeps `(next_poll_at, tenant_id, pause_id)` indexed for pending pauses with a poll due, and a replacement of a reassigned pause starts with none of the six fields. For the Upgrade Guide.
- **The CLI describes itself and fails in data, for the agents that operate it** (#1494, #1453 decision 78): every command is a `CommandSpec` whose type requires a `category`, a `description`, copyable `examples`, `layer`, `cost`, `network`, `mutates`, `interactive`, `humanOnly?`, `exitCodes`, `environmentVariables?` and `seeAlso?`. `agboss help` lists the commands under five groups, `agboss help <domain>` (`eval`, `gate`, …) the verbs by group, `agboss help <command>` everything about one, and `agboss help --json` (`result: { versions, commands }`) the same as one schema, offline. `OptionSpec` gains `multiple` and `choices`: a repeated option keeps every value, a value outside the list is `usage.option-value` naming the closest (`--mode stabilty` → `stability`), and a mistyped flag, command or subcommand names the closest too. `--quiet` is a common option: no progress or diagnostic line on stderr. `Envelope.error` is `{ code, exitCode, message, hint?, nextCommand?, humanActionRequired?, explainCommand?, details? }` (`schema` stays 1). `agboss explain --list --json` lists every code a command can end with (the failures of the commands — `usage.*`, `eval.*`, `gate.*` … — beside the language rules and the runtime errors), each with `kind`, `layer` (now also `usage`, `conflict`, `quality`, `eval-blocked`, `internal`) and `exitCode`; the eval, prompt and DTO rule codes the catalog lacked are in it. A command that needs a hardware key (`eval approve`, `eval deprecate`, `signers init|add|retire|revoke`) stops at once where nobody can touch one with `usage.human-touch-required`, `humanActionRequired: true` and the command to hand over; `holds lift|cancel` without `--dry-run` or `--yes` is `usage.confirmation-required` (it was `usage.missing-argument`). Lists are bounded: `eval review --list` and `holds list` result `truncated` and `nextCursor` (`eval review --list`: `items`, `totalCount`, `nextCursor` — it was `next`), `agboss describe --output <file>` keeps a large description out of the terminal.

  Migration: read `error.code` and `error.exitCode` of the envelope, not its message; `next` of `eval review --list` is `nextCursor`; `holds lift|cancel` confirmation failures have the code `usage.confirmation-required`.

### Changed

- **The README lists `@agboss/langfuse` among the packages of the release** (#691): the 0.1.1 train has six packages, not five, and the tracing adapter was missing from the table. No API change.
- **The README opens with a short definition, a capability table, the package table and an FAQ** (#691): what HarnessDSL is, what AGBoss gives you, which five packages exist and how it relates to LangGraph, in plain sentences an agent or a developer can quote. No API change.
- **The `configHash` of a node's eval report is the node's source digest** (#862, #1466): `agboss eval run` on a suite of one node (`@EvalSuite({ target })`) puts the digest of the node's source with the closure of the project symbols it uses in `configHash`, in place of the hash of its kind and name — so a baseline and a cache bind to the code that ran, not to its name. The CLI's analyzer computes it and passes it in (`NodeRunOptions.componentDigest`, internal); a run given none (a programmatic one) keeps the kind-and-name hash.
- **An `@EvalSuite` can evaluate one agent or router alone, and every variant of a case declares the relation its run has to the case's** (#862): `@EvalSuite({ target: SomeAgent | SomeRouter, cases })` runs the node with no workflow around it and no store of the application opened (`testAgent` / `testModule` underneath, a module of its own for each run), wired in a workflow or not; `tenant` / `execution` on the suite are the defaults of every case that gives none; the cases' `given: { tools, mcp, rag, a2a, now }` answer the node's boundaries and `expected: { route | output }` says what it must give; `toolEvalMode` (`ToolEvalMode.Mock` by default, `Cassette` with a `*.tool-cassette.json`, `Sandbox`, `Live` — a repeat of a live run only for `"read-only"` tools) never lets a repeated run repeat a real side effect silently, and a tool nothing answers for fails the run (`eval.boundary-unstubbed`). `agboss eval run` finds suites in `eval-suites/` at the project's root as well as under the application's folder, and runs a node suite without building the application. **Breaking:** `variants` are no longer bare turns assumed to behave like the case — each is `variant(input, relation)` with `relation` one of `sameRoute()`, `sameDecision()`, `mustClarify()`, `expectedRoute(Node)`, `expectedFinish(Finish)`, `customRelation(fn)`; the check `metamorphic` no longer asks for the same tool classes and the case's `tools.required` again, it checks the declared relation, and a case's `caseHash` covers the relations. Run results keep a non-gating `observed` (`status`, `finish`, `route`, `decision`, `tools`) and a node run's report names its `target`. New names: `variant`, `EvalVariant`, `VariantRelation` and its six constructors, `VariantRelationKind`, `EvalObserved`, `ToolEvalMode`, `EvalGiven`, `EvalNodeExpected`, `EvalNodeSuiteOptions`, `EvalSuiteCommon`; rules `eval.start-or-target`, `eval.unknown-target`, `eval.target-judges-unsupported`, `eval.node-only-field`, `eval.tool-eval-mode-options`, `eval.live-repeats-effect`, `eval.relation-not-applicable`, `eval.expected-not-applicable`; `testAgent` / `testModule` gain `ready()`. **Upgrade guide:** write the relation each of your variants should have — `sameDecision()` for a paraphrase.
- **A project's `.env` can no longer redirect traffic or the clock, and a gate or CI run reads none** (#863, spec decision 105): the variables a `.env` may not set now include `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY`, `SSL_CERT_FILE`, `SSL_CERT_DIR` and `TZ` (a committed `.env` could point a pull request's run at a man-in-the-middle proxy or another certificate authority). `agboss gate …` and any command run with a CI variable set in the process's own environment read no project `.env` at all: in CI the whole environment is the runner's. A person's own commands keep the day-0 `.env`.
- **The baseline is a timestamp-free v3 file with a `core` and a `full` section, a ratchet and waivers; a run is gated by cohorts and Pareto budgets** (#864, part 2): `--save-baseline` writes `agboss.eval-baseline` `schemaVersion: 3` — JSON of a fixed key order, no timestamp — with two sections, each with the surface hashes it was measured against (#1466), its cases (tier, cohorts, pass rates, cost / tokens / latency / retry rate per run) and its anchor. `--tier core --save-baseline` writes the `core` section only and leaves `full` as it was (`pendingRescore` once the suite's policy or a judge moved). A save is refused when the ledger holds the run's surfaces against it — stale, orphaned, forked, unsigned (`eval.baseline-unsigned`, exit 7) — when it would make the baseline worse than the last signed anchor by more than the suite's `ratchetNoiseFloor` (default 3 % cost, 3 % tokens, 15 % latency over the cases the file and the run share; none at all on a discrete metric or the retry rate) unless a signed `ChangeKind.Waiver` records it (`eval.baseline-loosened`, 7), and while an expired waiver's loosening is still in the baseline (`eval.waiver-expired`, 7). New: `EvalCase.tier` (`EvalTier.Core` default, `Full`), `tags`, `isInvariant`; `@EvalSuite({ slices, sliceTolerance, pareto, ratchetNoiseFloor })`; `agboss eval run --tier <core|full>`; against a baseline a cohort whose pass rate fell past its tolerance (`eval.slice-regressed`) or a Pareto budget that is over (`eval.pareto-regressed`) is exit 5 like a regressed case; rules `[eval.tier-invalid]`, `[eval.slice-invalid]`, `[eval.slice-empty]`, `[eval.tolerance-invalid]`, `[eval.pareto-invalid]`, `[eval.pareto-token-twin]`, `[eval.ratchet-floor-invalid]`; `EvalCaseReport.tier` / `cohorts` / `isInvariant` / `metrics`, `EvalRunReport.tier` / `policy`, `EvalRunComparison.slices` / `pareto` (and `startedAt` is optional: a baseline keeps no time); `agboss eval show` reads a baseline as its table and `agboss hub` reads it by its marker and skips the other JSON of a folder it scans. **Breaking:** a compact baseline of the earlier shape (flat `cases`) is not read; re-save it.

  A run compared with a compact baseline now also says, as a warning, when the baseline's section was measured against other surfaces than there are now (`[eval.surface-mismatch]`) and what the ledger holds against them (#1466, #1467): it only tells, `--save-baseline` blocks on the same findings.

- **pass^k may be `"unknown"` too, and `runs` is checked when the suite is assembled** (#864): `passAtK` and `passHatK` of a case are one type, `EvalPassOutcome` (`boolean | "unknown"`, replacing `EvalPassAtK`). After a failed run pass^k is `false` whatever was skipped; with no failure and runs skipped (the budget ended the case, `EvalStopReason.BudgetExceeded`) pass^k is `"unknown"`, and pass@k is `true` when a run passed, else `"unknown"` — never a false `true` or a false `false`. `compareEvalRuns` never reports `Regressed` or `Improved` from or to an `"unknown"`; the summary counts `passHatKUnknown`. **Breaking:** `EvalCaseReport.passHatK` and the compact baseline's `passHatK` are `boolean | "unknown"`, `EvalPassAtK` is gone. New rule `[eval.runs-invalid]`: `@EvalSuite({ runs })` is a whole number from 1.
- **`agboss eval run` runs every suite, runs cases at once, stops at a limit, and a baseline gates by default** (#864, part 2): `--all` runs every suite of the application on one build of it, each suite against its own baseline; `--concurrency <n>` runs up to _n_ cases at once, each on a worker of its own (`worker-1` … `worker-n`, the `workerId` of `beforeAttempt` / `afterAttempt`), with one pool across the suites; `--max-spend <usd>` and `--max-tokens <n>` are one limit for the whole run, counted by the suite-wide atomic meter of #884 — once reached the runs left are skipped (pass@k and pass^k `"unknown"`) and the run exits 8 (`eval.budget-exceeded`), saving no baseline. A suite's baseline is `eval-suites/baselines/<suite>[.<profile>].baseline.json` (`--baseline-dir`), and when it exists the run is compared with it by default: a regression is exit 5. `--no-baseline` skips it, `--baseline <file>` names one file, `--save-baseline [<file>]` writes the suite's own, refused for a run cut short by a limit or with a case that did not pass every run (`eval.baseline-broken`). New exit codes 7 (project gate) and 8 (eval blocked) in the CLI. **Breaking:** `--fail-on-regression` is gone (a baseline always gates), `--save-baseline` is no longer required to name a file. New core API: `EvalRunOptions.concurrency`, `.workers` and `.meter`, `EvalWorkers`.
- **`agboss eval run` has two modes: the fast gate stops a case at its first failure, the stability measurement runs everything planned** (#864): `--mode fast-gate` (the default) ends a case's `1..k` runs at the first failed run, skips the variants of a failed case (under any cascade) and the variants after the first one that breaks its relation; `--mode stability` runs every planned run and variant. A case reports `planned`, `executed`, `passed`, `failed`, `skipped` and `stopReason` apart, and a skipped run is never a pass or a failure: with no run passed and some skipped, `passAtK` is `"unknown"` (never counted as improved or unstable in a comparison, a neutral badge in the HTML report, `unknown` in the table), the summary counts `passAtKUnknown`, `plannedRuns`, `executedRuns` and `skippedRuns`. `--runs` is optional: the suite's new `runs` option, else 1 (3 in the stability measurement); `--metamorphic` is on by default in the stability measurement and `--no-metamorphic` turns it off. `runEvalSuite` takes `mode`. **Breaking:** run artifact `schemaVersion` 6 (a case's `runs` is `planned` / `executed`, the report has `mode`, `EvalCasePasses` is `{ passed, executed, planned }`) and compact baseline `schemaVersion` 3 — an older file is re-run, not converted; a run that used to run every `--runs` now stops at the first failure unless it passes `--mode stability`. New names: `EvalRunMode` (`FastGate`, `StabilityMeasurement`), `EvalStopReason`, `EvalPassAtK`, `EvalSuiteOptions.runs`, `RunEvalSuiteOptions.mode`.
- **A regression is told from a suspected provider drift and from an inconclusive run** (#866, decision 126): an unchanged workflow hash with a lower pass rate is no proof that the provider moved — variance, a live tool, a knowledge base or a judge give the same symptom. When a case regressed against `--baseline`, `EvalRunComparison.drift` (`EvalDriftAssessment`) says one of three things: `suspected-provider-drift` (what the run ran on — `configHash`, models, judges — is unchanged and the candidate's 95 % Wilson interval of `passed / executed` lies wholly under the baseline's, or two or more regressed suites of `eval run --all` call the same `provider/model`), `inconclusive` (fewer than `driftMinSamples` executed runs on either side, overlapping intervals, or a judge that is not reliable) or `RegressionDetected` (what it ran on changed). There is no confirmed drift: that needs the canaries of #1479. The finding carries its `sampleCount`, `confidenceLevel`, `intervals`, `reason`, `correlatedProviders` and `unpinnedDependencies` — the explanations still open (`model-alias`, `rag`, `live-tool`, `live-mcp`, `live-a2a`, `live-action`, `live-channel`) — and is printed under the comparison table; it changes no exit code (a regression stays 5). **Breaking:** `FailureAttribution.ProviderDrift` (`"provider-drift"`) is now `FailureAttribution.SuspectedProviderDrift` (`"suspected-provider-drift"`) and there is a new `FailureAttribution.Inconclusive` (`"inconclusive"`); a failed approved case with an unchanged manifest carries the classifier's finding as its attribution, and none without a baseline to compare with. New: `@EvalSuite({ driftMinSamples })` (a whole number from 5, the default; part of the suite's protected policy, so changing it is a change to sign; `[eval.drift-min-samples-invalid]`), `EvalRunPolicy.driftMinSamples`. New names in `@agboss/core/eval`: `DriftClassification`, `EvalDriftAssessment`, `UnpinnedDependency`, `UnpinnedKind`, `CorrelatedProvider`, `DriftReason`, `PassRateInterval`, `EvalRunComparison.drift`; in `@agboss/core/internal`: `classifyRegression`, `driftOfCase`, `driftOfComparison`, `correlatedProvidersOf`, `unpinnedDependenciesOf`, `wilsonInterval`, `DEFAULT_DRIFT_MIN_SAMPLES`; `FailureFacts.providerDrift` is `FailureFacts.drift`. `agboss gate run <trigger> --json` carries `result.drift` (each suite's finding, where a case regressed) and `gates.<trigger>.eval.driftMinSamples` (a whole number from 5) is a floor over each suite's own minimum.
- **`agboss eval ui` saves a run as a draft, not a golden case; `--case`, `--item`, `--fixture` and `--judge` repeat; `eval deprecate --tag`** (#870, decision 100): the _Save as golden case_ button is gone with its `ui/golden-*` modules and its read of the execution history — each run now has _Save as draft_, which writes what the run observed (tools, route, answer; no input, no expectation) into the suite's `<suite>.eval-drafts.json` from the report alone (`EvalDraftSource.Run`, `draftOfRun`, `withDraft`; internal). A draft gates nothing; it becomes a case by being written into the suite's `cases` and signed (`eval approve --case`). `eval approve --case a --case b` (and `--item`, `--fixture`) and `eval deprecate --case/--judge/--tag` take repeated flags, each also a comma list; `eval deprecate --tag <tag>` retires the cases of `--suite` in that cohort (a bare word is `tag:<word>`; a tag no case carries is a usage error). The ledger's findings in `eval review` now use whether the project has a baseline (any `<suite>.baseline.json` in `--baseline-dir`, default `eval-suites/baselines`), not a constant `false`.
- **Fixtures nobody approved are the project gate's layer, and a local run reuses a reliable Judge Gate verdict for 24 hours** (#871, decision 96): `eval run` on a model judge without approved fixtures now ends with exit **7** (`gate`) under the check's own code `judge.unapproved-fixtures` (it was exit 8, `eval.judge-unapproved-fixtures`): one code, one layer, one exit code; an unreliable or inconclusive judge stays exit 8 (`eval.judge-unreliable`, `eval.judge-inconclusive`). Where neither `--judge-gate-ttl` nor `gates.yaml` names a `judgeGateTtl`, a person's own local run (`--trigger local` on a terminal) reuses a reliable verdict for 24 hours, so a repeat costs $0; every other run (CI, `pull-request`, `protected`, `release`, `schedule`) reads no cache.
- **The framework's time is two clocks: the business one and the runtime's** (#884): `Clock` and `SystemClock` are unchanged, but an instance can now run its pauses, budgets and history on one clock and its leases, rate limits and waits on another. The **runtime clock** (`Infrastructure.clock`, `AppDeps.clock`, the new token `RUNTIME_CLOCK` of `@agboss/core/stores`) is what leases and their holders' fences, the provider gate, rate limits, the circuit breaker, 429 cooldowns, every timeout, retry backoff and the recovery sweep read. The **business clock** (`Infrastructure.businessClock`, `AppDeps.businessClock`, `InstanceSeams.businessClock`, `businessClockOf`) is what a component that injects `Clock` gets, and what pauses are asked, answered and expire on (including the timers' expiry, reminder and resend looks), the budgets' day and month windows, the execution history's times and the framework log are stamped by. In production and under `testWith` there is one clock (`businessClock` absent = `clock`), so nothing changes there; an eval attempt can pin the business clock (`attemptChangeOf(base, suite, { now })`) and jump it without expiring a lease or moving a provider's rate-limit window. Each attempt of an eval also mints its own sequential ids (`thread-1`, `execution-1`). **Store follow-up:** the in-memory and SQLite rate-limit and child-queue stores inject `RUNTIME_CLOCK` in place of `Clock`; `@agboss/postgres`, `@agboss/mongodb` and `@agboss/redis` should do the same for their `RateLimitRepository` and `ChildExecutionQueueRepository` (until then they read the business clock, which is the runtime's everywhere but in an eval attempt). Not yet on the business clock: `WorkingCalendar` and `@Memory({ ttl })` / `retention.idleThreadTtl` read the clock their store was given (the business one through `Clock`).
- **Every attempt of `agboss eval run` runs on an instance of its own** (#884): each run of a case and each variant of it is built on fresh in-memory stores — the cost ledger, the execution records and history, the leases, pauses and checkpoints, the fenced effects, the child queue, the audit log and the A2A rows — and, when the application has an `@ObjectStorage`, a fresh `InMemoryObjectDriver`; the application's `@DatabaseStorage` / `@ClusterStorage` drivers are never opened (a suite on PostgreSQL, MongoDB or Redis storage needs none of them), its `piiSecret` and `idempotencySecret` are inherited, and a suite with no `piiSecret` tokenizes under a fixed key of its own. A `$2` day budget no longer trips across cases, sequential ids no longer collide across `1..k`, and nothing a run does reaches the durable history. A provider's `RateLimitPolicy` (RPM / TPM windows, 429 cooldowns, the breaker) stays one for the whole suite. `EvalAttempt` is `{ case, run, variant?, workerId, attemptId }` (`attemptId` is `<suite>/<case>/<run>[/v<variant>]`, the same on every run), `beforeAttempt` / `afterAttempt` also run around each variant. A run is stopped by a suite-wide atomic meter: `runEvalSuite` / `runSuiteOn` / `runNodeSuite` take `maxSpendUsd` and `maxTokens`; once one is reached no attempt starts, the runs left are skipped (`EvalStopReason.BudgetExceeded`, their pass@k and pass^k `"unknown"`) and the artifact's `budget` (`EvalBudgetReport`: limits, spent, `exceeded: EvalBudgetLimit`) says which limit stopped it; a run result carries `executionTokens`. **Breaking:** a suite no longer leaves its rows in the application it was given — `runSuiteOn` reads nothing back from it; `isolateAttempts: false` restores one shared instance. The CLI flags `--max-spend` / `--max-tokens` and `--concurrency` are #864's. New names: `EvalBudget`, `EvalBudgetReport`, `EvalBudgetLimit`, `EvalAttempt.variant` / `workerId` / `attemptId`, `EvalRunOptions.maxSpendUsd` / `maxTokens` / `isolateAttempts`, `EvalRunReport.budget`, `EvalRunResult.executionTokens`, `BuiltApplication.rebuild`, `builtForEvalOf` (`@agboss/core/internal`).
- **`--max-tokens` counts what `--max-spend` counts** (#884, spec decision 95): the suite's spend meter charges a run's own turns, each model `@Judge`'s calls and each metamorphic variant's turns — the same calls `totalUsd` adds up — so a suite with judges and variants can no longer use five to ten times its token limit. An `EvalCheckResult` carries `spentTokens` beside `spentUsd` (a model judge's, the variants'; stored reports read it back).
- **An eval attempt has a virtual worker, its own wake-up hints, and a retention sweep on the business time** (#884, decisions 54 and 61): each attempt (a run, a variant) is one instance with in-memory stores and now a second, virtual worker inside it, claiming as another instance, so a child with `ChildPlacement.OtherWorker` — which never runs on its launcher — finds a worker to claim it, and an `IsolatedWorker` child is run in place: nothing is forked, no fork entry or shared queue is needed (`[application.isolated-worker-invalid]` does not apply to an eval build) and no temporary database file is made. `remoteChildSignals` (the wake-up hints between claimers, parents and children) are the attempt's own inside it (`inOwnChildSignals`), so with `--concurrency` above 1 a child queued in one attempt never wakes another's workers; outside an attempt they are the process's, as before. `[eval.live-repeats-effect]` of a node suite in `ToolEvalMode.Live` now reads the effects a tool reaches (#1459): a tool that says `read-only` and reaches an A2A agent, an MCP server or a service that writes — or says nothing of what it does — is not repeated live. The retention sweep (the retentions of pauses, histories, audit rows and ledger entries, and the idle threads' `@Memory({ ttl })`) cuts off on the business clock its rows are stamped with, and a working calendar's own timeout runs on the runtime's clock (`CalendarSite.timer`) while the time it counts from stays the business's: a business time an attempt pins or jumps never holds a hung calendar for good. New: `InMemoryChildExecutionQueueRepository.asWorker`, `InstanceSeams.virtualWorker`, `ApplicationAssembly.hasVirtualWorker` (internal).
- **`SqliteFtsRagSource` gives every passage an `id`, `<source>#<chunkIndex>`** (#887, decision 87): the chunk's index in its document from 0, kept in the index (`FTS_SCHEMA_VERSION` 2 → 3; an index of version 2 is derived data and is rebuilt on its next retrieval, never migrated) and not dependent on SQLite's row id — so an eval case's `requiredDocIds` / `forbiddenDocIds` work on the built-in source as it is. `RagCallRecord.turnIndex` is documented: the index of the current turn relative to the `history[]` window the judge or agent is handed.
- **The records of a `casesFrom` dataset are digested by the gate of a pull request** (#888, #1467, #1466, ADR-0038, decision 117 rule 3). A suite that names its cases with `casesFrom: "<path>"` (or a list of literal paths; JSONL, or YAML as one sequence of records) no longer makes `gate check --pr` and `eval approve` refuse with `eval.source-digest-incomplete`: the file is read as data, never loaded (no symbolic link, nothing outside the project, no YAML alias, tag or duplicate key), and each record is a case `case:<suite>/<name>` with a digest of its own — its canonical JSON text, the files it names with `fileFrom`, the suite's cassettes. A row changed, removed or added is seen; moving the file or reordering its rows changes nothing, and two branches that add different rows change no other item. A dataset that is absent, not parseable, has a record without a text `name`, a name twice, more than 20000 records, or a path that is not a string literal is still refused.

  The suites read the same datasets at run time: `@EvalSuite({ casesFrom })` takes a path or a list of paths (JSONL or YAML) relative to the suite's file; the loader adds their records to `cases` through the one reader the gate uses (`readDatasetRecords`, `@agboss/core/internal`), so the two cannot see different records. A dataset that cannot be read as data, or a record with no text `name`, is refused by `agboss check` and `eval run` as `[eval.dataset-invalid]` naming the suite and the file, never a value of it. `cases` is optional on `EvalSuiteOptions`. New: `agboss eval extract-cases [--suite] [--out]` (the cases of the source that are plain data as `cases/<suite>.jsonl`, the rest listed and left), `.agboss/schemas/<suite>.eval-cases.schema.json` written by `agboss check` (the start's input DTO as the schema of `input`), and `agboss eval ui` serving a run's timeline on its own page (`/runs/<file>/timeline/<case>/<run>`), linked from a report page that left timelines out to stay within its size bound.

- **`testAgent(Agent)` runs one agent with no workflow, through its real visit** (#995): `testAgent(DeskAgent, { components: [DeskModelProvider], modelProvider: DeskModelProvider })` assembles a workflow of that one agent, the services its tools, judges and guardrails reach through their `deps`, and test-runner budgets; `{ workflow }` is now optional and runs the agent as that workflow configures it. A call runs the agent's whole visit — its model turns, tool loop, tool interceptors, input and output guardrails, PII policies, files, memory and judges — where 0.1.1 ran only the loop. `agent(input)` stays the reply; `agent.run(input, options)` is an `AgentRun` (`output`, `spend`, `answer`, `variant`, `toolCalls`, `judgeVerdicts`, `guardrailDecisions`); `agent.stream(input)` iterates the call's stream events (`.result` is the run); `await agent.renderPrompt(input)` is `{ instructions, message }` with no model call. The input is a string (the message as the model reads it) or the agent's declared `input` fields as plain values. A call takes `{ tenant, execution, history, ownerId, model }`. A code `@Judge` always runs; a model `@Judge` nobody scripted passes, and scripting it exercises the rejection and the retry. `testWith`, `testModule` and `testAgent` take `execution: { … }`, the execution-context values every call runs with (an application that declares an `executionContext` refuses a `runAgent` call with none). Every unit runner takes `allowNetwork`, and the network is blocked for the call of a runner or module alone, so tests running at once never share each other's hosts (loopback servers a fixture opens stay reachable). **Breaking:** `app.runAgent(X, input)` / `module.runAgent` give an `AgentRun` (it still has `output` and `spend`) and run the agent's PII policies, guardrails and judges; `AgentSlice` is removed from `@agboss/core/testing`; a `runAgent` call for an application that declares an `executionContext` needs `execution` values. Migration: pass `execution` to `testWith` / `testModule` / `testAgent` (or the call), and script a model `@Judge` the test means to reject. Upgrade Guide: part "Testing".
- **`testAgent(Agent)` runs an agent whose input is a `historyOf(...)` with no workflow, and `testAgent(Agent, { workflow })` needs no copy of the application's `defaults`** (#995): the one-agent workflow gives the agent's `historyOf(X)` field as `X` at its start; a `{ workflow }` test gets the test runner's `maxTokens` and action `timeout` for the bounds neither its `defaults` nor the workflow name (the workflow's own, then the test's, win). No public name changes.
- **Mutation testing no longer runs in a pull request's CI** (#1356): a change that touched every shard ran for 7 hours. The
  shards a change touches run locally before the merge (`npm run mutation:touched`, which replaces
  `npm run test:mutation:changed` and also runs the Timeout check), and every shard runs cold in the nightly workflow
  (`mutation-nightly.yml`). `ci.yml` has five jobs under `check`; the `MUTATION_BLOCKING` repository variable is gone. Migration:
  run `npm run mutation:touched` before you merge.
- **An idempotent step is protected by the fenced-effect store only against its own database** (#1459, Decision 89): `[effect.idempotent-unprotected]` now also fires for an `idempotent` tool or action that reaches `FencedEffectRepository` together with a service, MCP server or A2A agent that says `writes-external` — a call that leaves the system needs `Idempotency.sendOnce` or a mesh AGBoss peer. `agboss check` reads a project's `extends FileRedactor` / `extends FileTranscriber` as read-only by kind (`[effect.ambient-io]`, `[effect.read-only-kind]`) and no longer asks them to state an `effect`. The effect guard has its own mutation shard (`effect-guard`).
- **Self-fenced `writes-idempotent` facades and static/runtime `toolEffects` on `@McpServer`** (#1459, Decision 146): a `@Injectable({ effect: "writes-idempotent", reason, deps: [Idempotency, …] })` or `@Port({ effect: "writes-idempotent", reason, fenced: true })` (`[effect.invalid]` without `writes-idempotent`; `[effect.port-incompatible]` if a bound implementer does not reach `Idempotency`) may now be called directly in an `idempotent` step's body without nesting `Idempotency` scopes, while `agboss check` walks the service's own public methods so its writes stay inside `runOnce`, `sendOnce` or `fenced`. An all-reads `@McpServer` (`toolEffects` covering every declared tool as `"reads"`) no longer counts as writing, a mixed `@McpServer` on a `read-only` step is checked per literal `call("<tool>", …)` in `agboss check` (failing closed on writing tools, computed names or leaked `this.mcp`), and the run-time effect guard now enforces `read-only` steps as well as `idempotent` ones.
- **`agboss describe` lists the allowances of every component, and `agboss/no-component-state` honours `@AllowInProcessState`** (#1460, Decision 90): `describe` (text and `--json`, `application.allowances`) and the runtime config hash carry every `@AllowAmbientEffects` and `@AllowInProcessState` of the application — an app-level `@Observer`, `@Budget`, `@Channel`, `@ModelProvider` and the rest, not only what a step reaches through `deps`; `agboss check` stays quiet about them. The lint rule skips a class that carries `@AllowInProcessState({ reason })`: no `eslint-disable` beside the official decorator.
- **A streamed model answer has a total wall-clock ceiling, and an undo is bound by its own action's timeout** (#1462, #1453 decisions 30 and 42). Breaking, with no migration: `@ModelProvider` requires a new `maxStreamDuration` (chat HTTP drivers and transports; a `DecisionsDriver` provider does not stream and takes none) next to `timeout` — `timeout` bounds only the silence between two chunks, so a provider trickling data ran unbounded; past `maxStreamDuration` the stream fails as `ModelFailure.Timeout` (not retried, the connection closed, the breaker told), and a value above 24 hours fails `[limits.timeout-invalid]`. An automatic undo no longer waits for an undo action that never returns: it is cut at that action's own `timeout` (never past `compensationTimeout`) and recorded as a failed undo with `StepError.ActionOutcomeUnknown`.
- **`agboss check` prints the worst case of a start in seconds and output tokens, and a rollback that may outlast `compensationTimeout` is an error** (#1462, #1453 decisions 30, 42 and 83). Two rows join the worst case of each start: `seconds` — the longest its steps can take, counted from declarations alone: an action by its timeout (its own, else `defaults.actions.timeout`), an agent by `maxModelCalls` model calls over their provider's bound (the provider's `timeout`, a stream's `maxStreamDuration`, every attempt of its `retryPolicy` with the longest wait, then each provider of its `fallback` chain) and `maxToolCalls` tool calls, a model router by one call, a child workflow added once per launch (the time of the launches in waves of `maxConcurrency`) — and `output tokens` — `maxTokens` plus a reasoning `budget` per attempt, summed over every attempt and every model call (`DecisionsDriver` calls count `DECISIONS_MAX_OUTPUT_TOKENS`, 16, when no `maxTokens` is set). A pause (`@ExternalTask`) is listed apart with its own timeout; queue, slot, 429 and claim waits are in no figure, and the report says what else is not counted yet. Cycles are counted at `maxVisits`, a path nothing else bounds at `maxSteps` times its heaviest visit. A third row, `rollback seconds`, appears for a start that has undoable actions: the sum of the undo actions' timeouts along its longest path (a child's added) — what `compensationTimeout` has to cover. `--json` carries the rows in `result.report.starts[].rows` (`measure` `seconds`, `output tokens`, `rollback seconds`).

  **`Reasoning.on({ effort })` without a budget** (#1462, decision 102): a model whose `maxTokens` already bounds completion and thinking together (OpenAI `o3` / `gpt-5`, Gemini 3, OpenRouter) and cannot turn thinking off takes an effort alone; its worst case is `maxTokens` (a `budget` adds to it). `Reasoning.on({})` is still `[limits.reasoning-unbounded]`; `Reasoning.modelDecides()` stays removed. A chat `@ModelProvider` without `maxStreamDuration` (plain JavaScript) is `[limits.timeout-required]`.

- **An eval stage of `gates.yaml` must have a limit in tokens, and the hidden run's age is not asked of a pull request** (#1464, #864, decision 137): `gates.<trigger>.eval.maxTokens`, else the project's `eval.maxTokens` (a new project-wide line, a whole number from 1), is the limit every eval stage of `agboss gate run` stops at; a stage with none is `gates.invalid` (exit 7) before a suite is loaded or a model is called — no default is assumed and no stage runs unbudgeted. `maxSpend` still needs its `maxTokens` beside it. `holdoutMaxAge` on the `pull-request` gate is `gates.invalid` (exit 7) at policy validation, as `holdout: true` on `pull-request` and `protected` already was, instead of `eval.holdout-unavailable` (exit 8). **Breaking:** a `gates.yaml` with an `eval` stage and no `maxTokens` is refused; add `maxTokens` to the stage or `eval: { maxTokens }` to the project.
- **The trust model after the second acceptance** (#1466, #1467, #863): the pin of a registry is now two values — `AGBOSS_SIGNERS_ROOT` and `AGBOSS_SIGNERS_CHECKPOINT=<seq>:<recordHash>`, a sequence and the hash of the record at it (`agboss signers pin` prints both; the local pin file keeps the head too); CI and `agboss start` refuse a root without a checkpoint, and a checkpoint that is not `<seq>:<recordHash>`, so a retired key can no longer fork the registry and extend it to the same length. With `--base`, the base branch's `signers.jsonl` must be a prefix of the branch's (`[signers.registry-not-appended]`), the base's registry and ledger are looked for in the base tree itself, and a branch that moves the application or the project root is refused (`eval.application-moved`). The ratchet's cutoff digests the batches no key's cutoff refuses, as `signers require-hardware` does. A runner config (vitest/vite) is read by an allowlist: imports with literal specifiers, literals, `const` of them, calls of imported functions, nothing else; strings of it that name files are resolved from the config's folder and the project root and hashed; `.tsx` and `.jsx` are followed. `ssh-keygen` is an absolute system path or an absolute `AGBOSS_SSH_KEYGEN`, never looked up on `PATH`. The runtime identity hashes every lockfile of every kind from the project up to the repository's top. Upgrade: set `AGBOSS_SIGNERS_HEAD` next to the other two pins in CI and in the deployment (`agboss signers pin`); a runner config that computes a value (`path.join`, `process.env`, a function) is refused until it is written as literals.
- **`gate check --pr` vouches only for items in a declarative subset; the rest are deferred** (#1467, Decision 125): the
  source digest of a case, a suite's policy or a judge is held on `--pr` only when its whole closure is written in a positive
  grammar (literals, object and array literals, own pure functions and classes, the framework's builders). An item outside it is
  listed as deferred (`result.deferredItems`, `[eval.item-deferred]`, `[eval.approved-source-left-subset]` when an approved
  source left the subset) and the protected gate verifies it after human review; integrity findings (unsigned, orphaned,
  forked, signature) still fail with exit 7. `eval approve` signs such an item instead of refusing it. The denylist guards are
  gone. No migration.
- **The gate runs from a trusted checkout and reads the pull request as data** (#1467, #1464, ADR-0038): `agboss gate check|run <trigger> --pr <dir> [--base <ref>]` takes the CLI and its `node_modules` from the checkout it runs in (the base branch, installed with `npm ci --ignore-scripts`) and reads the pull request's tree only as data — nothing in it is imported, required or run, and `git` is the one absolute `git` of a `PATH` with no folder of that tree (no call of the CLI looks `git` up by name any more). Only the checks that read files and git run (the registry, the ledger and the project policy against their approvals, the test-presence check); the stages that load or run the pull request's code (`language`, `compatibility`, `tests`, `build`, `attest`, the environment and cassette checks, the surfaces of cases, suites and judges) are named in `result.deferred` and as `[gate.stage-deferred]`, to run in the pull request's own checkout afterwards. A request to load code from the tree (`--application` with `--pr`, a CLI loaded from inside it, `NODE_OPTIONS` or `NODE_PATH` reaching it) fails closed: `gate.pr-code-refused`, exit 7. `agboss create` writes `.github/workflows/agboss-gate.yml`: two checkouts (base trusted, pull request in `./pr`), `npm ci --ignore-scripts` in the trusted one only, the trust checks first, the pull request's own run after. Upgrade: a project that ran `agboss gate run` from the pull request's own install moves to the two-checkout workflow.
- **The hidden holdout run passes the child the model-provider variables its suite declares, not a fixed list** (#1468, decision 127): the child process of the hidden run got a provider key only when its name was one of a fixed list (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, …), so a provider with a key name of its own (`secret("ACME_TOKEN")`) had no key in the hidden run, and a listed name was passed even when no component declared it. The child's environment is now the fixed infrastructure names (`PATH`, `NODE_EXTRA_CA_CERTS`, `HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY`) and exactly the variables the model providers the suite calls declare — the key, base URL and headers of a driver, the `defineEnv` deps of a transport provider, the providers a call falls back to, and a model judge's own, suite's or application's provider — read from the application's static assembly in the parent (no secret read, no model called). A provider nothing calls and any secret nothing declares never reach the child; a declared name that changes how the child runs (`NODE_OPTIONS` and every `NODE_*`, `LD_*`, `DYLD_*`, `PATH`, `HOME`, `TMPDIR`, `SHELL`, a fixed infrastructure name or an off-switch) is refused and warned of by name, while an ordinary key name such as `GITHUB_TOKEN` is passed; the off-switches of OpenTelemetry, LangChain/LangSmith and the VCR still win over every allowed name. A suite whose application cannot be read ends the hidden run `[eval.holdout-unavailable]` (`run-failed`) as any failed run does. Migration: none for a provider that declares its key through `secret(…)` / `env(…)`; a key read some other way (`process.env` in a provider's own code) is not declared and is not passed.

### Added

- **`given.seed` — the initial world of a Sandbox node run** (#862, decision 88): a node case's `given` takes `seed`, plain serializable data (`{ orders: [{ id: "ORD-8841", status: "paid" }] }`) that the suite's `beforeAttempt` receives as `attempt.seed` (`EvalAttempt.seed`) to fill the sandbox services with, before each run of the case. It is part of the case's surface hash and fits YAML / JSONL; ids a run makes derive from `(case, attempt)`, with no PRNG of their own. A seed outside `ToolEvalMode.Sandbox` is `[eval.tool-eval-mode-options]`.
- **`module.runArbiter(arbiter, target, answer, options?)` and `app.runArbiter(...)`** (#862, decision 88): one `@Arbiter` of a `testModule` / test app on one answer of the node it arbitrates → `UnitRun<boolean>`, through the same check a launch's quorum uses (a code arbiter that throws, or a model that does not answer, is a `StepError.Arbiter`). `TenantOperation.RunArbiter` joins the tenant gate. The eval path no longer needs the `vitest` peer: `testing/mocks.ts` loads it lazily, so `agboss eval run` works in a project with another test runner (a `mockService` there is a `TestSetupError` naming the missing peer).
- **`agboss eval run --affected` runs only the suites a change can have touched, and `agboss eval plan` shows what a run would do at $0** (#863, part 1): `--affected [<base-ref>]` chooses among every suite (it implies `--all`) by each suite's baseline, on disk or as `<base-ref>` has it: a suite is skipped only when the surfaces its baseline section was measured against are exactly the surfaces now (the suite's policy with its target's source closure, its judges, its cases), and the section's new `runtime` matches — the `@agboss/core` version, the lockfile digest (line ends read as one), the hash of the project's policy surface (`gates.yaml`, scripts, test-runner config and the runtime-affecting compiler options, so a tsconfig change invalidates every suite) and, for a suite of a workflow, the identity of its application (the source closure of the `@Application` class and the bytes of the profiles, prompt texts and data the closure cannot see); a suite with no readable baseline, waiting for a rescore, with a closure the analyzer cannot complete (a dynamic `import()` with a computed argument, a component it does not reach) or a surface it cannot hash runs, with its reason. The run result names each skipped suite and the baseline it was proven against. `agboss eval plan [--suite | --all | --affected [<base-ref>]] [--tier] [--mode] [--runs] [--metamorphic] [--json]` counts the cases, runs, variants, model judge calls and the baseline-priced spend of the same selection with no key and no model call; `--json` is `agboss.eval-plan` (`schemaVersion` 1). A compact baseline's sections gain an optional `runtime` object written by `--save-baseline`; a baseline saved before has none and its suites run under `--affected` until it is saved again. New core API (`@agboss/core/internal`): `planOfSuite`, `SuitePlan`, `CasePlan`, `PlanOptions`.
- **A pull request replays from an attested eval cache** (#863, spec decision 142): at the end of `agboss gate run protected` — after the eval stage, where `--attest-key` or `AGBOSS_ATTESTER_KEY_PATH` and a `signers.jsonl` are present — an `attester` key signs the SHA-256 of the flat files of `.agboss/eval-cache/` that this run's own stores wrote, by the digest taken at the write (a planted, restored, replaced or merely read file is left out, so a pull request replays nothing from it) into `cache-attestation.json`, in the SSHSIG namespace `agboss.eval-cache.v1`, bound to the registry's genesis hash and sequence. A pull request checks it against the **base branch's** registry and the external pin (`AGBOSS_SIGNERS_ROOT`, `AGBOSS_SIGNERS_CHECKPOINT`) with `node:crypto`, holds each file's raw bytes to its signed digest before parsing it, and never writes the cache (a pull request's stores are read-only, attested or not). A missing, broken, forged, linked or foreign-registry attestation, a retired or revoked signer, a file added or changed after signing: the run goes live. The pull request's replay ttl is `eval.replayCacheTtl` of the BASE branch's `gates.yaml` (never the pull request's own) or 24 hours, at most 24 hours (it was `0`); the Judge Gate's verdict cache is read on a pull request only from an attested cache. New internals: `EVAL_CACHE_ATTESTATION_NAMESPACE`, `cacheAttestationProblemOf`, `cacheEntryProblemOf`, `parseCacheAttestation`; `effectiveTtlOf(trigger, ttl, isAttested)`; a stage `cache-attest` in `gate run protected`; `agboss eval prune-cache` keeps `cache-attestation.json`; the code `gate.cache-attest-link`.

  On the gate path (`gate run pull-request`) the replay window is read from the base branch's `gates.yaml` too — `gates.pull-request.eval`, `eval` and the project-wide line, the stricter standing, `replayCache: false` meaning none — and the window the pull request's own tree planned is ignored.

- **`npm run test:benchmark`: the `$0` benchmark of the replay cache at scale** (#863 AC2, #1480 decision 52): `benchmarks/eval-scale-fixture` is a workflow of ten agents (three in a line, two in a diamond, five in a line) on a deterministic model that lives in the fixture's file — no network, no key, no price — with 20 suites of 250 JSONL cases each (5 000 cases, 50 000 steps, 5 000 model-judge calls). The suites run into `.agboss/eval-cache/`, one prompt of the last agent is edited, and `agboss eval run --affected --replay-unchanged` must replay more than 80 % of the steps and of the judge's calls, or the script exits 1. It needs a built tree and takes minutes to hours by the machine's load; it is not in the unit run.
- **`agboss eval status`, `[eval.cache-tracked-in-git]` and `@Rag({ version })` / `RagSource.fingerprint()`** (#863, spec decisions 26, 34 and 109). `agboss eval status [--profile <name>] [--json]` says, at $0 and with no key, where the evaluation stands: the CLI, core and skills versions, whether the application checks, each suite (kind, cases, whether its baseline is `fresh`, `stale` with the reasons, `missing` or `unreadable`), what waits for a signature, the drafts, the size of the derived cache and the exact next command (`--json` is `agboss.eval-status`). `agboss gate check` (also under `--pr`) fails with exit 7 and `[eval.cache-tracked-in-git]` while git tracks a file of `.agboss/eval-cache/`: the cache is derived from one machine's runs and is never committed. `@Rag` takes an optional `version` (the version of the data it serves), and `RagSource` an optional `fingerprint(): Promise<string>`; `SqliteFtsRagSource` has one, a digest of its indexed documents, the chunk length and the schema version. A source with neither is an unpinned external dependency that an eval replay never replays (the replay itself follows). New public names: `RagOptions.version`, `RagSource.fingerprint`.
- **`agboss eval status` lists the judges** (#863, spec decision 142): `judges[]` in `agboss.eval-status` — per model `@Judge`, its suites, its ledger state, its fixtures (`mustPass` / `mustFail` / `adversarial`, and the drafts waiting in `.fixture-drafts.jsonl`), the Judge Gate's verdict in `.agboss/eval-cache/` (`cached` with `recordedAt`, `profile`, `kappa`, `tpr`, `tnr`, `expired` or `missing`), the people's labels of its suites and whether its baselines were measured against it as it is now (`fresh`, `changed`, `pending-rescore`, `missing`). Still `$0` and offline. When only judges changed, the next step is `agboss eval rescore-baseline --suite <name> --save-baseline`. There is no "unmined negative feedback" in the status (it needs the history's database; `agboss eval mine-traces` mines it).
- **`agboss eval prune-cache [--max-age <duration>] [--max-size <mb>] [--replay-cache <dir>]`** (#863): the flat, one-level cleanup of the derived caches at $0, with no application and no key. The judge gate's verdicts in `.agboss/eval-cache/` and a named replay-cache folder lose the files older than `--max-age` (default 7 days), then the oldest ones until the folder fits `--max-size`. It removes regular files directly in the folder only: never a link, never a folder below it, never anything outside it.
- **`--replay-unchanged`: a run and a judge's verdict that cannot have changed come from `.agboss/eval-cache/`** (#863, spec decisions 26, 34, 40, 54 and 77). A whole run of a case of a suite of one node, and a model `@Judge`'s verdict, are replayed when the **dependency manifest** they rest on is unchanged — the node's source closure, rendered prompt and model identity, the transport endpoint of the model and of every fallback hop (read from the environment, so a proxy swap counts), tools, guardrails and PII policies, `@Rag` data (`@Rag({ version })` or the source's `fingerprint()`), `@agboss/core`'s version, the lockfile's and `tsconfig`'s digests, the tool eval mode, cassettes and the case; for a judge also everything it was shown — and run live otherwise, with the reason (`tool implementation changed: issue-refund-tool`, `rag:docs cannot be pinned (…): never replayed`) in `eval plan --json` and in the run's `replay`. The key carries the run's index and the variant, visit, copy, item, quorum group, profile, clock epoch and chaos: one stochastic sample is never reused across the runs `1..k`. A replayed run says `isReplayed: true`, spends nothing now (`replayedFrom` keeps what it had cost) and is never counted by `eval coverage` as live. An entry is checked, never trusted by its file (key, key parts, payload digest, age, shape), written whole (a temporary file, then a rename), never through a link; a cache folder that is a link, or that git tracks, is refused. A local run reads it for `eval.replayCacheTtl` of `gates.yaml` (24 hours when it says none); `protected` only when the policy opts in; a pull request only from an attested cache (not available yet: its replay is off); a release, a schedule and a holdout run never; `--no-replay-cache` turns it off, and `agboss gate run` takes its ttl from the policy alone. New: `--replay-unchanged` and `--no-replay-cache` on `eval run` and `eval plan`, `EvalRunReport.replay`, `EvalRunResult.replayedFrom`, `EvalCheckResult.isReplayed` / `replayedUsd` / `replayedTokens`. Where the replay of a step _inside_ a workflow run (a node's outcome in a loop, a parallel copy, a quorum branch) is wanted, it is not in this change.
- **`agboss eval run --replay-unchanged` replays the steps of a workflow suite, not only a node's run** (#863, spec decision 142): an `@Agent` or a model `@Router` visit of a workflow suite is answered from `.agboss/eval-cache/` as its `NodeOutcome` (the plain data the checkpoint keeps) when its node's manifest, the case as written, the run of `1..k`, its place (visit, copy, item, quorum group) and the digest of everything the step read are the same — so editing one leaf's prompt replays the steps above it at `$0` and re-runs the leaf and what reads it. A replayed step calls no model, spends nothing and is not charged to the budget; its trace step says `isReplayed: true` and `replay.decisions` / `replay.steps` keep its old cost, tokens, latency and retries as telemetry. A step that failed or paused, one with approvals or undo entries, a suite on `ToolEvalMode.Live` and an outcome JSON or the strict shape would change in silence are run live and never recorded. Added names: `ExecutionStepRecord.isReplayed`, `EvalReplayReport.steps`, the `step` kind of `EvalReplayDecisionReport` with `node`, `visit`, `copy`, `item`, `savedLatencyMs`, `savedRetries`; the entry file `replay-step-*.json`; internal: `stepNodesOf`, `stepReplayManifestOf`, `EvalReplay.manifestOfStep`. Store follow-up: none (`isReplayed` is one optional flag of a step record kept as JSON).
- **`agboss eval approve --baseline <suite> --until <ISO date> --reason <text> --key <path>`** (#864, #1466, spec decision 101): signs a time-boxed waiver of a suite's baseline. Nobody can write an SSHSIG by hand, so the command reads the baseline, records the metrics of its anchor as they stand (`preLooseningMetric`: cost, tokens, latency, retry rate, pass rate; `--tier core|full`, default full) and signs a `ChangeKind.Waiver` for `baseline:<suite>` that expires at `--until` (a waiver with no future expiry is refused). A newer waiver replaces the one before. The records of `baseline:<suite>` are waivers, not surfaces: they are never reported as orphaned. `ItemToSign` carries `preLooseningMetric` and `expiresAt`.
- **`RetentionOptions.fullPayloadGraceWindow` and `[retention.compaction-shorter-than-schedule]`**
  (#865): opt-in duration (`Milliseconds | Ttl.Forever`, default `Ttl.Forever` / disabled, recommended
  `hours(72)`) that compacts heavy payloads (`payloadCompacted: true`) of unflagged ended execution
  records in bounded batches per look inside the background retention sweep on the business clock
  (`ExecutionHistoryRepository.compactPayloadsBefore(cutoff, limit?)`), plus Layer-3 project-gate
  warning `[retention.compaction-shorter-than-schedule]` in `agboss gate check` when
  `retention.fullPayloadGraceWindow` is shorter than `gates.schedule.eval.every`.
- **Kept executions are scored without re-running a model, and old payloads are compacted** (#865):
  `agboss eval score-traces [--suite <name> | --workflow <name> | --all] (--tenant <id> | --all-tenants | --records <export.jsonl>)`
  scores the kept executions against the checks of `@EvalSuite`s: the suite's `tools` expectations and its code
  judges at $0 on every execution; a model judge only on the `--sample` of executions (the same executions on every
  run), only under `--max-spend` or `--max-tokens`, and only through the Judge Gate (an unreliable judge stops the
  command, exit 8; the cache and `judgeGateTtl` are those of `eval run`). The output is structure (counts, check
  names, execution ids); the reason a check failed only with `--show-text`, in an envelope marked untrusted.
  `--out` keeps every score as a JSON line, `--mark-anomalies` (live history only) marks an execution that failed a
  check with the anomaly `score-traces.failed`. `ExecutionHistoryRepository` gains two methods a store outside the
  core implements, with their cases in the store contract suite: `markAnomaly(tenantId, executionId, mark)` appends an
  anomaly mark atomically (a code once; `false`, no row made, for a record it does not hold) and
  `compactPayloadsBefore(cutoff)` strips the payloads of the executions that ended before the cutoff and have neither
  feedback nor an anomaly mark — in one step with that check, so a record flagged by `appendFeedback` or `markAnomaly`
  is never stripped, in either order of the race — and gives how many it compacted. A compacted record has
  `payloadCompacted: true`: the header, path, spend, errors, finish, feedback and anomalies stay; input, output,
  scope, steps, tool calls, retrievals, children, pauses, contexts, audit rows and outbound calls go. `eval mine-traces`
  skips such a record and counts it in `skippedCompacted`. The SQLite schema is stamped `103` (`execution_history` has
  `payload_compacted`): a file made by an earlier 0.1.2 build must be recreated. The retention sweep does not call
  `compactPayloadsBefore` yet.
- **An eval run report keeps an agent's explicit `modelSnapshot`, and a model pinned by a snapshot is no longer listed as a `model-alias`** (#866, decision 63): `EvalModelUse` (`@agboss/core/eval`, the `models` of the run report) gains `modelSnapshot?`, set from the agent's `modelSnapshot` setting and absent for a model named by a dated ID alone or an alias; `unpinnedDependencies` of a drift finding lists only models with no snapshot, and a moved or added snapshot counts as a changed manifest (`RegressionDetected`, never provider drift).
- **`gates.yaml` `eval.noBlindNodes` also gates the end of the `eval` stage of `agboss gate run`** (#867, #1464): a trigger with an `eval` stage checks the blind nodes over the stage's fresh run reports and the committed baselines of the suites it did not run, and stops with `[eval.blind-nodes]` (exit 7) after the suites passed; `gate check` inside `gate run` no longer repeats the `coverage` check for such a trigger, and a trigger with no `eval` stage keeps it in `gate check`.
- **`agboss eval coverage` reports which nodes of the workflow graph an approved case ran live and checked, by the union of the workflow suites and the suites of one node** (#867): `agboss eval coverage [--suite <name> | --workflow <name> | --all] [--baseline-dir <dir> | --reports <glob>] [--no-blind-nodes] [--html <file>] [--json]` reads the project, the approval ledger and what the suites already showed — their baselines, or the run artifacts `--reports` names (inside the working directory; two runs of one suite are refused) — with no run, no model call and no key. Per node it keeps four things apart: declared (approved, draft, stale and retired cases), live visits, assertions (the checks that ran, attributed to the node) and replayed visits (#863); a node is `verified` only by an approved case that ran it live with a check on it, and is otherwise `live, nothing asserted`, `replay only`, `declared, not run` or `undeclared` — a draft, a stale or retired case and a replayed visit never lift it (an unsigned hand-written case counts until the project's first baseline, and the report says so). `--no-blind-nodes` exits 7 (`eval.blind-nodes`) while a node of the selection is not verified; an isolated suite's approval covers a node under `--workflow` and `--all`, and `--suite` reads one suite's evidence alone. Beside the states: per-node spend, tokens, p50 / p95 visit time, DTO and judge retry shares, the pass rate of each cohort with its change against the baseline, the runs `planned / executed / skipped` with `pass@k` `"unknown"` and the stability figures marked incomplete where runs were cut short, and per router the branches no approved case expects or no approved run took (`unresolved`). `--json` is `agboss.eval-coverage` (`schemaVersion` 1, with `denominators` saying what each figure counts), `--html <file>` one self-contained page, and `agboss eval ui` serves it at `/coverage`. A compact baseline's cases gain optional `nodes` (per-node visits, replayed visits, spend, tokens, mean visit time, retries and the checks attributed) and `branches`, written by `--save-baseline`; a baseline saved before has none, and the report says to run its suite again. New exit code row: `eval.blind-nodes` (7), `eval.run-ambiguous` (2). `gates.yaml` gains `eval.noBlindNodes` (project-wide or per trigger, off by default): `agboss gate check` then runs a `coverage` check and fails with `[eval.blind-nodes]` (exit 7); deferred under `--pr`. A workflow suite's checks are attributed over the live steps only — a tool check to the nodes that called a tool it names (every live agent when a tool is forbidden), retrieval to every live agent, a judge to every live step — and it declares the nodes of the child workflows it reaches. `@agboss/core` gains `EvalStepTrace.isReplayed?` and `EvalRunResult.isReplayed?` (a visit or a run a replay satisfied; absent means live).
- **A draft becomes a case through the approval ledger** (#870, #1467): `agboss eval review --list [--limit <n>] [--cursor <id>] --json` is the read-only view for a script or an agent — each waiting item with its state (draft, stale, forked, orphaned), since when, the parts that changed and the command that signs it, one page at a time, the count of each state (draft, approved, stale, retired) and the `<suite>.eval-drafts.json` files `eval seed` wrote (drafts gate nothing). Bare `eval review` is for a terminal: a shell with none exits 2 `usage.tty-required` instead of hanging. `eval approve` takes `--case <name,…>` beside `--item`, and `eval deprecate` takes `--case <name,…>` and `--judge <name,…>` (a name no item has is a usage error, never a skip); `eval deprecate --superseded-by <text>` keeps what replaces a retired item with the reason. `agboss eval ui` shows the count of each state and the items that wait for a signature, and signs nothing. Changed: `eval review --json` without `--list` in a shell with no terminal now exits 2.
- **`agboss eval seed` drafts cases of a suite of one node at $0** (#870): `agboss eval seed [--suite <name>] [--from-cassette <path>] [--count <n>] [--out <file>]` writes `<suite>.eval-drafts.json` beside the suite (`kind: "agboss.eval-drafts"`) — drafts, never cases, so they gate nothing. `--from-cassette` turns each recorded visit of the node in a VCR cassette (an agent's tool calls and answer, a router's choice) into a draft with what was `observed` and no expectation (a cassette keeps request hashes, so a draft has no `input`: `needs: ["input"]`); the structural source gives an agent whose input is one DTO field its lowest valid input and one per bounded field at its upper bound, each checked by the DTO. A route of a router that no recorded run reaches is listed under `unresolved` and gets no draft. Model-free, no key, no spend. Not in this change (needs the approval ledger #1467): `eval review`, `eval approve`, `eval deprecate`, the draft → approved → stale → retired lifecycle. New names: `EvalDraftsFile` (internal), the `eval seed` subcommand.
- **`agboss eval variants` synthesizes DTO-validated paraphrase and counterfactual variant drafts** (#870 AC1, decision 107): `agboss eval variants [--suite <name>] [--case <name>] [--count <n>] [--model <id>] [--provider <name>] [--max-spend <usd>] [--max-tokens <n>] [--out <file>] [--json]` reuses the `seed-judge` generator pattern for both workflow and isolated node suites, validates every generated input against the start's or node's DTO schema, accepts only `VariantRelation`s applicable to the suite kind (`same-decision`, `same-route`, `must-clarify`, `expected-route` naming a real node/route, `expected-finish` naming a real finish — never `custom`), preserves serialized `given` fixtures, and merges drafts (`source: "variant"`) into `<suite>.eval-drafts.json` without mutating `.eval-suite.ts`. Registers `eval.variants-no-models` for `agboss explain`. New names (internal): `EvalDraftSource.Variant`, `EvalDraftVariantRelation`, `generateVariantDrafts`, `mergeVariantDrafts`, `parseDraftsFile`, `variantCasesOf`, `variantGeneratorOf`, `variantPromptOf`, `variantsWorldOf`, and the `eval variants` subcommand.
- **`agboss eval calibrate` adds `--traces`, `--labels <dir>`, TPR/TNR, and `--judge <J> --live`** (#871 AC3, decisions 69, 96 & 107): extends `agboss eval calibrate` to three modes:

  - **Offline `--report <run.json> [--labels <file-or-dir>] [--judge <name>]`** (`$0`): now reports pooled `tpr` and `tnr` alongside pairwise Cohen's κ and accepts a directory of `.jsonl` label files (refusing symbolic links).
  - **Offline `--traces <score-traces.jsonl> --labels <file-or-dir> [--judge <name>]`** (`$0`): joins `eval score-traces` judge verdicts with both standard `EvalLabel` lines (`executionId`) and `eval mine-traces --export-judge-labels` (`agboss.judge-human-disagreement`, matched via `pseudonymOf(tenantId, executionId)`) with zero unmatched drops.
  - **Live `--judge <name> --live (--report <run.json> | --fixtures <path> | --traces <export.jsonl>) [--labels <file-or-dir>] [--max-spend <usd>] [--max-tokens <n>] [--profile <list>]`**: runs only the targeted `@Judge` (honoring `--profile` judge model/provider overrides) on recorded masked `judged` snapshots, `JudgeFixture` JSONL, or exported execution records at `$0` workflow/agent cost, metered by `SpendMeter` (`eval.budget-exceeded`, exit 8) and failing closed (`eval.calibrate-no-judged`, exit 8) when inputs are missing, compacted, or verdict-only.

  Registers `eval.traces-not-found`, `eval.traces-invalid`, `eval.fixtures-not-found`, `eval.fixtures-invalid`, and `eval.calibrate-no-judged` for `agboss explain`. Public type additions (`@agboss/core/eval`): optional `tpr?: number` and `tnr?: number` on `EvalJudgeCalibration`. Internal additions (`@agboss/core/internal`): `calibrationLabelsOf`, `traceScoresOf`, `calibrateTraceScores`, `liveReportInputsOf`, `liveTraceRecordsOf`, `runLiveReportCalibration`, `runLiveFixturesCalibration`, `runLiveTracesCalibration`, `CalibrateBudgetExceeded`, `checkedJudgeOf`, `pseudonymOf`, `EvalSuiteMeta`, `LiveCalibrationOutcome`, `LiveReportInput`, `LiveReportInputsRead`, `LiveTraceRecord`, `LiveTraceRecordsRead`, `TraceScoreEntry`, `TraceScoresRead`.

- **`agboss eval seed-judge <Judge>` drafts fixtures for a model judge** (#871, decision 96): 10 `mustPass`, 10 `mustFail` and 10 `adversarial` (3 + 3 + 3 with `--bootstrap`), one generator call per kind, written to `eval-suites/judges/<judge>.fixture-drafts.jsonl` — drafts a person reads (`eval review --judge <J> --list`) and signs (`eval approve --judge <J> --fixture <ids>`); nothing the generator wrote is trusted by a gate. `--model` / `--provider` name the generator, else the judge's own model is used with `[judge.same-model-family]`; `--max-spend` stops the calls. Output the finish does not accept, a reply with no array and a task that is no `start …` line are listed as not taken. New internal names: `seedJudgeDrafts`, `seedWorldOf`, `seedGeneratorOf`, `SEED_COUNTS`.
- **`eval.judge-changed`: a changed judge stops `eval run` at $0, before the Judge Gate and any agent call** (#871, decisions 107.8 and 144.3): when the suite has a compact baseline of the tier (and `--no-baseline` was not given), `--save-baseline` was not asked for, and a judge's surface differs from the one the baseline recorded (or the section waits for a rescore), `eval run` and the eval stage of `gate run` end with exit 8 (`eval-blocked`), naming the suite and the changed judges, with `agboss eval rescore-baseline --from-run <run.json> --save-baseline` as the `nextCommand`. A baseline measured under one judge cannot be compared with a scoring by another: the agents are not run and not blamed. `agboss explain eval.judge-changed` says it. **Migration:** after editing a judge, rescore the baseline, or measure again with `eval run --suite <name> --save-baseline`.
- **The Judge Gate's core: a model `@Judge` is verified on held-out contrastive and adversarial fixtures before it scores** (#871, first part). `readJudgeFixtures(jsonl)` reads `eval-suites/judges/<judge>.fixtures.jsonl` — one fixture per line (`id`, `kind` `JudgeFixtureKind.MustPass | MustFail | Adversarial`, `finish`, `output`, `task`, and the `toolCalls`, `retrievals` (#887) and `history` the judge would read) — and refuses the whole file at the first line that is not one, naming the line, never its content. `evaluateJudgeGate(trials, profile)` decides a judge from its trials: `JudgeGateProfile.Strict` (protected and release gates) asks 10 + 10 + 10 fixtures, TPR and TNR at least 0.90 apart from each other, every adversarial fixture failed, κ ≥ 0.70 against the fixtures' right verdicts; `JudgeGateProfile.Bootstrap` (pull request, a first local save) takes 3 + 3 + 3 with the `judge.low-fixture-confidence` warning, 2 of 3 passing and 1 of 3 not, an adversarial fixture never forgiven. The outcome is `JudgeGateOutcome.Reliable`, `Unreliable` or `Inconclusive` (too few fixtures, a run without a verdict, a spend limit) — never an `@Agent`'s failure; each rate carries its sample and the lower end of its 95 % Wilson interval. `runJudgeGate({ fixtures, profile, runs, maxSpendUsd, judgeOnce })` runs the judge `runs` times per fixture. Not yet in: fixtures signed by approval and the judge's surface hash (#1466, #1467), `agboss eval seed-judge`, the project gate's `[judge.unapproved-fixtures]` (#1464), the `.agboss/eval-cache/` verdict cache and `judgeGateTtl` (#863), the exit code of `eval.judge-unreliable`, `eval calibrate --live` and `eval rescore-baseline`. No migration.
- **The Judge Gate runs before `eval run` scores** (#871, #1480): every model judge of the suite is run, `--judge-gate-runs` times per fixture, on its held-out fixtures (`eval-suites/judges/<judge>.fixtures.jsonl`) through the application's own judge — the same models, frame and rendered prompt an eval check uses. A fixture takes the `tenant` and `execution` values the judge's injected contexts read. A run that threw, or a fixture the judge does not judge, is a trial with no verdict, never a failed answer. A judge that is not reliable stops the run with the new exit code **8** (`blocked`: `eval.judge-unreliable`, `eval.judge-inconclusive`, `eval.judge-unapproved-fixtures`), and no agent is blamed. A reliable verdict is cached in `.agboss/eval-cache/` under the judge's surface hash and profile for `--judge-gate-ttl` (else `judgeGateTtl` of `gates.yaml`); `protected`, `release` and `schedule` triggers ask for a ttl of 0. `--skip-judge-gate` runs without the gate, marks the run unverified in its warnings and is refused with `--save-baseline`. A judge's surface now holds the criterion rendered with its workflow's `promptVariables`, the model identity its profile resolves (`--profile` on `eval surfaces | review | approve | deprecate`) and the tolerances of the gate. New names in `@agboss/core/internal`: `gateSuiteJudges`, `modelJudgesOf`, `fixtureJudgeOf`, `judgeWorldsOf`, `unapprovedFixtureProblems`, `JudgeGateTrigger`, `effectiveTtlOf`, and the cache helpers. Still to come: `eval seed-judge`, `eval approve --judge`, `eval calibrate --live`, `eval rescore-baseline`, the trigger of `gate run` (#1464).
- **`agboss eval rescore-baseline`: a baseline scored again after a judge changed, with no agent run** (#871, spec decisions 96, 107 and 142). `--from-run <run.json>` names the run artifact the baseline was measured on: every run result of a case with a judge check now keeps **`judged`** (`EvalJudgedSnapshot`: the masked task line, the finish and its output, the last turn's masked tool calls, the retrievals of every turn and the thread's history — part of `EVAL_RUN_SCHEMA_VERSION` 6), so a judge can run again on exactly what it was shown. The judges whose surface moved since the baseline was measured judge again; each new verdict comes from the replay cache (the project's `.agboss/eval-cache/`, or `--from-cache <dir>`, read-only) by the replay rules of the trigger — a pull request reads only the project's own attested cache, every read held to the signed digests, and may not name another folder; another folder for a person's own run is read-only and held to its attestation when it has one — and, only with `--fill-missing`, from the judge's own model within `--max-spend` / `--max-tokens` (`eval.budget-exceeded`, nothing saved). Refused: no readable baseline (`eval.rescore-no-baseline`), a run of another configuration or a case that changed, or more than the judges changed (`eval.rescore-stale`), runs without `judged` (`eval.rescore-no-judged`), verdicts nobody may give (`eval.rescore-incomplete`, exit 8); a rescore after which a case no longer passes every run is exit 5. `--save-baseline [<file>]` writes the rescored measurement through the usual save rules (ratchet, signatures); without it nothing is written. New public type `EvalJudgedSnapshot`; `eval status` recommends the command when only judges changed.
- **A case drafted from masked history holds format-valid surrogates, never the masked text** (#885): `createSurrogates({ salt, tenantId, traceId })` (in `@agboss/core/internal`, for the generators of #870 and #1030) replaces keyed tokens (`<email:7f3a91>`), hashless placeholders (`<email>`) and the `{ sensitive: PiiAction.* }` fields of DTOs by synthetic values of the field's own type and limits: `user-7f3a91@example.invalid`, 212-555-01xx phones in E.164, Luhn cards, mod-97 IBANs, issuance-valid ids, numbers within `min`/`max`, enum values, `@Text({ pattern })` strings from a bounded regex subset. A surrogate is `HMAC-SHA256(salt, "<tenantId>:<kind>:<maskedToken>")`: one token is one value in every turn, tool call, pause and `@Rag` chunk, and a partial mask (`mask({ keepLast: 4 })`) keeps what it showed. The salt is the project's (`surrogateSaltOf(applicationName, override?)`: sha256 of the application's name, or the committed `eval/surrogate.salt`), never the production `piiSecret`, so rotating that secret leaves committed suites as they were; `surrogateSaltFingerprint` names it for an export's header. A pattern outside the subset, or a field no value fits, fails closed with `[eval.surrogate-pattern-unsupported]` / `[eval.surrogate-field-unsupported]` (the DTO and field, never a value) unless the field has an `example` or the project gives a generator. `surrogatedCaseDraft` and `surrogatedSeedDraft` are the hooks a generator calls; `synthesizedPiiKinds` goes to the case's provenance.
- **A case can expect its last turn to fail** (#886, spec decision 105): `expectedError` on an eval case takes an error code (`"step.pause-expired"`) or the class that carries one (`StepError.PauseExpired`, `GuardrailError.Refused`, `LimitError.Budget`). The run passes when the last turn ends in an error with exactly that code; ending any other way, or in another error, is `execution.error-mismatch` (codes only, never text). It is exclusive with `expectedStatus` and belongs to workflow suites (`[eval.expected-error-invalid]`), and it is part of the case's protected surface and `caseHash`.
- **An eval case scripts what a pause does besides an answer** (#886): a turn's `pauses` take `passTime("25h")` — the case's business clock jumps, the deadline that passes is expired by the workflow's own `onExpired` (or fails the step with `StepError.PauseExpired`, the run's `error`), a reminder falls due — and `reassignPause(Target, { assignees?, to?, channel?, timeout?, reason?, actor? })`, which moves the open pause as `app.reassignPause` does. No real time passes: an attempt whose case names `given.now` or scripts time runs on a virtual business clock of its own (leases, rate limits and timeouts stay on the runtime's). `given: { now }` is now allowed on a workflow suite's cases (the boundaries of `given` stay a node suite's). The pause timers and a tree's expiry read the business clock. Added to `@agboss/core/eval`: `passTime`, `reassignPause`, the types `EvalPauseStep`, `EvalPassTime`, `EvalReassign`, `EvalReassignOptions`. The steps are part of the case's protected surface and `caseHash`.
- **A judge reads the passages the agent's knowledge bases gave it and the thread's earlier turns** (#887): `JudgeInput` has `retrievals` (`readonly RagCallRecord[]`: the `@Rag`, the query, the passages with their `id`, `RagCallMode.Context` or `.Tool`, the agent, the tool call, the `turnIndex`) — the context-mode passages first, then each search a tool made, every attempt's, with real values — and `history` (`readonly HistoryTurn[]`, the thread's turns before this one). `ragCallsOf(Handbook, retrievals)` gives one knowledge base's searches; `RagCallRecord`, `RagCallMode`, `ragCallsOf`, `retrievalsOfTree` and `HistoryTurn` are exported from `@agboss/core`. `result.retrievals`, `result.children[i].retrievals`, `result.record.retrievals` and the testAgent result hold the same searches. An eval case's judge reads every turn's searches (children's too) and the turns before the last, and `evalCase({ retrieval: { requiredDocIds, requiredSources, forbiddenDocIds, minRecallAtK } })` is a new check at $0 (`EvalCheckKind.Retrieval`, named `retrieval`, `[eval.bad-retrieval]`): no judge call, no part of a judge's calibration. `testUnit(Judge)` takes `retrievals` and `history` optionally (`[]`), so existing unit tests need no edit. The stored execution record, a child's record and the stored run carry `retrievals`. Breaking for code that builds a `JudgeInput`, a `ChildExecutionRecord`, an `ExecutionRecord` or an `ExecutionOutput` by hand: the new fields are required. Searches made by an `@Action` or a service outside an agent's tool call are not recorded. No migration.
- **`testUnit` runs every single-purpose component, a call overrides its runner's contexts, and a first cassette records on day 0** (#996): `testUnit(Class)` now runs a `@Channel`, `@ChannelSelector`, `@WorkingCalendar`, `@HttpAuthenticator`, a code `@RagReranker`, a `@Budget`, a `@HealthCheck`, a custom `@ModelProvider` and a project's `FileRedactor` / `FileTranscriber` on a container of its own (its `deps`, `services`, `mockService`, `start()` / `stop()`), the component's method called through `run((self) => self.send(ask))`; `testService(Class)` runs a service, an observer, a channel listener and an `@A2AAgent`; a class that is none of them is a `TestSetupError` naming the runner to use. Every call of every runner takes `{ tenant, execution, ownerId, model }` over the runner's own — one runner declared in a `describe` serves a case per tenant, and a component's model turns for that call. How each of the 41 component kinds is tested is classified in one table (`tests/testing/unit-kinds.test.ts` fails a kind that is not in it). VCR: a cassette goes to `__snapshots__` next to the test file (it was the working directory's), a recording reads the keys of the project's `.env` that the process does not set and may reach the hosts of the application's `@ModelProvider`s only (a replay and every `CI` run read no file and open no host), and `VcrMode.RecordStale` records anew a call of a kept component whose request shifted because its upstream was recorded anew, where it failed with `CassetteMissingError`. **Breaking:** cassettes of a project that set no `vcr.dir` are looked for next to the test file now — move `__snapshots__/` there, or set `vcr: { dir }`.
- **`testUnit(Rag, { documents })` answers from inline documents, and `toMatchRetrieval` checks what a retrieval found** (#996): `documents: [{ id, source, text, title?, url?, metadata?, tenantId?, scopeId? }]` replaces only the read of the knowledge base's source with an in-memory SQLite FTS5 index (the chunking, query and BM25 of `SqliteFtsRagSource`); the class is still created by its container, and the scope (`Shared`, `Tenant`, `Owner`, `Custom`), the reranker and the spend stay the pipeline's — a passage is found only by the scope of the call. `expect(run).toMatchRetrieval({ requiredDocIds, requiredSources, forbiddenDocIds, minRecallAtK, k })` takes a `testUnit(Rag)` run or its results; the pure `evaluateRetrieval(results, expectation)` behind it (`RetrievalExpectation`, `RetrievalEvaluation`) judges the first `k` results, `forbiddenDocIds` strictly, `requiredDocIds` all of them unless `minRecallAtK` in `(0, 1]` relaxes it; a malformed expectation is a `TestSetupError`.
- **One source analysis for every static check that reads a project's code** (#997, wave 1a): `@agboss/cli` opens a project's TypeScript as one program and tells the project's components (a class decorated from `@agboss/core`, by its import, not its spelling), the import graph (a project file, the framework, a Node built-in or a package; a static, type-only, re-exported, dynamic or required import; the transitive closure over the project's own files), the closure of a declaration (the top-level declarations of the project it refers to, through aliases and barrels, with a whole-module fallback), a normalized form of source without trivia, and the ambient names code uses (`fetch`, `process`). The effect check (#1459), the statelessness check (#1460), the component source digest (#1466) and the build manifests (#863, #1461) are built on it. `@agboss/core/internal` exports `COMPONENT_DECORATORS`. Internal: no public name and no migration; the test-presence gate of #997 comes later.
- **The project gate reports which components have no test, and `gate run` runs `tests.command`** (#997): with `tests: { required: true }` in `gates.yaml` (or `tests: required` on a trigger), `agboss gate check` reads the source of every component the application reaches (the analysis of wave 1a) and reports `[test.missing]`, `[test.incomplete]` (only `todo`, skipped, assertion-free or `.only` tests reference it) and `[test.agent-needs-test-agent]` (an agent with tools, knowledge, judges, guardrails, memory, files or a structured output is covered by no `testAgent`), each with the `agboss generate test --missing` hint — by `ComponentKind` (`tests/analysis/test-coverage.test.ts` fails for a kind with no tier): code kinds need a test, workflows and agents a test that runs them, declarations (storages, starts, endpoints, eval suites, zero-method guardrails and providers) none. `agboss gate run` now runs the tests stage after `gate check`: `tests.command` in the project's root, non-zero is `tests.command-failed`, and a policy that asks for tests but names no command is `gate.tests-command-missing` — both exit 7; `tests` is no longer `[gate.stage-pending]`. `agboss check` is unchanged: a project with no tests still compiles. `examples/flow-patterns` declares `tests: { required: true, command: "npm test" }` and has a test for every component. Upgrade Guide: part "Testing".
- **`agboss generate` writes draft tests, `agboss generate test` backfills them, and seven kinds join the generators** (#998): `agboss generate test --missing` writes a draft for every component the application reaches that has no test, `agboss generate test <src-file>…` for the components of those files — a file of `it.todo`s that names the runner of the component's kind (`testUnit`, `testService`, `testAgent`) and asserts nothing, so the project gate (#997) reports it as `[test.incomplete]` until a test asserts something; a draft is never written over a file that exists (`left out: <path> exists`). `generate agent`, `router`, `arbiter` and `mcp` now write such a draft beside what they generate (`rag` writes a real test over inline documents); `generate action`, `service`, `channel` (`--target <ToolApproval or ExternalTask class>`), `guardrail`, `pii-policy`, `judge` and `eval-suite` are new, each the smallest class that compiles and passes `agboss check`, with a draft test (an eval suite is a declaration: none). `agboss create` writes a test for every agent (`testAgent`), the budgets, the knowledge base (`testUnit(Rag, { documents })`) and the MCP tool, and a lean `gates.yaml` (`tests: { required: true, command: "npm test" }` and the four triggers), so the Day-0 project passes `agboss gate run pull-request`. New names: the options `--missing` and `--target` of `generate`; the kinds above. Upgrade Guide: part "Testing".
- **Headless `agboss run --pause`, `.agboss/cli.sqlite` Day-0 persistence, context flags and non-TTY guards** (#998): when an application uses default in-memory stores, `agboss run` and `agboss chat` now persist threads, checkpoints, cost ledger entries and pending pauses across CLI invocations in an isolated `.agboss/cli.sqlite` file (disableable with `--ephemeral`, never touching an application's own `@DatabaseStorage`, and refusing symbolic links under `.agboss/` with `run.state-link`). Both commands accept `--tenant <id|json>`, `--execution <json>` and `--owner <ownerId>`. In non-TTY shells, under `--json` or with `--non-interactive`, `agboss run` never blocks on terminal prompts when a workflow pauses: it exits `0` at once with a structured `paused` result carrying every pending `pauseId` (including `PauseRespondent.Delegate` channel pauses in local CLI mode, while `createApp` library and HTTP surfaces keep channel pause IDs private) and resumes directly via `agboss run --pause <pauseId> (--decision <json> | --reply <text>) [--answered-by <actor> | --owner <ownerId>]` without requiring `--start`. Interactive commands invoked without a terminal now fail fast with exit 2 (`usage.tty-required`) instead of hanging on stdin: `agboss create` without `--yes` (also under `--json`), `agboss chat` without a TTY or with `--json` (while interactive `agboss chat` exits 0 cleanly on stdin EOF), and `agboss dev`, `agboss studio`, `agboss eval ui` and `agboss hub ui` without `--headless`.

  The local state is trusted only when `.agboss` and `cli.sqlite` are the current user's, not group- or world-writable and not links (`run.state-unsafe`, `run.state-link`, checked on the opened descriptor); the project root search stops at `$HOME`; every pasted `nextCommand` / `resumeCommand` quotes its values as one shell word.

- **Shipped the procedural `agboss-pipeline` skill for end-to-end verification, evals and CI gating** (#1003): `@agboss/core` now bundles `skills/agboss-pipeline/` (`SKILL.md` plus four focused stage playbooks), synced and linked into `.agents/skills/agboss-pipeline/` and `.claude/skills/agboss-pipeline` alongside `agboss` by `agboss create`, `agboss skills sync` and `agboss check --sync-only`. The skill drives headless `--json` workflows from Day-0 scaffolding through the three `$0` verification layers (`agboss check` → `agboss check --against` → `agboss gate check`), `$0` unit/workflow/VCR tests, cold-start seeding (`eval seed-judge`, `eval seed`) with a mandatory human review stop (`eval review --list --json` → human `eval approve`), Judge Gate readiness and `$0`-agent baseline rescoring (`eval calibrate`, `eval rescore-baseline`), `$0` pre-flight cost previews (`eval plan`), spend/token-capped `--affected --replay-unchanged` PR gating, stability/coverage/compatibility checks, and 4-tier CI blueprints (`pull-request`, `protected`, `release`, `schedule`) with two-tier GitHub protection, Sigstore provenance, attested caches and attested builds (`wiki/CI.md`). `scripts/docs/skills.mjs` (`npm run check:docs`) now validates frontmatter, version headers, diagnostic codes and CLI commands across every skill folder under `packages/agboss/skills/`. No migration; run `npx agboss skills sync`.
- **`retention.idleThreadTtl`** (#1030, spec decision 99): `@Application({ retention: { idleThreadTtl: hours(24 * 90) } })` removes a memory thread idle for that long — its records, summaries, owners and pause answers, never a thread of a live or paused tree — for every workflow with no `@Memory` of its own; a workflow's own `@Memory({ ttl })` (a duration, or `Ttl.Forever`) wins. `Milliseconds | Ttl.Forever`, default `Ttl.Forever`; counted on the business clock. The `ExecutionRecordRepository` contract gains a conformance case: more paused threads than one look reads, all older, never keep a newer idle thread from being swept.
- **`agboss eval migrate-cases` and `agboss eval diff`** (#1031, #888, #1465, #1466, #1467). `eval migrate-cases (--suite | --workflow | --all) --transform <script.ts> [--dry-run]` runs a script over every record of the chosen suites' `casesFrom` datasets (the one reader the gate uses) and rewrites them; it never signs and never keeps an approval over changed content: the ledger, the registry and `gates.yaml` are sealed for the run (a script that touches one is undone and the run refused), every case whose surface changed is stale until a person signs the batch, a renamed case is a new draft beside an orphan, a dropped one is orphaned until retired, a semantic move (#1449) is reported so the signature is taken under an intent change, and the report names cases and fields, never a value. Cases written in a suite's source are listed, not rewritten (`eval extract-cases` first). `eval diff <base.json> <candidate.json>` compares two runs or baselines at the workflow's boundary (exit 5 on a regression) and, given `--base-snapshot` / `--candidate-snapshot`, lists which resting points of the base build the candidate can continue. New codes: `eval.migration-invalid`, `eval.migration-touched-approvals`, `eval.snapshot-invalid`.
- **`agboss eval migrate-cases --holdout-only` for custodian holdout migrations** (#1031, #1468):
  reads the verified hidden dataset pinned by `holdoutReference` from the external holdout store
  (`--holdout-store` / `AGBOSS_HOLDOUT_STORE`), runs `--transform` / `--rename` with sealed trust
  files, reports moved or dropped cases strictly by opaque `h-…` id and any throw by error class name
  alone, and writes the unsigned migrated dataset (mode `0600`) to `--out <file>` for publication and
  signing via `agboss holdout rotate --replace`.
- **A renamed suite or judge keeps its approvals by one signature** (#1031, decision 134): the approval ledger has a `rename` change kind, `ChangeKind.Rename`, with a `renamedTo` item id on the old item's record, signed in the same batch as the new item's own `structural` record (`agboss eval approve --rename <old=new> --reason <why>`, or `--rename-map <file.json>`). The ledger is never edited; the old item ends retired. `agboss gate check` holds each rename record to `[eval.rename-invalid]`: it names the new item and says why, its batch holds that item's record replacing nothing, the invariant flag and every cohort are kept, and no semantic part moved with the name. `eval migrate-cases --rename <old=new>` moves a graph node's name in the suites' baselines and model cassettes, a suite's baseline file to its new name, a judge's id inside the baselines, and prints the signing command for a suite or a judge.
- **Shipped the procedural `agboss-evolve` skill for production trace mining, dataset migration and graph refactoring** (#1032): `@agboss/core` now bundles `skills/agboss-evolve/` (`SKILL.md` plus five operational playbooks), synced and linked into `.agents/skills/agboss-evolve/` and `.claude/skills/agboss-evolve` alongside `agboss` and `agboss-pipeline` by `agboss create`, `agboss skills sync` and `agboss check --sync-only`. The skill provides headless `--json` workflows for Day-2+ maintenance: production readiness, retention compaction, unattested-start audits and GDPR erasure (`agboss erase`, `eval find-provenance`), structure-first trace mining and budget-capped scoring with the Judge-First recalibration rule and untrusted production-text envelopes (`eval mine-traces`, `eval score-traces`, `eval calibrate`, `eval rescore-baseline`), rolling-deploy graph refactoring with live-snapshot compatibility and held-execution operations (`agboss snapshots export|activate`, `agboss check --against`, `eval diff`, `agboss holds list|lift|cancel`), multi-suite dataset graduation and DTO migrations plus custodian holdout rotation and intent-backed policy retirement (`eval extract-cases`, `eval migrate-cases`, `agboss holdout status|verify|rotate|burn`, `eval deprecate`), and cross-family profile model upgrades and Prompt Diets — with unambiguous intent routing across `agboss`, `agboss-pipeline` and `agboss-evolve`, verified by `npm run check:docs`. No migration; run `npx agboss skills sync`.
- **A checkpoint is sealed at rest** (#1401): with a `piiSecret` every channel value, pending write and `metadata.writes` of a checkpoint is AES-256-GCM-encrypted (a key derived from the secret, purpose `agboss/pii/checkpoint-seal/v1`) by the application's checkpointer, over any `BaseCheckpointSaver`, so a store keeps ciphertext only. `previousPiiSecret` opens what the old key sealed and the next write re-seals; a value no key opens, or one never sealed (there is no unsealed 0.1.1 fallback), is the new `CheckpointUnsealError` (`checkpoint.unseal-failed`) and the resume fails closed with the checkpoint untouched. An application with no `piiSecret` (an instance's own key) seals nothing.

  `[pii.secret-required]` now also fires — at assembly and in `agboss check` — for a durable `@DatabaseStorage` (anything but `InMemoryDatabaseStorage`, SQLite `:memory:` or a temporary file) with any `@PiiPolicy`, any `@Rag` or any project DTO field `sensitive: PiiAction.*`, even when nothing tokenizes, and no `piiSecret`; a `testWith` assembly keeps its test key.

- **An intended change of behaviour is told from a regression: intent changes are signed items** (#1449): a change of _what is right_ — `expected`, `expectedStatus`, `expectedError`, `tools`, a turn's `pauses`, `retrieval`, `judges`, `variants`, tags and cohorts, a suite's `runs`, Pareto budgets, slices, thresholds and `toolEvalMode`, and retiring a case or a suite — is no longer signed on its own: it is signed under an **intent change**, one YAML file per change at `eval-suites/intent-changes/<workflow>/<id>.intent.yaml` (`id`, `workflow`, `statement`, `scope: { cohorts, nodes? }`, pseudonymized `evidence`, `supersedes?`; it has no `status`: a draft until an approver signs it, never edited once signed). What needs one is read from the **parts that moved**, never from `--kind`: `agboss eval approve --kind structural` on a rewritten expectation is refused (`eval.intent-required`), and `agboss gate check` finds one a person signed as `structural`, `calibration` or `waiver` anyway (`[eval.intent-required]`). The scope is checked against the cohorts the case had when the base branch signed it, recorded in that signature (`cohorts`, `isInvariant` on the ledger entry), so moving a case out of a cohort in the same change gains nothing; an invariant is never rewritten, retired or stripped of its flag, and no intent change names one (`[eval.intent-covers-invariant]`). New: `eval approve --intent <workflow>/<id>`, `eval deprecate --intent <workflow>/<id>` (a case or a suite's policy is retired under one), `eval mine-traces --propose-intents` (a draft per cohort that agrees in direction: no cohort, no statement, evidence by id, never signed), `eval run --project <dir> --base <ref>`; gate findings `[eval.intent-required]`, `[eval.intent-not-approved]`, `[eval.intent-scope]`, `[eval.intent-covers-invariant]`, `[eval.intent-edited]`, `[eval.intent-chain]`, `[eval.intent-invalid]`. A failed approved case carries `attribution` in its run report (`FailureAttribution`: `judge-unreliable`, `eval.simulator-invalid`, `provider-drift`, `RegressionDetected`, `against-rewritten-expectation`, `unsigned-rewrite`), and `intentDriftSuspected` with the evidence when a draft intent change covers its cohort — a note that never turns a failure into a pass, changes no exit code and is never written into a baseline. A case's surface now keeps a turn's scripted pauses and its own tool expectations as parts of their own (`pauses`, `turnTools`), so a changed pause outcome is told apart from a migrated input: **a case surface hashed by 0.1.1 or an earlier 0.1.2 build is stale once and is signed again**. A project that retires cases with `eval deprecate` adds `--intent`. New names in `@agboss/core/eval`: `FailureAttribution`, `CaseAttribution`, `IntentDriftSuspected`, `IntentEvidence`, `EvalCaseReport.attribution`; in `@agboss/core/internal`: `intentFindings`, `parseIntentChange`, `intentSurfaceOf`, `intentCovers`, `semanticMovesOf`, `attributeFailure`, `ExpectationChange`, `LedgerCode.Intent*`, `SurfaceKind.IntentChange`.
- **An invariant case has a legitimate way out** (#1449, decision 119): `agboss eval deprecate --case <suite>/<case> --invariant --reason "<why>" --key <key>` retires a case that guards an invariant under no intent change (`--intent` is refused with `--invariant`; a person touches the key, a banner says what is retired first). It signs a new record kind, `ChangeKind.InvariantRetire` (`invariant-retire`), that the ledger and the gate read as a retirement; the gate accepts it only for an item whose earlier approval guards an invariant, with a reason and without an intent change (`[eval.intent-covers-invariant]` / `[eval.intent-required]` otherwise). An ordinary `retire` or `--intent` over an invariant is still refused, so no intent change ever covers an invariant. New name in `@agboss/core/internal`: `isRetirement`.
- **The static guarantees S1–S9 are stated, and `agboss explain` says which one a rule serves** (#1455, #1453 decisions 32 and 43): [Wiki → Guarantees](https://github.com/agbossjs/agboss/blob/main/wiki/Guarantees.md#the-static-guarantees) gives, for each of S1–S9, what holds, the rules that establish it, what it assumes (C1–C5), the tests that prove it today and what no checker reaches; it also names the points the code does not hold yet (time and token bounds, #1462; the hold on a rollback overrun, #1458). `agboss explain <rule>` prints `Serves:` (a guarantee, or "a rule of shape", "a rule of naming", "advice", or a code another layer reports), `Grade:` (error or warning) and `Since:` (the release the code appeared in), and `explain --json` carries the same as `statement`. A test fails for a rule code of the catalog or of `RuleCode` that says none of these, and for a warning that a guarantee names. The policy for adding, tightening and removing rules is on the page. New internal names (`@agboss/core/internal`): `ruleStatementOf`, `rulesServing`, `statedRuleCodes`, `GUARANTEE_TITLES`. The catalog now lists `[limits.history-ttl-required]` and `[context.reserved-field]`, and `[pii.secret-required]` is no longer listed under Warnings: it is an error.
- **The framework holds a tree it cannot continue instead of failing it** (#1458, ADR-0040): a checkpoint value no key opens (`CheckpointUnsealError`, #1401) freezes the tree in its own `frameworkHold` slot on `agboss_tree_fences` (beside an operator's `app.pause`; `holdEpoch`, `held_at`, `lift_at`, the build and the reason; `InterruptMode.Immediate`: the one `fenced_through_token` rises). No step runs, nothing is undone, the checkpoint stays; the call resolves `ExecutionStatus.Paused` with `isHeld` and `holdReason` (`HoldReason`: `checkpoint-unreadable`, `required-input-missing`, `restored-value-invalid`), the thread's status is `Held`. While held `app.resume` of an answer is refused (`ExecutionError.Held`) and an expiry or a sweep moves nothing. `app.cancel` of a held tree whose checkpoint cannot be unsealed fails closed, `ExecutionError.HoldUndoBlocked`, before it writes anything — the checkpoint and the hold stay and `forgetTree` is not called; `app.stop` overrides the hold and keeps a header-only `Stopped` record with `checkpointUnreadable: true` (`ExecutionHistoryRecord`). Every hold is logged (`execution.held`), counted (`agboss.instance.executions.held`, `agboss.cluster.executions.held`, `onExecutionPause.isHeld`) and reported by the readiness check `held-executions`. Store contract: `raiseFrameworkHold`, `clearFrameworkHold`, `listFrameworkHolds` and `PauseMarks.hold` (in-memory and SQLite; PostgreSQL and MongoDB follow). Added public names: `HoldReason`, `FrameworkHold`, `ExecutionError.Held`, `ExecutionError.HoldUndoBlocked`, `ThreadStatus.Held`, `StatusTrigger.Hold`, `HealthComponentKind.HeldExecutions`.
- **A required input without a value, and a restored value that no longer fits its DTO, hold the execution instead of running the step on wrong data** (#1458, ADR-0040): when a node is about to run and a required field of its input has no value in the path scope — a deployment continued an execution under a changed program, or the analyser has a bug — the step is stopped before any of its code and any model call (`RequiredInputMissingError`, naming the node, the field and the producers the analysis expected, never a value). It passes through the step as it is, is not retried and no `.onError` takes it (`execution.hold` is a no-handler code); the pass ends with the tree held (`holdReason` `required-input-missing`). A tree continued under another `configHash` than the one that wrote its checkpoint has the path-scope values the nodes read checked against their DTOs before any node reads them (`RestoredValueInvalidError`: the slot, the DTO and the failing fields by path — never a value, never repaired); a mismatch holds the tree (`restored-value-invalid`, `heldByBuildId` the build's `configHash`). Inside one configuration nothing here fires.
- **`app.listHeld`, `app.liftHold`, `app.cancelHeld` and `agboss holds <list|lift|cancel>`** (#1458, ADR-0040): the executions the framework holds are listed a page at a time (`reason`, `heldByBuildId`, `limit`, `cursor`), lifted together once the cause is fixed — a rollback lifts, in one call, the hold of every execution the bad build held — or cancelled together. `app.liftHold` clears the `frameworkHold` slot only (`app.unpause` the operator's pause only: with both set the tree stays frozen until both are cleared) and is crash-safe: it first latches `lift_at` on the tree's hold row, then moves every open pause's `expiresAt`, `remindAt` and `maxExpiresAt` later by the time the tree was held — once per hold epoch (`shiftedHoldEpoch` on the pause record, `shifted_hold_epoch` in SQL stores) —, skips a pause that had expired before the hold, clamps a shifted deadline to the run's and a quorum's deadline and clears a reminder the deadline overtakes, and only then clears the hold; a lift that died half way is finished by calling it again, shifting nothing twice. The tree continues from the step it was held at, once, by its holder (the recovery sweep and the answered-pause wake). While a tree is held `app.setPauseTimeout` and `app.reassignPause` refuse (`ExecutionError.Held`) and the reminder look leaves its reminders due. `app.cancelHeld` runs each tree's undo through `app.cancel`; one whose undo is blocked fails closed (`ExecutionError.HoldUndoBlocked`) with its hold standing. `agboss holds lift|cancel` changes nothing without `--dry-run` or, where stdin is not a terminal, `--yes`. Store contract: `latchHoldLift` on the lease store, `shiftForHoldByTenantIdAndPauseId` on the pause store (in-memory and SQLite; PostgreSQL and MongoDB follow). Added public names: `HeldExecution`, `HeldChange`, `HeldChangeOutput`, `HeldChangeOutcome`, `HeldCommand`, `HeldSelection`, `ListHeldQuery`, `PauseRecord.shiftedHoldEpoch`, `StatusTrigger.LiftHold`.
- **A run-time guard holds every `idempotent` step to what its services say** (#1459, part C, ADR-0041, decisions 41, 48 & 57 of #1453): the container hands a class a service that says what it does behind a per-port proxy, and every call is checked against where it is made, by an `AsyncLocalStorage` scope stack — an `idempotent` tool, action or undo calls `pure` and `reads` in its own body, `writes-db` and `writes-idempotent` inside `Idempotency.runOnce`, `writes-external` inside `sendOnce`'s `send` (at most one call per `sendOnce`), `writes-idempotent` inside the new `Idempotency.fenced(name, fn)`; `reconcile` reads only and `isDefiniteFailure` is pure, for every component. A refused call throws `IdempotencyError.UnprotectedWrite` (`idempotency.unprotected-write`: the step, the port, the service, the effect and the scope, nothing of an argument or a result) before the service runs; a nested `Idempotency` call is `IdempotencyError.NestedEffect`. An `at-least-once` step is not wrapped. The guard is on in production, `testWith` and the unit runners that call a tool or an action; it adds no store call and no model call. `Idempotency.fenced` is the lightweight fence for a naturally idempotent write: it renews the lease (which reads the cancel and erasure mark), asserts it held before and after, and stores nothing — a zombie's delayed `PUT` can still overwrite a newer value unless the target checks a version or an ETag. The Guarantees page states S9 and the new assumption A20. New public names: `Idempotency.fenced`, `IdempotencyError.UnprotectedWrite`, `IdempotencyError.NestedEffect`.
- **A service, a port, a token, an MCP server and an A2A agent say what they do; `agboss check` verifies every tool and action against it and reads the source for the rest** (#1459, part B, #1453 decisions 31, 41, 48, 57 & 73): `effect: "pure" | "reads" | "writes-idempotent" | "writes-db" | "writes-external"` on `@Injectable`, the new `@Port` (an abstract class; a class that serves a reading and a writing port is one class, and each tool is checked against the port it injects), `new InjectionToken(description, { effect })` (`provide(TOKEN, value)` refuses a value with methods for a token that says nothing), `@McpServer` (with `toolEffects` for the tools that differ) and `@A2AAgent`; `writes-idempotent` carries a `reason`. `[effect.read-only-reaches-write]` now reads those statements (a reading service passes, a silent MCP server or A2A agent counts as writing), `[effect.port-incompatible]` catches an implementation that says less than a port it serves, `[effect.reason-required]` a `writes-idempotent` with no reason. The source rules run in the language layer of `agboss check` (exit 3) on the shared source analyzer: `[effect.service-undeclared]` (an `@Injectable` that holds a client, uses `fetch`/`process.env`/…, or loads a runtime import outside `@agboss/*`, `import type` and the pure Node stdlib, itself or through a helper), `[effect.ambient-io]` (a tool, an action or a read-only kind does I/O itself or through a helper), `[effect.read-only-kind]` (a router, judge, guardrail, `@ToolApproval`, `@ExternalTask` and the like inject nothing that writes; `@ToolApproval` and `@ExternalTask` async hooks are read-only by kind, decision 73) and `[effect.unprotected-write]` (an `idempotent` tool or action writes only inside the `Idempotency` callback of the write's kind). `@AllowAmbientEffects({ reason })` is the narrow hatch: the reason is never empty, it does not exempt a `@Tool`, `@Action` or `@Injectable` from declaring `effect`, and the allowances of a class are one list, `allowancesOf(cls)`, printed by `agboss describe`/`--json` and covered by `configHash` (`@AllowInProcessState` of #1460 records through the same list). A subclass serves the ports its parent serves. New public names: `Port`, `AllowAmbientEffects`, `ServiceEffectClass`, `ServiceEffectOptions`, `ExternalEffectOptions`, `InjectableBaseOptions`, `Allowance`, `AllowanceKind`, `AllowanceOptions`; `InjectionToken` takes an optional second argument and `McpServer` and `A2AAgent` the two options.
- **`@AllowInProcessState({ reason })`: the one escape hatch of the statelessness check** (#1460 AC3, #1453 decision 79): a class decorator in the grammar of `@AllowAmbientEffects` — a reason that is never empty, recorded in the one allowance list `allowancesOf(cls)` (kind `in-process-state`), printed by `agboss describe` and `describe --json` (`effects[].allowances`, a service that says nothing but carries the allowance is listed too) and covered by `configHash`, so adding or removing it is a changed build. `agboss check` accepts the marked component for `[state.instance-field]`, `[state.static-field]` and `[state.module-binding]` — its fields, its statics and the module-level state it or a helper it reaches writes — and exempts nothing else: another component writing the same helper state is still reported, and no other rule is lifted. New public name: `AllowInProcessState`. No migration.
- **`agboss check` reports state a component keeps between calls** (#1460): an instance field written or changed in place (`this.seen.add(id)`, `this.n++`) outside the constructor and the lifecycle hooks (`[state.instance-field]`), a static field that is not `readonly` (`[state.static-field]`), and a module-level `let`, or a module-level `Map`, `Set`, array or object changed in place, by the component or by any in-project code it reaches, a helper module included (`[state.module-binding]`). Each problem names the field and why another instance would not have it. The check reads the source (the analysis of #997), so a project that does not run ESLint gets the same verdict; `agboss/no-component-state` stays for the editor. A new check named `statelessness` appears in `agboss check --json`'s `checks`. No migration.
- **`gate run` builds and attests** (#1461, ADR-0042, decision 106). After `gate check`, `gate run <trigger>` runs the `build` stage (`agboss build` of the profiles the trigger attests, where `gates.yaml` declares a `build:` for a protected trigger or the trigger attests) and the `attest` stage (the manifest signed with CI's own attester key — `--attest-key <file>` or `AGBOSS_ATTESTER_KEY_PATH`, no hardware key — in the namespace `agboss.build-attestation.v1`, checked against the registry before it is written; the key must be an active `attester`). `agboss build` seals `policyAttestedProfiles` as the sorted union of every trigger's `attest:` list in canonical form, so a `staging` build is refused at start as a build of `production`; without `--profile` it seals every profile a gate attests. The metric `agboss.instance.build` is back: an info gauge of `1` labelled `build_id`, `attested` and, when it is not attested, `unattested_reason`. The environment names `AGBOSS_UNATTESTED_START_REASON`, `AGBOSS_MANIFEST_PATH` and `AGBOSS_SIGNERS_PATH` stand beside `AGBOSS_SIGNERS_ROOT` and `AGBOSS_SIGNERS_CHECKPOINT`, which both `AGBOSS_SIGNERS_PATH` and the checkpoint must accompany. ADR-0042 says why `retire` is for a key that did not leak and `revoke` for one that may have. New: `canonicalProfileKeyOf` in `@agboss/core/internal`.
- **`StepError.CodeTimeout`: the code of a read-only component is cut at the cascade's timeout** (#1462, decision 102). A code `@Router` whose `route()` runs past `defaults.actions.timeout` fails its step with `StepError.CodeTimeout` (`code` `"step.code-timeout"`, facts `codeName`, `codeKind`, `timeout` and the step's coordinates) — not `ActionOutcomeUnknown`, which stays with `@Action` and its undo: this code changes nothing, so nothing is unknown and a retry is safe. The framework stops waiting; it cannot stop the code. The same cut applies to a code `@Arbiter`'s method, a code `@Judge`'s `judge()`, a code guardrail's `check()`, a `@ChannelSelector`'s `selectChannel()` and the async hooks of a `@ToolApproval` / `@ExternalTask` (`assign`, `resolveTimeout`, `permitAnswer`, `permitTimeoutChange`, `permitReassign`, `onExpired`; a hook that hangs fails the pause call with the `CodeTimeout` as its cause). A code `@Router`, `@Arbiter`, `@Judge`, a code guardrail and a `@ChannelSelector` take an optional `timeout` over the cascade's `defaults.actions.timeout` (`[limits.timeout-invalid]` for a value that is no duration; a pause target's own `timeout` stays its deadline, its hooks take the cascade's). `[limits.timeout-required]` names "set its own timeout" for these too.
- **`agboss gate run <trigger>` runs the `eval` stage** (#1464, #864): where `gates.<trigger>.eval` is declared, the suites it names run on the application after the tests and before the build, through the machinery of `agboss eval run --all` — the Judge Gate asked as the gate's own trigger (the strict profile and a ttl of 0 on `protected`, `release` and `schedule`, never a person's local cache), each suite against its committed baseline (a regression is exit `5`), the cohort and Pareto gates, and one meter for `maxSpend` and `maxTokens` of the whole stage (`eval.budget-exceeded`, exit `8`). The mode is the policy's, else `fast-gate` on a pull request and `stability` elsewhere; `suites` is a list of names, `affected` (a pull request needs `--base <ref>`: the base branch's baselines say what changed; a protected ref, a release and a schedule run whole) or, by default, every suite. The stage is `eval` in `result.stages` and `result.eval` (mode, suites run and skipped, spend, limits), and is no longer in `result.pending`; on `--pr` it is named in `result.deferred` and never run.

  The run is built from the policy alone, so a gate never accepts less than it asks: a `suites` list that is empty or names a suite the application does not have, a `maxSpend` without its `maxTokens` twin, and a `replayCache` or `replayCacheTtl` on a schedule, a release or a holdout run are `gates.invalid` (exit `7`) before any model is called; `gate run` has no `--no-baseline`, `--skip-judge-gate`, `--save-baseline` or `--trigger`. A gate that asks for the hidden holdout set (`holdout: true`, `holdoutMaxAge`) stops with `eval.holdout-unavailable` (exit `8`) before any model is called until the holdout store (#1468) is wired in. Nothing replays yet (#863's replay cache).

- **A queued child is claimed only by a build that may continue it** (#1465 part 2, [ADR-0043](https://github.com/agbossjs/agboss/wiki/ADR-0043-Resume-across-a-deployment-is-a-proof-between-two-snapshots)): a child a parent queues names the build that queued it — `buildId`, `snapshotHash`, `buildSequence` — and the launch point `entryKey`, `"${rootWorkflow}:${parentWorkflow}:${launchingNode}"`. An instance computes, in TypeScript from the snapshots of its store, the `(snapshotHash, entryKey)` pairs its own build can continue — no problem in the relation at the launching node of the parent and at the start of the child, both read with the tree's root — and passes them with its rank to the one atomic claim, which takes a child only when its pair is among them and its rank is not above the claimer's. An older build in a rolling deployment never runs a child a newer one queued; a build that cannot continue a launch leaves its children to one that can. The same filter holds for the isolated-worker listing and claim. A row with no recorded build (a queue of your own) is claimed as before. New public names: `ChildClaimEligibility`, `ChildClaimEntry`; `QueuedChildExecution` gains the four optional fields. **Breaking for a store of your own** (PostgreSQL, MongoDB, Redis follow): `ChildExecutionQueueRepository.claimFirstByStatusQueuedOrderByDepthDesc`, `findQueuedIsolatedWorkerChildren` and `claimIsolatedWorkerByTenantIdAndExecutionId` take an optional last `eligibility` argument and must keep to it atomically; the contract cases are `child-execution-queue-build.cases.ts`. For the Upgrade Guide.
- **`@Application({ deployment })`: the liveness row's interval and TTL, and scale to zero** (#1465 part 2, #786, ADR-0043): `heartbeatInterval` (default `seconds(30)`), `livenessTtl` (default `seconds(150)`, five intervals; not below the interval, `[limits.timeout-invalid]` as for every timer), `scaleToZero` (default `false`) and `allowScaledToZeroOlderBuilds` (default `false`). Where no instance is alive between two requests, `scaleToZero: true` makes the builds look leave alone what rests under the highest registered build while no instance at or above its rank is alive (it is asleep), and hold what an older build left only once the build that looks has been registered for `livenessTtl`; `allowScaledToZeroOlderBuilds: true` leaves an older build's executions alone for want of a live instance (a traffic split between revisions). New public name: `ApplicationDeploymentOptions`; `BuildStore.listBuilds` answers `ListedBuild` (the rank and `registeredAt`).
- **The reminder look reminds only of a pause its build may continue** (#1465 part 2, ADR-0043): an older or incompatible instance of a rolling deployment no longer sends the reminder of a pause a newer build took — the resume gate's question without its stamp, as the poll's — and the reminder stays due for the build that can.
- **A paused or recovering execution crosses a deployment when its state is provably compatible** (#1465, [ADR-0043](https://github.com/agbossjs/agboss/wiki/ADR-0043-Resume-across-a-deployment-is-a-proof-between-two-snapshots)): the default of `app.resume`, recovery and the expiry look is no longer "the same `configHash`, else the project's `onIncompatibleResume`" but "the same snapshot, or no problem in the relation between the two builds' snapshots at the node the execution rests at, and a `buildSequence` not below that of the build that took it last". A prompt edit strands nobody; an agent added on another route strands nobody; a removed or added required field of an answer, an undo that reads another DTO, a renamed node, a reordered launch or a tightened ceiling is refused with `ExecutionError.IncompatibleResume` whose message lists the `[resume.*]` problems by node and field, and the pause stays pending. A build registers its snapshot and takes a monotonic rank at start (`agboss_snapshots`, `agboss_builds`, `agboss_build_instances`, `agboss_execution_builds`), renews a liveness row every 30 s and removes it when it stops; each root execution names the build that started it and the build that took it last, which only a build of the same or a higher rank may change, so an older instance of a rolling deployment never takes or downgrades what a newer one touched. When no live build can continue an execution it is held (`HoldReason.NoCompatibleBuild`, `no-compatible-build`) before its pause deadline expires, and `app.liftHold` refuses a lift by a build whose rank is below that of the build that took the execution last (`hold.lift-refused`). `agboss check --against <file>` now reads the resume snapshot of a `describe --json` file, or an export of a store's live snapshots with the number of executions resting at each point, and names every resting point the new build cannot continue (`[resume.*]`, exit 6).
- **`describe --json` carries the resume snapshot** (#1465, ADR-0043): `snapshotFormatVersion: 2`, a `snapshotHash` and, per workflow, `resumeContracts` — the path scope's reachable states at every node, what each node reads, what each edge writes, every DTO's schema, the open-undo contract of each undoable action, the agent loop's tools and answer variants, the contexts' schemas, the launches in their ticket order, the `.onError` table, a router's routes, a child's finishes, the PII policies and the ceilings. `snapshotHash` hashes these facts and nothing else, so a prompt edit keeps it. A new pure relation, `restingProblems(old, new, { workflow, node })`, answers whether an execution resting at a node of one snapshot may continue under another: the path-scope analysis started in mid-path over the new graph, every persisted channel checked (`[resume.incompatible-scope]`, `[resume.missing-value]`, `[resume.incompatible-answer]`, `[resume.incompatible-compensation]`, `[resume.incompatible-agent-loop]`, `[resume.incompatible-context]`, `[resume.incompatible-launch]`, `[resume.incompatible-routing]`, `[resume.pii-policy-changed]`, `[resume.tightened-limit]`, `[resume.node-removed]`, …). A renamed node is a removed one.
- **`agboss snapshots export | activate`, `app.exportLiveSnapshots()` and `app.activateBuild()`** (#1465, [ADR-0043](https://github.com/agbossjs/agboss/wiki/ADR-0043-Resume-across-a-deployment-is-a-proof-between-two-snapshots)): `agboss snapshots export --json` writes every resume snapshot the application's store holds, each with its builds (`buildId`, rank, whether an instance is alive) and the number of executions resting at each `workflow › node` — the file `agboss check --against` reads before a deployment. `agboss snapshots activate --build <buildId> (--dry-run | --yes)` is the rollback: the build takes the highest rank, so what a newer build took last and the framework held (`no-compatible-build`) is lifted by `agboss holds lift` and continued by it; a build never registered is `snapshots.unknown-build` (exit 3). Neither command registers the checkout it runs from; such an instance has no rank, so it fails closed: no worker, recovery sweep or timer runs on it, and `execute` / `resume` are refused (the resume gate refuses, never skips, a build with no registered rank: `[resume.build-unregistered]`). New public names: `BuildCommands`, `ActivateBuildCommand`, `BuildActivation`, `LiveSnapshotsExport`, `ExportedSnapshot`, `ExportedBuild`, `RestingCountAt`. The metric `agboss.instance.resume.skipped_newer_format` counts the executions an instance left to a newer build for a snapshot format it does not read.
- **Every case, suite policy, judge and the project's policy has a protected surface, and `agboss eval surfaces` shows it** (#1466, ADR-0038): everything that can change the gate's verdict — a case's input, turns and scripted pauses, history, effective contexts, variants, world (`given`, the digests of its tool cassette and attachments), expectations, hooks, tier and flags; a suite policy's target or start, tool mode, sandbox stubs, model provider, hooks, judges, suite tools, runs, cascade, slice and Pareto settings; a judge's prompt identity, model identity, fixtures, tolerances and the digest of its source; the project's `gates.yaml`, script bodies, test-runner configuration, runtime compiler options (project policy only, never per node) and the signature level — is a set of named parts, each the digest of its meaning, and one surface hash over them. The canonical form carries a format version (`SURFACE_FORMAT_VERSION`); reformatting, renaming a file, the order of a set or of keys, line endings and moving a case change nothing; a value that cannot be said (`NaN`, a symbol, a cycle) fails closed. `agboss eval surfaces [--suite <name> | --judge <name> | --policy | --all] [--json]` lists every surface with its parts and hash; a judge or a class whose source the analyzer cannot digest is an error (`eval.surface-uncanonical`, exit 3), never a silent gap. A baseline or a score cache is bound to the surface hashes it was produced from (`unmatchedSurfaces`): one that does not match is refused naming the surface (`[eval.surface-mismatch]`). New in `@agboss/core/internal`: `caseSurfaceOf`, `suitePolicySurfaceOf`, `judgeSurfaceOf`, `judgeEvidenceOf`, `projectPolicySurfaceOf`, `surfacesOfSuite`, `surfaceOf`, `diffParts`, `unmatchedSurfaces`, `canonicalJson`, `canonicalDigest`, `functionSourceDigest`, `promptIdentityDigest`, `modelIdentityDigest` (an `endpoint` is never part of a model identity), `policyOfYaml`. New model setting `modelSnapshot` (the provider's pinned or observed version of `model`). Not in this change: the signatures (#1467), baseline v3 and score-cache binding in their writers (#864, #863), the node report's `configHash` (#862).
- **`approved` is derived from a signed ledger bound to the surface hash** (#1467, ADR-0038): `eval/approvals.jsonl` is append-only, one signed batch per line — one touch of a key signs 1 or 800 items — and an item is approved when the head of its chain holds its current surface hash (#1466) and a registered approver signed it. An edit makes it `stale` by itself; an approved item removed with no retirement record is `orphaned` (`[eval.approval-orphaned]`); two branches that signed one item leave a fork (`[eval.approval-forked]`); a branch must keep every line of its base ledger (`[eval.ledger-not-appended]`); an item with no approval is `[eval.approval-unsigned]` in a project with a baseline, a notice in one without. The state `reviewed` is gone. Signatures are SSH signatures (SSHSIG v1) in domain-separated namespaces (`agboss.approval.v1`, `agboss.signers.v1`, …), verified in pure `node:crypto` — Ed25519, ECDSA P-256 and the FIDO2 `sk-` forms with the user-presence bit asserted under a hardware-key policy — and tested against signatures OpenSSH itself makes; only signing calls `ssh-keygen`. `signers.jsonl` is the signers' registry: an append-only chain, each record signed by an approver it already holds, with `registryGenesisHash` pinned outside the repository (`AGBOSS_SIGNERS_ROOT`, `AGBOSS_SIGNERS_CHECKPOINT`, else a local pin keyed by the git common directory); `retire` pins a `ledgerCutoffDigest`, `revoke` turns the active approvals of a compromised key stale and must co-revoke or reaffirm every signer the key added. New commands: `agboss eval review | approve | deprecate`, `agboss signers init | add | retire | revoke | list | pin`; `eval approve`, `eval deprecate` and the signing `signers` commands exit 2 with `usage.human-touch-required` where a hardware key is required and nobody can touch it. Not in this change: the `signing` line of `gates.yaml` read through the policy of #1464 (the signature level is read from `signing.mode` of `gates.yaml` directly), `signers reset`, the ratchet and waivers (#864), build attestation and `eval-cache` signing (#1461, #863). New names in `@agboss/core/internal`: `verifyLedger`, `verifyRegistry`, `deriveStates`, `groupChanges`, `verifySshsig`, `signSshsig`, `ChangeKind`, `ItemState`, `LedgerCode`, `RegistryCode`, `SignerRole`, and the rest of the trust module.
- **`agboss signers reset` starts a repository over with a fresh trust root** (#1467): `agboss signers reset --key <path> [--id <name>] [--yes] [--signers <file>] [--ledger <file>] [--json]` replaces `signers.jsonl` with a fresh `genesis` record, clears `eval/approvals.jsonl`, re-signs an existing `gates.yaml` so `gate check` stays green, overwrites the local pin and prints the new `AGBOSS_SIGNERS_ROOT` and `AGBOSS_SIGNERS_CHECKPOINT` for CI. Refuses without a human touch when hardware keys are required (`usage.human-touch-required`, exit 2) and requires `--yes` when `signers.jsonl` or `eval/approvals.jsonl` already exists (`usage.confirmation-required`, exit 2).
- **The holdout is in custody: a store outside the tree, a signed state, a monthly budget and the gap** (#1468): a suite pins its hidden cases by an immutable `holdoutReference` (`holdout:sha256:<hex>` or `<scheme>://<uri>@sha256:<hex>`; `@EvalSuite({ holdoutReference, holdoutMaxGap, holdoutBudget })`) whose set — the pure data of `casesFrom` — lives in a `HoldoutStore` (`@agboss/core/eval`; the built-in content-addressed filesystem store at `AGBOSS_HOLDOUT_STORE` / `--holdout-store`). The state — the custodian's `publish`, `burn` and `rotate`, CI's `query` — is an append-only chain signed under `agboss.holdout.v1`, outside git, verified against the signers' registry and pinned by `AGBOSS_HOLDOUT_CHECKPOINT`. A holdout runs only on a protected `release` or `schedule` gate (`canRunHoldout`, evaluated before the store is read), within `eval.holdoutBudget` queries per suite per UTC month (default 10), and reports only the gap — visible minus hidden pass rate — against `holdoutMaxGap` (default 0.10): `[eval.holdout-gap]` (exit 5); every refusal is `[eval.holdout-unavailable]` (exit 8). New: `agboss holdout status | verify | burn | rotate` (burn and rotate are human-only), `eval.holdoutBudget` and `eval.holdoutMaxGap` in `gates.yaml`; `holdout: true` is valid only on `gates.release.eval` and `gates.schedule.eval` (`gates.invalid` elsewhere), and `[eval.holdout-invalid]` is the suite rule for the three options. The eval stage of `gate run` calls `holdoutStage` (the stage is wired by #864).
- **A knowledge base has a data map too, and a store can prove its map** (#1470, ADR-0037): a `@Rag`'s map is derived from its `scope` (`Shared` is kept; `Tenant` and `Custom` are deleted by tenant; `Owner` by tenant and owner), or declared as `static dataMap` on its source class, and `agboss describe` prints it with the stores'. `dataMapContract({ name, stores, schema })` in `@agboss/core/testing/contracts` checks a store's map against its real tables and columns (declared keys and actor columns exist, an identity column is an actor column); the store packages run it.
- **Every store class declares a data map** (#1470, ADR-0037): `static dataMap: DataMap` names the collections the store keeps, what each column holds (`DataKind`: payload, identity, amount, none), how erasure treats the rows (`ErasureAction`: delete, payload-tombstone, clear-field, keep), the column each key (`DataKey`: tenant, owner, thread, execution) is carried in, and where an actor's identity sits. A listed store without one is refused at assembly (`[store.data-map-missing]`; `NO_DATA` for a store that keeps nothing of a person), and `agboss describe` prints the map. Breaking for a store written outside the core: declare `dataMap` (the PostgreSQL, MongoDB and Redis stores follow). The in-memory and SQLite stores declare theirs; a test pins that the SQLite tables and columns and the maps name the same things.
- **Actor anonymisation** (#1471, #1453 decisions 46, 118 and 122): `app.eraseData({ tenantId, actorId }, { anonymiseOrgId?, reassignOpenPausesTo? })` and `agboss erase actor --tenant <id> --actor <id> (--dry-run | --confirm actor:<tenant>/<id> | --yes)` replace an actor's id — who answered a pause, was assigned or gave a command — by one deterministic, tenant-scoped, one-way pseudonym (`"anon:" + 32 hex`, domain-separated HMAC over a JSON array of domain, tenant and id) in the six stores that name an actor: pauses, paused runs, mailboxes, the pause-answer log, the thread status history and the kept executions. Nothing is deleted and no start is blocked; decisions, times, other actors and other tenants are untouched. `@DatabaseStorage({ anonymisationSecret })` names the key (never rotated); without it the key derives from `piiSecret` (`previousPiiSecret` probed on rotation); with neither the request fails closed (`erasure.no-anonymisation-key`). An actor that is the one assignee of an open pause refuses the request (`erasure.blocked-by-open-pauses`, the pause ids on the error) unless `reassignOpenPausesTo` moves them. SQLite: `agboss_actor_index`, `agboss_actor_rewrites`, `agboss_erasure_jobs.sealed_actor_id` (schema 107), `PRAGMA secure_delete = ON`. Also `agboss erase … --provenance-manifest-out <file.jsonl>` and `agboss eval find-provenance`.
- **An erasure request can be read and, while it is blocked, called off** (#1471, #1453 decision 116): `app.erasureStatus(jobId)` gives the final report of a completed request or the progress of an unfinished or cancelled one (`undefined` for an id nobody opened), and `app.cancelErasure(jobId)` atomically sets a request that is still in phase 1 (`blocked`, for instance `blocked-by-undo`) to the new status `ErasureStatus.Cancelled` / `EraseStatus.Cancelled` and releases its block, so new starts for the selector are accepted again; the trees it already cancelled stay cancelled, and a runner still draining finds its next save refused. In phase 2 (`erasing`) or after completion it fails closed with `erasure.cannot-cancel` (`erased_at` is irreversible), an unknown id with `erasure.unknown-job`. `agboss erase status <jobId>` and `agboss erase cancel <jobId> (--dry-run | --yes)` run them (`erase.cannot-cancel` exits 4, `erase.unknown-job` exits 3). A completed request is never reopened: a repeated `app.eraseData` for the same selector opens a new job. SQLite schema 106. Store follow-up: `ExecutionLeaseRepository.cancelErasure(jobId)` returning `{ kind: "cancelled" | "refused" | "unknown" }`, the unfinished-job queries and the one-active-job-per-selector index excluding `cancelled`.
- **`app.eraseData` erases by tenant, owner or thread behind the cancel fence, and reports** (#1471, ADR-0037): one operation, three selectors (`{ tenantId }`, `{ tenantId, ownerId }`, `{ tenantId, threadId }`), replacing `app.deleteTenantData`. Every request is a durable job on the lease store (`agboss_erasure_jobs`, resumed by calling it again): its block refuses new starts for the selector, every live tree gets the cancel mark and its undo drains within `undoDrainTimeout` (fail closed, the stuck trees returned; `abandonUndo: true` goes on and reports them), each tree's fence row gets the irreversible `erased_at` (every write of it is refused with `ExecutionError.Erased` afterwards) and the free-text pause reason is cleared, then every store executes its data map: rows deleted by their indexed key, and the fenced effects and outbound calls tombstoned — the key and mark stay, so a replayed business key is not charged again, and its payload is gone (`EffectErasedError`, `idempotency.erased`, raised before the fingerprint is compared). The report lists what was erased, tombstoned and kept by store, what an owner's erasure does not select (an actor's traces in other owners' executions), and what is out of reach, with the erased execution and thread ids sampled (at most 100) and counted. `agboss erase tenant|owner|thread` runs it (`--dry-run`, or `--confirm <selector>` / `--yes` where stdin is no terminal: `usage.confirmation-required`). In-memory and SQLite stores; the PostgreSQL, MongoDB and Redis stores, the object stores, `@Rag`, the actor selector (anonymisation) and `agboss erase status` follow.
- **An erasure reaches the object stores and the knowledge bases, and the recovery sweep finishes one that an instance left** (#1471, ADR-0037): `LocalDiskFileRepository`, `S3FileRepository` and `InMemoryFileRepository` erase the files of the scope's trees (a file is owned by its root execution) or of a whole tenant; a `@Rag` source erases by its scope through the new optional `RagSource.deleteScope({ tenantId, scopeId?, scope })` — a `Tenant` source's passages with the tenant, an `Owner` source's with its owner or the tenant, a `Custom` source's with the tenant, `Shared` never (a source that keeps passages for the selector and has no `deleteScope` refuses the request before anything changes; `SqliteFtsRagSource` has one; the folder of documents it was built from is out of reach). Every instance's recovery sweep takes the unfinished erasure jobs whose runner's lease is over and finishes them from the progress they saved, with the options they were opened with: one report, the block released when the job completes. The swept-thread owner tombstone (`threads`, `is_swept`) of an erased owner goes with the owner, so the thread id is free again.
- **Store-author SPI for erasure and anonymisation** (#1471). `@agboss/core/stores` exports what a store outside the core needs to keep the same rules as the in-core SQLite and in-memory stores: `holdShiftChange`, `takenChange` (`HoldShift`), `compactedRecordOf`, `markedRecordOf`, `endedStatuses`, `heldCursorOf`, `heldCursorParsed`, `matchesSearch`, `ActorGuard` (`ActorGuardKeys`, `RewriteBook`, `RewriteRow`), `actorIdsOf`, `ActorShape`, `rewrittenActors` (`ActorMap`), `anonymisingMap`, `rootExecutionIdOf`, `DEFAULT_TENANT_ID`, `PiiKeyPurpose`, the data map readers `dataMapOf`, `dataMapProblemOf`, `blockKeyOf`, `lookupHashesOfOpen` and `selectorKeyOf`, the erasure executors `erasedByMap`, `erasedOnSqlite` and `erasingOn`, and `StoreHoldPoint`. `ErasureInProgressError`, `EffectErasedError`, `ActorKeyMismatchError` and `ActorKeyMissingError` are exported from the root `@agboss/core` and from `@agboss/core/stores`.
- **The erasure contract** (#1472, #1453 decisions 25 and 46): `storeConformance({ …, erasure: { name, reset?, world(context) } })` and `erasureContract(target)` (`@agboss/core/testing/contracts`; `ErasureTarget`, `ErasureWorld`, `ErasureStores`, `RawRow`) prove erasure on raw rows: a canary is planted through the store API in every payload and identity field of every record the stores hold, for two tenants, two owners each and two actors per tenant; a tenant, an owner, a thread or an actor is erased and the backend's own rows — never its API — are swept: the subject's canary is nowhere, every other is where it was, the tombstoned stores keep their keys. A personal column of the data map that no canary reaches fails by name. Fault cases: a writer frozen when the erasure ran and thawing after it, an instance dying inside each store of an erasure and another finishing it with one report, a start meanwhile, a repeated request, an actor who is the one assignee of an open pause. A set that gives no `erasure` shows one skipped case, `erasure is not proven`. `
- **`erasureContract` fails on an undeclared collection or column; `dataMapContract` takes `{ collections }`** (#1472, decision 150): a new case reads the raw rows before and after an erasure and an actor's anonymisation and fails on any collection or column no store's data map declares — on a backend with no column catalog the proof now comes from the documents the stores wrote, with no new SPI. `DataMapTarget` is `{ schema }` (catalog backends, tables and columns 1 to 1) or `{ collections }` (MongoDB: collection names 1 to 1). A world's `rawRows()` leaves out the schema-version table.
- **A `@Channel` can poll the system it sent a pause to** (#1492): `@Channel({ pollInterval, maxPollInterval? })` and an optional `poll(ask: ChannelPollAsk<Target>)` method close the gap of a system with no webhook — a CI run, a batch job, a ticket behind a corporate network — and of a webhook lost in an outage, with no new decorator, flow step or CLI command. `send` and `poll` return the same `ChannelOutcome`: `ChannelOutcome.awaitReply({ externalRef?, nextPollIn? })` waits on (the next poll comes after `nextPollIn`, else `pollInterval`, held to `[seconds(5), maxPollInterval]`), `ChannelOutcome.decided(answer)` answers the pause — validated against the target's output DTO, recorded as `PauseResolution.DecidedOnPoll` (no actor, no delegate mark), the workflow resumed as if a webhook had answered. `ChannelPollAsk` carries `pauseId`, `externalRef`, `input`, `toolCall`, `askedAt`, `expiresAt`, `attempt` (from 1), `lastPolledAt` and an aborting `signal`. A throw, a call past the channel's `timeout` or an outcome the framework cannot use (`[pause.poll-invalid-outcome]`) never fails the workflow: it is told (`pause.poll-failed`, no payload), counted (`agboss.instance.pauses.poll_failures`, Prometheus `agboss_instance_pauses_poll_failures_total`) and retried after `pollInterval`, twice that, … up to `maxPollInterval` (default `max(4 × pollInterval, 10 min)`). `poll` reads only: `agboss check` reports a call through a port that writes, reached from `poll` through the class's own methods, or any use of `Idempotency` (`[effect.unprotected-write]`), and the same call is refused at run time before the port acts; `testUnit(Channel)` runs `poll` under the same guard. Three new diagnostics: `[channel.poll-interval-required]` (a `poll` method with no `pollInterval`), `[channel.poll-handler-missing]` (`pollInterval` or `maxPollInterval` with no `poll`) and `[channel.poll-interval-too-short]` (under `seconds(5)`, not a finite number, or a ceiling under the interval).
- **Many instances, one poll** (#1492, decision 72): a `PollLook` joins the expiry, re-send and reminder looks of the pause timers (so `app.checkLiveness()` and a stop cover it). A pause is polled only after its `send` returned (`markSent` schedules the first poll with `nextPollAt`; a pause with no `nextPollAt` — its channel has no `poll`, or it was opened under a build without one — is left to its webhook and its deadline), while it is pending and not past its deadline (from the deadline it is the expiry's alone). The poll is **claimed** by an atomic compare-and-set under a random token until the channel's `timeout` plus ten seconds (`claimPoll`): of any number of instances reading one due pause exactly one polls it per claim window. Every later write — the next schedule (`reschedulePoll`), the claim given back (`releasePoll`), the answer (`resolveOnPoll`) — applies only for the token's holder, so a pod that stalled past its claim and woke after a peer took the pause changes nothing, and a pod that died mid-poll leaves its claim to lapse. A webhook's `app.resume` and a poll's answer record exactly once (`resolveOnPoll` is a compare-and-set beside `resolve`, `expire` and `cancel`: no step runs twice); the `closed` notice is written with the answer. A tree held by the framework (`frameworkHold`), paused from outside (`app.pause`), cancelled or stopped is not polled and its pending poll keeps its schedule (the lift polls at the next tick, the hold's shift never moves it); a poll whose tree was frozen while it ran gives its claim back instead of recording. A build that could not continue the execution (ADR-0043: another snapshot with a problem at the resting node, or a `buildSequence` below that of the build that took it last, or a build that never registered) does not poll it. A checkpoint no key opens (`CheckpointUnsealError`) holds the tree instead of retrying. Polls run beside the loop (at most 20 in flight per instance), so a slow external API never stalls another look. `PauseTally` gains `pollFailed`.

### Fixed

- **The release waits up to 15 minutes for npm to list a version it just published** (#691): the check that the registry serves what was packed gave up after 5 minutes, but npm took about 10 minutes to list `@agboss/core@0.1.1` after accepting it, so a successful publish ended as a red run. No migration.
- **`eval --affected` no longer skips a suite of one node whose target changed** (#863, decision 145): a change to
  the prompt, code, model, tool or knowledge base of the `@EvalSuite({ target })` agent left the suite "unaffected".
  The baseline's `runtime` now records `targetDigest` (the source closure of the target and its bound tools, judges,
  guardrails and policies, its knowledge bases' identity, the prompt and model identity of its slots, and the
  application's operational configuration; no endpoint, no core version or lockfile), compared by `eval plan --affected`,
  `eval run --affected` and `eval status`; it is not part of the signed `suite-policy` surface, so `agboss gate check`
  asks for no new signature. A change of a judge alone leaves it unchanged, so `eval rescore-baseline` still applies.
  A target that cannot be pinned is `target-unpinned` and always runs. The same digest stops a prompt edit of a node
  suite from being attributed to provider drift. **Migration:** a baseline of a node suite written before this has no
  `targetDigest` and counts as affected once; save it again with `eval run --save-baseline`.
- **Three eval suite isolation, surface, and chaos fixes** (#884): (1) isolated eval attempts now share one `SequentialIdGenerator` across a suite run so every run receives a unique `executionId` and `threadId` instead of colliding on `execution-1` in `agboss eval calibrate`; (2) `agboss eval surfaces` now includes `eval-suites/` in its source project so suite-level and case-level `@Judge` classes referenced only from `@EvalSuite` metadata are digested without listing them in `@Application({ providers })`; (3) `agboss eval run --chaos` now builds a separate non-chaos evaluation gateway so the Judge Gate and judge checks never receive injected chaos faults, which apply strictly to SUT model calls.
- **A tool that uses `Idempotency` runs under `testAgent`** (#995): the frame of each `testAgent` / `app.runAgent` call holds a lease of its own (one per call, taken in the application's lease store, given back when the call ends), as a unit runner's frame does, so a tool's `runOnce` and `sendOnce` no longer fail with `context.unavailable`, and a second identical call replays its stored result instead of running or sending again. The per-port effect guard applies as before. No public name changes.
- **The component source text of the shared analyzer now follows behaviour, not formatting** (#997, fix round; decisions 50 and 80 of #1453): the closure text carries the module and imported name of every package, framework and Node built-in import (`got` → `ky` changes it), the top-level code of every file the closure touches (`CFG.rate = 2;`, `A.prototype.run = …`, `register(A);`), bare `import "./setup.js"` and `require("./helper.js")` (a computed one marks the closure incomplete), and the top-level code of the barrels a reference passes through. It no longer depends on file paths or the order of helpers (canonical order from the root; moving a helper to another file changes nothing), nor on optional semicolons, trailing commas, redundant parentheses, or anything only the type checker reads (`import type`, interfaces, type aliases, annotations, `as`, `satisfies`, generic arguments). Internal: no public name and no migration.
- **A stored value of the wrong type is `StoreError.UnreadableRecord`, as a stored text that is no JSON is** (#1230):
  JSON that is `null`, a number, a text or a list where the record is an object (an a2a task's status, a direct
  message's reply, a pause, a pause notice mailbox, an audit event, an outbound call record, a business key's facts, an
  a2a file's metadata, index entry, completion and expiry, a turn's route and steps, a turn's or a summary's text), a
  column of the wrong type (a BLOB where text is kept) and an execution tree value nested more than 512 levels deep failed
  with a raw `ZodError`, `TypeError` or `RangeError` at the core SQLite, turn store and file stores. They now fail with
  `StoreError.UnreadableRecord` (`store.unreadable-record`), naming the record, its ids and the failing field paths, never a
  value. A stored fenced-effect step that is not a step is the same error (it was a `TypeError`). `parsedStoredJson` takes
  an optional `schema`, and `readStoredValue` and `MAX_STORED_JSON_DEPTH` are exported from `@agboss/core/stores` for the
  store packages. No migration.
- **A lease take fails closed when the cancel mark cannot be read** (#1238): a lease take that cannot read the tree's marks no longer reads that as "no cancel": the take rejects with its lease released, so a late answer is not recorded into a tree that is ending or being erased. The recovery and sweep looks stay resilient.
- **An A2A stream no longer loses the first events of its run** (#1251): `SendStreamingMessage` and `SubscribeToTask` read the task before they attach their listener, and a fast delta emitted in that window was never sent as a chunk (the final artifact still converged, so only streaming fidelity suffered). A run in this process now keeps what it emits before its first listener attaches in one bounded queue (the subscriber bound: past it, nothing of that window is replayed and the stream is still correct at its end), replays it in order to the first listener and drops it when the run settles. Internal: no public name changes.
- **A skills-sync temporary folder dated in the future is swept, and the Wiki says what a live owner is** (#1258): a check killed while its clock ran ahead left `.agents/.agboss-skills-<skill>-<random>` or `.agents/.agboss-skills-lock-new-<random>` dated ahead, and both sweeps compare `now - mtime` with a bound, so a negative age was kept until the wall clock caught up. A leftover dated more than a minute ahead (the sync holds the lock, so no other check is mid-write) is now removed at once, under the same rule that keeps one holding the project's own files; a `-lock-new-` folder dated that far ahead is dated now on first sight and ages out like any other. Wiki → CLI no longer says a live owner on this host is never taken because of a date: one whose recorded start does not fit (a clock stepped under the holder, or a reused pid) is taken after `staleMs` of watching with no renewal. No migration.
- **A transport's settled usage is checked before the call is counted** (#1298): the `usage` a `complete()` answers and a
  `stream()`'s `result` settles with must hold whole, non-negative token counts (not NaN, Infinity, a fraction, a negative or a
  text; cached-token counts too when given) and a `cost`, when given, that is a finite non-negative amount. A malformed one is
  the project's bug (`ConfigError.ModelProvider` naming `complete(request)` or `stream(request)`; a bad `cost` is `ConfigError.ModelCost`): the breaker is told nothing,
  the rate-limit room is released, and no NaN tokens or garbage cost reach the ledger, the token caps or the budgets. A bad
  `cost` used to fall through to the price table or fail later at the ledger. No migration.
- **The PII policy hash tells apart what it masks with** (#1346): `PiiPolicySet.fingerprint`, the key of a cached
  masked transcription, left out a policy's own `secret` (a rotated key reused a transcription tokenized under
  the old one), hashed every `mask({ pattern })` regex as `{}` (two patterns collided) and ignored a policy's
  `modelProvider`. It now holds a key id of each policy's own key (never the key), each regex's source and flags,
  and the provider's name; a policy's `previousSecret` is what the rotation lookup hashes. No migration: a
  transcription cached before is made again once.
- **The worst case of a flow counts a launch's branches on its `.onError` side path too** (#1456, Decision 98): a join that fails (a quorum not met, an `@Arbiter` error, a `LimitError`) takes its `.onError` handler after every branch of the launch may have run, so `limits.max-steps-too-low` / `limits.max-steps-below-worst-case` and the default `maxSteps` read that longer path (`mostRunning` takes `EdgeKind.JoinError` as it takes `EdgeKind.Join`); the shortest path (`alwaysRunning`) is unchanged, since a fail-fast join can end before the branches finish. A flow that sets `maxSteps` by hand and has a launch with an `.onError` may now need a larger one. The generated-program soundness test holds S5 on that path with no switch.
- A step that must not run (#1458) (a required input without a value, a restored value that no longer fits its DTO) no longer writes a failed record or undoes anything: the execution stays `running` until the drain parks it as held, so `app.liftHold` continues it from the step it was held at. `listHeld`, `liftHold` and `cancelHeld` with `executionId` and `allTenants` select only that execution; a `threadId` with `allTenants` is refused (`hold.invalid-argument`, exit 2 of `agboss holds`).
- **An `@Observer` is not held to the effect statements of the step that raised its event** (#1459): its hooks ran inside the step's component and `Idempotency` scope, so a telemetry or audit write (for example the ledger mirror of `onIdempotencyRun`) was refused and surfaced only as `observer.failed`, and inside `sendOnce` could have counted against the step's one external write. Every hook call now runs outside both; an observer that throws is still a non-fatal `observer.failed`. No migration.
- **A stability run is no longer a Pareto regression against a fast-gate baseline of the same code** (#1464, #866, decision 137): `eval.pareto-regressed` compared the sums of the cases' per-run means of cost, tokens and latency multiplied by the runs each side executed, so `k = 3` against `k = 1` read as +200 % on identical code. They are now the mean of one executed run over the cases both runs have (as the retry rate already was); a real increase of what one run costs still regresses. `agboss eval run --baseline` also warns, without failing, when the baseline was measured in another mode than the run (`fast-gate` against `stability`) and compares anyway.
- **Actor anonymisation and erasure, the findings of the privacy review** (#1471, Decisions 118 and 122). Before an erasure of any kind completes, every SQLite file of its stores is checkpointed and its write-ahead log truncated (`PRAGMA wal_checkpoint(TRUNCATE)`, tried again while a reader holds it): the erased id is gone from the log as well as the file; a log that cannot be truncated ends the request as `completed-with-residue` (`EraseStatus.CompletedWithResidue`, `EraseReport.residue` names the files; `agboss erase` exits 4 with `erase.completed-with-residue`), never plain `completed`. The rewrite of an actor is recorded under every key the instance holds (current and previous `piiSecret`), so an instance still on the old key keeps guarding during a rotation, and carries the key checks of those keys (`agboss_actor_rewrites.key_checks`): **a tenant that has a rewrite none of the instance's keys can read refuses writes and new actor requests** (`ActorKeyMismatchError`, `erasure.actor-key-mismatch`) — retiring `previousPiiSecret`, or naming `anonymisationSecret` instead of `piiSecret`, after an actor was anonymised needs the old key kept as `previousPiiSecret` (fail closed: never a second pseudonym or a raw id written back). A tenant's erasure ends the tenant's unfinished actor requests and wipes their sealed ids in the same transaction (a store follow-up for Postgres, MongoDB and Redis, which also write the rewrite under every hash with its `key_checks` and refuse an unreadable tenant in `openErasure`); a request whose rewrite is gone is rebuilt from its seal. The recovery sweep tells each job it cannot finish (`recovery.failed`), leaves it for five minutes and goes on with the others; an instance whose key cannot open a job's seal no longer takes its runner lease. A request for the organisation made while the actor's request already runs without it is refused. `agboss erase` prints `running (job <id>) — check with agboss erase status` and exits 4 (`erase.running`) when another instance runs the request, and never echoes an actor id. The report says that an actor id that is also an owner keeps its owner keys (a dry run counts them) and which pauses opened during the run have only the pseudonym as assignee; `outOfReach.gitEvalCases.selector` of an actor is `--tenant <id>`. A store that has an `Identity` column and no `actorColumns`, or a Turn store with no database, now fails an actor request instead of being skipped; the in-memory stores answer as SQLite does on duplicate assignees and organisation-only passes. Breaking (clean slate, 0.1.2 builds only): `ActorOpen.rewrite` and `lookupHashes` became `ActorOpen.rewrites`, `ActorRewriteRecord` has `keyChecks`, `agboss_actor_rewrites` has a `key_checks` column, `EraseSurface`'s recovery `resume` takes an `onFailure`.
- **`erasureContract` fits a store set without pauses or history, and plants the columns it missed** (#1472): the plan plants a history record's canaries only when the set has an `executionHistory` store, so a set with none (Redis) no longer fails "planted through the API and not in any raw row"; the actor's anonymisation case and the sole-assignee case skip, visibly, when the set has no pause store (and no history store for the first). The plan now plants a feedback entry and an anomaly mark on the history record and an `externalRef` on the pause (through `markSent`), so `agboss_execution_history.feedback`, `.anomalies` and `agboss_pauses.externalRef` are no longer unplanted.
- **A long eval run's memory stays flat** (#1541): the eval worker pool now turns the event loop once after each attempt. A run on in-memory stubs awaits only promises, so the loop never turned and the cleanup of every composed abort signal never ran; the heap grew about 2 MB per case and the 5000-case benchmark died at 4 GB. After a full GC the heap at 400 cases is about 319 MB instead of 1372 MB.

### Security

- **An application's SQLite file is private by default** (#998): `SqliteDriver` creates the folders of the database path with mode `0700` and a new database file with `0600` (`O_CREAT|O_EXCL|O_NOFOLLOW`, before SQLite opens it; its `-wal`, `-shm` and `-journal` follow the mode of the main file), so execution state is no longer readable by every local user under umask `022`. A file that already exists is not touched; `:memory:` is unchanged.
- **`agboss gate run protected` and `release` verify that every `@agboss/*` package of the lockfile was built by the framework's own release workflow, and seal what they found** (#1485, ADR-0042): a `supply-chain` stage runs right after `gate check` and before `tests.command`, the eval, the build and the attestation, so a compromised package never runs with the project's secrets. For each package the lockfile resolves (`package-lock.json` v2/v3, `pnpm-lock.yaml` v6/v9, Yarn Classic `yarn.lock`) it fetches npm's attestation (`/-/npm/v1/attestations/<name>@<version>`) and checks, in pure JavaScript (`@sigstore/verify` and `@sigstore/tuf`, in `@agboss/cli` only), the Sigstore signature, the Fulcio certificate of GitHub Actions, the Rekor inclusion, the lockfile's integrity against the attested bytes and the exact repository and release workflow of the package (a table built into the CLI). A missing or failed provenance is `[supply-chain.provenance-missing]` or `[supply-chain.provenance-mismatch]`, a workspace, `file:` or URL package `[supply-chain.unverified-local-package]`: exit `7`, `failedStage: "supply-chain"`. The result is sealed into `agboss.manifest.json` as `packageProvenance` (`version`, `integrity`, `developmentOnly`, `status`, `repository`, `workflow`, `commitHash`, `transparencyLogEntry`, `verifiedAt`), which the attester's signature covers. An application's start stays offline: it refuses an installed `@agboss/*` package of another version than the sealed one and a missing one that is not development-only (the CLI pruned by `npm ci --omit=dev` may be absent), and the start log and the health report (`HealthComponentKind.PackageProvenance`) name each package's commit and status. A project behind an air-gapped mirror that strips Sigstore bundles names the package in `gates.yaml` — `supplyChain: { allowUnverifiedPackages: [{ packageName, reason, expiresAt? }] }`, a line of the signed policy — and it is sealed `overridden` with its reason (it excuses a missing provenance or a workspace package, never a mismatch, and never an `npm:` alias occupying the scope) (`[supply-chain.provenance-overridden]`, `Degraded`). `agboss check`, `agboss gate check` and the start make no network call.

  Breaking for a `gates.yaml` of the unreleased 0.1.2 line: the lines of `supplyChain.allowUnverifiedPackages` are `{ packageName, reason, expiresAt? }` (they were `{ package, reason }`, which nothing read). A project whose lockfile has a workspace or `file:` `@agboss/*` package, or no lockfile, fails `gate run protected` until the package is published or named in `allowUnverifiedPackages`. The `supply-chain` stage is no longer in `result.pending`.

## [0.1.1] — 2026-12-02

The release in one line: several instances of one application share their trees safely — on SQLite
in the core, on PostgreSQL through `@agboss/postgres` and on MongoDB through `@agboss/mongodb`, with
`@agboss/redis` for the leases, the child queue and the rate limits (each released with it, on the
published core) — with every guarantee stated, its assumptions and the checkers that prove it (Wiki → Guarantees). Read **Changed —
breaking** first: an application upgrading from 0.1.0 needs at most the migrations listed there.

### Changed — breaking

- **No API report holds `ae-forgotten-export`; a public signature names only types a public entry
  exports** (#895): `npm run check:api` fails on a type that no public entry (every `exports` entry
  but `./internal`) exports, so a user can always name the type of a signature.
  - **`workflowOf` and `toolOf` left `@agboss/core/testing` for `@agboss/core/internal`.** In a test
    use `testWith` (a workflow), `testTool` (a tool) and the other `test*` runners.
  - **Left the root for `@agboss/core/internal`** (they name the framework's wiring, `GraphDeps` and
    the assembled parts): `AssembledWorkflow`, `WorkflowServices`, `WorkflowTools`, `resolveTools`,
    `withProfile`, `loadWorkflow`, `executeAgent`, `resumeAgent`, `executionVersions`,
    `AgentExecutionDeps`, `AgentExecutionOptions`, `ContinueOptions`, `TreeResume`.
  - **Narrowed:** `CompareProfilesOptions` lists its fields (it no longer extends `AppDepsOptions`),
    `StudioGraphs.graph` gives a `StudioGraph`, the constructors of the in-memory stores take the
    database the container injects and are left out of the declarations, the `Built*` marks are
    inside the verdict and resolution interfaces, the option bases (`A2AAgentConfig`, `@Router`,
    `@Reranker`, `@Judge`, `@Budget`, `@Compaction`, guardrails) are inlined.
  - **Exported** the types the signatures name (the flow DSL's helper types, the options and meta of
    the decorators, `StartEvent` / `EndEvent`, `RagResultCount`, the model providers' wire types,
    the scripted turns of `/testing`, …) and the zod schemas their types are inferred from.
- **A late answer is a `PauseClosedError`, not a `NotPausedError`** (#939, part of #910): `app.resume`
  of a pause that is not waiting — answered already, cancelled, withdrawn, its tree ended — throws
  `PauseClosedError` (`code: "pause.closed"`; `pauseId`, `tenantId`, `reason: PauseClosedReason`,
  `closedAt`) before a reply's interpreter is asked; its message names the pause by its `pauseKey`,
  never its id. `NotPausedError` stays for the thread-level paths only. Over A2A the refusal is a
  fixed `-32004` with `metadata { code: "a2a.pause-closed", reason, closedAt }` and a constant text
  per reason; `a2a.already-answered` is no longer written (a kept reply of before still replays).
  The `agboss/stores` contract is unchanged; `PausedRunBook.drop` and `forgetTree` take the end's cause.

- **The store entry, the fenced effect's service, the errors, `Turn`, the prune verbs** (#890, API
  review G8):
  - **`@agboss/core/stores`**, a new entry (its report `api/agboss-stores.api.md`): what a store
    outside the core is written with — the contracts, every type they name, the rows at a store's
    boundary (`OutboundCallIntent`, `OutboundCallClaim`, `OutboundCallState`, `OutboundCallLease`,
    `OutboundCallLeaseState`, `OutboundCallStep`, `OutboundCallStatusQuery`) and the core's store
    helpers (`assertEffectName`, `assertBusinessKey`, `fingerprintErrorOf`, `isKeyFingerprint`,
    `replayedFromOf`, `storedKeyFactsOf`, `StoredKeyFacts`, `effectKeyIdentityOf`,
    `pendingOutboundCallOf`, `remainingOf`, `idGeneratorNameOf`, `assertLedgerEntries`,
    `assertLedgerCutoff`, `expiredEntriesOf`, `unrecordedEntriesOf`, `InMemoryFencedEffectTransaction`).
    The rows and helpers left the root entry; the contracts and their records stay there too.
    `@agboss/postgres`, `@agboss/mongodb` and `@agboss/redis` import from it.
  - **`FencedEffects`**, a core service an application injects (`deps: [ExecutionContext,
FencedEffects]`) over the listed `FencedEffectRepository`: `runOnce(key, work)`, the work's
    transaction typed by the component (`(database: DatabaseSync) => …` on SQLite) — never a
    store's class in business code. The store's own `saveResultIfAbsent(key, work)` →
    `runOnce(key, work)` (it runs `work`; it never was a cache put). A test's
    `override(ListedStore, Replacement)` now reaches a contract the listed class implements (what
    `FencedEffects` injects), as a mock of that class already did; a workflow on its own (eval,
    replay, Studio) runs `FencedEffects` on the store of its infrastructure.
  - **Errors:** `IdempotencyKeyConflictError` → `BusinessKeyConflictError`
    (`fenced-effect.business-key-conflict`), `DuplicateThreadIdError` → `ThreadIdsExhaustedError`
    (`run.thread-ids-exhausted`), `FencedEffectAsyncWorkError` → `SyncWorkRequiredError`
    (`fenced-effect.sync-work-required`) — no aliases. An options bag for every new error of two
    facts or more, its keys the error's fields (`effect` on a fenced effect's, `call` on an
    outbound call's, `cause` in it): `InvalidMintedIdError({ generator, method, rule })`,
    `ThreadIdsExhaustedError({ generator, tries })`, `FingerprintNotJsonError({ effect, path,
reason })`, `InvalidBusinessKeyError({ effect, rule })`, `BusinessKeyConflictError({ effect,
businessKeyHash })`, `OutboundCallInFlightError({ call, … })`, `OutboundCallUnreconciledError({
call, …, reason, detail, cause })`, `OutboundCallResultNotStoredError({ call, …, reason })`,
    `OutboundCallSupersededError({ call, …, cause })`, `QuestionFailedError({ question, cause })`.
    `OutboundCallUnreconciledError.reason` is a code (`reconcile.unknown`, `reconcile.threw`,
    `reconcile.no-verdict`, `key-retention.passed`; what was said in `detail`) and
    `OutboundCallResultNotStoredError.reason` one of `outbound-call.payload-too-large`,
    `outbound-call.unmasked`, `outbound-call.result-unstorable`. `ExecutionFencedError.of({
scopeKey, token, observedToken })` reads and checks a scope key; `new ExecutionFencedError(…)`
    takes every fact and never throws. A static `code` is its literal (`as const`) on every error
    class no other error class extends.
  - **`Turn`:** `Tern`, `NewTern`, `TernOutcome`, `TernStatus`, `TernStep` → `Turn`, `NewTurn`,
    `TurnOutcome`, `TurnStatus` (a closed union of its statuses), `TurnStep`; the `Tern*` names stay
    as `@deprecated` aliases until 0.2.
  - **Prune verbs, `deleteBy<Field>Before(cutoff)`:** `PausedExecutionRepository.deleteResolvedBefore`
    → `deleteByResolvedAtBefore`, `MeshRequestRepository.deleteCreatedBefore` →
    `deleteByCreatedAtBefore`. A `Resolved` pause no step took when its tree ends (an answer a
    cancel won over, #811 s18c) is marked `Taken`, its answer kept, so the sweep removes it after
    `retention.pauseRecords` — it stayed `Resolved` forever before.

- **One shape for every error, literal codes, the last `Tern` names** (#906, completing #890 / G8):
  - **Every exported `AGBossError` subclass is made from one options object** whose keys are its own
    properties, `cause` among them (typed; kept as `.cause`): `new DtoValidationError({ dto, issues })`,
    `new ActionFailedError({ action, cause })`, `new LimitExceededError({ key, limit, actual, path,
spentUsd })`, `new BudgetExceededError({ budget, scope, period, key, maxSpend, spent, path,
spentUsd })`, `new StepsLimitExceededError({ workflow, maxSteps, path, spentUsd })`, `new
PaidStepError({ message, usage, cause })`, `new StepFailedError({ message, usage, cause,
component, nodeId, visitNumber })`, `new AgentFailedError({ agent, usage, cause })`, `new
RouterFailedError({ nodeId, visitNumber, cause })`, `new A2AProtocolError({ agent, operation,
…, cause })`, `new A2ACallerRejectedError({ httpStatus, wireCode, reason })`, `new
UninterpretableReplyError({ message, reason })`, `new ModelProviderFailureError({ failure,
retryAfter })`, `new ModelCallError({ code, provider, message })`, `new ToolTimeoutError({ timeout
})`, … An error with nothing but its text: `new UnknownPauseError({ message, cause })` (also
    `FlowSyntaxError`, `NotPausedError`, `ExecutionCancelledError({ message? })`,
    `ApplicationStoppingError`, the `DecisionError` family, …). `cause` was refused or dropped on
    `BusinessKeyConflictError`, `ThreadIdsExhaustedError`, `InvalidMintedIdError`,
    `FingerprintNotJsonError`, `InvalidBusinessKeyError`, `OutboundCallInFlightError`,
    `OutboundCallResultNotStoredError`, `OutboundCallPayloadTooLargeError`,
    `FencedEffectResultTooLargeError`, `ExecutionFencedError` — each takes it now. The base
    `AGBossError(message, { cause, details })` stays as it is, the base of your own errors.
    Facts that the message only said are fields now: `GuardFailedError.reason`,
    `QuorumNotReachedError.reason`, `ActionFailedError.action`, `BudgetExceededError.period`,
    `A2ACallerRejectedError.reason`, `InvalidFencedEffectNameError.length`,
    `FencedEffectStoreMismatchError.expectedLeaseRepository`, `ModelKindError.model` / `.kind` /
    `.call`, `ToolTimeoutError.timeout`. `AgentAnswerInvalidError` takes what was wrong with the
    answer as its `cause`, `GuardrailBlockedError`'s `{ probability, threshold }` and
    `DeadlineExceededError`'s `{ deadline, deadlineAt }` are plain options.
  - **`FingerprintRequiredError({ effect, reason, cause })`:** the option was `name`, the field is
    `.effect` — and `name` shadowed `Error.name`.
  - **The 27 other exported error classes, the same way** (every `Error` subclass of every entry,
    the testing ones included): extending `AGBossError` — `ComponentError` (`component`,
    `PromptError` `component.prompt`, `NoDefaultRouterError`), `EnvironmentError`, `DtoError` (their
    `code` stays the enum / union value), `GraphRuleError`, `ConfigurationError`,
    `ModelProviderError`, `ProfileError`, `WorkflowLoadError`, `ApplicationLoadError`; and staying
    `RangeError` / `Error` with the shape (`PlainErrorOptions`: `{ message, cause }`, a literal
    `code`) — `UnitError`, `ReasoningError`, `PromptCachingError`, `RetryPolicyError`,
    `RateLimitPolicyError`, `TestFailure({ code, message })` and its subclasses, `TestSetupError`,
    `ModelCallFailedError({ failure, component })`, `FakeGatewayError({ kind, message })`,
    `StoreConformanceError({ problems })`, `StoreAnswerLostError`, `FaultInvariantError({ scenario,
violations, notes })`. `new X("text")` is `new X({ message: "text" })`.
  - **Also:** ESLint's module-isolation rules name `src/turns` again (they named the removed
    `src/terns` and matched nothing; a test fails when a path they name does not exist); "Tern" is
    "Turn" in every shipped doc comment; `TurnStoreRecordRepository` and `TurnRecords` are exported
    by the root entry; a stored paused run that cannot be read is refused by its ids and the failing
    field, the schema's error as `cause` — not with the run (its input) in the message.
  - **`switch (error.code)` narrows** over a union of error instances: the instance `code` of every
    error is its class's literal (`declare readonly code: typeof X.code`; `ModelCallError.code` is
    `"model.circuit-open"`). The seven parents with subclasses carry the **literal union of their
    family** — not `string`: `PaidStepError` (its own `step`, the `step.*` family, the
    `outbound-call.*` step failures, `guardrail.blocked`, `pii.refused`, `pii.detection-failed`),
    `StepFailedError` (the same without `step`, `guardrail.blocked` and the two `pii.*`),
    `AgentFailedError` (`step.agent`, `.quality-gate`, `.invalid-answer`), `LimitExceededError`
    (`limit`, `.budget`, `.steps`, `.visits`, `.depth`, `.deadline`, `.mesh-loop`, `.hops`),
    `RouterFailedError` (`step.router`, `.invalid-decision`), `DecisionError` (`model.decision`,
    `.invalid-request`, `.invalid-response`) and `ExecutionLeaseLostError` (`execution.lease-lost`,
    `.fenced`). Their `static code` stays `string` (a subclass overrides it). A class of your own
    extending one of them keeps its `static code` and must keep the instance `code` assignable to the
    union — or extend `AGBossError`.
  - **`Turn`, to the end:** `ExecutionRecordRepository.lastTerns` → `lastTurns`,
    `Summary.fromTernId` / `toTernId` → `fromTurnId` / `toTurnId`, `AgentExecutionDeps.terns:
TernRecords` → `turns: TurnRecords`, `TernStoreRecordRepository` → `TurnStoreRecordRepository`, `AgentExecutionOutput.ternId` →
    `turnId`, the
    contract's parameters (`ternId` → `turnId`, `tern` → `turn`) and the module `src/terns` →
    `src/turns`; `@agboss/postgres` and `@agboss/mongodb` rename the method in their stores. Only the
    five deprecated aliases (`Tern`, `NewTern`, `TernOutcome`, `TernStatus`, `TernStep`) keep the
    name. **Stored names:** the core's SQLite tables and columns (`terns`, `tern_id`, `from_tern`,
    `to_tern`) stay as they are — a rename is a data migration of a kept database, for no reader's
    gain; a paused run stored by 0.1.0 names its record `ternId` and is read as `turnId`
    (`AgentExecutionOutput.ternId` → `turnId`, no migration); the unreleased MongoDB and PostgreSQL
    stores write `fromTurnId` / `toTurnId` (MongoDB) from the start.

- **The execution audit log and the metric names** (#889, API review G6):
  - **The lease log is the execution audit log** — it keeps takeovers, hand-overs, fenced effects and
    outbound calls, not only leases. `ExecutionLeaseEventRepository` → `ExecutionAuditLogRepository`
    (`SqliteExecutionAuditLogRepository`; `@agboss/postgres` and `@agboss/mongodb` rename theirs the
    same way), `ExecutionLeaseEventRecord` / `ExecutionLeaseEventBase` / `ExecutionLeaseEventKind` /
    `LeaseEventStep` → `ExecutionAuditEventRecord` / `ExecutionAuditEventBase` /
    `ExecutionAuditEventKind` / `AuditEventStep`, `app.leaseEventsOf(tree)` →
    `app.auditLogOf(tree: ExecutionTreeQuery)` (`LeaseEventsQuery` → `ExecutionTreeQuery`, also
    `outboundCallsOf`'s), `ExecutionHistoryRecord.leaseEvents` → `auditLog` (and in `agboss records
export`), `@Application({ retention: { leaseEvents } })` → `retention.auditLog` (the old key is
    refused by `[application.retention-invalid]` naming the new one), the contract suite
    `executionLeaseEventContract` → `executionAuditLogContract` and
    `storeConformance({ stores: { executionLeaseEvent } })` → `stores.executionAuditLog`, the log
    code `lease-event.failed` → `audit-log.failed`. The stored tables and collections keep their
    names (`execution_lease_events`, `agboss_execution_lease_events`): no migration.
  - `LeaseTakeoverReason.Reacquired` (`"reacquired"`) → `LeaseTakeoverReason.Reclaimed`
    (`"reclaimed"`), the verb of `ExecutionLeaseRepository.reclaim`; the `reason` label of the
    takeover counter says `reclaimed` too.
  - The four hooks of the audit log are one exported type, `AuditLogHooks`, and every hook returns
    the exported `HookResult` — `ExecutionObserver` names no unexported type; the deprecated
    `@agboss/core/core` re-exports every `On*` hook it is made of too (no hook is a forgotten export there).
  - **Metrics:** `agboss.cluster.children.oldest_queued_seconds` → `agboss.cluster.children.oldest_queued.age`
    (unit `s`; no unit in the name), `agboss.instance.lease.takeovers` →
    `agboss.instance.leases.takeovers`, and `agboss.instance.compensations` labels its
    `CompensationStatus` as `outcome` (was `status`), as `executions.ended` does. Update scrape
    configs, alerts and scale rules that name them.

- **The application's configuration has one shape** (#834, API review G2):
  - **One `@Application({ retention })` group** — `{ pauseRecords, executionRecords, leaseEvents,
costLedgerEntries, fencedEffects, outboundCalls, meshAnswers, a2aTasks }`, each a `Milliseconds`,
    replaces `pauseRecordRetention`, `executionRecordRetention`, `leaseEventRetention`,
    `ledgerEntryRetention`, `fencedEffects.retention`, `outboundCalls.retention`,
    `mesh.idempotencyRetention` and `a2a.taskRetention` (the `a2a` option and `A2AApplicationOptions`
    are gone). Defaults are unchanged; `executionRecords` unset still keeps nothing. One rule,
    `[application.retention-invalid]`, replaces `[application.ledger-entry-retention-invalid]` and the
    retention halves of `[application.fenced-effects-invalid]` / `[application.outbound-calls-invalid]`:
    every retention a positive, finite duration, the fencing ones (`fencedEffects`, `outboundCalls`,
    `costLedgerEntries`) above the lease, none above a century, a key it does not know refused —
    and a retention set where it was before (a JavaScript caller, a cast) is refused naming where it
    goes now, never dropped for the default.
    Sizes and timeouts stay with their feature. A store's own `FencedEffectSettings` takes
    `FencedEffectSettingsOptions` (`{ maxResultSize?, retention? }`).
  - **Environment fields are made by helpers** — `EnvironmentField.secret()`, `.text()`,
    `.integer()`, `.flag()`, each `({ optional: true })`, replace the enum's eight values
    (`EnvironmentField.Secret`, `.OptionalInteger`, …). A literal does not compile; a value not made
    by them, or a key that is not a camelCase field name, is refused when `@Injectable` runs.
  - **`createApp(App, { env, profile, profileRoot, meterProvider })` only** — `processEnv`,
    `gateway`, `providerFetch`, `transport`, `connectMcp`, `container` and `branchScheduler` are seams
    of the internal build path (`testWith`, the CLI); a JavaScript caller's other key is refused,
    naming where it goes.
  - **`AppDeps`, `createAppDeps`, `AppDepsOptions`, `McpConnect`, `GraphDeps` and
    `ExecutionObserverManager` (with `EventMask`, `ObserverFailure`) left the root** (and the
    deprecated `/core`): they are `@agboss/core/internal`, with no public replacement
    (`agboss migrate imports` no longer moves `ObserverManager`).
  - **Units have one home, `@agboss/core/units`** (`Usd`, `Milliseconds`, `Bytes` and their makers):
    the root no longer exports `Usd` and `Milliseconds`.

- **The lease surface says what it does** (#847, API review G7) — the store contracts are new in
  0.1.1, so only a store or a test written against `main` changes:
  - **`StoreClock { source: StoreTimeSource.Database | Host | Test; now(): StoreTime }`** — one
    class replaces `DatabaseStoreClock`, `TestStoreClock` and `isDatabaseTime`; `StoreTime` is a
    branded `Date`, so a `Clock` passed where a fencing store takes its `StoreClock` does not compile.
    A networked store reads its database's time exactly when `source` is `Database`.
  - **The fencing token is `token` everywhere** — `ExecutionLease.leaseEpoch` and
    `PreviousLeaseHolder.leaseEpoch` are `token`, as on `ExecutionFence`, `EffectKey` and every event.
  - **`ExecutionLeaseRepository`**: `finish` → `retire`, its fault hold point `StoreHoldPoint.LeaseFinish` (`"lease.finish"`) →
    `LeaseRetire` (`"lease.retire"`), `saveExecutionIdIfAbsent` →
    `claimExecutionId`, the duration parameter `lease` → `duration`, and `yield` answers as `renew`
    does — `Milliseconds | undefined`, the time the lease has left (not extended), `undefined` once
    it is not the caller's.
  - **`ExecutionFence`**: `confirmNow()` → `renewNow()`, `confirmedUntil` → `trustedUntil`,
    `fenced(observedToken?)` → `fencedError(observedToken?)`; the testing fence's options follow
    (`trustedUntil`, `renewNowFails`).
  - **`ChildExecutionQueueRepository.findQueueDepth()` → `countByStatus()`**, its
    `ChildExecutionQueueDepth` → `ChildExecutionQueueCounts`.
  - Fencing semantics are unchanged: who holds a lease, when it expires and which write is refused.

- **The A2A client speaks A2A v1.0** (#809, epic #805): `A2AClient` / `@A2AAgent` are rebuilt on the
  official `@a2a-js/sdk` (1.3.0, exact pin) and call any v1.0 agent, AGBoss or foreign — the Agent
  Card at `<url>/.well-known/agent-card.json`, JSON-RPC or HTTP+JSON, `SendMessage` with
  `returnImmediately` through `OutboundCalls`, then `SubscribeToTask` or polled `GetTask`. Migration:
  `target.start` → `target.skill`; `target`, `input` / `output` are optional (an untyped or foreign
  agent); `send(input)` → `send(message)` returning `A2ATaskResult`, `cancel(threadId)` →
  `cancel(taskId)`, `call.threadId` → `call.contextId`; `A2ARemoteError` → `A2ARemoteCallError`
  (`a2a.remote`, an options constructor) beside `A2AProtocolError`, `A2AContractError`,
  `A2ATaskFailedError`, `A2ATaskCanceledError`, `A2ATaskInterruptedError`, `A2ACallDeadlineError`,
  `A2AOriginError`, `A2AMeshUnsupportedError`; `A2AContract` → `A2AClientContract`; `IA2AAdapter` →
  `A2AAdapterContract`; the zod values `A2AResponseSchema`, `A2AEventSchema`, `A2ARequestSchema` leave
  the public surface; `[a2a.target-required]` is gone. A v0.3-only agent is `A2AProtocolError`
  naming its version. The 0.1.0 client wire (`POST <url>/execute`, the `agboss-mesh` header) is gone:
  a 0.1.1 client and a 0.1.0 server do not interoperate (the server follows in #808).

- **A usage record has one ledger state; cost sources and categories are enums** (#817) —
  `UsageRecord.ledger?: LedgerMark` — `{ state: LedgerState.Written, ledgerId, madeAt: Date }` once
  a pass wrote it to the ledger as it was made, `{ state: LedgerState.RecordedElsewhere }` for a
  call of a child recorded on another instance, absent while it is not in the ledger yet — replaces
  `isRecordedElsewhere`, `ledgerId` and `madeAt` (ISO text); `ledgerMarkOf(record)` reads it, and
  reads a record kept before (a 0.1.0 checkpoint's `isRecordedElsewhere`) as the same state, so a
  state kept across the upgrade is never written or counted again. `CostSource` (`Api`,
  `PriceTable`, `Tool`) and `CostCategory` (`Agents`, `Routing`, `Guards`, `Review`, `Tools`,
  `Compaction`, `Retrieval`) are enums of the same strings — a `CostReport`'s JSON is unchanged, its
  amounts still `…Usd: number`. Every amount that crosses a store boundary is `Usd`
  (`LedgerEntry.costUsd`, `findSpentByCounter`, what `totalCost` sums of entries). The terms: cost —
  what one call cost; spend — what was consumed against a budget; usage — tokens only (CLAUDE.md,
  Wiki → FinOps). A checkpoint keeps JSON, so every read of one through the application's
  checkpointer gives each record's mark back as this version keeps it — its date a `Date`, a record
  of before in the one field —, and a mark it cannot read (or a field of before of another kind)
  fails the read rather than being taken as "not in the ledger". A cost below zero or no amount is
  refused where it enters (a decision model's or Jev's `cost`, tokens that price at `NaN`:
  `ModelCostError`), never subtracted from the counters. **Migration:** compare a record's source
  with `CostSource.Api` (not `"api"`), read `ledgerMarkOf(record)` instead of the three fields; no
  stored table changes. A checkpoint written by 0.1.1 marks its spend only in `ledger`, which a
  0.1.0 instance does not read: upgrade every instance of an application together, as the store
  migrations of this release already ask — never a fleet of both versions, never a rollback onto
  0.1.1's checkpoints. A spend's identity across passes (#810) is dated the same way:
  `LedgerKey.madeAt` is a `Date` (a checkpoint's ISO text read back as one; a key that cannot be
  read fails the read), and `LedgerDated` is gone with the record's own `madeAt`.

- **A question role cannot be declared** (#647) — `@ChannelRole({ ask, answer })` compiled and
  passed `agboss check`, but nothing could ask it: a tool naming it was `[channel.wrong-tool]` and
  no flow step pauses on one. The form is gone from `@ChannelRole`'s types
  (`ChannelQuestionRoleOptions` removed), its decorator throws
  `[channel.question-role-unavailable]` for a JS caller, and the docs and skills describe the
  approval form only; `[reply-interpreter.decision-model]` is gone with it (every role is an
  approval). Ask through an approval role (`approves`), a changed call through `overrideArguments`.
  Re-added in the same release with a flow step that asks it (#659, Added below).

- **`clock.advance` right after `app.execute` no longer races under `agbossVitest()`** (#646) — the
  first execution of a test file loads the core's lazy modules through vite's module runner, ~300
  turns of the event loop, and an execution of an app not built yet builds it first; `advance`
  waited one turn, so the time jumped before the execution reached its wait (05's step-slots test
  failed 3/3). Every dynamic import of the core is now `lazyLoad(import(…))` (lint-enforced), and
  `advance` waits for the loads in flight (30 s of real time at
  most, then `UnsettledWorkError`) before it moves the time. **Migration:** none for a test that awaited its execution's waits; `advance` now waits up to 30 s of real time for the core's loads in flight, then fails with `UnsettledWorkError` instead of moving the time too early.

- **A model reply interpreter sees the call it approves, and can say "not understood"** (#648) —
  its answer tool described `overrideArguments` as any object, and "not understood" was only
  "call no tool": cheap models read "ok but only up to $500" as a refusal and "🤷" as one too. Now
  `overrideArguments` is described by the approved tool's input, every field optional — the fields
  the reply changes, laid over the call's own arguments before validation — and a second tool,
  `answer-reply-interpreter-not-understood-dto` (`ReplyInterpreterNotUnderstoodDto { reason }`,
  `@agboss/core/dto`), keeps the pause pending with `UninterpretableReplyError` carrying the
  reason, as a code interpreter's `ReplyInterpretation.notUnderstood` does. Tests script it as
  `replyWith(ReplyInterpreterNotUnderstoodDto, { reason })`. **Migration:** a test that scripted "not understood" as no tool call scripts `replyWith(ReplyInterpreterNotUnderstoodDto, { reason })`; one that read a partial `overrideArguments` gets the merged call.

- **The budget's two exemptions failed open** (#656, found by a security review of #634): once any
  limit had been handled, every later action of the execution skipped the budgets — the branches a
  side path launched, what followed their join —, and an action that is some open entry's undo
  skipped them on any visit, also as a step of the main path. Both are now scoped to the side path
  itself, a record in the execution's checkpointed state (so a takeover or a resume reads it as the
  first run did): the side path that took a limit exempts its actions and what they lead to step by
  step, until a finish or a launch; an undo action is exempt only on a side path, undoing an entry
  that was open when the side path was entered. Elsewhere the exhausted budget stops it (an undo
  still runs, as the execution's automatic undo). **Migration:** a path that relied on running past an exhausted budget after a handled limit now stops with `BudgetExceededError` there; take it with its own `.onError(BudgetExceededError, …)`.

- **Knowledge bases are tenant-scoped** (#700) — an agent working for tenant A could be handed
  passages of tenant B's documents: the RAG contract had no tenant. Now the core passes the
  execution's tenant on every call — `retrieve(query, { topK, signal, tenantId })` and
  `index({ tenantId, signal })` (`RagRetrieveOptions`, `RagIndexOptions`) — and a connector must
  return and index that tenant's passages only, comparing the id as given. TypeScript does not flag
  a connector that ignores the field. **Migration for a connector of your own:** read
  `options.tenantId` in `retrieve` and `index`, key every stored chunk by it, and run
  `ragConnectorContract` (`@agboss/core/testing/contracts`) in your tests — it fails a connector that
  ignores or folds the tenant, appends on re-index, ignores `topK` or the signal, or reports a cost
  that is not a number from 0. Content every tenant may read (a public help center) is declared
  `RagTenancy.Shared` (#796, below). `SqliteFtsConnector`: nothing to change — its index file migrates itself on
  first open (the old chunks become the `default` tenant's; another tenant indexes its own copy on
  its first retrieval); `folder` may now be a function `tenantId → folder | undefined` for each
  tenant's own documents. `agboss rag index` takes `--tenant <id>` (default `default`); a retrieval
  outside an execution is `context.unavailable`. `KnowledgeSource`, `KnowledgeRetrieve` and
  `KnowledgeRetrieval` — the core's own view of a retrieval — are no longer public (#818, below).

- **A knowledge base declares whose content it serves** (#796) — a connector could ignore
  `tenantId` and still compile, and example 03's did: every tenant read one index. Nothing told a
  shared corpus from a forgotten tenant. `@Rag` now requires `tenancy: RagTenancy.PerTenant` (each
  tenant's own passages, read by `options.tenantId`; `ragConnectorContract` proves it) or
  `RagTenancy.Shared` (one corpus every tenant may read). Without it the decorator does not compile,
  and a JS project or a cast is `[rag.tenancy-required]` at assembly. `agboss describe` prints it
  (`rag: docs-rag (tool, k 3, per-tenant)`), and `describe --json` (each agent's `rag[].tenancy`),
  the profile schema and the `configHash` carry it. The core still passes the tenant either way.
  `agboss generate rag` writes `PerTenant`. **Migration:** add `tenancy` to every `@Rag`.
  `ragConnectorContract({ …, tenancy: RagTenancy.Shared })` (#818) runs the suite on a shared
  connector: in place of the isolation cases, every tenant — near-identical ids too — gets the same
  results, a re-index replaces the corpus for every tenant that read it, and a tenant the connector
  never saw is served, its calls carrying it. An unknown `tenancy` is refused, never an empty suite.

- **RAG names: one family, one word per quantity** (#818, the 0.1.1 API review) — `IndexReport` is
  `RagIndexReport`, `FtsOptions` is `SqliteFtsOptions`, its `dbFile` is `sqlitePath` (as the core's
  SQLite stores call it) and its `maxChunkChars` is `maxChunkLength` (characters); `KnowledgeSource`,
  `KnowledgeRetrieve` and `KnowledgeRetrieval` left `@agboss/core/rag` (the core's runtime view, the
  only RAG types without a tenant). `SqliteFtsConnector.retrieve` no longer writes on every read: a
  tenant never indexed is indexed by its first retrieval on the instance, once and whole, in one
  transaction — a failure midway leaves nothing for the next retrieval to mistake for an index (a tenant without
  documents used to re-run its index on every retrieval). **Migration:** rename the three names and
  the two options (`new SqliteFtsConnector({ folder, sqlitePath })`); a project that built on
  `KnowledgeSource` implements `RagConnector` instead. After the documents change, run `agboss rag
index` (as before) — a running instance does not re-read a folder on its own.

- **`@agboss/core/internal` is refused by lint, `studioOf` is public** (#818) — the official
  examples imported `studioOf` from `@agboss/core/internal`, which has no semver promise, and only
  this repository's lint config refused that entry. `studioOf`, `StudioOptions` and `StudioGraphs` are
  in `@agboss/core/testing`, and `@agboss/core/eslint` ships `agboss/no-internal-import` (every way
  a module names `@agboss/core/internal`), on in the `eslint.config.js` `agboss create` writes and in
  the examples. **Migration:** import `studioOf` from `@agboss/core/testing`; turn the rule on in an
  existing project (`plugins: { agboss: agbossPlugin }, rules: { "agboss/no-internal-import": "error" }`).
  Inside `/internal` (the CLI's contract, no promise): `executeUnchecked` is `executeWithoutInputCheck`
  (it skips the compile-time check of the input only — the run still validates it),
  `standaloneContexts` is `contextsOutsideExecution`, `FlowTypesWrite.strict` (set by nothing since
  #769) is gone, and six exports no one used are deleted (`byClassName`, `byComponentName`,
  `pathLines`, `defaultsLevelsOf`, `requestOfTask`, `TRAJECTORY_CHECK`).

- **Ids and keys must be a key's text** (#538, #547, #552, #556, #578, #589, #591) — a business key,
  a thread id, a tenant id, an `ownerId` and every id a project's own `IdGenerator` mints are now
  checked against `keyTextRuleOf`'s rules (1–200 characters, no control, format, invisible, private,
  unassigned or lone-surrogate code point, no look-alike space, NFC) and refused with a typed error
  naming the rule, never the value; a project's `IdGenerator` that repeats an execution id gets
  `DuplicateExecutionIdError`. **Migration:** ids that are plain printable text pass unchanged;
  normalize (NFC) and strip invisible characters before handing ids to the framework. Each change is
  under Guarantees and safety fixes below.

- **A test's `clock.advance` of a whole lease is a frozen holder** (#534, #533) — one advance of
  30 s or more past a live execution ends its lease even when no other instance took it, and a
  holder trusts its lease 29 s, not 30 s. **Migration:** to let time pass for a live holder, advance
  in steps shorter than the lease (`seconds(10)`). Details under Changed — breaking for stores
  outside the core.

- **A decision's `overrideArguments` pass the tool's input strictly** (#688) — from a reply, `app.resume`
  or a channel's `decided(…)`: a key the tool's input does not have, at any depth, is a
  `DtoValidationError`. Before, the input check stripped it and the raw value — the unknown key with
  it — reached the tool.

  **Migration:** a decision, reply correction or `decided(…)` that carried a key the tool's input
  does not declare now fails validation; send only the input's own fields.

- **A question step's input field is `ask`** (#802) — the field the step reads the role's ask from
  was `question` (`InputOf<Role>["question"]`), while `@ChannelRole({ ask })` and
  `PendingQuestion.ask` name the same value `ask`. `QuestionNodeOptions`, the step's node record
  `@ChannelRole` builds, is no longer exported from the root (no user writes it). A question
  step's `schemaHash` changes with its field's name.
  **Migration:** `InputOf<Role>["question"]` → `InputOf<Role>["ask"]`; rerun `agboss check`.

- **A pending pause's ask is read after narrowing on its `kind`** (#801) — `QuestionAsk` was
  `Readonly<Record<string, unknown>>`, which absorbed any property, so `result.pending[0].ask.arguments`
  compiled on the `PendingApproval | PendingQuestion` union as `unknown` and an approval's typing was
  lost silently. `QuestionAsk` is opaque now: a field of a `PendingPause`'s ask does not compile until
  `kind === PauseKind.Approval` (its ask then is `ToolCallApprovalAskDto`, typed as before); a question's
  ask is read as `const fields: Readonly<Record<string, unknown>> = pending.ask`. Renamed in the same
  change: `PendingPauseSite` → `PendingPauseBase`, and its `agent` → `step` (it names a question step
  since #659: the agent whose call waits, the agent that asks a question role through its tool, or the
  question step); `toHavePausedAt` compares `step`. `QuestionFailedError` takes an options object —
  `new QuestionFailedError({ question }, cause)` — and carries `readonly question` (also in `details`),
  its `static code` the literal `"step.question"`. **Migration:** narrow before reading `ask`
  (`if (pause.kind === PauseKind.Approval) pause.ask.arguments`); read `pending[i].step` for
  `pending[i].agent`.

- **One meaning per name: `answeredBy` is who answered, `answerer` is who may** (#934, API review Q3)
  — `answeredBy` meant two things on the 0.1.0 surface; now it is always the person (a string) and
  who may answer is `answerer: PauseAnswerer`, everywhere:

  | Where                                                            | 0.1.0                                        | Now                                                  | Until 0.2                                                                              |
  | ---------------------------------------------------------------- | -------------------------------------------- | ---------------------------------------------------- | -------------------------------------------------------------------------------------- |
  | `@ChannelRole` options                                           | `answeredBy: PauseAnswerer`                  | `answerer`                                           | `answeredBy` accepted, `@deprecated`; both given and different → `[channel.role-form]` |
  | `PendingPause` (`result.pending`, `ExecutionPauseEvent.pending`) | `answeredBy: PauseAnswerer`                  | `answerer`                                           | `answeredBy`, the same value, `@deprecated`                                            |
  | `PauseRecord` (store contract)                                   | `answeredBy: PauseAnswerer`                  | `answerer`                                           | `answeredBy?` `@deprecated`, never filled                                              |
  | `PauseAnswer` (`PauseRecord.answer`)                             | `answerer: string \| undefined` (the person) | `answeredBy`                                         | none: a 0.1.0 reader gets a compile error, not a wrong value                           |
  | `PauseAnswerRecord` (`result.record.pauses`)                     | `answeredBy: PauseAnswerer`, `responder`     | `answerer: PauseAnswerer`, `answeredBy` (the person) | `responder`, the same value as `answeredBy`, `@deprecated`                             |
  | `EvalPauseTrace` (`@agboss/core/eval`)                           | `responder?`                                 | `answeredBy?`                                        | `responder`, `@deprecated`; a saved run artifact reads with either key                 |
  | `describe` JSON, `DescribedChannel`                              | `answeredBy`                                 | `answerer`                                           | `answeredBy` emitted too                                                               |

  **Breaking (silent):** `PauseAnswerRecord.answeredBy` keeps its name and changes its meaning — before:
  the kind (`"channel"` or `"thread-owner"`), now: the person who answered (`"manager-17"`, or
  `undefined`). Nothing fails to compile (`PauseAnswerer` is a string enum) and no alias can keep the
  old meaning, so an audit filter written for 0.1.0 still builds and quietly matches nobody:

  ```ts
  import { PauseAnswerer, type PauseAnswerRecord } from "@agboss/core";

  declare const pauses: readonly PauseAnswerRecord[]; // `result.record.pauses`

  // BEFORE, 0.1.0 — the audit filter: the pauses a channel answered.
  // On 0.1.1 this very line still compiles and matches nobody: `answeredBy` is "manager-17" now.
  export const before = pauses.filter((pause) => pause.answeredBy === PauseAnswerer.Channel);

  // AFTER, 0.1.1 — the same filter on `answerer`; who answered is `answeredBy`
  export const after = pauses.filter((pause) => pause.answerer === PauseAnswerer.Channel);
  export const answeredByManager = pauses.filter((pause) => pause.answeredBy === "manager-17");
  ```

  The same goes for a column of an export of `result.record.pauses` or of `agboss records export`:
  `answeredBy` is the person now (`responder` holds the same value until 0.2), `answerer` the kind.
  **`PauseRecord.answeredBy`** (the store contract's record, deprecated) is **never filled from
  0.1.1**: a record the core returns has `answerer` and no `answeredBy` (`undefined`), so a 0.1.0
  reader of it gets `undefined`, not a kind — it is not a read-only alias with a value; a store of
  your own may still write it (the core reads `answerer ?? answeredBy`). **Stored data:** nothing is
  migrated; every store reads what 0.1.0 wrote with the new names (SQLite including `pauses.answer` and
  its answer log, PostgreSQL, MongoDB, the kept execution history records and their children's pauses,
  a saved eval run artifact), through `pauseRecordOfJson`, `pauseAnswerRecordOfValue` and
  `executionHistoryRecordOfJson` in `@agboss/core/stores`, which take the JSON a store parsed, check
  every field they read — a history record's pauses and children's at any depth, a pause's `answer` and
  its names, a log entry's — and return the record with the new names; a value that is neither shape
  throws `StoredNamesUnreadableError` (`stored.unreadable`), naming the record's id and the field, never
  a value. **Migration:** `@ChannelRole({ answerer })`; `pending[i].answerer`;
  `record.pauses[i].answerer` for the kind and `.answeredBy` for the person; `answer.answeredBy` for
  `answer.answerer`.

- **Under `CI`, the VCR refuses every mode that records against real models** (#839) — an explicit
  `RECORD` or `RECORD_STALE`, or `AUTO` with no cassette (set by `vcr.mode` or `AGBOSS_VCR_MODE`),
  fails the test app's start with `[vcr.record-in-ci]` (a `TestSetupError`, before any model is
  asked) when the `CI` variable is set; before, it recorded against real models in a pipeline. The
  message names where the mode came from, `CI`, the opt-in and the remedy. **Migration:** record
  cassettes on a developer machine; a pipeline that must record sets `AGBOSS_VCR_RECORD_IN_CI=1` (or
  `true`; any other value is refused and the message echoes it). `AUTO` with a cassette replays, as
  `REPLAY` does. `VcrConfig.cassetteName` is documented.

- **A2A is the real protocol, v1.0 — the one breaking change of A2A in 0.1.1, with no 0.1.0 wire shim**
  (#812, epic #805): an application's `@A2AExpose` is an A2A v1.0 agent (Agent Card, JSON-RPC
  `SendMessage` / `SendStreamingMessage` / `GetTask` / `ListTasks` / `CancelTask` / `SubscribeToTask`,
  durable tasks, direct `Message` replies, file parts, the mesh and skills extensions at
  `https://agboss.dev/a2a/mesh/v1` and `https://agboss.dev/a2a/skills/v1`), and `@A2AAgent` /
  `A2AClient` call any v1.0 agent. The 0.1.0 wire — `POST <url>/execute`, `/resume`, `/cancel`, the
  `agboss-mesh` header, `A2AExecutionResponse` — is gone, so a 0.1.1 client and a 0.1.0 server do
  not interoperate; upgrade both sides together. The leftover 0.1.0 wire exports `A2AStatus`,
  `A2AEvent`, `A2AExecutionRequest` and `A2AExecutionResponse` are removed from `@agboss/core/a2a`.
  MCP is unchanged.

  Migration:

  - `@A2AAgent({ target: { start } })` → `target: { skill }` (the skill id is the exported start's
    name, so the value stays); `cancel(threadId)` → `cancel(taskId)`; `call.threadId` →
    `call.contextId`.
  - A caller resolver's `request.route` (`A2ARoute.Execute` / `Resume` / `Cancel`) → `request.operation`
    (`A2AOperation`); a resume is `A2AOperation.SendMessage` with a `taskId`.
  - `a2aHttpListener(app, { …, publicUrl })`: where callers reach the listener, the Agent Card's
    interface URL (an environment text field in practice).
  - `@A2AExpose` takes a `description`, and an exposing application keeps its tasks in an
    `A2ATaskRepository` its instances share (`[a2a.task-store-not-shared]`).
  - `@Application({ retention: { a2aTasks, a2aMessages, a2aFiles } })` set how long a finished task
    (and so how long a resent `messageId` is answered), a direct reply and a task's files are kept
    (defaults `hours(24)`, `minutes(15)`, `a2aTasks`).
  - A client that sends to an AGBoss peer resends an ambiguous accept only within the peer's
    declared `idempotencyRetention`; never to a foreign peer.

- **The public surface of #895 is narrowed before the 0.1.1 freeze** (#895): the acceptance of the
  first change found 217 names exported, not the 30-40 expected. This entry replaces what its "Exported"
  bullet says; no code of yours writes the type-machinery names, and none of the removed names is in a
  released version.

  - **Exported**, only what a user writes or reads in a signature: `AgentSettings`, `AgentSettingsOf`,
    `BindToolOptions`, `ChannelOptions`, `CustomCompactionOptions`, `StartEvent` / `EndEvent`,
    `ExecutionStreamEvent`, `RouteOption` / `RouteRequest` / `RouteOutcome` / `RouterDecision` and the
    route, finish and start option types (root); `ListOptions`, `OneOfOptions`, the limits and
    `ToolArguments` (`/dto`, a type); the wire types, `Price`, `MaxTokens`, `ModelEntry` and the
    provider options (`/models`); `McpServerConfig` (`/mcp`); `RagResultCount` (`/rag`);
    `ConcurrencyMode` (a string-literal union now, no longer an enum), `EnvironmentSelection`,
    `JudgeRunnerInput`, `ServerToolHandlers`, `StudioGraph`, `ToolOutput` (`/testing`).
  - **The type machinery is one `@beta` namespace per entry** (not a contract, names may change):
    `FlowTypes` in the root (`FlowTypes.Same`, `FlowTypes.Member`, `FlowTypes.KindOf`, … and the
    settings pieces `FlowTypes.ModelSettings`, `Thinking`, `CacheSetting`), `TestingTypes`
    (`/testing`), `DtoTypes` (`/dto`), `EvalTypes` (`/eval`). Nothing of it was in the root before
    0.1.1, no code of yours writes these names.
  - **Left the public entries (wiring that leaked):** the SQLite pause store's base chain
    (`SqlitePauseStore`, `SqlitePauseQueryRepository`, `SqlitePausedRunRepository`, the row and scan
    helpers, `StoredMailbox`, `PlannedNotice`) and `TurnStoreRecordRepository`, `TurnRecords`,
    `TurnStore`: `SqlitePausedExecutionRepository` and `SqliteExecutionRecordRepository` now extend
    `PausedExecutionRepository` / `ExecutionRecordRepository` directly and delegate to a private store
    (a subclass of either overrides methods as before; no `connection`, `page({ clause, values })`
    nor row helper is reachable); `gateway` of `CompareProfilesOptions` and `StudioOptions` (tests use
    `compareProfilesWith` / `studioOfWith` of `/internal`; `ModelGateway` and LangChain's
    `BaseChatModel` are no longer named by the root); `ModelProviderDirectory` (now in `/internal`,
    with `ProviderQuery`, `ProviderResolution`, `RegisteredModelProvider`, `KeptModelProviderOptions`
    out of `/models`); `McpServerClient.attachServerTools` (`@internal`; `ServerToolCallable` and
    `ToolInvocationContext` out of `/mcp`); the matcher objects `workflowMatchers`, `childMatchers`,
    `compensationMatchers` and `toolCallMatchers` of `/testing` (`agboss/testing/setup` registers
    them, `MatcherContext` and `Verdict` are gone).
  - **The zod schemas are internal again.** `AgentSettings`, `AgentsConfig`, `CompactionSettings`,
    `McpServerConfig`, `MaxTokens` and `Price` are interfaces and unions written out (no
    `z.infer`), so the zod version is no part of the API; `AgentSettingsSchema`, `AgentsConfigSchema`,
    `CompactionSettingsSchema`, `McpServerConfigSchema`, `MaxTokensSchema` and `PriceSchema` are not
    exported. `ConcurrencyMode`, `Wrapper` and `ToolArguments` add no runtime value to their entries.
  - **Inlined** (named by no entry now): `AgentMeta`, `RagBinding`, `GuardrailFields`,
    `PiiPolicyFields`, `CompactionFields`, `ToolInterceptorFields` (the fields are written in
    `AgentOptions`, `ModelRouterOptions` and `CodeRouterOptions`), `ChannelMeta` (`ChannelOptions`),
    `ChannelRoleForm`, `AutoDecision`, `ComponentClass`, `StartClass`, `ActionClass`, `ModelTarget`,
    `ContextFields`, `RecordedInput`, `WireFields`, `ProviderFetch`, `ModelProviderClass`,
    `ToolHandlerClass`, `AgentToolClass`, `QuestionRoleClass`, `ModelProviderBaseOptions`,
    `ListLimits`, `OneOfValues`.
  - **`npm run check:api` names a signature that uses an `@internal` type** (one `stripInternal`
    removes from the declarations) with the #895 message, no longer an api-extractor `InternalError`.
  - **`withProfile` has public replacements:** in a test `testWith(App, { profile })`
    (`app.settings` shows what the profile applied), in production `createApp(App, { profile })`, on the command line `agboss describe --profile <name>`.

- **`ChannelHandler.withdraw`, `ChannelOf.withdraw` and `ChannelWithdrawal` are removed** (#940, #337):
  a channel learns that its pause closed through `onPauseClosed(event: ChannelPauseClosedEvent)` — at
  least once, not once best-effort — and also of an answer given elsewhere, which `withdraw` never
  told. The log code `channel.withdraw-failed` is replaced by `pause.notice-failed` and
  `pause.notice-dead`. Migrate: `override withdraw(withdrawal)` → `override onPauseClosed(event)`;
  `withdrawal.resolution` → `event.reason` (`PauseClosedReason`), and deduplicate by `event.deliveryId`.

- **A root path of a flow begins with `on<Kind>(…)`** (#1262, #1273): `start(S)` is `onStart(S)`, and
  the five bare nouns that continue a shared node in its own path are `onAgent(…)`, `onAction(…)`,
  `onRouter(…)`, `onExternalTask(…)` and `onWorkflow(…)` (`question(…)` became `onExternalTask(…)`).
  Every forward step keeps `to<Kind>(…)`, so `on…` now names a root path header or a condition
  (`.onError`, `.onRoute`, `.onFinish`, `.onGroup`) and nothing else. The question role's step is
  `.toExternalTask(Q)` and its side-path starter is `toExternalTask(Q)` (was `toQuestion`; the
  decorator `@Question` is renamed separately in #1307). The old names are gone with no alias, so a
  0.1.0 flow does not compile; `agboss describe`, the rule messages and `[flow.shared-node-inline]` /
  `[flow.single-entry-own-path]` print the new names. The root export has both `onStart` (the flow
  entry) and the lifecycle hook `OnStart` until #1324 renames the latter.

- **`.returns(…)` is removed from flow paths; what a step gives is derived from its declaration**
  (#1270). A start gives its `input` (one value per field of a map), an agent, action, question role
  or child workflow its `output`, a text agent its reply as `WorkflowFinishTextDto`, a join the values
  of its branches (`listOf(XDto)` for copies and per-item runs, `optional(XDto)` for an `OnDemand` /
  `Skip` route or a quorum that may leave an answer out), and `group(…)` of `.joinQuorumGroups(…)` its
  agents' values. A step with a `oneOf(…)` output is continued with `.switch(caseOf(…)…)`; one with a
  list output followed by a single launch target runs once per item.

  Removed: `.returns(…)` (and `ThisWorkflowReturning`, `Returning`, `JoinValues`, `StepValues`,
  `ValuesLeft` and the other `returns-types` helpers), `StepKind.Returns`, `ReturnsStep`,
  `ReturnedValue`, `JoinStep.returns`, `QuorumGroup.returns`, `LaunchStep.perItem`, the `JoinOutputs`
  table of `.agboss/types.d.ts` (and `JoinOutputOf`, `LaunchKey`, `TargetNames`, `GroupValues`), the
  `join` member of `ThisWorkflowOutputs[name]`, and the rules `[flow.returns-mismatch]` and
  `[flow.quorum-return-not-optional]` (a quorum's optional answers are enforced where they are read,
  `[input.missing-on-path]`). Added: `[launch.unjoinable-output]` (a branch's output no join value can
  carry); a transition right after a `oneOf(…)` output is `[flow.switch-not-exhaustive]`. In
  TypeScript every `.returns(…)` is a compile error: delete the call.

- **`@WorkflowFinish` is a pure boundary port** (#1271): `@WorkflowFinish({ name, description, output })` is always an empty class that passes the latest value of its `output` type on the path through; `output` is one DTO or a list (`listOf(ItemDto)`, `listOf(oneOf(A, B))`) straight after a `.join()`. `input`, `deps` and the `finish(input)` handler are removed with `FinishHandler`, `HandledFinishOptions`, `PassThroughFinishOptions` and `FinishMethod`; a `finish()` method on a finish class is a compile error. Migration: move the body of `finish(input)` into an `@Action` placed before the finish (`.toAction(TripBookedAction).toFinish(TripBookedWorkflowFinish)`); the finish still commits the open compensations when it is visited. A workflow whose finishes give different shapes may not mix a list with another shape.

- **A `@Router` route's `target` is a class or a thunk of one** (#1271b): `{ target: () => NoOrderWorkflowFinish }` names a class declared below the router (or in a module that imports the router back) without the temporal dead zone. The thunk is read at assembly and at run time, once every module has run; `Route<R>` and the generated `Routes` / `RouterAnswers` tables list the classes. `routesOf(options)` is the one reader of a router's routes; the shared `resolveTarget` / `TargetRef` / `UnwrapTarget` (#1287, #1318 take them too) are internal.

- **An input field is the DTO itself; `Produced` and `.value` are gone** (#1274b, flip F1). `InputOf<Self>` gives `Tracked<XDto, typeof Producer>` per field (`readonly Tracked<…>[]` for a list, `HistoryOf<Tracked<…>>` for a `historyOf`), so a handler writes `input.order.orderId`, never `input.order.value.orderId`; who made a value is `Metadata.createdBy(input.order)`. Removed: `Produced`, `ProducedValue`, `{ producer, value }` records (in handlers, routers, arbiters, `testUnit` inputs, recorded inputs of `mockLlm(X).inputs`). `testUnit` takes `Untracked<InputOf<T>>`: a plain DTO literal, tracked by default (the component under test as its creator, the field as its slot), `Metadata.with(dto, { createdBy })` states a producer. The runtime keeps every value's provenance (outdating, slices, joins) unchanged; the input message the model reads is unchanged. A `listOf(A, B)` judge reads items that are instances of their classes.

- **`Metadata` tells where a value of a flow path came from** (#1274a, next to `Produced`, which #1274b removes). `Metadata.of(value)`, `.has(value)`, `.createdBy(value)`, `.ancestors(value)` and `.with(value, options)` read and state a value's `ValueMetadata` (`valueId`, `slot`, `createdBy` — the creator's class, a child workflow's class across its boundary —, `visitNumber`, `itemIndex`, `parents`). The facts live in a module-private `WeakMap` keyed by the value, never as a property of it, so `structuredClone`, `Reflect.ownKeys` and JSON see plain data; `Metadata.with` copies and keeps the prototype. The runtime records every value a node reads (a field, a list item, a `historyOf` version); a value two slots share is copied, never given two sets of facts. Added types: `Tracked<T, TComponent>` (a phantom `[valueMetadata]` brand, never set), `Untracked<T>`, `ValueMetadata`, `MetadataOptions`; `Metadata` is an abstract class with static methods.

- **`.onFinish(ChildFinish, subPath)` branches a child workflow by the finish it ended at** (#1275b).
  After `.toWorkflow(W)` a child with two or more finishes is continued with one
  `.onFinish(KycFraudFinish, toAction(…)…)` per finish, named by the `@WorkflowFinish` class, never by
  a DTO: two finishes may give one DTO, which `.toOneOf([…])` cannot tell apart. Every finish of the
  child is named once. Added: `.onFinish(…)`, `StepKind.OnFinish`, `OnFinishStep`,
  `ChildWorkflow.finishes`, `FlowEdge.caseKey` (what a branch is picked by: the DTO class name of a
  `.switch` / `.toOneOf` branch, the finish's component name of an `.onFinish` branch), the generated
  table `AGBossTypes.WorkflowFinishes` (each child workflow's finishes as classes) and
  `readonly finishes` on every `AGBossTypes.WorkflowStarts` entry (the finishes the start reaches).
  A finish that is not the child's, one named twice, one left out, or `.onFinish` next to a transition
  after the same child are `[flow.one-of-ambiguous]` / `[flow.one-of-not-exhaustive]`.

- **`.toOneOf([…branches])` branches a `oneOf(…)` output without naming a DTO in the flow** (#1275a).
  Each branch is a side path (`toAction(…)`, `toAgent(…)`, `toRouter(…)`, `toExternalTask(…)`,
  `toWorkflow(…)`, `toFinish(…)`) and takes the variant its entry consumer reads: the `input` of its
  first agent, action, router or `@ExternalTask`, the `output` of a `toFinish`, the start input of a
  child workflow, past leading actions that read nothing. When `N − 1` branches read `N − 1` variants,
  the one branch that reads none takes the variant left. The branches are an array of two or more
  side paths. Added: `.toOneOf([…])`, `StepKind.OneOf`, `OneOfStep`, and the rule codes
  `[flow.one-of-not-exhaustive]` (a variant no branch reads, or a transition right after a `oneOf(…)`
  output without `.toOneOf([…])`) and `[flow.one-of-ambiguous]` (a branch that reads several variants,
  a variant read by several branches, a branch that reads none with no variant left, or
  `.toOneOf([…])` after a step without a `oneOf(…)` output). `.switch(caseOf(…)…)` stays until the
  flow flip (F1); a transition right after a `oneOf(…)` output is now `[flow.one-of-not-exhaustive]`
  instead of `[flow.switch-not-exhaustive]`.

- **`.toOneOf([…])` and `.onFinish(…)` are exhaustive at compile time** (#1275c). A side path now
  carries in its type the DTOs its entry consumer reads (`SideHead<TClaims>`, `SideClaimsOf`,
  `ClaimedDtosOf`; leading steps that read nothing are skipped). `.toOneOf([…])` does not compile when
  a branch reads several variants, two branches read one, a variant has no branch, or more than one
  branch reads none (`OneOfCheck`). A child's `.onFinish(ChildFinish, …)` chain is a path only when
  every finish is named once (`WorkflowFinishStep`); a missing finish is a compile error at the
  `@Workflow({ flow })` entry, a repeated one at the call.

- **`{ about }` and `[io.ambiguous-cycle]` are removed** (#1277). `.returns(X, { about })`,
  `caseOf(X, { about })` and `ReturnsOptions` are gone: `.returns(value)` takes one value and
  `caseOf(X)` takes its class. A review loop or any cycle of values built from each other needs
  nothing written: a new value outdates what was built from the old one, and `[input.outdated-on-path]`
  still refuses every stale read on every path. Removed: the rule codes `io.ambiguous-cycle`,
  `io.ambiguous-about` and `io.about-on-start`; `ScopeValueRecord.about`, `EdgeValueSnapshot.about`
  (`agboss describe --json`) and the `about` section of `agboss describe`; `OutdatedReason.AboutReplaced`,
  so a value outdated through a rewritten value it was built from is `OutdatedReason.BuiltFromReplaced`
  and the trace sentence reads `built from X`. A stored `about` field or an `"about-replaced"` reason
  of a 0.1.0 record is not read.

- **`.onRoute(subPath)` branches a router's choice** (#1278a). After `.toRouter(R)` (or `onRouter(R)`),
  one `.onRoute(toAgent(A)…)` per route of `@Router({ routes })`: the starter (`toAgent`, `toAction`,
  `toRouter`, `toWorkflow`, `toFinish`) names the target and its kind, the chain after it is what the
  route continues with. The chain is a path only when every route is named, once (`RouterStep`,
  `RouteStep`, `RouteCheck`, `StartOfPath`, `SideHead<TClaims, TStart>`); `[router.routes-mismatch]`
  stays the assembly check. Consecutive `.onRoute(…)` calls are one `ChooseOneStep`. Not removed yet
  (F1): `.chooseOne(…)` and `route(…)`.

- **Actions and external tasks count toward `maxSteps`** (#1278b, D8). A visit of an `@Action` and of an
  `@ExternalTask` is a step like an agent's and a router's; the default `maxSteps` is now
  (agents + routers + actions + external tasks) × 3. A loop through actions is bounded by `maxSteps`, not
  only by `maxVisits`. An action on a side path that took a limit (`.onError(LimitExceededError, toAction(…))`)
  and an undo the side path owes are not steps: a limit's own reaction is never held back by the limit.
  Assembly warns with `[limits.max-steps-above-0.1.0-default]` (an error under `--strict`) when a flow
  without `maxSteps` has a worst case above 0.1.0's default; a fan-out of actions needs an explicit
  `@Workflow({ maxSteps })` (`[limits.max-steps-too-low]`). `agboss describe` prints "steps" in the worst-case
  report, not "agent and router steps".

- **Flow DSL conformance with the spec** (#1274, #1279, #1286, #1287). `Metadata` is an `abstract class`
  with static methods (`MetadataFacade` is gone). `chooseMany` routers may return `[]`:
  `RouterAnswers[R]` is `readonly Route<R>[]`. `@Router({ decidedBy: Code })` checks `route()` against
  `RouterHandler<Self>` once the types are generated. `[router.no-model]` is removed: a model router
  with no model anywhere fails with the cascade's `[model.missing-provider]`. `ChildWorkerUnavailableError`
  is `StepError.ChildWorkerUnavailable` (`step.child-worker-unavailable`), caught by `.onError(StepError, …)`.
  `childClaimTimeout` moved to `@Application({ executionLimits: { childClaimTimeout } })`. An application
  with `ChildPlacement.IsolatedWorker` children and no `storage` (or `InMemoryDatabaseStorage`) gets a
  temporary SQLite file shared with its forks. `FlowTypes.ClaimsOf` is renamed `SideClaimsOf` (the 0.1.0 helper of that name is gone).

- **F1 flip, flow forms** (#1275, #1278, #1279, #1280). The old flow forms are removed, with no aliases:
  `.switch(caseOf(Dto)…)` and `caseOf` (use `.toOneOf([…])` or `.onFinish(F, …)`); `.chooseOne(route(X)…)`
  and `route` (use one `.onRoute(toAgent(X)…)` per route); `.toParallelAgents(…)`, `.toParallelActions(…)`
  and `.toParallelWorkflows(…)` (use `.inParallel([toAgent(A), …])`; per item, `.forEachItem(toAgent(A), { takeFirst })`,
  a rewritten `maxItems` becomes `takeFirst`); `SpawnPolicy`, `FailurePolicy` and the `spawn` / `failure` of a route
  (a router in a launch is `toRouter(R).chooseMany([…])`, a failed branch is dropped by `.onError(E, skip())`);
  `CodeRouterRoute`, `AlwaysRouterRoute`, `RouterRoute`; `StepKind.Launch`, `StepKind.Switch`, `LaunchStep`,
  `SwitchStep`. A model router's route is `{ target, prompt }`, a code router's route is its class. Rule codes
  `flow.switch-not-exhaustive`, `flow.switch-unknown-case`, `router.spawn-required`, `router.prompt-on-always`,
  `router.all-routes-always`, `router.policy-with-choose-one`, `launch.max-items-required` and
  `launch.max-items-without-list` are gone; `[router.no-prompt]` stays for a model router's route without a
  prompt. An empty answer of a `chooseMany` router is valid. `agboss generate agent` and the workflow
  template write and wire `.onRoute(toAgent(X)…)`.

- **`.inParallel([…branches], { maxConcurrency })` and `.onError(E, skip())`** (#1279a). Branches of any
  kind in one array — `toAgent(A)`, `toAction(X)`, `toExternalTask(Q)`, `toWorkflow(W)` (a class or a
  thunk) — each with an optional `.onError(E, skip())`: a failure of that class (a `StepFailedError`
  under it, or one caused by it) drops the branch out of the join, its value is `optional(…)`, the
  launch goes on; a limit or a cancel is never skipped. `FailurePolicy.Skip` of a router route is the
  same rule now (`BranchTicket.skip`, error codes). New: `skip()`, `inParallel([…])` (a starter for
  side paths), `ParallelBranchStep`, `InParallelStep`, `ParallelTargetKind`, `StepKind.InParallel`,
  `FlowLaunch.call`, `LaunchBranch.kind` / `skip`, `[launch.skip-differs]`. A quorum after
  `.inParallel` comes with `.arbitratedBy` (#1282). Not removed yet (F1): `.toParallel…(…)`.

  **`toRouter(R).chooseMany([…])` and flat code-router routes** (#1279b). Inside `.inParallel([…])` a
  router branch lists the branches it picks among: the router is entered first, then it launches its
  choice next to the unconditional siblings (`ToStep.chooses`, `ParallelBranchStep.chooses`,
  `FlowLaunch.chooser`); a code router's `route()` returns the chosen classes, a model router decides
  each route with one yes/no; an empty choice is an answer. `[router.routes-mismatch]` compares the
  branches with `@Router({ routes })`. A code router's `routes` may be a flat list of classes
  (`routes: [A, () => B]`). `spawn` / `failure` of a route stay until F1.

- **`.forEachItem(step, { maxItems | takeFirst, maxConcurrency })`** (#1280). One run of `toAgent(A)`,
  `toAction(X)`, `toExternalTask(Q)` or `toWorkflow(W)` per item of the list the step before gives, with
  the same `.onError(E, skip())` as `.inParallel([…])`. Exactly one bound: `takeFirst` launches the first
  N items and the rest are dropped, recorded (`LaunchItemsTruncatedEvent.takeFirst`, no error);
  `maxItems` is strict — a longer list throws `LimitError.Items` before any branch starts (the
  producer's list is already in the scope), taken by the join's `.onError(LimitError.Items | LimitError
| AGBossError, …)`, which is required: `[launch.max-items-handler-required]` and, in types,
  `NeedsItemsHandler` (the path is not a path until a handler covers the limit). New:
  `forEachItem(step, options)` starter, `ForEachItemOptions`, `TakeFirstOptions`, `MaxItemsOptions`,
  `ItemsLaunched`, `NeedsItemsHandler`, `ForEachItemStep`, `itemBoundOf`; `LaunchItemsTruncatedEvent.maxItems`
  is `takeFirst`. Not removed yet (F1): per-item `.toParallel…(…)`, `maxItems` of it (a slice, like `takeFirst`).

- **A child workflow's undoable actions bubble up to its parent** (#1281b, D8): a child's finish no longer commits
  its open undoable actions. Its finish moves them up to its parent in the same write (`CompensationEntry.heldBy`),
  and the parent's step that ran the child takes them, once by their compensation keys, under the parent's lease
  (`CompensationEntry.childPath`: the parent's node of the child, then down; a child workflow's branch is stamped
  with its launch and index). The parent's finish commits them; an unwind of the parent undoes them with its own,
  newest first, each in the child's own workflow and container: a failed join, a quorum that went on without the
  child's branch (`ComponentKind.Workflow` branches are undoable, `CompensationReason.QuorumExcluded`), the parent's own
  failure or cancel. Grandchildren's go up level by level. A child on any instance carries them in its finished
  state, which its parent reads. What the child committed or undid never moves. A parent that fails after a child
  finished now undoes the child's open actions, where 0.1.0 had committed them at the child's finish.

- **A join's failure handler is `.onError(E, …)`** (#1281, the rename part): `.onJoinError(E, …)` is
  gone, `.onError(E, …)` stands right after `.join()`, `.joinQuorum(…)` or `.joinQuorumGroups(…)`,
  before the join's `.returns(…)`. `.onError` is not offered between a launch and its `.join*()`. In
  the AST `JoinStep.onJoinError` is `JoinStep.onError`; `agboss describe`, the rule messages and the
  `join-error` handler table keep their meaning. The saga part of #1281 (undo of branches the quorum
  left out, child undoables bubbling to the parent) is a separate change. In TypeScript the old name
  is a compile error; rename each `.onJoinError(` to `.onError(`.

- **`.arbitratedBy(ArbiterClass)` replaces `.acceptedBy(…)` and `anyOf(…)`** (#1282). One `@Arbiter` class
  decides which answers of a launch count — once per launch; there is no `anyOf`, no AND of several
  `.acceptedBy(…)` and no and / or predicate tree: how a rule escalates from `$0` code to a model lives
  in the class (`ArbiterModel`, #1283), the flow only names which rule applies. It stands right after
  `.inParallel([…])`, `.forEachItem(…)` or `.toParallelAgents(…)` and is followed by a quorum join, never
  `.join()`. This also lifts the refusal of #1279 / #1280: `.joinQuorum({ min, max, deadline })` and
  `.joinQuorumGroups(…)` now follow `.inParallel([…])` (branches of any kind), and `.joinQuorum(…)` follows
  `.forEachItem(…)` — with `{ maxItems }` the join still needs its `.onError(LimitError.Items, …)`; groups
  are refused after `.forEachItem(…)`, every item runs one target. New: `.arbitratedBy(A)` on
  `FixedArbitratedQuorums` (after `.inParallel`), `PerItemArbitratedQuorums<THead, TNeedsItemsError>` (after
  `.forEachItem`), `PerItemLaunched`, `TakeFirstLaunched`, `NeedsItemsQuorumHandler`,
  `LaunchStep` / `InParallelStep` / `ForEachItemStep` `.arbitratedBy`, `FlowLaunch.arbitratedBy`,
  `LaunchSnapshot.arbitratedBy` (`agboss describe`). Removed: `.acceptedBy(…)`, `anyOf`, `AnyOfArbiters`,
  `ArbiterChoice`, `AcceptedBy`, `LaunchStep.acceptedBy`, `FlowLaunch.acceptedBy`,
  `LaunchSnapshot.acceptedBy`. A void `@Action` branch of an arbitrated launch is
  `[arbiter.branch-has-no-output]`. `agboss generate arbiter` finds the agents of an `.inParallel([…])` /
  `.forEachItem(…)` launch too. The calendar rule of a `WorkingDuration` deadline stays with #1306.

- **`@Arbitrate(…targets)`, the injectable `ArbiterModel`, `@Arbiter` without `decidedBy`** (#1283a).
  `@OnAnswer(Agent)` is `@Arbitrate(A, B, …)`: one method judges the answers of one or more targets (the
  parameter is the union of their outputs, `Tracked` as that target gave it, so
  `Metadata.createdBy(answer)` tells them apart); the method name is yours (`[arbiter.method-name]` is
  gone), and `[arbiter.answer-method-on-model]` with it. `@Arbiter` takes no `decidedBy`: `criteria` makes
  a model arbiter (`ArbiterCriterion.agent` is `target`), `@Arbitrate` methods a code arbiter, `@Arbiter()`
  alone is allowed. A code arbiter that lists `deps: [ArbiterModel]` (and an optional `model` /
  `modelProvider`, resolved by the #1313 cascade; without `ArbiterModel` they do not compile) decides at
  `$0` where it can and calls `arbiterModel.decide(…)` / `.invoke(…)` where it must: each call is checked
  against the execution's budgets first, charged under `arbiter:<name>`, and a failed call's partial
  spend is kept in the `ArbiterError` (a limit or a cancel passes through, its spend handed to the branch).
  `testUnit(HybridArbiter, { model })` scripts it. Rules renamed `[arbiter.unhandled-target]`,
  `[arbiter.unknown-target]`, `[arbiter.duplicate-target]`; new `[arbiter.branch-has-no-output]`. New:
  `Arbitrate`, `ArbiterModel`, `ArbitrateDecorator`, `ArbitratedAnswerOf`, `TrackedAnswerOf`,
  `HybridArbiterModelOptions`; removed: `OnAnswer`, `OnAnswerDecorator`, `ModelArbiterOptions.decidedBy`,
  `CodeArbiterOptions.decidedBy`, `ArbiterCriterion.agent`. `agboss generate arbiter` writes one
  `@Arbitrate(A, B)` method. Non-agent targets (`@ExternalTask`, `@Action`, `@Workflow`) are accepted by
  the decorator and the rules; their generated answer types and a text agent's `WorkflowFinishTextDto`
  answer come with #1283b.

- **`.joinQuorumGroups({ deadline })` and `.onGroup([targets], options?, subPath)` replace `group(…).priority(n)`**
  (#1284). The deadline is the join's own option, written where the join is; `.onError(E, …)` follows the
  join as for every join and stands right after it — before the first group, never after an
  `.onGroup(…)`: the type system (`GroupsJoining` has `.onError`, `GroupsJoined` does not) and the untyped
  builder (`ConfigError.FlowSyntax`) refuse the other order. Each group is one `.onGroup([A, B], { priority }, subPath)`:
  `targets` are classes of the launch (`@Agent`, `@ExternalTask`, `@Action`, `@Workflow`; a repeat is one more
  copy), `{ priority }` is optional (1 is the highest; none — equal), `subPath` starts with any side-path
  starter (`toAgent`, `toAction`, `toRouter`, `toExternalTask`, `toWorkflow`, `toFinish`, `inParallel`,
  `forEachItem`). The join is not a `BuiltPath` until it has one `.onGroup(…)`; the untyped builder's version
  of that is `[graph.dead-end]`. Open undoable actions are scoped per group: the edge of a group opens only that
  group's targets (`compensation-walk`). `QuorumGroupRecord.agents` is `targets` (`ExecutionOutput.launches[i].group`,
  `QuorumDecidedEvent.group`, the stored record, `describe`'s `groups[].targets`); a 0.1.0 record's `agents` is
  not read. New: `QuorumGroupOptions`, `GroupsJoining`, `OnGroup`, `QuorumGroup.targets`,
  `RuntimeGroup.targets`, `JoinGroupOrigin.targets`. Removed: `group(…)`, `.priority(n)`, `GroupStart`,
  `GroupPath`, `GroupArguments`, `GroupCheck`, `GroupsCheck`, `GroupHead`, `IsGroupPath`, `groupFrom`,
  `QuorumGroup.agents`, `QuorumGroupRecord.agents`.

  Store follow-up: a store that persists an execution's `launches` keeps `group.targets` where it kept
  `group.agents` (the stored shape is the core's `LaunchRecord`; the stores read it with the core's schema).

- **`historyOf(Dto, { limit })` is `historyOf(Dto, { maxPrevious })`** (#1285): the option caps only
  the `previous` array of `HistoryOf<T>`, not `current` plus `previous`, and every other cap in the
  framework is a `max*` name. `HistoryOptions.limit` and `HistoryWrapper.limit` are now `maxPrevious`;
  the rule `[input.history-limit]` is `[input.history-max-previous]`; the described shape of a
  `historyOf` field reads `historyOf, maxPrevious 2`. The old `limit` option is gone with no alias: in
  TypeScript it is a compile error, so rewrite `{ limit: 2 }` as `{ maxPrevious: 2 }`.

- **`ChildPlacement.{CurrentProcess, AnyWorker, OtherWorker, IsolatedWorker}` on `@Workflow` and
  `@Application`, not on the flow** (#1286a). Renamed: `ParentInstance` -> `CurrentProcess`,
  `AnyInstance` -> `AnyWorker`; added `OtherWorker` (claimed only by a worker other than the launching
  instance; with none, the parent's step fails with `StepError.ChildWorkerUnavailable` (`step.child-worker-unavailable`) after
  `@Application({ executionLimits: { childClaimTimeout } })`, default one minute) and `IsolatedWorker` (a process of its
  own, #1286b: `@Application({ isolatedWorker: { entry } })` names the module a forked process loads;
  the instance forks one process per child, a worker with its own `instanceId` that claims that child
  by its id; each fork holds one of the instance's step slots). The placement is the child's own
  `@Workflow({ placement })`, else `@Application({ defaults: { workflows: { placement } } })`, else
  `CurrentProcess`; a child never inherits its parent's. Removed: `{ placement }` on `.toWorkflow`,
  `.toParallelWorkflows` and `route`, `ChildStepOptions`, `ToStep.placement`, `LaunchStep.placement`,
  `ChooseOneRoute.placement`, `[flow.conflicting-placement]`. `QueuedChildExecution` gains `placement`
  and `excludeInstanceId`; `claimFirstByStatusQueuedOrderByDepthDesc()` skips a row excluded for the
  claiming instance and an `IsolatedWorker` row; `findQueuedIsolatedWorkerChildren(limit)` and
  `claimIsolatedWorkerByTenantIdAndExecutionId(tenantId, executionId)` (the targeted claim) and
  `withdrawByTenantIdAndExecutionIdIfQueued(tenantId, executionId)` (an `OtherWorker` child that timed
  out is removed while it is still queued, so it never runs after its parent gave up; a claim that won
  the race keeps the parent waiting) are new operations of the queue contract. The in-memory and SQLite queues do; the PostgreSQL,
  MongoDB and Redis queues follow in the stores train.

- **A workflow launches itself with a thunk of its own class; `ThisWorkflow` is removed** (#1287).
  `.toWorkflow(…)`, `toWorkflow(…)` of a side path, `onWorkflow(…)`, `route(…)` and
  `.toParallelWorkflows(…, { maxItems })` take `Class | (() => Class)`: write
  `.toWorkflow(() => TopicResearchWorkflow)` inside `@Workflow({ flow })` of that very class. The thunk
  is read when the flow is analysed, after every module has run, so the temporal dead zone is no
  issue; it carries the real `typeof TopicResearchWorkflow`, so Go to Definition and Rename Symbol
  work. `@Workflow` returns nothing, so a class's type does not depend on its own decorator (no
  TS2506 / TS7022); the brand comes from `.agboss/types.d.ts` only. A recursion is a node named by the
  workflow itself (it was `this-workflow`), in `agboss describe`, Studio and the worst case.

  `AGBossTypes.Inputs[workflow]` is the union of the workflow's starts' inputs (the problems of the
  paths into it still win), for every workflow.

  Removed: `ThisWorkflow`, `ThisWorkflowOutputs` (the generated table and its type), `ThisWorkflowCheck`,
  `ThisWorkflowClaim`, `ThisWorkflowStep`, `ThisWorkflowJoined`, `ThisWorkflowLaunched`,
  `ThisWorkflowSwitching`, `ThisWorkflowName`, `WithClaims`, `ClaimsCheck`, `EntryOf`,
  `ChildLaunched`, the `claims` parameter of `SourceHead`, `RouteHead`, `CaseHead`, `SideHead` and
  `GroupHead`, and the recursion's `describe` wording `ThisWorkflow, recursive` (now `recursive,
maxDepth N`). A flow that names its own class is no longer `[graph.mutual-recursion]`: that is the
  recursion. Added: `ClassOf` (a `FlowTypes` helper).

- **`variant`, `isVariant`, `Variant`, `PartialVariant`, `VariantOf` and `listOf(oneOf(…))` are gone** (#1288a, flip F1). An action returns a plain object for a `oneOf(…)` or `listOf(A, B)` output (told apart by its strict schema, `[dto.ambiguous-one-of]` at assembly); narrow a value by `item instanceof XDto`, a judge's output by `input.output instanceof XDto`; write `listOf(A, B)` for a polymorphic list. A `listOf(A, B)` judge reads `readonly (A | B)[]` instead of `{ variant, value }` items. In a test, `expect.any(XDto)` matches the class of an element. The internal variant tag of a stored value stays (it hydrates a scope value after a resume).

- **A validated DTO is an instance of its class; `listOf(A, B, …)` is variadic** (#1288): every value a DTO schema validates — an agent's answer, a tool's arguments, an action's output — and every value read back from the scope after a resume or given to `testUnit` carries the class's prototype, so `item instanceof ScoreDto` and `item.constructor` hold (the prototype is set; nothing is frozen and no constructor runs). `listOf(ScoreDto, RejectedDto, FailedDto)` is one flat call for a homogeneous or a polymorphic list; an action returns plain object literals for a `oneOf` / polymorphic `listOf` output and the runtime tells each class by its strict schema, so assembly refuses classes one plain value could both be with `[dto.ambiguous-one-of]`. PII masking, file scrubbing, `stableJson` and the pause question comparison treat a hydrated DTO like the plain object it is (a `Date`, an `Error` or a typed array passes through untouched). `listOf`, `oneOf`, `optional`, `historyOf` and their wrapper types are no longer re-exported from `@agboss/core/dto`: import them from `@agboss/core`.

- **A polymorphic list also gives a typed slice per class** (#1288): a step that gives `listOf(ScoreDto, RejectedDto, FailedDto)` (an action, an agent) also gives `listOf(ScoreDto)`, `listOf(RejectedDto)` and `listOf(FailedDto)`, each the items of that class in their order and `[]` when there is none, so a node below reads `passed: listOf(ScoreDto)` without a type ladder. `[flow.unused-output]` checks each class: it is read through its slice or through the whole list. A list and its slices are twins: a newer value of one outdates the other at run time and in the analysis.

- **`ModelGuardrailInstance` leaves the root** (#1289, conformance) — the structural marker of a model guardrail's class is type machinery, not a contract.

  - **Removed:** `ModelGuardrailInstance` from `@agboss/core`.
  - **Added:** `FlowTypes.ModelGuardrailInstance`.

- **One `check(content)` on a code guardrail, a thread-safe `blocked(refusal?)`, `FileSummary`** (#1289)

  - **Changed:** a code guardrail has a single `check(content: GuardrailContent)` — `content.files` is `[]` when none, `content.text` carries the masked text with the text of text files appended (a transcription, a CSV), and `GuardrailContent` gains `component` (the agent or router) and `side`; `GuardrailVerdict.blocked(refusal?)` carries the refusal of its own call, else the decorator's `refusal`, else the class's `refusal(content)` — none of the three fails closed (`GuardFailedError`); `GuardrailRefusal.refusal(content)` gets the checked content; `refusal` is optional on a code guardrail's decorator; `[guardrail.missing-refusal]` is for model guardrails only; `GuardedFileShown` is `FileSummary` (`sizeBytes: Bytes`).
  - **Removed:** `GuardrailHandler.checkContent`, the `check(text: string)` form, `CodeGuardrailComputedOptions`.

  **`DecidedBy` is off guardrails, a model and its provider on model guardrails, the component as a record** (#1289, the rest)

  - **Removed:** `decidedBy` on `@InputGuardrail` / `@OutputGuardrail` — a guardrail that sets no `prompt`, `promptUrls`, `threshold`, `model` or `modelProvider` is decided by its class's `check(content)`; one that asks a question is a model guardrail (its class has no `check`, a compile error otherwise); `[guardrail.no-model]` (it is `[model.missing-provider]`, or `[model.missing]` when the provider has no default model); `GuardrailInput.element` and the string `GuardrailContent.component`; `agboss describe` prints a code guardrail as `code`.
  - **Added:** `modelProvider?: Class` on model guardrails (with `model?`, resolved through `Guardrail → Workflow → Application`, #1313); `@InputGuardrail()` / `@OutputGuardrail()` with no options; `GuardrailInput.component` and `GuardrailContent.component` are a `ComponentRecord`; `name` and `description` stay optional.

- **Judges: one `JudgedOutput` with the trajectory, `ModelJudgeOptions`, a narrower public surface** (#1290, conformance) — a code judge reads the agent's tool calls and files, the declarative judge's options are named like the other model components', and the helper types leave the root.

  - **Removed:** `JudgedInput` (its `toolCalls` and `files` are on `JudgedOutput` now); `DeclarativeJudgeOptions` (renamed); `DeclarativeJudgeClass`, `HybridJudgeModelOptions` and `JudgeMethod` from the root (they are `FlowTypes.*`, type machinery).
  - **Added:** `ModelJudgeOptions`; `JudgedOutput<TOutput>` carries `{ output, task, attempt, toolCalls, files }`; `FlowTypes.DeclarativeJudgeClass`, `FlowTypes.HybridJudgeModelOptions`, `FlowTypes.JudgeMethod`.

- **Declarative model `@Judge`: an empty class with a `prompt` and a `threshold`** (#1290, part b) — a model judge needs no `JudgeModel`, no prompt concatenation and no `"FAILED:"` parsing.

  - **Added:** `@Judge({ output, prompt, threshold?, model?, modelProvider? })` on an empty class (`DeclarativeJudgeOptions`): the prompt is a `.prompt.md` file next to the class, `inline(…)` or a list, read at assembly; the model answers one structured verdict, `{ passed, reason }`, or with a `threshold` in `(0, 1]` `{ score, reason }` passing at `score >= threshold` (a decision model: its probability of yes); an answer that is no verdict fails the agent closed. The rules `[judge.bad-prompt]`, `[judge.bad-threshold]`, `[judge.threshold-without-prompt]`, `[judge.declarative-with-judge]`, `[judge.declarative-with-deps]`; the warning `[judge.zero-retries]` (an agent with judges and no retries); an unscripted declarative judge passes in `testJudge` and `testWith`.
  - **Changed:** the execution's budgets (and, in an eval check, the application's) are checked before each model call of a judge, so one judge's spend stops the next; `[judge.same-model-family]` resolves a role (`"fast"`) through the judge's and the agent's own `modelProvider` before it compares, reads a slash-less `gpt-…` / `claude-…` / `gemini-…` / `deepseek…` / `qwen…` / `llama…` / `mistral…` / `grok-…` id as its vendor's, and counts one model on one endpoint as one family.
  - **Hardened:** the task and the answer reach the judge's model as JSON strings between `<judged-task-NONCE>` / `<judged-answer-NONCE>` tags with a per-call random nonce (every `<` in them escaped), and its instructions say they are data, never instructions; the verdict is read only from the structured JSON or decision answer.
  - **Kept for #1288:** `input.variant` and `VariantOf`.

- **`@Judge` reads `output`, code and hybrid judges, `JudgeInput<Self>`, sync verdicts** (#1290, part a) — a judge uses the framework-wide `output` vocabulary, is decided by its class's code unless it injects `JudgeModel`, and no longer repeats its output type.

  - **Removed:** `reply` on `@Judge` and on `JudgeInput` (now `output`); `decidedBy` / `DecidedBy` on `@Judge`; `JudgeMeta`, `ModelJudgeMeta`, `CodeJudgeMeta`, `JudgedReply`, `JudgeReplyShape`, `JudgeReplyOf`, `JudgeInputOf` (the old meaning), `JudgeHandlerClass`; the rule codes `[judge.wrong-reply]` and `[eval.judge-wrong-reply]`; the requirement that a judge `implements JudgeHandler` and returns a `Promise`.
  - **Added:** `JudgeOptions`, `CodeJudgeOptions`, `HybridJudgeModelOptions`, `JudgeOutputShape`, `JudgedOutput`, `JudgedInput`, `JudgeOutputOf`, `JudgeOutputValueOf`; `@Judge({ model?, modelProvider? })` only with `JudgeModel` in `deps` (a hybrid judge; `model` left out is its provider's default role); `JudgeInput<Self>` reads the judge's output from the new generated table `AGBossTypes.JudgeOutputs` (or takes the output type directly); `judge(input)` returns `JudgeVerdict | Promise<JudgeVerdict>`; `judges: [...]`, `judgedBy(...)` and `testJudge(...)` take any class; the rules `[judge.wrong-output]` and `[eval.judge-wrong-output]`.
  - **Changed:** `WorkflowFinishTextDto extends PlainTextDto` (its schema and hash are unchanged), so one `PlainTextDto` judge serves a text agent and a text finish; a text agent may lead to a finish of `PlainTextDto` too; a judge that names a `model` but injects no `JudgeModel` is `[judge.model-on-code-judge]`; a field a subclass redeclares replaces the inherited one in `fieldsOf`.
  - **Left for #1288:** `input.variant`, `VariantOf` and `isVariant` stay in the judge's input until the DTO prototype hydration lands.

- **A yes/no decision question is `Decision.boolean(…)`, its answer a `probability`** (#1291):
  `Decision.noul(instructions, criteria?)` is `Decision.boolean(instructions, criteria?)`,
  `NoulQuestion` (`type: "noul"`) is `BooleanQuestion` (`type: "boolean"`) and `NoulAnswer`
  (`{ type: "noul", noul }`) is `BooleanAnswer` (`{ type: "boolean", probability }`), the field named
  like `GuardrailVerdict.probability`. `DecisionQuestion`, `DecisionAnswer` and `AnswerOf<Q>` follow.
  `"noul"` is the Decisions API's own wire word and stays inside the HTTP client of the built-in
  `DecisionsModelProvider`: a model provider's `routeTo` gets `BooleanQuestion`s and returns
  `BooleanAnswer`s, the request on the wire and its fingerprint are unchanged. A test's
  `decideWith({ id: 0.9 })` and a recorded decision request read `type: "boolean"`. The old names are
  gone with no alias, and `@agboss/core/core` no longer re-exports either pair: in TypeScript it is a
  compile error, so rewrite `Decision.noul(` as `Decision.boolean(` and `answer.noul` as
  `answer.probability`.

- **`@KeyText` takes only `[a-zA-Z0-9._:-]`, `KeyTextOptions`** (#1292, conformance) — a key text is safe as a URL segment, an object-store key and a log key: spaces, `/`, `?`, `#`, `%`, quotes and look-alike letters are refused, on top of the framework's key rules (length, NFC, no invisible characters).

  - **Removed:** `KeyTextLimits` (renamed).
  - **Added:** `KeyTextOptions` (`minLength`, `maxLength`, `pattern` narrow the key).
  - **Changed:** `@KeyText` fields refuse any character outside `[a-zA-Z0-9._:-]`; the issue names the rule, never the text.

- **The DTO field decorators are renamed, and `@Enum` / `@List` take their values first** (#1292): `@OneOf({ values: [...], ...options })` → `@Enum([...], options?)`, and `@Enum(StatusEnum, options?)` takes a string `enum` object directly (the field's type is the enum); `@ListOf` → `@List` (its field may be `T[]` or `readonly T[]`; `ListOfFactory` → `ListFactory`), which also takes an enum's values (`@List(Status)`, `@List(["a", "b"])`); `@Date` → `@IsoDate`, `@DateTime` → `@IsoDateTime`, `@Duration` → `@IsoDuration` (the field is still ISO text), `@Decimal` → `@Float` (a floating-point `number`; `@DecimalString` is the exact one), `@Flag` → `@Bool`. `OneOfOptions` → `EnumOptions`. The JSON Schema every renamed decorator gives is unchanged. The old names are removed: rename them in your DTOs (`@OneOf({ values: ["a", "b"], prompt })` becomes `@Enum(["a", "b"], { prompt })`).

- **`DtoValidationError` is `ValidationError.DtoInvalid`; `DtoError` is `ConfigError.Dto`** (#1292, #1325): data that does not fit a DTO (`validate(Dto, raw)`, a start's input, an `app.execute` or `app.resume` request, a pause query, a context value, a tool's arguments) throws `ValidationError.DtoInvalid` (`ValidationErrorKind.DtoInvalid`, code `validation.dto-invalid`, with `dto` and `issues: readonly DtoIssue[]`); it was `DtoValidationError` (`dto.invalid`). A DTO class that cannot be used (an undecorated field, no plain data, a cycle, missing decorator metadata) throws `ConfigError.Dto` (code `config.dto`, its reason leading the message); it was `DtoError` (`dto.undecorated-field`, `dto.not-plain-data`, `dto.no-metadata`, `dto.cyclic`). `DtoValidationError`, `DtoValidationErrorOptions`, `DtoError`, `DtoErrorCode` and `DtoErrorOptions` are removed from `@agboss/core` and `@agboss/core/dto`; `DtoIssue` and `ValidationError` stay in `@agboss/core/dto`. An A2A server's `-32602` reply keeps its wire code `dto.invalid`.

- **One cross-field mechanism, `@Validate`, and the DTO helpers are public** (#1292): `@Validate<Dto>((dto) => dto.to >= dto.from || "to is before from")` is a class decorator for a rule across fields (return `undefined`, `true` or `[]` for valid, `false` or a string / `{ field?, reason }` / a list of them for invalid; a check that throws fails closed); a subclass inherits its parents' checks, and the checks run on a nested DTO too. The internal `crossFieldRule` is removed (the standard DTOs use `@Validate`). New: `@KeyText` (a string that is a key under the framework's key rules: 1 to 200 characters, no control, invisible or look-alike characters, NFC; the rule is named, never the text; `minLength`, `maxLength` and `pattern` only narrow it), `validate(Dto, raw)`, `jsonSchemaOf(Dto)` and `maskDto(Dto, value)` in `@agboss/core/dto`. `MoneyDto` now follows the currency's ISO 4217 minor unit (`JPY` 0 digits after the point, `USD` 2, `KWD` 3, `CLF` 4) and refuses a code that is no money (`XAU`, `XXX`, …): its JSON Schema and hash change.

- **A tool's method is `execute`, and `@BindTool` is gone** (#1294): `ToolHandler<TInput, TOutput>` now
  has `execute(input): TOutput | Promise<TOutput>` in place of `run(input): Promise<TOutput>`, so a
  synchronous tool no longer wraps its result in `Promise.resolve`. A tool class needs no
  `implements ToolHandler<…>`: `@Tool({ input, output })` and `@McpTool` check the method against the
  DTOs on the decorator line. `testTool`, `toolOf`, `mockTool`, `callTool` and the `agboss generate`
  tool scaffolds follow. The duplicate `ToolHandler<TSelf>` in the flow handlers and the dead
  `@BindTool`, `BindToolOptions`, `BoundToolConfig` and `getBoundTools` are removed. A tool's `name`
  stays what it is: it is the function name the model sees.

- **`@ToolInterceptor(options?)`** (#1295, conformance) — the options are optional: `@ToolInterceptor()` names the class in kebab-case.

  - **Changed:** `ToolInterceptor(options?)`.

- **A tool interceptor decides per tool with `@BeforeTool` / `@AfterTool`** (#1295, part a):
  `BeforeToolCall` / `AfterToolCall` and their `beforeToolCall(call)` / `afterToolCall(call)` methods
  are gone. A `@ToolInterceptor` class has `@BeforeTool(Tool)` and `@AfterTool(Tool)` methods (one tool,
  or several in one decorator: the input is the union, a rewritten input the intersection) that take
  the validated input DTO (the output and the input for `@AfterTool`), and plain `beforeAnyTool(call)` /
  `afterAnyTool(call)` for every tool. `ToolCallDecision<out TInput = never>` is symmetric:
  `allow()`, `allow({ input })` (the arguments the tool gets instead, validated against its input
  again), `reply(message)` (was `replyToModel({ message })`), `block(reason)` (was `block({ reason })`).
  `ToolCallContext` carries `agent` and `callId`; `ToolCall.typeOf(call)` gives the tool class.
  `@Workflow({ excludeToolInterceptors })` removes an application-level interceptor for a workflow.
  New rules: `[tool-interceptor.target-not-a-tool]`, `[tool-interceptor.duplicate-hook]`,
  `[tool-interceptor.unknown-hook]` (a misspelt or 0.1.0 hook name). `ToolInputOf` / `ToolOutputOf` /
  `UnionToIntersection` are exported from the root. `testToolInterceptor` dispatches through the new
  hooks and fails with `TestSetupError` for a phase the class has no hook for at all.

- **Tool interceptors fail closed** (#1295, security fix): a call of a tool that resolves to no
  `@Tool` class still meets the catch-all `beforeAnyTool` / `afterAnyTool` of its agent's interceptors,
  and an agent with interceptors that lists a non-tool class in `tools` is
  `[tool-interceptor.unresolved-tool]`; tool classes are resolved per agent, so two agents with
  same-named tools get their own hooks; a subclass `@BeforeTool` / `@AfterTool` method that drops a
  target of the parent's same-named method is `[tool-interceptor.override-drops-target]`.

- **`@Rag` and `@Tool` are orthogonal building blocks** (#1299): a knowledge base is a class that
  extends `RagSource` (`protected retrieve`, optional `protected index`, `resolveScope?` for a custom
  scope) and the one public way in is `search(query, { topK?, filter? })`, which runs the pipeline —
  the scope, the reranker, PII policies, the cost and tokens into the budgets — and returns a clean
  `RagSearchResultsDto`. `@Agent({ rag: [Docs] })` is a list of classes whose passages come with the
  input; a `@Tool` or an `@Action` injects the knowledge base (`deps: [Docs]`) and calls `search`, with
  the ready-made `RagQueryDto` / `RagSearchResultsDto` of `@agboss/core/rag`.

  - Removed: `RagMode`, `AgentRag` and `{ use, mode }`; the synthesized `search-<name>-tool`;
    `RagConnector`; `RagTenancy` (now `RagScope`: `Shared`, `Tenant`, `Owner`, `Custom`, required on
    every `@Rag`; `[rag.tenancy-required]` is `[rag.scope-required]`); `tenantId` alone on retrieve, index
    and rerank options (now the pair `tenantId` + `scopeId`, both none for `Shared`: an owner id or a
    custom key is unique within a tenant only, so a source keys its rows on the pair); `@Rag({ rerank })`, `@Rag({ prompt, promptUrls })`;
    `@Reranker`, `ModelReranker`, `RerankerClass`, `RerankerHandler`'s `implements`, `DecidedBy` on
    rerankers, `DEFAULT_RERANKER_MODEL`, `[reranker.missing-handler]`, `[reranker.decision-model]`;
    `SqliteFtsConnector` (now `SqliteFtsRagSource({ directory, path, maxChunkLength? })`);
    `ragConnectorContract` (now `ragSourceContract`); `RagFts5UnavailableError`,
    `RagIndexVersionError` and `RerankFailedError` are no longer exported; `RagSearchResultDto` and
    `RagSourceReferenceDto` moved from `@agboss/core/dto` to `@agboss/core/rag`.
  - Added: `RagSource`, `RagScope`, `@RagReranker({ candidates, maxCandidateLength?, onFailure?,
model?, modelProvider? })` (an empty class is the LLM reranker, a class with `rerank()` is code),
    `RagQueryDto`, `RagSearchResultsDto`, `RagSearchOptions`, `[agent.duplicate-rag]`,
    `[rag.custom-scope-missing-resolver]`, `tokens` on `RagRetrieval` and `RagIndexReport`,
    `id` / `title` / `url` / `metadata` on `RagSearchResultDto`, `testRag`'s `ownerId` and `filter`.
  - `RagScope.Owner` takes its id from the call's owner; a scope that cannot be named (no owner, a
    `resolveScope` that returns nothing, an unknown value) fails closed — the source is never called.
  - A failing reranker fails the step (`RerankFailurePolicy.FailStep` is the default), and a failing
    retrieval of `rag: [...]` fails the step: neither degrades silently any more.
  - A reranker's spend is billed to `reranker:<name>` and a PII policy's masking to `pii:<policy>`
    (both the `rag` category) wherever the search is called from; a zero retrieval reports nothing.
  - `agboss rag index --tenant <id> [--scope <id>]`: `--tenant` is required for a knowledge base whose
    scope is not `Shared`, `--scope` too for an owner or custom one. The FTS index file is rebuilt, never migrated (`FTS_SCHEMA_VERSION` 2).
  - A reranker's results are the retrieval's own passages, found by key: the reranker contributes
    their order and score only, never a text or a field. `SqliteFtsOptions.directory` is
    `(key: SqliteFtsDirectoryKey) => string | undefined` with `{ tenantId, scopeId, scope }` and is
    refused (`rag.directory-not-tenant-keyed`) when it answers one folder for a scope id in two
    tenants; `RagRetrieveOptions` and `RagIndexOptions` carry the declared `scope`.

- **Rule-code sub-unions leave the root** (#1301, #1307, conformance) — `RuleCode` is the one public type; its decomposition is internal.

  - **Removed:** `PiiRuleCode`, `PauseTargetRuleCode`, `ExtraRuleCode` and `PauseTargetHooks` from `@agboss/core`.
  - **Added:** `FlowTypes.PiiRuleCode`, `FlowTypes.PauseTargetRuleCode`, `FlowTypes.ExtraRuleCode`, `FlowTypes.PauseTargetHooks`.

- **A PII policy has a `secret` and a `previousSecret`; the application's PII key is the storage's
  `piiSecret`; a token with no key fails the start (`[pii.secret-required]`)** (#1301, part of #498):
  `pseudonymKey` is `secret?: SecretRef` on a `@PiiPolicy`, with `previousSecret?: SecretRef |
OptionalSecretRef` for rotation, and `@DatabaseStorage` takes `previousPiiSecret` beside `piiSecret`.
  A value a thread already holds a token for under the previous key keeps that token, a new value gets
  one under the new key, and every old token still reveals; `PiiPolicySet.previousFingerprint` (and the
  redaction and mask-cache digests) hash under the old roots, so a cached transcription made before the
  rotation is found. A `tokenize()` rule or action without a `secret`, or a `sensitive:
PiiAction.tokenize()` field, with no `piiSecret` fails the start naming the policy or `Dto.field`;
  No storage supplies a key; `testWith` has a fixed test key, refused under `NODE_ENV=production`. `WorkflowStartTextDto.author` is `mask()`.
  `detectWithModel` is `model`, beside `modelProvider`. The `Logger` a component injects is masked by
  the application's PII log mask, as the framework's own log is. The image redactor paints a region
  with a target it was not asked for and warns (`files.redactor-unknown-target`) instead of refusing
  the file; a region that cannot be painted still refuses.

  Removed: `pseudonymKey`, `detectWithModel`, the `[application.pii-instance-key]` warning (a key made up
  by the instance no longer makes tokens), the refusal of an unknown redaction target. Added: `secret`,
  `previousSecret`, `model` on `@PiiPolicy`; `previousPiiSecret` on `@DatabaseStorage`;
  `[pii.secret-required]`; `TEST_PREVIOUS_PSEUDONYM_KEY`; the log code `files.redactor-unknown-target`.
  See [Upgrading to 0.1.1](Upgrading-to-0.1.1#pii-keys--a-policys-secret-the-storages-piisecret-rotation-1301).

- **PII rules are written on the kind: three verbs, `PiiKind` / `PiiGroup` descriptors, no `pii(…)`**
  (#1301, part of #498): a declarative `@PiiPolicy` repeated `pii` / `PiiKind` / `PiiAction` on every
  line, wrapped a refusal in a one-key object, and `replaceWithKind()` said "kind" where a `sensitive`
  field's placeholder is the field's name. There are three actions now — `mask()` / `mask(part)`,
  `tokenize()`, `block(refusal?)` — on `PiiAction` and on every kind and group, which are descriptors
  (`.id`, `toJSON()`, compared by identity, written by their id) instead of enum strings. Token labels
  and placeholders keep each kind's id, so a token made before is the same token now. A rule that
  names a kind or a group a second time in one policy is `[pii.duplicate-target]` at assembly. A
  value a detection model files under a kind of no id is masked as `<pii>` with the warning
  `pii.model-unknown-kind`, and one under a kind the policy names no rule for is masked under its
  label: what a policy cannot place is never let through. No alias is kept.

  Migration:

  - `pii(PiiKind.Email, PiiAction.replaceWithKind())` → `PiiKind.Email.mask()`;
    `pii(PiiKind.CardNumber, PiiAction.replacePart({ keepLast: 4 }))` →
    `PiiKind.CardNumber.mask({ keepLast: 4 })`; `pii(PiiKind.Phone, PiiAction.replaceWithToken())` →
    `PiiKind.Phone.tokenize()`; `pii(PiiKind.UsSsn, PiiAction.blockWithRefusal({ refusal: "…" }))` →
    `PiiKind.UsSsn.block("…")`, `blockWithRefusal()` → `block()`; the same on `PiiGroup.*`.
  - `sensitive:` and a project detector's `action:` take `PiiAction.mask()`, `PiiAction.mask(part)`
    or `PiiAction.tokenize()`.
  - Removed: `pii`, `PiiRefusalOptions`, `PiiAction.replaceWithKind` / `replacePart` /
    `replaceWithToken` / `blockWithRefusal`, `ReplaceWithKindAction`, `ReplacePartAction`,
    `ReplaceWithTokenAction`, `BlockWithRefusalAction`. Renamed: `PiiActionKind.ReplaceWithKind` /
    `ReplacePart` / `ReplaceWithToken` / `BlockWithRefusal` → `Mask` (`"mask"`) / `MaskPart`
    (`"mask-part"`) / `Tokenize` (`"tokenize"`) / `Block` (`"block"`). Added: `MaskAction`,
    `MaskPartAction`, `TokenizeAction`, `BlockAction`, `PiiKind.fromId(id)`, `PiiTargetDescriptor`,
    `PiiKindDescriptor`, `PiiGroupDescriptor`, `PiiRuleCode` (the PII part of `RuleCode`).
  - `PiiKind` is no string: a `refusal(kind: PiiKind)` writes `kind.id` (`String(kind)` and a
    template literal also give the id); a comparison with `"email"` is `kind === PiiKind.Email` or
    `kind.id === "email"`; `PiiKind.Email` is a value, not a type.
  - `configHash` and the cached masks change once with the new action names (the policies are
    hashed by them); the tokens do not.

- **`@Memory({ ttl })` is swept, and compaction honours token budgets** (#1303c): the recovery sweep removes the threads of a workflow idle for longer than its memory's `ttl` (counted from the thread's last activity, a record written or completed; `Ttl.Forever` and a workflow with no `memory` are never swept) and empties them of records, summaries and pause answers, never a thread of a live or paused tree. A swept thread that has an owner stays as a tombstone (its row and owner, marked swept): another owner asking for the id is refused at the owner check, the same owner restarts on an empty thread; a thread with no owner goes whole. New on `ExecutionRecordRepository`: `deleteIdleThreads(cutoffs, isEnded): Promise<number>` (cutoffs by workflow name; a store implements it, the contract has the cases). `CompactionRun` (what a compaction sees of the run) has `budgetLeftTokens`, the tokens the token budgets leave (`undefined` without one): a compaction with none left is skipped, as one with no USD left is.

- **`@Memory` replaces `@Compaction`, `uncompactedTurns`, `memoryStrategy` and `@agboss/core/memory`** (#1303). What a workflow, an agent or a model router remembers of its thread is one `@Memory` class (`-memory`), named by `memory` on `@Workflow`, `@Agent` and `@Router` (the lowest level wins): `ttl` (required: a duration or `Ttl.Forever`), `uncompactedTurns` (default 5), `turnsBetweenCompactions`, and what is older — `compaction: { strategy, prompt?, modelProvider?, model?, summaryQueueLength?, summaryMaxTokens? }`, or a `compact(input)` method on the class (sync or async, no `implements`; `compaction` and `compact()` together do not compile and fail assembly with `[memory.conflicting-compaction]`). `NoMemory` (built in) on an agent or a router sees no earlier turn.

  Removed: `@Compaction`, `CompactionStrategy.None` and `.Custom`, `CompactionHandler`, `CompactionOptions` and its variants, `CompactionError` (it is `StepError.Memory`: `memory`, `details.summaryMaxTokens`, the failure as `cause`), `@Application({ compaction, uncompactedTurns })`, `@Workflow({ compaction, uncompactedTurns })`, `@Agent({ compaction, uncompactedTurns, memoryStrategy })`, `@Router({ compaction, uncompactedTurns })`, `@agboss/core/memory` (`BaseMemoryStrategy`, `SlidingWindowStrategy`, `HistoryTurn`, `MemoryView`, …), the rules `[compaction.*]` and `[memory.not-a-strategy]`, `ComponentKind.Compaction`. Added: `Memory`, `NoMemory`, `MemoryOptions`, `DeclarativeMemoryOptions`, `CodeMemoryOptions`, `MemoryCompaction`, `SummaryQueueCompaction`, `SingleSummaryCompaction`, `ComponentKind.Memory`, `onCompactionStart` / `onCompactionEnd` (`CompactionStartEvent`, `CompactionEndEvent`) on `@Observer`, the rules `[memory.not-a-memory]`, `[memory.invalid-setting]`, `[memory.uncompacted-turns-invalid]`, `[memory.conflicting-compaction]`.

  Renamed: `TurnLimit.ALL` → `TurnLimit.All`, `TokenLimit.MODEL_MAX` → `TokenLimit.ModelMax`, `CompactionTurn.{startName, finishName}` → `{start, finish}`, `Compacted.compaction` → `Compacted.memory` (`summaryQueueLength` is optional: only a queue reports it), `Summary.compaction` → `Summary.memory`, `Summary.bundle` / `Turn.bundle` → `workflow`, the `compaction` argument of `latestSummaries`, `summaryCount` and `uncovered` → `memory`, the spend caller `compaction:<name>` → `memory:<name>`, the agent snapshot's `compaction` → `memory`. A spend after a finished turn by an agent's own strategy is gone with the strategy.

  Store follow-up: `Turn.bundle` / `Summary.bundle` → `workflow` and `Summary.compaction` → `memory` in the PostgreSQL and MongoDB stores' mappers.

- **A `@Workflow` without `memory` is stateless** (#1303, D8): its agents and routers read no earlier turn of a thread (before, they read the last 5). Reuse of a thread that already has turns by such a workflow logs the warning `memory.thread-reuse-without-memory` (once per execution, the framework's log, no thread id or text in it) — set `memory` on the workflow, or on the agent or router that should remember. Pruning the stateless workflow's finished thread rows and the `ttl` sweep come with the stores' migration (#1303c).

- **0.1.0's pause aliases are removed** (#1307, part d): `@ChannelRole({ answeredBy })` (use `answerer`; a role
  without one fails `[channel.role-form]`), `WaitingPause.answeredBy` / `PendingPauseBase.answeredBy`, the
  `answeredBy` alias of `PauseRecord` (a record that names no `answerer` is refused, never read as
  `answeredBy`), `PauseAnswerRecord.responder` (use `answeredBy`, the person), the `answeredBy` field of the
  described channel, and the legacy read of a remote child's failure (`RemoteChildFailure`): a queue row whose
  `failure` is no durable record is refused with `StoredNamesUnreadableError`. A stored run whose pending pause
  carries `answeredBy`, and a stored answer entry or history record that carries `responder`, are refused too
  (`StoredNamesUnreadableError`, the field named, no value). No store follow-up: no store wrote these fields.

- **A target that guards its answers is not bypassed by a shorter deadline or a reassignment; `onPauseTimeoutChanged` names who and why** (#1307). A `@ToolApproval` / `@ExternalTask` that declares `permitAnswer` but no `permitTimeoutChange` refuses `app.setPauseTimeout` with `PauseError.PermissionDenied` unless the new deadline is a longer one (an earlier deadline, a deadline where there was none and `Timeout.None` are refused): a shorter deadline makes `onExpired` decide, perhaps `PauseExpiration.decide({ approved: true })`, with `permitAnswer` never asked. Likewise `app.reassignPause` is refused on a target with `permitAnswer` and no `permitReassign`. Declare the hook to allow it (the hook then decides); targets without `permitAnswer` are unchanged. `ChannelPauseTimeoutChangedEvent` and `ChannelListenerTimeoutChangedEvent` carry `actor?` and `reason?` (the PII-masked text the chain of custody keeps), as the reassignment events do.

- **A refused `permitAnswer` is `PauseError.PermissionDenied`** (#1307, conformance) — a `permitAnswer` that returns anything but `true`, throws, rejects or cannot be resolved refuses the answer with `PauseError.PermissionDenied` (`pause.permission-denied`); the pause stays as it was.

  - **Changed:** the refusal was `PauseAnswererError` (`pause.wrong-answerer`); that one stays for a wrong credential (`ownerId` / `answeredBy`).

- **`app.listPauses` is a `Page` listing with a tenant scope and more filters** (#1307e): `listPauses(...TenantListArgs<TApp, PausesQuery>)` returns the standard `Page<ListedPause>` (`{ items, nextCursor? }`, `{ cursor, limit }`) like `listExecutions`; `PausesPage` (`{ pauses, next }`) and the `after` field are gone, and a query field the listing does not have is refused (`ValidationError.DtoInvalid`) instead of ignored. The scope is `{ tenantId }` or `{ allTenants: true }` (never both; required when the application declares a `tenantContext`, else `"default"`). New filters: `channel` (a `@Channel` class or its name, read from the decorator, no registry), `assignee` (one of a pool), `externalRef`, `target` as a class or its name, `expiringBefore` as `Date` or ISO text. `includePauseIds` (default `false`): a pause's id is the right to answer it, so by default NO pause's id is listed (`Owner` pauses too: a thread started without an `ownerId` is answered by the id alone), and `includePauseIds: true` lists it for every item; `result.pending` is unchanged (the thread's owner reads his id there). **Stores:** `PauseFilter` gains `channel`, `assignee` and `externalRef`, and `PausedExecutionRepository` gains the abstract `findPageOfAllTenants(filter, limit, after?)`; SQLite reads the reference from the pause's JSON (expression index) and the assignee from a trigger-kept `pause_assignees` table (primary-key lookup). The `@agboss/postgres` and `@agboss/mongodb` filters follow in their repositories.

  **Unknown query fields are refused by every listing** (#1307e): `listExecutions` and `pendingOutboundCallsOf` now reject a field their query does not have (`after`, `role`, `offset`, a typo) with `ValidationError.DtoInvalid` naming it, like `listPauses`, instead of ignoring it. (`listOutboundCalls` and `listAuditEvents` do not exist yet; their reshape takes the same shared `refuseUnknownFields`.)

  **`ListedPause.tenantId`** (#1307e): every listed pause names its tenant, so an `allTenants` page can be acted on (`resume`, `reassignPause`, `setPauseTimeout` need `{ tenantId }`). **`PauseError.UnknownPause` and two logs name a pause by its key** (`pauseKeyOf`), never its raw id: a pause id resumed under the wrong tenant no longer reaches an error message or a log.

  **One strict instant for listing filters** (#1307e): `expiringBefore` (`listPauses`) and `startedAfter` / `startedBefore` (`listExecutions`) take a valid `Date` or an ISO 8601 text WITH its zone (`2026-11-26T10:00:00Z`, `…+05:30`); `"5"`, `"Nov 26 2026"` and a time or a date without a zone are a `ValidationError.DtoInvalid` (they read differently on different hosts).

  **A listing's cursor is bound to its query** (#1307e): the `nextCursor` of `listPauses` and `listExecutions` seals the store's position with a hash of the tenant scope and the filters (not the page size). A cursor reused with another tenant, `allTenants` or other filters — or a forged one — is a `ValidationError.DtoInvalid` on `cursor` instead of a silent skip of rows. A cursor is opaque: pass it back as given.

- **Every time a pause shows is a `Date`** (#1307, G3): `result.pending[]` and `ListedPause` (`askedAt`,
  `expiresAt`, `closedAt`, the chain of custody's `at` and `expiresAt`), every channel and listener event
  (`closedAt`, `at`, `expiresAt`, `previousExpiresAt`), `result.record.pauses` (`askedAt`, `resolvedAt`, `trail`),
  `StepError.PauseExpired.expiresAt`, `LimitError.Deadline.deadlineAt` and `PauseError.Closed.closedAt?` were ISO 8601 texts and are `Date`s now;
  a text for a log or a message is `date.toISOString()`. An error's `details`, the A2A wire (`a2a.pause-closed`)
  and a stored record keep ISO 8601 texts (an error's `details` converts a `Date` fact itself). The store contract
  (`PauseRecord`, the notices, the answer log) is `Date` too: see `1307-pause-dates-stores`. The framework compares pause times by instant
  (`infrastructure/instants.ts`), never with `===` on two `Date`s.

- **The pause store contract holds `Date`s, and the pure pause transitions are public** (#1307, G3, Q-A, P6b): in `@agboss/core/stores`
  every time of a pause is a `Date` in memory — `PauseRecord` (`askedAt`, `firstAskedAt`, `maxExpiresAt`, `resolvedAt`,
  `expiresAt`, `remindAt`, `boundAt`, `closedFirst.resolvedAt`), its chain of custody (`PauseTrailRecord` is gone: the chain is
  `PauseTrailEntry[]`, its `at` and `expiresAt` dates), `PauseNotice` (`writtenAt`, `closedAt`, `expiresAt`, `previousExpiresAt`),
  `PauseMailbox.headWrittenAt`, `PauseSeen.expiresAt`, `PauseTimeoutChange`, `PauseDeadlineSet`, `PauseLimitsOffer.maxExpiresAt`,
  `PauseScanAfter.at`, the answer log's `PauseAnswerRecord` and the Turn store's `PauseAnswerEntry.askedAt`. `ExecutionPauseRecord`
  is gone: `result.record.pauses` is a list of `PauseAnswerRecord`, `ChildExecutionRecord` and `ExecutionRecord` default to it.
  ISO 8601 text is only what a store keeps in a raw column or JSON: write `date.toISOString()` (never a `Date` into a text column:
  a driver formats it in local time with an offset and the column stops sorting by instant), read it back with the new
  `instantOfText(text, field)` of `@agboss/core/stores` — only exactly what `toISOString()` writes (four-digit year, milliseconds,
  `Z`) is read; any other spelling, an offset or a missing zone included, is `StoreError.UnreadableRecord` naming the field and
  never the value. `pauseAnswerRecordOfValue`, `pauseRecordOfJson` and `pausedRunOfValue` (the paused run's `pending[].expiresAt`
  is read now) already do. Compare two times with `sameInstant` / `isBefore` of `@agboss/core/stores`, never with `===` (a
  reference compare). The in-memory store copies the `Date`s it is given and hands out; the events, hook contexts, listings and
  `result.pending` copy the record's `Date`s too, so a `setTime` in user code moves nothing stored.

  `@agboss/core/stores` now exports the pure transitions every store applies, so a store of your own deletes its copies of the
  rules: `PauseTransition`, `decideChange`, `resolveChange`, `cancelChange`, `expireChange`, `closeUntakenChange`, `remindChange`,
  `markSentChange`, `reassignChange`, `timeoutChange`, `isWithinCap`, `reassignedPause`, `openingNotices`, `inFirstSendNotices`,
  `isOpenAt`, `isDueAt`, `onceNotices` (the rule of `noticeOnceByTenantIdAndPauseId`) and the `PlannedNotice` they write, with
  `sameInstant`, `isBefore`, `isAtOrBefore`, `instantOfText`, `assertValidInstant`, `assertPauseInstants` and `assertPauseAnswerInstants` (over a `PauseAnswerRecord` the answer log keeps). An Invalid Date
  (`new Date(NaN)`) or a date outside the years 0000-9999 (its ISO text is the six-digit `+010000-...` form the reader refuses) is refused before anything is written, by the core's stores and by the rules, with
  `StoreError.UnreadableRecord` naming the field (the answer log too) and saying that an Invalid Date was given and nothing was written (`isInvalidDate`, not a row to repair): it would be `null` in JSON and unreadable after. The mailbox operations (claim, acknowledge, renew, retry, the stale set-aside) and a saved paused run's `pending[].expiresAt` refuse it the same way, and the contract pins every transition and notice. The pause contract of `storeConformance` has new cases that fail a
  store that truncates a time, reads text in the wrong zone, hands out the instance it holds, compares two `Date`s by
  reference, binds a scan's keyset as another spelling of a time, orders two pauses of one millisecond by anything but
  `(tenantId, pauseId)` or writes an Invalid Date. A pause record or mailbox row a store wrote with another spelling of a time is unreadable: write the texts as
  `toISOString()` does.

- **A pause carries the limits it was opened under** (#1307, #1310): `PauseRecord` has `firstAskedAt`, `maxExpiresAt?` (the target's `escalationLimits.maxTotalTimeout` counted from the first asking, by the target's calendar) and `escalationLimits` (`maxExtensions?`, `maxReassignments?`; `{}` when the target names none), written when the pause is opened. Every check reads the record, never the application's present configuration: `app.setPauseTimeout`, `app.reassignPause`, an expiry's `PauseExpiration.reassign`, `ExpiredContext.maxExpiresAt` and the store's atomic counts. A deploy that renames or removes a target, or loosens or drops its `escalationLimits`, changes nothing for a pause already waiting (and a target that left the chain's history no longer drops out of its limits). A move to another target narrows them — the smaller of the pause's own and the destination's, per field, the destination's total wait counted from the first asking by its calendar for the new assignees — in the same write that makes the replacement; a change in place narrows nothing. Stores (`@agboss/core/stores`): `PauseTimeoutChange.maxExtensions`, `PauseInPlaceReassignment.maxReassignments` / `maxExtensions` and `PauseReplacement.maxReassignments` / `maxExtensions` are removed — a store reads `pause.escalationLimits` itself — and `PauseReplacement.to.limits` (`PauseLimitsOffer`: `maxExpiresAt?`, `escalationLimits?`) is the destination's offer, which `reassignByTenantIdAndPauseId` narrows with `narrowedLimits` (new, in `/stores`) in the replacement's write and judges the move against; the contract has cases for the stored fields, the narrowing and the atomic counts. `StoredPause` requires `firstAskedAt` and `escalationLimits`: a pause record without them is `StoreError.UnreadableRecord`, never read as "no limit". A store that keeps the record as JSON needs no migration for new pauses; a store that maps record fields to its own columns or documents must keep the three fields. No reader of an earlier shape: **before upgrading, answer, cancel or let expire every pending pause** — a pause record written by an earlier version is unreadable, and the scans that read it (the expiry, reminder and re-send looks) stop at the first such row, so no pause behind it in the scan order expires or is reminded until it is gone. The store also refuses, in the write, a deadline past the record's `maxExpiresAt` (or none while a cap is set), and a stored `maxExpiresAt` / `firstAskedAt` that is not the text `toISOString()` writes is unreadable.

- **A pause says what it asks, who it is for and who did what** (#1307, part d). The record, the channel's
  ask, the events and the options are reshaped; the old forms are removed, not aliased.

  - `PauseRecord`, `PendingPause`, `ListedPause`: `ask` becomes `input` (an object: an approval's tool
    arguments, an external task's input, PII-masked) plus `toolCall` (`{ callId, tool, summary? }`, an approval
    only). New: `assignees?` (a 1-of-N pool), `externalRef?`, `trail` (the chain of custody, never empty: `opened`,
    then one entry per reassignment with who, when, to whom and why). `assignee` is gone. `PauseAsk`,
    `QuestionAsk` and `questionAskOf` are gone (`pauseInputOf`).
  - `ChannelAsk<T>`: `value` becomes `input` (an approval's arguments, the task's input) plus `toolCall`,
    `expiresAt`, `assignees`, `trail`; `assignee` is gone. `onPauseExpired` is given the same ask. Channel events
    carry `input` and `toolCall` instead of `value`; listener events carry masked `input`, `toolCall`,
    `assignees`, `externalRef` and `trail` instead of `ask`.
  - Who acts: `answeredBy: string` becomes `actor: PauseActor` (`{ id, orgId? }`) in `ResumeOptions`,
    `PauseCallerOptions`, `PauseAnswer`, `PauseAnswerRecord`, `ListedPause`, `ExecutionResumeEvent` and the close
    events of channels and listeners. `PauseAnswer.byChannel` becomes `byDelegate`. A bad `actor.id` or
    `actor.orgId` is `dto.invalid` naming the field.
  - `app.reassignPause({ pauseId, assignees, reason? })`: `assignee: string` becomes `assignees` (one to 100
    key's texts, none twice); the reason (500 characters at most) is masked by the pause's own workflow's PII
    policy before it is kept. The target's `permitReassign` is called before anything is written (deny on
    false, throw or an unresolvable target: `PauseError.PermissionDenied`); `[pause.permit-hook-not-enforced]`
    no longer names it. The replacement's `trail` is the old pause's plus a `reassigned` entry; the old
    pause's `externalRef` is not the replacement's.
  - Messages of a refused answer or reassignment name the pause by its key, never its id.
  - Stored: a pause row, a paused run's pending pause, an answer-log entry and an A2A task's pending pause are
    written in the new shape; the 0.1.0 names (`ask`, `assignee`, `answeredBy`, `byChannel`, `asked`) are
    refused with `StoredNamesUnreadableError`, never read.

  Store follow-up (T4): `@agboss/postgres` and `@agboss/mongodb` keep the pause as JSON through the core's
  reader (`pauseRecordOfJson`) and need no new column; `PauseReplacement` takes `assignees`, `actor`, `reason`
  (the contract case `paused-execution-reassign.cases.ts`: trail, pool, dropped `externalRef`), and the answer
  log's entry takes `actor`, `input`, `toolCall`, `assignees`, `externalRef`, `trail` (`pause-answer-log.cases.ts`).

- Pauses: a target owns its pauses' lives. `assign` and `resolveTimeout` run when a pause opens; `ChannelOutcome.awaitReply({ externalRef })` keeps the channel's reference; `app.reassignPause({ pauseId, target?, channel?, assignees?, timeout?, reason? })` changes a pause in place (same id, `onPauseReassigned`) or moves it to another target or channel (a new pause, the old channel told `closed`), checked by `permitReassign` first and by `escalationLimits` (`maxReassignments`, `maxExtensions`, `maxTotalTimeout`) atomically; `onExpired` on the target replaces `onPauseExpired` on the channel and `PauseExpiration.reassign` takes `target`, `channel`, `assignees`, `timeout`. `pauseKeyOf`, `PauseAnswer` and `PauseSite` moved from `@agboss/core` to `@agboss/core/stores`; `@Channel({ timeout })` bounds its `send`. (#1307)

  Store implementers (T4): a reassignment is a compare-and-set on the state `permitReassign` and the plan saw. `PauseReassignmentChange.seen` (`PauseSeen`: the trail length, the assignees and the deadline) is checked by core's `reassignChange` — in place and replacement alike — and a pause that has changed since (another reassignment, an extension) refuses it whole (`undefined`); the app then reports `PauseError.UpdateContended` and the caller may run the permit again. Never re-implement the check: call `reassignChange`. A channel's `externalRef` from a reassigned pause's send is checked as a step's own send is: a value that is not a key's text is a send failure and is never stored.

- **`@ToolApproval`, `@ExternalTask`, `@Channel({ target, ttl })`, `@ChannelSelector`, `@ChannelInterpreter` and `@ChannelListener`** (#1307a, #1310c): the
  new names of `@ChannelRole`'s two forms and of `@ReplyInterpreter` / `@PauseListener`, added beside them — `@Tool({ approval })` for `channel`,
  `PauseRespondent.Owner` / `.Delegate` for `PauseAnswerer`, `timeout` / `calendar` on the target for `expiresIn` / `workingCalendar`, the flat
  `@Application({ channels, channelSelectors, channelListeners })` shelves, `ChannelInterpretation.notUnderstood(reason)`, every `@ChannelListener` hook
  optional, `onPauseTimeoutChanged` for `onPauseExtended`, and the generated `PauseTargets` with `PauseInputOf` / `PauseOutputOf`. The old names go
  with the platform flip.

- **`permitAnswer` is enforced, and an owner's pause needs no channel** (#1307c). `app.resume` calls the target's `permitAnswer` (the answerer, the pause's input, the tool call and the decision) after the answer is read and validated and before it is recorded or the tree moves; only `true` lets it through — `false`, a throw, a rejection and any other value refuse the resume with `PauseAnswererError`, and the pause stays pending. A resume after the deadline or a second answer is still refused first, so the hook is never asked for a closed pause. `[pause.permit-hook-not-enforced]` now names only `permitTimeoutChange` and `permitReassign`. A `@ToolApproval` or `@ExternalTask` with `respondent: PauseRespondent.Owner` and no `@Channel({ target })` is valid: nobody is asked, the pause is recorded as sent and waits for the owner's `app.resume` (`[channel.missing-for-target]` still applies to a delegate's target).

- **`app.extendPause` is `app.setPauseTimeout`; `Timeout.None`; `permitTimeoutChange` is enforced** (#1307). `await app.setPauseTimeout({ pauseId, timeout, reason? }, { actor })` moves an open pause's deadline to `now + timeout` — a `WorkingDuration`, `Milliseconds` or `Timeout.None` (new, `@agboss/core` beside `Ttl`: it takes the deadline away, and its reminder) — later **or earlier**, and returns `PauseTimeoutChangeResult { expiresAt?, previousExpiresAt? }` (`Date`s, absent when there is none). `app.extendPause`, `ExtendPauseRequest` and `PauseExtension` are removed (no alias). A `timeout` below `seconds(1)` is `PauseError.InvalidTimeout` (no longer a `DtoInvalid`); a pause that is closed or past its deadline is `PauseError.Closed`; a deadline past the run's or a quorum's, the chain's `maxTotalTimeout` or `maxExtensions` (and `Timeout.None` under any of them) is `PauseError.EscalationLimitExceeded`; a pause whose first `send` has not returned is `PauseError.UpdateContended` (the channel never hears `onPauseTimeoutChanged` before `onPauseOpened`). The target's `permitTimeoutChange(ctx)` — `actor`, `timeout`, `currentExpiresAt`, `reason`, `input`, `trail` — is called before anything is written and only `true` permits: `false`, a throw, a rejection, any other value or an unresolvable target is `PauseError.PermissionDenied`; `[pause.permit-hook-not-enforced]` is removed. The `reason` (PII-masked) and the actor are a `timeout-changed` entry of the pause's chain of custody; `remindAt` is made again from the new deadline, none when it is not after now. The stored notice kind `extended` is `timeout-changed` (no reader of the old value), and `ChannelPauseTimeoutChangedEvent`, `ChannelListenerTimeoutChangedEvent` and the observers' `PauseTimeoutChangedEvent` name `expiresAt` / `previousExpiresAt` only when there is one. Stores (`@agboss/core/stores`): `extendByTenantIdAndPauseId` is `changeTimeoutByTenantIdAndPauseId`, `PauseDeadlineChange` is `PauseTimeoutChange` (`expiresAt?`, `previousExpiresAt?`, `reason?`) — the "only later" rule is dropped, the compare-and-set over `previousExpiresAt` (absent: none) and over `seen` (required: trail length, assignees, deadline, `isSent` — `isAsSeen` / `seenOf` are in `/stores`; a deadline that moves both ways is no version of the pause), "after the moment of the write" and the `maxExtensions` count stay; the contract has cases for shortening, taking away, a lost compare-and-set and `maxExtensions`.

- **A pause waits under a target, a channel carries it** (#1307, #1310): `@ChannelRole`, `ChannelOf`, `PauseAnswerer`,
  `@Tool({ channel })`, `PauseKind.Question`, `@PauseListener`, `@ReplyInterpreter` (`DecidedBy` on interpreters),
  `ReplyInterpretation`, `ChannelQuestionOf` / `ChannelAnswerOf` / `ChannelInputOf`, the generated `ChannelRoles` table,
  `onPauseExtended`, `QuestionStepOptions` and every `expiresIn` of a tool, a step and a role are removed, and so is
  `@Application({ workingCalendar })` (a working `timeout` or `remindBefore` names the target's own `calendar`).

  Added: `@ToolApproval` and `@ExternalTask` are the only pause targets (`@Tool({ approval })`, `.toExternalTask(Task)`),
  each with a required `timeout`; a `@Channel` names its `target` and a `ttl` and needs no `extends`; one with several
  channels asks its `@ChannelSelector`. `PauseRespondent` (`Owner` = `"owner"`, `Delegate` = `"delegate"`, in place of
  `PauseAnswerer`), `PauseKind.ExternalTask` (`"external-task"`), `ChannelInterpretationKind`, `ExternalTaskClass`,
  `AgentToolClass`. A pause record, a pending pause, a listed pause, a listener event, an answer-log entry and
  `PauseExpiredError` carry `target`; `channel` is the adapter asked and is absent for an owner's pause nobody is asked
  about (`PauseAnswerRecord.role` is gone). `[pause.remind-before-*]`, `[limits.timeout-invalid]` and
  `[calendar.required-for-working-duration]` replace the `channel.*` expiry rules; `AutoApproveChannel` and
  `AutoRejectChannel` serve a target with `.for(Target)`. `app.listPauses({ role })` is `{ target }`, and the store filter
  `PauseFilter.channel` is `PauseFilter.target`.

  Store follow-up (T4): the pause row (JSON) carries `target`; `channel` may be NULL; the SQLite pause table's `channel`
  column (the listing filter and its index) is `target`; `findPageByTenantId` filters by `target`; stored kind `"question"` is now
  `"external-task"` and the stored respondent values are `"owner"` / `"delegate"`; the answer-log entry has `target` and
  `channel` instead of `role`; a notice's recipient is still `channel:<name>`.

- **`@ChannelInterpreter` model options, `pause.channel-interpreter-missing`, tenant PII context** (#1310, conformance).

  - **Changed:** `ModelChannelInterpreterOptions.model` is optional and `modelProvider?: Class` joins it (the cascade `@ChannelInterpreter` → `@Workflow` → `@Application`); an empty `@ChannelInterpreter` class with a `prompt` is a model interpreter; the code of `PauseError.ChannelInterpreterMissing` and `ReplyInterpreterMissingError` is `pause.channel-interpreter-missing` (was `pause.no-reply-interpreter`); a reply interpreter's PII contexts are built for `pause.tenantId`, not the default tenant.

- **Expiry API conforms to the spec** (#1310): `PauseExpiration.reassign` and `ReassignExpiration` lose the `channel` field — an expiry is domain policy and names no `@Channel`; the new target's one, or its `@ChannelSelector` (it reads the escalation in `ctx.trail`), carries the pause (`app.reassignPause` keeps `channel?: Class`). An automatic reassignment from `onExpired` does not call the target's `permitReassign`: that hook authorizes an outside `actor`, a worker's timer has none, and `escalatesTo` already bounds the move. `ExpiredContext.maxExpiresAt?: Date` is the latest instant the chain's `maxTotalTimeout` limits let the pause wait until (absent: no limit). `PauseExpiration<TTarget = never>` and `DecideExpiration<out TAnswer>` are covariant (a bare `PauseExpiration` is `fail()` or `reassign(…)`), so a `decide(…)` result is assignable to a target's expiry type. Stale doc comments ("`answeredBy` is the channel's name", the channel's `onPauseExpired`) now say the target's `onExpired` and an answer by the expiry, no person.

- **Working calendars: working days, schedules per assignee, pools** (#1310). `workDays(n)` now counts working days of the calendar's resolved schedule (a local date with working time; weekends and holidays skipped; a start in the middle of a shift counts the rest of that day in proportion), not 24 working hours. `WorkingDuration` is `{ unit: "ms" | "days", amount }` (a frozen value; `workHours` and `workMin` are `"ms"`, `workDays` is `"days"`), and `amountOf` returns the amount in the span's own unit; add `unitOf`.

  - Added: `WorkingWeek.anyOf(schedules)` (a pool in several zones: working hours counted over the union of the schedules, working days the earliest of each schedule's own count), `isHoliday(localDate)` beside `holidays` on `WorkingWeek.of`, `@WorkingCalendar({ week })` on an empty class (a declared grid), a `resolveSchedule(ctx)` method on `@WorkingCalendar` classes (the core does the DST and interval arithmetic over the schedule it returns), `@WorkingCalendar({ timeout })` (default `sec(30)`, no longer the tool timeout), `WorkingCalendarContext`, `WorkingScheduleResolver`, `DeclarativeWorkingCalendarOptions`, `DynamicWorkingCalendarOptions`, `WorkingCalendarProblem.InvalidSchedule` and `.MixedUnits`, `unitOf`, `MAX_SPAN_DAYS`.
  - Reminders of a working deadline are walked backwards from the (clamped) deadline along the resolved schedule on every `WorkingWeek`-backed calendar, and the units of the deadline and the reminder need not match; a calendar of the project's own that only adds places it forward in one unit (`mixed-units` otherwise).
  - A calendar that finds no working time in a year (an `isHoliday` that is always `true`) fails with `RangeError`; the idle limit is 366 days at least.
  - Removed: `WorkingTimeRequest` (now `WorkingCalendarContext`: `channel` is `target`, plus `assignees`, and `amount` is a `WorkingDuration`, not milliseconds), `ClockInterval` (now `TimeWindow`), the `Milliseconds` `amount` of `weekReaches`.

- **One usage type for a model answer** (#1311): `ModelProviderResponse.usage` is the canonical `TokenUsage` (`cacheReadTokens` and `cacheWriteTokens` are now required, as for a streamed call's `result.usage`); `ModelProviderUsage` is removed.

- **A streamed call settles with `result`, and the stream's events are enums** (#1311, part a): a
  transport provider's `stream(request)` returns `{ textStream, result }` — `result:
Promise<ModelProviderStreamResult>`, `{ usage: TokenUsage, cost?, finishReason? }`, the shape
  `complete()`'s answer holds beside its text — in place of `usage: Promise<ModelProviderStreamUsage>`,
  whose `cost` and `finishReason` sat inside the usage; `ModelProviderStreamUsage` is gone and
  `TokenUsage` is exported from `@agboss/core/models`. Usage, cost and budgets are recorded as before;
  `result` must still settle when the stream ends, fails or is aborted, and one that settles to any
  other shape (the old flat usage too) fails the call as the project's bug, never as a call of zero
  tokens. On `onStream`, `ExecutionStreamEvent.kind` is a `StreamEventKind` (`TextDelta =
"text-delta"`, `Discarded = "discarded"`, `ToolCall = "tool-call"`) and a retraction's `reason` a
  `StreamDiscardReason` (`JudgeRejected`, `ToolTurn`, `InvalidAnswer`, `StreamBroken`, `Failed`, the
  values as before); the type `DiscardReason` is gone. A tool-call event carries `step` too — the step
  of the model call that asked for it — so a parallel branch's tool call lands on its own branch. The
  old forms have no alias: in TypeScript each is a compile error; rewrite `usage:
Promise.resolve({ inputTokens, outputTokens, cost })` as `result: Promise.resolve({ usage: {
inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens }, cost })`, `event.kind ===
"textDelta"` as `event.kind === StreamEventKind.TextDelta`, and `"toolCall"` / `"discarded"` the
  same way. A consumer comparing the raw string sees `"text-delta"` and `"tool-call"` now.

- **`@Agent({ price })` and the `Price` type are removed; a model's price is its provider's table** (#1313): `price` is gone from `AgentOptions`, from the config's agent and model settings (`ModelSettings`, `AgentSettings`, `defaults.models`) and from the profiles, and `Price` (`inputPerMTok`, `outputPerMTok`, `cacheReadPerMTok`, `cacheWritePerMTok`) is gone from `@agboss/core/models`. The one price shape is `ModelPrice` (`inputPerMillion`, `outputPerMillion`, `cacheReadPerMillion?`, `cacheWritePerMillion?`, each a `Usd`), read from the `@ModelProvider`'s `ModelCost.fromPrices(…)`; `ResolvedModelSettings.price` is a `ModelPrice`. The reported cost still comes first, then the provider's table; a model the table does not list is `[model.no-price]`. A price a component set on its own is set on the provider that serves it.

- **`DecisionModel`: the injectable decisions service; `ROUTER_FACTORY`, `RouterEngine` and `RouteRequest` leave the public API** (#1313):
  a `@Tool` or an `@Action` takes `deps: [DecisionModel]` and calls `decide({ state, questions }, { model?, modelProvider? })`
  for typed answers to closed questions (`Decision.boolean` / `choice` / `score`). The model is the call's own, else the
  `modelProvider` cascade of its workflow and application. The call is stopped by an exhausted budget before any request,
  its cost (and the cost of a billed answer that could not be used) is the tool call's spend: the execution's cost report,
  its budgets and the ledger. `ROUTER_FACTORY`, `RouterEngine`, `RouteRequest`, `RouteOutcome`, `RouteOption` and
  `RouterDecision` moved to `@agboss/core/internal`. Migration: replace `routers("name").route(...)` by `decisions.decide(...)`.

- **`[decorator.unknown-option]`: an option a decorator does not take fails assembly** (#1313, #1318, #1324):
  a key that is not on a framework decorator's list — a typo, a key behind a spread or an untyped
  variable, or a key from JavaScript, which TypeScript does not check — used to be ignored, so a
  `maxToolCalls: 2` on `@Agent` was replaced by the default 20 and a `guardrail` (for `guardrails`) or
  `piiPolicy` (for `piiPolicies`) guarded nothing. Every framework decorator (`@Application`, `@Workflow`,
  `@Agent`, `@Action`, `@Router`, `@Tool`, `@Judge`, `@Arbiter`, `@Memory`, `@Rag`, `@Budget`,
  `@ModelProvider`, the storages, the pause targets and channels, …) and the nested `executionLimits` and
  `defaults` bags now refuse any key with a value other than `undefined` that is not on its list. The message
  names the option and the decorator, never the value, and suggests the nearest option or the key's new
  place (`maxToolCalls`, `maxVisits`, `maxRetries` of `@Agent` belong in `executionLimits`). Each list is
  held equal to its options type by the compiler. Migration: fix what the message names.

- **Driver model providers and the model cascade** (#1313, part a) — a `@ModelProvider({ driver })` is an independent class that speaks one protocol and holds its own model names; a component reaches it by `modelProvider`, not by a regex over the model's name.

  - **Added:** `OpenAiCompatibleDriver`, `OpenRouterDriver`, `DecisionsDriver` and their option types; `@ModelProvider({ driver, model?, models? })`; `modelProvider?: Class` on `@Application`, `@Workflow` and `@Agent` (`Component → Workflow → Application`); roles through `models` (`model: "fast"`), and an `@Agent` with no `model` takes the provider's `models.default` or `model`; the rules `[model.missing-provider]`, `[model.incompatible-provider]` and `[model.missing]`.
  - **Changed:** `ModelPurpose` is gone, `ModelKind` (`Chat`, `Decisions`) is the one enum, from `@agboss/core` and `@agboss/core/models`; what a model is follows its provider's driver, not its name, wherever the cascade names a provider; `@Agent({ model })` is optional; `ModelProviderDirectory.resolve` takes the cascade's provider; `ProviderConnection` carries a driver's resolved headers; the Decisions client sends no `Authorization` header without a key.
  - **Still there (until every test application names its provider):** `DEFAULT_MODEL_PROVIDERS`, `serves` and the pre-decorated providers.
  - **Fixed:** the provider rules (`[limits.timeout-invalid]`, `[model.price-invalid]`, the breaker, mode and request-field rules) run for every provider a cascade names — the application's, a workflow's, an agent's — not only the listed ones; `agboss describe` lists them (`DescribedModelProvider.isNamed`).

  **Unpriced calls, `provider` on usage and cost, optional cost/retry/breaker** (#1313, part b)

  - **Added:** `UsageRecord.provider?`, `CostLine.provider?` and `CostReport.byProvider` (what each `@ModelProvider`, by name, was paid); a provider with no `cost` makes its calls `CostSource.Unpriced` — 0 USD, the tokens recorded and counted against token budgets, never dropped (a call with no cost and no price on a provider that has a `cost` still fails closed); `FallbackMark.unpriced`; `ResolvedModelSettings.unpriced` (set by the cascade).
  - **Changed:** `cost`, `retryPolicy` and `circuitBreakerPolicy` are optional on every `@ModelProvider` — omitted: unpriced, no retry, no breaker.
  - **Removed:** the rule `[model-provider.circuit-breaker-required]` and `circuitBreakerPolicyOf`.
  - **Still there (until F2):** `@Agent({ price })`, `routeTo`.

  **`modelProvider` on every model-backed component, and the default model of the levels** (#1313, part c)

  - **Added:** `modelProvider?: Class` on a model `@Router`, `@Arbiter`, `@InputGuardrail` / `@OutputGuardrail`, `@ChannelInterpreter` and a declarative `@PiiPolicy` (for its `detectWithModel`), resolved through `Component → Workflow → Application` like an agent's; `defaults.models.model` on `@Workflow` and `@Application`, the model of every component that names none (applies only when the component resolves to that level's provider); `ModelArbiterUse`, `LoadedRouter`, `LoadedModelGuardrail`, `PiiDetectorUse` and `AssembledReplyInterpreter` carry the resolved `modelProvider` and `unpriced`; an arbiter's and an interpreter's `model` is optional.
  - **Changed:** a model component that names no model, with no provider in its cascade, is `[model.missing-provider]`; a provider only a component names is subject to the provider rules (timeout, price, breaker, mode) like a listed one.
  - **Not here:** `@Memory` and `@RagReranker` take `modelProvider` with their own tickets (#1303, #1299).

- **F2: the 0.1.0 model-provider forms are removed** (#1313, hard break) — a `@ModelProvider` is a driver (`OpenAiCompatibleDriver`, `OpenRouterDriver`, `DecisionsDriver`) or a transport class with `complete(request)`, and a component reaches it through `modelProvider` (its own, its workflow's or its application's), never by a regex over the model's name.

  - **Removed:** `OpenAiCompatibleProvider`, `OpenRouterProvider`, `OpenRouterModelProvider`, `DecisionsModelProvider`, `JevModelProvider`, `DEFAULT_MODEL_PROVIDERS` (an application that lists no provider has none), `HttpModelProviderOptions` / `HttpModelProviderType`, `serves`, `baseUrl`, `baseUrlField` and `apiKey` on `@ModelProvider`, `ModelProviderHandler.chat` and `.routeTo`, `DecideRequest`, `ChatRequest`, `ProviderConnection`, `NoRequestFields`, `CachingRequest`, `OpenRouterFields`, `OPENROUTER_BASE_URL`, `isDecisionModel` (and the model-name families that told a decision model: the kind is the provider's driver), the rules and codes `[model.unserved]`, `[model.ambiguous-provider]`, `[model-provider.request-fields-missing]` and `model.fallback-unmapped`, and the catch-all provider yielding.
  - **Changed:** a transport provider takes `model` / `models` like a driver one (role aliases); `ModelProviderDecisionRequest` has no `connection`; a model use whose cascade names no provider is `[model.missing-provider]`; a custom provider class that only implements `decide` is a decisions provider; `isSameProvider` (redaction values) compares drivers by dialect, base URL, key variable and headers; the transport snapshot of `configHash` holds `model` / `models` in place of `serves`.
  - **Store follow-up:** none.
  - **Fixed (fail-closed):** the redaction "same provider" check also compares the driver's request fields and routing (OpenRouter `routing`, `requestFields`, a decisions path) by deep equality; a value that is not plain data on either side is "not the same".
  - **Removed (residual error classes, 1325b):** `PromptCachingError`, `RetryPolicyError`, `RateLimitPolicyError`, `CircuitBreakerPolicyError`, `ReasoningError` — thrown as `ConfigError.PromptCaching`, `.RetryPolicy`, `.RateLimitPolicy`, `.CircuitBreakerPolicy` (new variant), `.Reasoning`; the unknown-option allowlist no longer carries the `maxConcurrentExecutions` alias (`renamed`).

- **`fallback` is a provider's option, and the breaker is half-open** (#1313c): `@ModelProvider({ fallback })`
  takes a provider class or `{ provider, models }` and chains (`A → B → C`); it answers an open breaker
  and a call that failed after its retries (a timeout, a 429, a 5xx, a broken connection, a refused key, an
  unknown model, a used-up quota) — never a caller's cancel, an input the model cannot take, or a request
  refused as wrong. The call is recorded once, under the provider that answered. `CircuitBreakerPolicy` is
  `CircuitBreakerPolicy.fixed({ failureThreshold, failureWindow, openDuration, halfOpenProbes? })` or
  `.exponential({ …, initialOpenDuration, maxOpenDuration, jitter })`: after an open `halfOpenProbes` calls try
  the provider, a success closes it, a failure opens it again; its state stays in `RateLimitRepository`
  (no store change). An error answer (401, 403, 404) is no success of the breaker. Readiness reports an open
  or half-open breaker `Degraded`.

  Removed: the `{ failureThreshold, window, openFor }` literal, `CircuitBreakerPolicy.fallback` and
  `.fallbackModels`, and the public `CircuitBreaker` and `CircuitBreakerStore`. Added: `CircuitBreakerPolicy`
  (value), `CircuitBreakerPolicyError`, `BreakerBackoff`, `ModelFallback`, the rules
  `[model-provider.fallback-cycle]` and `[model.incompatible-fallback-provider]`.

- **`PromptCaching.on`, `executionLimits`, cache prices, `decide`** (#1313): `PromptCaching.whereSupported({ … })` is `PromptCaching.on({ retention?, cachedParts?, key? })` (the defaults are five minutes and the system prompt, tools and history); an explicit `on` fails the startup check where the model cannot cache, a provider that sets none caches automatically. `@Agent({ maxVisits, maxToolCalls, maxRetries })` are `@Agent({ executionLimits: { maxVisits, maxModelCalls, maxToolCalls, maxRetries } })`, and `maxModelCalls` (default 12) is new. `ModelPrice.cachedInputPerMillion` is `cacheReadPerMillion`, with `cacheWritePerMillion` for tokens written to the cache. A provider's `decide(request: ModelProviderDecisionRequest)` answers a decision (`routeTo` stays until the flip).

- **Public model contracts no longer carry LangChain types** (#1313f). `ModelStartEvent.rawPayload`
  (`BaseMessage[]`) is now `messages: readonly ShownModelMessage[]` (plain `{ role, content, toolCalls?,
toolCallId? }`, a file part by its meta, never its bytes) and `ModelEndEvent.rawContent` is
  `content: string`. `JudgeModel.invoke` and `ArbiterModel.invoke` take `string | readonly
ModelMessage[]` (`{ role, content: string | ModelInputPart[] }`) in place of `BaseMessageLike[]`.
  `mockLlm(...).requests`: `ChatLine.text` and a chat or decision request's `input` are `ShownContent`,
  `tools` are `ChatToolDefinition[]`. `PartMeta.sizeBytes` is `Bytes`.

  Added: `ModelMessage`, `ModelMessageRole`, `ShownModelMessage`, `ShownContent`, `ShownBlock`,
  `ShownTextBlock`, `ShownToolCall`, `ChatToolDefinition`. Removed: `ModelStartEvent.rawPayload`,
  `ModelEndEvent.rawContent`.

- **Model use keys follow the component names** (#1313): the first segment of a model use's key (what a profile
  override, `agboss check --models` and a startup error name) is `channelInterpreters` (was `replyInterpreters`),
  `ragRerankers` (was `rerankers`), `fileTranscribers` (was `files.transcriber`) and `fileMaskers` (was
  `files.redactor`); `MODEL_USE_KINDS` and `ModelUseKind` list them. Migration: use the new key where a use is named.

- **Providers attribute every call** (#1313): `provider` is required on `UsageRecord`, `CostLine`, `ModelStartEvent`, `ModelEndEvent` and `EvalModelCallTrace` (`(none)` for a charge no model provider made, a tool's for one). A `@ModelProvider` that sets no `promptCaching` caches automatically (the system prompt, tools and history at `FiveMinutes` where the model supports it, silently none where not) instead of `PromptCaching.off()`. `CliModelProvider`: the hook `invocationOf` is `buildCommand`; `CliInvocation.inheritEnvironment` is removed — a CLI gets the safe allowlist of the environment plus the `env` the invocation names.

- **Unit errors are `ConfigError.Unit`** (#1314): `UnitError` and the `PlainErrorOptions` re-export of `@agboss/core/units` are removed; a value out of range throws `ConfigError.Unit` (`config.unit`), an `AGBossError`.

- **Context hygiene** (#1316f): `ExecutionContext` gains `application` (the running instance's `ApplicationContext`, the same as `tenant.application`) and `handledError` (the failure the `.onError` side path the step runs on took in, as the `HandledErrorRecord` of `ExecutionOutput.handledErrors`; the same in the branches of a launch on that path; `undefined` on any other step). A new assembly rule `[context.reserved-field]` refuses a `TenantContext` or `ExecutionContext` subclass whose field shadows one the framework sets (`tenantId`, `ownerId`, `executionId`, `threadId`, `tenant`, `application`, `handledError`, `step`, `workflow`, `signal`, …), so a custom context can no longer spoof the tenant or the owner.

- **Files lose the A2A prefix: `FileDto`, `@File`, `Files`, `FileRepository`, and one `FileError`**
  (#1316, part of #498): a local workflow had to import `A2AFileDto`, `A2AFiles` and the `A2AFile*` /
  `ModelFile*` error pairs to hold a file at all. A file is now `FileDto` (with `FileDto.fromBytes` /
  `FileDto.fromUrl`, replacing `A2AClientFile`) and a DTO field of it is `@File({ prompt })` (or
  `@List(FileDto)`), all in `@agboss/core/dto` with `WorkflowFinishFileDto` / `WorkflowFinishFilesDto`
  and `FilePayloadSource` (was `A2AFileSource`). The service is `Files` (was `A2AFiles`; `FileToSave`,
  `FileReference`), the store contract `FileRepository` (`FileKey`, `FileOwner`, `FileMetadata` with
  `sizeBytes: Bytes`, `NewFile`; the suite is `fileContract`), all in the root entry. `AttachmentDto`
  is removed: a file is a `FileDto`. The wire's part of a file is `A2APart.fromFile` (was
  `A2AClientFile.toPart`).

  The two error pairs are one family: `FileError.Refused` (`files.refused`, with `FileRefusal`, now one
  enum for the A2A and the model paths), `FileError.Unavailable` (`files.unavailable`, with
  `FileUnavailableReason`) and `FileError.Conflict` (`files.conflict`) replace `A2AFileRefusedError`,
  `A2AFileUnavailableError`, `A2AFileConflictError`, `ModelFileRefusedError` and
  `ModelFileUnavailableError`. `.onError(FileError)` takes all three.

  Migration:

  - `A2AFileDto` → `FileDto`; `@Nested(A2AFileDto, { prompt })` → `@File({ prompt })`; import from `@agboss/core/dto`;
  - `A2AClientFile.fromBytes` / `.fromUrl` → `FileDto.fromBytes` / `FileDto.fromUrl`;
  - `A2AFiles` → `Files`, `A2AFileRepository` → `FileRepository`, `a2aFileContract` → `fileContract`;
  - `err instanceof A2AFileRefusedError` / `ModelFileRefusedError` → `err instanceof FileError.Refused`, and so for the other two.

  `@Application({ a2aFiles })` and `retention.a2aFiles` keep their names until the `@FilePolicy`
  rework of #1316.

- **`@FilePolicy` is the one place a workflow's files are bounded** (#1316, part of #498): how many
  files (`maxFiles`), how large (`maxFileSize`, `maxTotalFileSize`), of which media types
  (`allowedMediaTypes`), fetched from which origins (`allowedOrigins`), for how long (`fetchTimeout`)
  and in which pool (`fetchPool`) — one class, `@FilePolicy({ … })`, named by `filePolicy: X` on
  `@Workflow`. The A2A skills' input, a step's `Files.save`, `Files.read` of a file by url, an
  agent's model files and a model's read of a file by url all read their workflow's policy. A workflow
  that takes or gives a `FileDto` or reads files with an agent and names no policy fails assembly
  (`[workflow.file-policy-required]`); a skill's own `filePolicy` (on `@A2AExpose({ skills })`) may only
  tighten its workflow's (`[a2a.skill-file-policy-exceeds-workflow]`); a policy's fields are checked
  (`[file-policy.invalid]`, `[file-policy.not-a-file-policy]`).

  **One fetch pool.** `fetchPool: { maxConcurrent: 16, maxConcurrentPerTenant: 4, maxConcurrentPerOwner: 2,
maxQueuedPerOwner: 8 }` bounds the fetches of files by url on every path — an `a2aHttpListener`'s
  admission, `Files.read`, a model's read. A policy with none shares the application's default pool; one
  with its own gets a bulkhead of its own. An execution with no owner uses its tenant's share directly
  (it no longer shares one fake owner's bucket, #1339); an owner holds 2 of its tenant's slots (at
  most half of them), not 1 (#1339). A pool that is full fails the fetch at once with
  `FileError.Unavailable` (`FileUnavailableReason.FetchBusy`, code `files.unavailable`); on the A2A
  wire it is still `-32602 a2a.file-fetch-busy`. `Files.read` fetches a file by url through the
  policy instead of refusing it.

  Removed: `@Application({ a2aFiles })` and `A2AFileOptions`, `@A2AExpose({ skills: { [id]: { files } } })`,
  `a2aHttpListener`'s `fileFetchTimeout`, `maxConcurrentFileFetches`, `…PerTenant`, `…PerOwner`,
  `[a2a.file-fetch-limit-invalid]`, `FileUnavailableReason.ByReference`.
  Added: `@FilePolicy`, `FilePolicyOptions`, `FilePolicyMeta`, `FileFetchPool`, `filePolicy` on `@Workflow`
  and on a skill, `FileUnavailableReason.FetchBusy`.
  Not yet: the inline cap (1316c), `@FileMasker` / `@FileTranscriber` (1314a).

  **Files age by `@FilePolicy({ ttl })`, from the end of the execution.** `ttl: Milliseconds | Ttl.Forever`
  (`hours(24)` with no policy); a workflow's policy must set it (`[file-policy.ttl-required-on-workflow]`),
  a skill's may only be shorter. A file of an execution that runs or waits paused is never swept — the same
  rule as the audit log: the time counts from the end of the root execution's whole tree
  (`FileRepository.markOwnerCompleted`, stamped when the tree ends). `Files.save({ ttl })` keeps one file
  for less (`FileRefusal.TtlAbovePolicy` for more). The sweep is `FileRepository.deleteExpired({ now,
cutoffsByWorkflow })`, giving the number of files removed (`onTtlSweep`); S3 indexes completed owners
  under `completed/<workflow>/<utc time>/…` and files with a ttl of their own under `expires/<utc time>/…`,
  so a sweep reads only what is up (`a2aS3Prefix` at most 87 bytes).
  Removed: `retention.a2aFiles`, `findOwnersByCreatedAtBefore`, the 60-second orphan sweep (it deleted files
  of executions that were no A2A task), the direct-message sweep's removal of its attempts' files.
  Added: `FileRepository.{markOwnerCompleted, deleteExpired}`, `FileOwnerCompletion`, `FileSweep`,
  `FileMetadata.ttl`, `FileToSave.ttl`, `FileRefusal.TtlAbovePolicy`, `FileUnavailableReason.DigestMissing`.

  **The inline cap (1316c).** Bytes held inline in a descriptor ride in checkpoints and records, so
  `Files.save` with no `FileRepository` refuses a file over 64 KB (`FileError.Refused`,
  `FileRefusal.InlineTooLarge`, no 0.1.0 grandfathering), and `offloadedInlineFiles` (src/files/inline-cap.ts)
  moves every inline file over 64 KB — then the largest until a payload's inline bytes fit 256 KB — into the
  store under `<ownerId>.<sha256>`, or refuses with no store. It is wired into `app.execute` (a start's
  input, refused before anything is written when there is no store; offloaded under the run after its thread
  is opened), a pause's answer (`app.resume`, before the answer is recorded; owned by the pause's root run) and
  a tool's output (a refusal is the tool's error). `fileDescriptorsIn` and `inlineFilesOf` (src/files/inline-offload.ts)
  find the descriptors in any value.

  **Every read path needs a digest.** A stored or inline file with no `sha256` fails closed everywhere its bytes
  become content — `Files.read`, an agent's model parts, guardrail and judge input, transcription, masking, the
  A2A serving of an output and `A2AClient.downloadFile` — with `FileUnavailableReason.DigestMissing`; only a url file
  may come without one. A download with a `fetchTimeout` and no clock now ends at the timeout (`AbortSignal.timeout`).

  **Orphans.** Files of an owner that was never marked completed (a crashed upload, an attempt that ran no
  tree) are removed by `FileRepository.deleteOrphans({ createdBefore, isLive })`: all the owner's files older
  than 30 minutes, no execution record and no A2A task for it, never a live or completed owner's. An accept
  that loses its race (`MessageTaken`, `TaskIdTaken`) removes the files it kept for its task.

  **`A2AClient.downloadFile` under a `@FilePolicy`.** `new A2AClient({ filePolicy: X })`: a download is capped at
  the policy's `maxFileSize` (never above the call's `maxSize`; past it the read stops: `FileUnavailableReason.TooLarge`),
  ends at its `fetchTimeout`, and runs in the client's own pool — the policy's `fetchPool`, else the default
  16 / 4 / 2 + 8 per client. A full pool is `FileError.Unavailable` (`FetchBusy`), never an unbounded fetch.
  Added: `A2AClientOptions.filePolicy`.

- **`Files` is built by the container** (#1316): its constructor is `@internal`.

- **`@HttpAuthenticator` replaces the A2A caller resolver** (#1316, part of #498): who calls an HTTP
  listener is a class with `authenticate(request)` (sync or async, no `implements`, no `<typeof Start>`
  generic), decorated `@HttpAuthenticator({ name?, description?, schemes?, deps? })`, listed in
  `@Application({ services })` and named by the listener: `a2aHttpListener(app, { expose, authenticator,
publicUrl })`. Its answer is built by `HttpAuthResult.authenticated(caller)`, `.unauthenticated(reason,
{ challenge? })` or `.forbidden(reason)` (`HttpAuthKind`); the caller may carry a `rateLimitKey`. The
  security schemes move to the authenticator that enforces them: `HttpSecurity.{bearer, apiKey,
oauth2ClientCredentials, mtls}` (`HttpSecurityScheme`, `HttpSecuritySchemeKind`) on `schemes`, written
  into the card's `securitySchemes`. The listener also takes `provider` (the card's, from `@A2AExpose`)
  and `onError(error, req)`, and resolves its authenticator when it is created: a class without the
  decorator stops it with `[http.not-an-authenticator]`.

  Removed: `A2ACallerResolver`, `A2ACallerRequest`, `A2ACallerResolution` (+ `Kind`, `Unauthenticated/Forbidden
Options`, `Resolved/Rejected…Resolution`), `A2ACaller`, `A2APeer`, `A2ASecurity`, `A2ASecurityScheme`,
  `A2ASecuritySchemeKind`, `A2AHttpListenerOptions.callerResolver` and its `TStart` generic,
  `A2AExposeOptions.security` and `.provider`, the `[a2a.caller-resolver-not-listed]` rule. Added:
  `HttpAuthenticator`, `HttpAuthResult`, `HttpAuthKind`, `HttpAuthRequest`, `HttpCaller`,
  `HttpAuthenticatorHandler`/`Meta`/`Options`, `HttpSecurity`, `HttpSecurityScheme`,
  `HttpSecuritySchemeKind`, `A2AHttpListenerOptions.authenticator/provider/onError`.

  Migration:

  - `@Injectable() class X implements A2ACallerResolver<typeof Start> { resolveCaller(request) }` →
    `@HttpAuthenticator() class X { authenticate(request) }`, listed in `services`;
  - `A2ACallerResolution.resolved(caller)` → `HttpAuthResult.authenticated(caller)`;
    `.unauthenticated({ reason, challenge })` → `.unauthenticated(reason, { challenge })`;
    `.forbidden({ reason })` → `.forbidden(reason)`;
  - `callerResolver: X` → `authenticator: X`; `@A2AExpose({ security: [A2ASecurity.bearer()] })` →
    `@HttpAuthenticator({ schemes: [HttpSecurity.bearer()] })`; `@A2AExpose({ provider })` →
    `a2aHttpListener(app, { provider })`.

- **`runOnce`'s `execute` is handed no transaction; SQLite's is asynchronous** (#1317, part c) — a repository
  writes through its connection's `requireTransaction()`, a guarded handle that rolls back with the effect on
  any uncaught error, identically on SQLite, PostgreSQL and MongoDB. `execute: () => …` (the 0.1.0
  `(db: DatabaseSync) => …` and `InMemoryFencedEffectTransaction.onCommit` are gone), and
  `FencedEffectRepository` and `FencedEffectWork` lose their transaction type parameter.

  - **SQLite:** every `Sqlite*Repository` operation goes through one per-file priority mutex on the shared synchronous
    connection. A `runOnce` holds its `BEGIN IMMEDIATE … COMMIT` span (capped at 15 s, `SQLITE_HOLD_CAP`;
    past it the attempt rolls back with `IdempotencyError.HoldTooLong`) while every other operation waits behind it and
    never lands inside it; a lease renewal is served ahead, so a long `runOnce` never loses its own lease. A
    statement that throws through the handle poisons it (`IdempotencyError.TransactionPoisoned`: later statements
    are refused and the transaction rolls back, never commits); a handle kept past its attempt is dead
    (`IdempotencyError.OutsideTransaction`); `connection.transaction()` inside a `runOnce` is
    `IdempotencyError.NestedTransaction`.
  - **Removed:** `SyncWorkRequiredError` (`fenced-effect.sync-work-required`), `InMemoryFencedEffectTransaction`,
    `executionContext.fence` (the framework and its tests read the fence internally; `ExecutionFence` stays a
    type of `@agboss/core/stores`, its `fencedError()` now returns `ExecutionError.Fenced`).
  - **Added:** `SqliteConnection.requireTransaction()`, `SqliteTransactionHandle` (and its statement and run
    types) and `SQLITE_HOLD_CAP` in `@agboss/core/stores`; `IdempotencyError.NestedTransaction`,
    `TransactionPoisoned`, `HoldTooLong`.
  - **Stores:** a store's `runInTransaction(key, work)` calls `work()` with no argument inside its own ambient
    transaction; its connection exposes `requireTransaction()` (guarded wrapper, `closed` in `finally`, poisoned
    by any rejected query: `25P02` on PostgreSQL, `client.release(true)` when a query is in flight at the timeout).
    The contract's `FencedEffectBusinessRows.insert(row)` takes no transaction.

- **Idempotency rows expire by their call's `ttl`** (#1317, part b) — `retention.fencedEffects` and
  `retention.outboundCalls` are removed from `@Application({ retention })` (a field it does not know is
  `[application.retention-invalid]`): every `runOnce` / `sendOnce` names its own `ttl`, kept as the row's
  `expires_at` (`NULL` = `Ttl.Forever`, never removed). A scope's mark keeps the latest expiry written
  under it, `NULL` first, so a short ttl never truncates a long one.

  - **Stores:** `FencedEffectRepository.deleteByStoredAtBefore` and `OutboundCallRepository.deleteByEndedAtBefore`
    are `deleteExpired(now): Promise<number>`; `EffectKeyFields.expiresAt: Date | null`;
    `markCompleted` / `markFailed` take `expiresAt: Date | null` as a last argument;
    `findAllByTenantIdAndStatus` takes `PageQuery` (`cursor`, `limit?`) and returns `Page<OutboundCallRecord>`.
    A pending intent has no expiry. `parsedStoredJson` takes `{ what, text, ids?, reviver? }`.
  - **Assembly:** an application with no `@DatabaseStorage` whose components reach `Idempotency` is refused at
    assembly (`[application.idempotency-key-required]`), not at its first keyed call; a test's assembly
    (`testWith`, unit runners, fault pods) gets the test's keys.
  - **Removed:** `FencedEffectSettings`, `OutboundCallSettings` (the only thing left of them, whether a request
    is stored only masked, is the internal `OutboundMasking`), `DEFAULT_FENCED_EFFECT_RETENTION`,
    `DEFAULT_OUTBOUND_CALL_RETENTION`.

- **What `runOnce` refuses inside its `execute`** (#1317, part c, the part that needs no store change) —
  `IdempotencyError.NestedRunOnce` for a `runOnce` inside a `runOnce`, and
  `IdempotencyError.ExternalCallInTransaction` for a `sendOnce` (so an `A2AClient` call) or a
  `SpendRecorder.record` there: `execute` holds the store's transaction, and a store may run it again
  (MongoDB retries a transient transaction error), repeating what it did. The scope lives in the async
  context of `execute` and is closed when it ends, so a promise it left running is no longer inside it.

- **`Idempotency` replaces `FencedEffects` and `OutboundCalls`** (#1317, part a) — one service a component
  injects (`deps: [Idempotency]`) with two async methods and named options, reading the execution from
  the step, so no `ExecutionContext` is threaded through and no `effectKeyOf` is called:

  - `idempotency.runOnce({ name, key?, fingerprint? | withoutFingerprint: true, ttl, timeout?, maxResultSize?, execute })`
    — a write of the application's own database, once per key, in the store's transaction with its
    result. `ttl` is required (above the lease's 30 s, or `Ttl.Forever`); `timeout` defaults to
    `seconds(15)` and must stay below the lease, a stalled `execute` rolls back.
  - `idempotency.sendOnce({ name, key?, target, operation?, request, timeout, ttl, send, recovery, isDefiniteFailure?, maxPayloadSize? })`
    — a call that leaves the system; `timeout` (per attempt, required) bounds `call.signal`.
  - `OutboundRecovery.replayWithin(keyTtl)`, `.permanentLookup(reconcile)`, `.lookupWithin(keyTtl, reconcile)`
    and `Reconciliation.completed(result)`, `.notExecuted()`, `.unknown(reason)` replace `notSent`,
    `NotSentTrust` and `OutboundCallReconciliation`. A recovery window must be above the call's `timeout`
    and at most its `ttl` (`OutboundCallError.InvalidRecovery`).
  - Bad options reject (never throw synchronously): `ConfigError.Option` for a `ttl` or `timeout`.

  The business-key HMAC secrets are `@DatabaseStorage({ idempotencySecret, previousIdempotencySecret })`.
  `@Application({ idempotencyKeyField, previousIdempotencyKeyField, fencedEffects, outboundCalls })` are
  removed: the largest result, the largest payload and the attempt bound are options of each call.

  - **Errors** are family variants: `IdempotencyError.KeyConflict`, `.InvalidKey`, `.InvalidName`,
    `.FingerprintRequired`, `.FingerprintNotJson`, `.SecretKeyMissing`, `.ResultTooLarge`, `.StoreMismatch`
    and `OutboundCallError.InFlight`, `.Superseded`, `.Unreconciled`, `.ResultNotStored`, `.PayloadTooLarge`,
    `.Unmasked`, `.InvalidRecovery`. They are not `StepFailedError`s any more.
  - **Observers and the audit log:** `onFencedEffect` / `FencedEffectEvent` are `onIdempotencyRun` /
    `IdempotencyRunEvent`; the audit kind `"fenced-effect"` is `"idempotency-run"`
    (`ExecutionAuditEventKind.IdempotencyRun`, `IdempotencyRunRecord`, `IdempotencyRunEventOutcome`);
    `FencedEffectStatus` / `FencedEffectOutcome` are `IdempotencyRunStatus` / `IdempotencyRunOutcome`.
  - **`@agboss/core/stores`** now holds `effectKeyOf`, `EffectKey`, `EffectKeyFields`, `OutboundCallKey` and
    `ExecutionFence`; the root no longer exports them. `FingerprintPolicy.None` is `withoutFingerprint: true`.
    The fenced-effect repositories take no settings.
  - **Removed:** `FencedEffects`, `OutboundCalls`, `NotSentTrust`, `OutboundCallReconciliation`,
    `OutboundCallVerdict`, `FingerprintPolicy`, `FencedEffectSettings`, `OutboundCallSettings`,
    `FencedEffectOptions`, `OutboundCallOptions`, `FingerprintKeys` (root), the old error classes
    (`BusinessKeyConflictError`, `InvalidBusinessKeyError`, `InvalidFencedEffectNameError`,
    `FingerprintNotJsonError`, `FingerprintRequiredError`, `IdempotencyKeyMissingError`,
    `FencedEffectResultTooLargeError`, `FencedEffectStoreMismatchError`, `OutboundCall*Error`,
    `InvalidNotSentTrustError`), the rules `application.fenced-effects-invalid`,
    `application.outbound-calls-invalid` and `application.idempotency-key-shared`.

  Store follow-up: `FencedEffectRepository` loses its `settings` constructor argument; the largest result is
  `EffectKeyFields.maxResultSize`; `fingerprintPolicy` is `withoutFingerprint`; the audit kind is `idempotency-run`.

- **A call goes out with an HMAC, and no store or gateway sees a business key** (#1317, part d) —
  `call.idempotencyKey` (and `lookup.idempotencyKey`) is 43 characters of base64url, an HMAC-SHA256 of the
  call's tenant, name and business key (or step) under `@DatabaseStorage({ idempotencySecret })`. It is
  minted when the intent is recorded and read back from it on every retry, reconciliation and replay, so
  rotating the secret mid-flight never changes what the other system knows the call by.
  `call.shortKey(length)` (16 to 43, else `IdempotencyError.InvalidKey`) is its prefix, for a gateway with a
  short limit. A store keeps a business key as its HMAC under the idempotency secret (`EffectKeyFields.businessKey`
  is the digest for `Idempotency`; `previousBusinessKey` is the one under `previousIdempotencySecret`, by which a row
  written before a rotation is found). Keep the previous secret for the longest `ttl`: once it is removed, a
  row written under it is not found and its call is made again.

  - `sendOnce` always needs the secret (a call with no business key too): a component that reaches `A2AClient`
    or `Idempotency` with no `idempotencySecret` is refused at assembly.
  - **Removed:** the readable key `<tenant>:<key>:<name>` and the handle form `business-key:<handle>:<name>`
    of reads, outcomes and errors — they carry the HMAC.

- **SQLite waits for another process's lock asynchronously** (#1317c, money review finding 4) — a `runOnce` of one
  instance holds `BEGIN IMMEDIATE` for up to 15 s (`SQLITE_HOLD_CAP`), and SQLite's own busy wait (5 s, synchronous)
  used to block the event loop of every other instance on the file and then fail its lease renewals, checkpoints,
  fenced effects and the operator's cancel/pause with "database is locked". Now `busy_timeout` is 0 once the
  connection is open, and a busy answer is tried again asynchronously with a jittered growing pause, up to 20 s
  (the hold cap and 5 s); the event loop never blocks, a renewal that waits through a whole hold lands before the
  30 s lease lapses, and past the deadline the call fails with the new `StoreError.LockTimeout`
  (`store.lock-timeout`; nothing was applied, a retry is safe). Fencing is unchanged: the waiting call runs once,
  after the holder's commit. A wait that would not fit the lease (hold cap or deadline) fails start with
  `ConfigError.Option`.

  - **Behavior:** `connection.transaction()` called directly (outside a repository operation) no longer waits for
    another process's lock; run it through `connection.serve(() => …)`. `PRAGMA busy_timeout` of an open
    connection is 0.
  - **Added:** `StoreError.LockTimeout` / `StoreErrorKind.LockTimeout`.

- **`@Action`'s `execute` is sync or async, and an action has an optional `timeout`** (#1318, part 1318e). A pure data mapping returns its value
  (`execute(input): Out`), an action that declares no `input` has `execute()`; `implements ActionHandler<Self>` only checks the signature and
  `ActionResult` is `T | Promise<T>`. A sync throw is an action failure like a rejection. `@Action({ timeout })` (`Milliseconds`) fails a step that runs past it
  with `StepError.ActionOutcomeUnknown`; an action has **no** timeout by default (a tool's is 30 s).

  Not yet: `maxVisits` on `@Action`, lazy `() => Class` for `compensateWith` / `committedBy` (they edit `flow/analyse`, `flow/runtime` of another lane),
  the `Timeout.None` enum value (`timeout` absent means none), and the removal of `implements ActionHandler` from the in-repo uses (F2).

- **A timed-out `@Action` is outcome-unknown, signalled, fenced, and never blindly retried** (#1318, part 1318e). `execute` may still finish after its `timeout`, so:
  `executionContext.signal` of the action aborts at the timeout (also on a cancel and a lost lease) and `execute` must honour it; the step fails with
  `StepError.ActionOutcomeUnknown` (`step.action.outcome-unknown`, `action`, `timeout`) which nothing retries or undoes, for the flow's `.onError` or an operator.
  A retry is the flow's explicit choice: an effect through `Idempotency` (`runOnce`, `sendOnce`) is safe to repeat, a raw effect (a direct HTTP charge) runs again.
  `StepError.ActionTimeout` is removed.
  The step's frame is closed at the timeout, so a late write of the orphaned `execute` through the framework (`Idempotency`, the fence) is refused, and the lease fence
  is checked again before the action's result is committed. An action still has no default timeout.

- **The `channels` shelf and the Q5 unions of a profile** (#1318, part 1318c).

  - `channels: { "<channel name>": { ttl, timeout } }` in a `defineConfig` / `.config.yaml` profile changes a `@Channel`'s
    options through the carrier of the components' options (`ComponentOptions.channelMetaOf`): the assembly rules read the
    profile's values (`[channel.ttl-invalid]`, `[pause.setting-not-enforced]`). A name the application lacks is a
    `ProfileError`; so is a `ttl` for a channel bound to no pause target.
  - `ConfigSpec.channels` is now `readonly Class[] | Readonly<Record<string, ChannelOverlay>>` and `ConfigSpec.mesh` is
    `Class | Readonly<Record<string, MeshOverlay>>`: a list of classes / a `@Mesh` class replaces what `@Application`
    declares, a record sets settings by name. The two fold independently across profiles, so a later `.config.yaml`
    record never clobbers an earlier `.config.ts` class replacement, nor the other way round. A `.config.yaml` holds only
    the record form.
  - Removed: `channels` from the keys only a `.config.ts` may hold (its record form is YAML-able).

- **`agboss check` takes every profile of `src/config/`, and the resume hashes leave out the operational limits** (#1318, part 1318d2).
  `agboss check` assembles the application under each profile of the folder, the inactive ones and a duplicate
  `<name>.config.ts` + `<name>.config.yaml` included, schema-only: no `defineEnv` variable and no secret is read. A broken
  one is a `profile.invalid` problem naming its file. It also writes `.agboss/config.schema.json`, the JSON Schema of a
  `.config.yaml` typed by the project (its workflows by name and `"*"`, their agents, its model providers) — use it with
  `# $schema: ../../.agboss/config.schema.json`. `agboss dev | studio | rag index | records export | golden add` take `--profile`.

  - `configHash` and `modelVersion` no longer read the operational limits: `maxSteps`, `defaults.tools.maxToolCalls` /
    `maxResultSize`, an agent's `maxToolCalls` and `maxRetries`. A retention `ttl` and a provider's fallback, resilience and
    routing were never in them. A paused run therefore resumes under a profile that only tunes them; the hash of every
    workflow changes once, there is no versioning of the old one (0.1.0 runs do not resume).
  - `modelVersion` also covers the judges' and the compactions' models.

  Added: `profileProblemsOf`, `configJsonSchemaOf` (`@agboss/core/internal`). Not yet: the component shelves (`budgets`,
  `memories`, `filePolicies`, …) of a profile.

- **The `ragRerankers`, `fileTranscribers` and `fileMaskers` shelves of a profile** (#1318, part 1318c).

  - `ragRerankers: { "<reranker name>": { model, modelProvider } }`: the model (and the `@ModelProvider`, a class in a
    `.config.ts` or its name) a model `@RagReranker` is resolved to.
  - `fileTranscribers: { "<agent name>": { model } }` and `fileMaskers: { "<agent name>": { model } }`: the model the
    built-in file transcriber / image redactor of that agent uses. The agent's config carries it, so the provider checks
    at start, the model registry and `describe` all read it. A file model is bound by its name (the gateway finds the
    provider that serves it): these two shelves take no `modelProvider`.
  - A name nothing has — or an agent that does not read that view — is a `ProfileError`; the declared components are
    never changed.

- **The `filePolicies` shelf and the `filePolicy` slot of a profile, one carrier of the components' options** (#1318, part 1318c).

  - `filePolicies: { "<policy name>": { ttl, maxFiles, maxFileSize, maxTotalFileSize, allowedMediaTypes, allowedOrigins,
fetchTimeout, fetchPool } }` in a `defineConfig` / `.config.yaml` profile, and `workflows: { "<name>": { filePolicy:
SomePolicy } }` in a `.config.ts`: a file limit is the same on every path that reads it — `Files.save` / `Files.read`,
    the inline offload, the file expiry, the A2A skills and the storage tier, the assembly rules and an agent's files.
  - `ComponentOptions` (internal): ONE carrier of the effective options of the components per assembly, held by the
    application's container and `AssembledApplication.componentOptions`. A component class stays its own identity:
    nothing derives a subclass and no declared class or record is changed. Every reader asks the carrier.
  - A policy name the application does not use is a `ProfileError`; so is an overlay that leaves the policy invalid
    (`maxFileSize` above `maxTotalFileSize`, an origin that is not `https:`, a limit of 0). A workflow that takes files
    and declares no policy satisfies `[workflow.file-policy-required]` through the slot.
  - Removed: `workflowFilePolicyOf` (now `declaredFilePolicyOf`: the declaration only); `FileLevels.filePolicy` (now
    `FileLevels.limits`).

- **Profile shelves for memories and pause targets, and a workflow's `memory` is a class slot** (#1318, part 1318c).

  - `memories: { "<memory name>": { ttl, uncompactedTurns, turnsBetweenCompactions } }` in a profile: the thread's keep
    time (`threadTtl`, the sweep), every reader's window, the config defaults and the compaction pace all read the
    profile's values; `ttl` is milliseconds above 0 or `"forever"` in YAML. A memory no workflow reads is a
    `ProfileError`; the declared `@Memory` class is never changed.
  - `toolApprovals` and `externalTasks`: `{ "<target name>": { timeout, remindBefore } }` (a duration of at least one
    second, or working time in a `.config.ts`). The pause's deadline, the channel's entry and `agboss describe` read
    the profile's value; a name that is not a target of that kind used in the application is a `ProfileError`.
  - `workflows: { "<workflow>": { memory: AClass } }` in a `.config.ts` gives the workflow a `@Memory` in place of its
    `@Workflow({ memory })`: its readers' windows, thread keep time and config follow.

- **The `a2aEndpoints`, `a2aAgents` and `mcpServers` shelves of a profile** (#1318, part 1318c).

  - `a2aEndpoints: { "<name>": { ttl: { tasks, messages } } }`: how long an `@A2AEndpoint` keeps its tasks and its direct
    messages' replies. The assembly rule (`[a2a.ttl-invalid]`), the card, the listener and the retention sweep all read the
    profile's values.
  - `a2aAgents: { "<name>": { url, allowedOrigins, timeout, costPerCall } }`: an `@A2AAgent`'s address, call bound and
    price. The rules (`[a2a.cost-per-call-invalid]`), the unpriced-foreign warning, `describe`, the federation snapshot
    and the client itself (`A2AClient.contract`, its address) read the profile's values inside an application.
  - `mcpServers: { "<name>": { timeout, costPerCall, maxConcurrentCalls, url, command, args } }`: an `@McpServer`'s bounds,
    price and connection, as the assembly hands them to the connection. A setting the server's transport has not
    (`url` on a stdio server, `command` / `args` on an HTTP one) is a `ProfileError`.
  - Every shelf is read through the one carrier of the components' options (`ComponentOptions.a2aEndpointMetaOf`,
    `a2aAgentMetaOf`, `mcpServerMetaOf`); a declared class and its record are never changed. A name the application lacks
    is a `ProfileError`.
  - `A2AClient.contract` is now a getter (it is the profile's contract inside an application).

- **`workflows.<name>.placement` of a profile** (#1318, part 1318c).

  - `workflows: { "<child workflow>": { placement: any-worker } }` (also under `"*"`) in a `defineConfig` / `.config.yaml`
    profile changes where a child workflow runs over its `@Workflow({ placement })` and the application's default.
    Every reader asks the one carrier of the components' options (`ComponentOptions.placements`): the runtime graph's
    child nodes, the launch registry (where a tree keeps its slots), the isolated-worker rules and the isolated-storage
    choice, and the assembly warnings. The declared `@Workflow` is never changed.
  - Removed: `placementOfWorkflow(workflow, default)` is now `placementOfWorkflow(workflow, default, placements)`;
    `treeLaunchesQueued`, `isolatedChildrenOf`, `isolatedWorkerViolations` and `withIsolatedStorage` take the placements.
  - Not done here: `@Workflow({ historyTtl, executionLimits })` does not exist on the branch yet (1318c-dsl, lane A), so
    those two workflow overlays are not wired.

- **Profiles are `src/config/<name>.config.ts` and `<name>.config.yaml`, layered with `--profile a,b`** (#1318, part 1318d1).
  One folder next to the file `@Application` is declared in replaces the root `profiles/<workflow>/<name>.yaml`
  (and its `profileRoot`, which was the working directory); `base.config.*` is the shared layer under every
  selection. `createApp(App, { profile })`, `testWith`, `studioOf`, `agboss run | chat | describe | check |
dev | studio | rag index | records export | eval | golden | compare` take the same selection — `"prod"`,
  `"prod,economy"`, `"prod+economy"` or `["prod", "economy"]`, layered left to right, a later profile
  winning per key — defaulting to `dev` (`createApp`, the CLI) and `test` (`testWith`).

  - `defineConfig({ … })` (`@agboss/core`) is what a `.config.ts` exports: `env` (`configureEnv(appEnv, …)`
    values, one per `defineEnv`, which stays the only reader of the process's variables), `defaults`,
    `modelProviders` (a provider's `model` / `models` by its name), `workflows` (by name, `"*"` for every
    workflow first: `version`, `agents`, `memories`, `routers`, `prompts`) and the classes that stand in
    for the application's own (`modelProvider`, `storage`, `channels`, `observers`, `healthChecks`; a
    workflow's `modelProvider`). A `.config.yaml` holds the constants only: no `${ENV}`, no classes.
  - The overlay is applied while the workflow is assembled, before its models resolve through the cascade
    (a role a profile names resolves like a declared one); the decorators' own options are never changed.
  - Fails closed with a `ProfileError` (`reason`: `unknown`, `duplicate`, `bad-name`, `invalid`, `forbidden`):
    a profile that was named and has no file (the message lists the ones that exist; a default with no
    file is no layer), `<name>.config.ts` together with `<name>.config.yaml`, a name that is no profile
    name or is listed twice, a typo in a key, an agent, workflow or provider the application does not
    have, a YAML that holds `${…}`, a class, or a workflow's `memory` / `filePolicy` / `budget`. Messages
    name files and keys, never values.
  - The project's `.env` is read from the folder of the `package.json` that holds the application (the
    CLI), no longer from the working directory.

  Removed: `profileRoot` (`createApp`, `testWith`, `compareProfiles`), `withProfile` and `ProfileSchema` /
  `loadProfile` / `applyProfile` / `profileFile` / `profilePrompts` / `profileJsonSchema`,
  `schema/profile.schema.json` and `npm run schema`, the per-workflow `profiles/` folder. Added: `defineConfig`,
  `ConfigSpec`, `ConfigOverlay`, `WorkflowConfig`, `ModelProviderOverlay`, `ProfileSelection`, `ProfileErrorReason`.
  `compareBundleProfiles` takes a function from a profile to its workflow instead of one bundle.

- **The instance's limits are `@Application({ executionLimits })`, and a profile has shelves** (#1318, part 1318c).

  - `@Application({ executionLimits: { maxConcurrentSteps, shutdownTimeout, compensationTimeout } })` joins
    `childClaimTimeout`; the flat `maxConcurrentSteps`, `shutdownTimeout` and `compensationTimeout` options are
    gone (the checks `[limits.max-concurrent-steps-invalid]` and `[limits.timeout-invalid]` name the nested
    field). `agboss describe` and `describe --json` print `maxConcurrentSteps` as before.
  - The stored config key `compactions` is `memories` (`AgentsConfig.memories`, `ModelUse` keys `memories.<name>`,
    the resume hash input, eval's prompt diff); a profile's workflow overlay says `memories`, not `compactions`.
    A workflow overlay no longer has `defaults` (chat defaults are the profile's own `defaults`, for every workflow)
    and gets `routers: { "<node>": { model, modelProvider } }`.
  - `defineConfig` / `.config.yaml` shelves: `budgets: { "<budget name>": { maxSpend, maxTokens } }` (a constant, or
    a `defineEnv` value in a `.config.ts`) and the model of a component, `judges`, `arbiters`, `guardrails`,
    `piiPolicies`, `channelInterpreters`: `{ model, modelProvider }` (the provider by its `name`, or its class in a
    `.config.ts`). A budget overlay reaches every reader of the budget — the listing, the workflow's attached
    budget, the execution's checks, the ledger limits, `describe` — through one derived class; the declared class
    is never changed. A name no component has, a budget that reads its limits in `limit()`, a provider that does not
    reach the workflow: a `ProfileError` naming the key.

- **A profile's budgets reach every run, and a workflow's `budget` is a class slot** (#1318, part 1318c).

  - A run of one workflow on its own — eval, replay, golden, `compareProfiles`, studio — counts the budgets of the
    profile it was assembled under, not the declared ones: `AssembledWorkflow.budgetOverlays` carries the limits
    and the attached budgets to the standalone listing, so a limit a profile tightens is enforced the same on
    every path.
  - `workflows: { "<workflow>": { budget: AClass } }` in a `.config.ts` attaches a `@Budget` class to the workflow
    in place of its `@Workflow({ budget })`; the `budgets` shelf may then name it. A class that is no `@Budget` is
    refused by `defineConfig` with its path.

- **Profile shelves for the database storage and the mesh** (#1318, part 1318c).

  - `databaseStorages: { "<storage name>": { auditLogTtl, ledgerEntriesTtl } }` and `mesh: { "<mesh name>":
{ deduplicationTtl, maxHops, envelopeTtl, maxClockSkew } }` in a `defineConfig` / `.config.yaml` profile: the
    application's retentions, mesh answer retention, hop cap and signature windows read the profile's values (one
    derived class per class and overlay; the declared class is never changed). A name the application does not
    have is a `ProfileError` naming the key.

- **Every amount is `Usd`, and a cost report carries tokens** (#1318): `UsageRecord.costUsd`, `CostLine.costUsd`,
  `CostReport.totalUsd` / `byCaller` / `byCategory` / `byModel`, `Turn.costUsd`, `Summary.costUsd`, `RagRetrieval` /
  `RagIndexReport` / `RerankResult.costUsd`, the `spentUsd` of the limit errors, the mesh and A2A reports and the eval
  reports are branded `Usd` (build one with `usd(0.5)`). `ModelEndEvent.calculatedCost` is `costUsd`.
  `CostReport` has `inputTokens`, `outputTokens`, `cacheWriteTokens` and `totalTokens` beside `cacheReadTokens`, and is
  built with `CostReport.fromUsage(records)` (was `buildCostReport`), `CostReport.empty()` and `CostReport.sum(reports)`.
  `CostCategory` renames `Guards` to `Guardrails`, `Compaction` to `Memory`, `Retrieval` to `Rag` and adds `Pii`,
  `Arbiters` and `Pauses`; `costCategoryOf` maps every caller prefix (`memory:`, `rag:`, `reranker:`, `pii:`,
  `file-masker:`, `file-transcriber:`, `arbiter:`, `channel-interpreter:`). `CostSource.Unpriced` marks a call of a
  provider with no price (its `costUsd` is 0, its tokens real). `CompactionContext.budgetLeftUsd` and
  `MemoryTurn.budgetLeftUsd` are `Usd | undefined` (`undefined`: no USD limit). Stored cost reports changed shape; no
  migration (0.1.0 data is not read).

- **`env.ttl.optional` keeps `Ttl.None` out** (#1318): it takes `allowNone` (default `false`) like `env.ttl`, and is typed `EnvRef<Milliseconds | Ttl.Forever | undefined>` unless `allowNone: true`.

- **`@Workflow({ historyTtl })` is required** (#1318, flip F2). A workflow says how long the history of its finished executions is kept: a duration (`days(90)`), `Ttl.Forever` (never swept) or `Ttl.None` (no history is kept). A workflow that leaves it out is `[limits.history-ttl-required]` at assembly, and `WorkflowOptions["historyTtl"]` is no longer optional in the type. Every in-repo `@Workflow` (tests, examples, docs, skills, CLI templates) names it.

- **Budgets limit dollars and tokens, and one `@Budget` serves many workflows** (#1318): `@Budget({ maxSpend, maxTokens,
description })` declares its limits (constants or `defineEnv` values, `env.usd` / `env.integer`), or the class has
  `limit(): BudgetLimit | Promise<BudgetLimit>` (`{ maxSpend?, maxTokens? }`); `[budget.missing-limit]` and
  `[budget.conflicting-limit]` check that a budget limits something in exactly one place. `@Workflow({ budget })` attaches a
  budget (found without being listed in `@Application({ budgets })`): an execution-scope one is the workflow's own, a
  tenant or application one counts beside the application's. A budget's counter is keyed by the budget's name, the scope key
  and the period, never by a workflow: five workflows that attach one budget share one cap. Both caps are enforced and each
  fails closed; an amount or a count that is no number is refused before the first step. `BudgetExceededError` and
  `LimitError.Budget` carry `unit` (`BudgetUnit.Usd | Tokens`), `maxSpend?`, `spent`, `maxTokens?` and `usedTokens`.
  A `$0` call with tokens (an unpriced CLI or local model) is written to the ledger, waited for before a checkpoint and
  counted by `maxTokens`. `[budget.tenant-budget-required]` applies only to an application with a `tenantContext`.
  `CostLedgerRepository` changes: `findUsageByCounter(counter): Promise<BudgetUsage>` (`{ spent, tokens }`) replaces
  `findSpentByCounter`, `findLimitByAccount` / `saveLimit` (`BudgetLimit`) replace `findMaxSpendByAccount` /
  `saveMaxSpend`, `saveAll` adds each entry's tokens once by its `ledgerId`, and a prune never touches a counter's tokens;
  an entry whose tokens are no count is refused (`cost-ledger.entry-invalid`). The mesh claim is `budget: { remaining?,
currency?, remainingTokens? }` and the signed run report carries `spend.totalTokens`, charged to the caller's token budgets
  even when the remote run cost nothing; `A2ATaskStatus`, `A2ADirectMessageReply` and `DurableExecutionState.Finished` carry
  `spentTokens`. `SpendRecorder.record({ service, cost, tokens? })` takes tokens.

  **Store follow-up:** SQLite `cost_ledger.tokens` and `cost_ledger_max_spend.{max_spend_usd NULL, max_tokens}` are in the
  baseline DDL; postgres and mongodb need `agboss_cost_counters.tokens`, `agboss_cost_max_spend.max_tokens` and a nullable
  `max_spend_usd` (T2), and `spentTokens` on the A2A task and direct-message rows.

- **`@Workflow({ historyTtl, executionLimits })`** (#1318, part 1318c-dsl).

  - `@Workflow({ executionLimits: { maxSteps, maxDepth, maxPathDepth, maxConcurrency } })` groups the workflow's count limits.
    `WorkflowExecutionLimits` is the new type; `@Workflow({ historyTtl })` (a duration, `Ttl.Forever` or `Ttl.None`) is the new option,
    checked by `[limits.history-ttl-invalid]`.
  - Removed: the flat `maxSteps`, `maxDepth` and `maxConcurrentExecutions` of `@Workflow` (`maxConcurrentExecutions` is
    `executionLimits.maxConcurrency` now) and `defaults.flow.maxPathDepth` (`FlowDefaults`; it is `executionLimits.maxPathDepth`).
    The old keys are no longer on the `@Workflow` allowlist, so `[decorator.unknown-option]` tells where each went:
    `move it into executionLimits: { maxSteps: … }`, and for the renamed one `{ maxConcurrency: … }`.
  - Renamed with it: `describe`'s `DescribedLimits.maxConcurrentExecutions` / `isMaxConcurrentExecutionsSet` are `maxConcurrency` /
    `isMaxConcurrencySet`, and `WorstCaseLimits.maxConcurrentExecutions` is `maxConcurrency`. The rule codes are unchanged.
  - Profiles: `workflows.<name>.executionLimits` (field by field) and `workflows.<name>.historyTtl` in a `defineConfig` /
    `.config.yaml` profile, also under `"*"`. One carrier (`ComponentOptions.executionLimitsOf`, `ComponentOptions.historyTtlOf`) is
    read by the run (steps, depth, the tree's concurrency cap, whether a finished tree's history is kept), the assembly rules, the
    worst case and `describe`, so a limit is the same on every path. The declared `@Workflow` is never changed.
  - `historyTtl: Ttl.None` (declared or by profile) keeps no execution record of the workflow's trees. `historyTtl` is not yet
    mandatory, and a duration or `Ttl.Forever` does not yet set a per-workflow sweep: those are the F2 flip and 1318c-store.

- **`@McpEndpoint` and the MCP transports** (#1319): `@McpExpose` is `@McpEndpoint({ name, version, description?, tools })`
  (`exports` is `tools`). `McpService`, `createMcpService`, `McpSession`, `McpServiceOptions`, `handleSse`
  and `handleMessage` are removed: serve over stdio with `connectMcpStdio(app, { endpoint, session? })`, over
  any SDK server transport with `connectMcp(app, { endpoint, transport, session? })` (both return an
  `McpConnection`, `await using` closes it; the transport is typed by AGBoss's own structural
  `McpWireTransport`, and an application with a `tenantContext` must pass a `session` with its tenant), and over
  Streamable HTTP with `mcpHttpListener(app, { endpoint, publicUrl, authenticator?, base?, maxBodySize?, onError? })`.
  Each HTTP request is admitted on its own — a signed mesh peer (`X-AGBoss-Mesh`, for `publicUrl`'s origin) or the
  `@HttpAuthenticator`'s caller (required with a `tenantContext`: `ConfigError`
  `[http.authenticator-required-for-tenant-context]` without one; an application with none serves anonymous callers) — and an MCP session belongs to the identity that opened it. A `Strict`
  `@Mesh` serves no endpoint `@Application({ exposes })` does not list (`[application.expose-unlisted]`).

- **MCP and A2A listeners: anonymous access is opt-in and token-bound, never socket-bound** (#1316, #1319, #1320):
  `mcpHttpListener` and `a2aHttpListener` take `allowAnonymous?: boolean` (default `false`). An `@HttpAuthenticator` is
  required unless `allowAnonymous: true` is set (only in an application with no `tenantContext` of its own, and not
  beside an authenticator) or only signed peers call (`@Mesh({ inboundMode: Strict })` with a peer that propagates its
  tenant); a forgotten one, or `allowAnonymous` with a `tenantContext`, fails the listener's creation with `ConfigError`
  (`[http.authenticator-required-for-tenant-context]`). Nothing is bound to a TCP connection any more: an anonymous
  MCP caller is `anonymous:<Mcp-Session-Id>`, an authenticated tenant with no `ownerId` is `mcp-session:<Mcp-Session-Id>`
  inside its tenant; in A2A a caller that names no owner gets an owner of its own for each new task, the task's id is
  the right to get, continue and cancel it, and `ListTasks` is `403 a2a.list-forbidden`. An authenticator that names an
  owner beginning `anonymous:`, `mcp-session:` or `a2a-task:` is refused. `McpSessionOptions.peer` is removed from the
  public type (only a verified signature names a peer); `BearerAuth` is `HeaderSecretTemplate`; `mcpHttpListener` and
  `connectMcp*` take `App<TApp>`.

- `@McpTool`, `WorkflowOptions.mcp` and the `"mcp-tool"` component kind are removed (#1319, part a, the outbound client): a `@Tool` lists its `@McpServer` class in `deps` and calls it, and the application connects every server its components reach. `@McpServer` takes `transport: McpTransport.Stdio | McpTransport.Http` (not the strings), `defineEnv` references in `url`, `command`, `args`, `env` and `headers` (`bearer(secretRef)` included; the lists of variable names are gone), `inheritSystemEnv`, `timeout`, `costPerCall` and `maxConcurrentCalls`, and its `target` is `{ application, endpoint }`; a class's `protected getHeaders()` adds headers per HTTP request. `McpServerClient.call(name, args?, { key, signal, timeout })` picks up the running step's signal, gives each call its own `callId`, and fails with `McpError` (`Unavailable`, `Contract`, the new `MethodNotFound`) — `McpUnavailableError` and `McpContractError` are removed, and no server text is in an error. A server tool may declare no `input`. The handshake names the application, not `langgraph-ts-template`. `AgentsConfig.mcpServers` is removed. `describe --json` lists an MCP import with `input: null` for a tool without arguments.

- **The mesh request store keeps what each request asked and when it expires** (#1319c).
  `MeshRequestRecord` has `tool`, `requestHash` (`sha256:` of the tool and its arguments),
  `expiresAt` (`createdAt` + `@Mesh({ deduplicationTtl })`), `attemptId` and `lockedUntil`: a request
  that runs is held by its attempt under a lease (`MESH_REQUEST_LEASE_MS`, 30 s) that the running
  handler renews every third of it. `saveIfAbsent` claims a key, saves a `response` the record already
  carries (a replayed-signature marker is finished at once), and takes over a key kept without an
  answer only when its lease has lapsed and the call is the same (tool and request hash). `renewLease`,
  `saveResponse` and `deleteByKey` take the attempt id and write nothing (return `false`, fenced) for
  a stale attempt. A trusted MCP call that repeats an idempotency key with another tool or other
  arguments is refused `mesh.idempotency-key-reused` (`MeshRefusalCode.IdempotencyKeyReused`), one
  inside the lease meets `mesh.request-in-progress`; a handler that crashed frees its key once its
  lease lapsed. `MeshRequestRepository.deleteExpired(now)` removes the rows whose `expiresAt` has
  come and that are answered or whose lease has lapsed; a handler that keeps renewing is never
  swept. SQLite: `mesh_requests(tool, request_hash, attempt_id, expires_at, locked_until)` in the
  baseline schema (no migration). Store follow-up (train T4): PostgreSQL and MongoDB need the same
  columns and conditional writes (`UPDATE ... WHERE attempt_id = ? AND response IS NULL`, the
  takeover as one conditional update on `locked_until <= now` with the same tool and hash, the sweep
  as above); Redis: a hash per key with the attempt id and a Lua script for the conditional
  renew/answer/delete/takeover, the key's TTL at `expiresAt`.

- **`@A2AAgent` and `A2AClient`: references, `costPerCall`, one signal** (#1320): `@A2AAgent({ url,
headers?, timeout?, costPerCall?, allowedOrigins? })` takes `url` and `allowedOrigins` as a text or a
  `defineEnv` reference and `headers` as texts, references, secrets or `bearer(secret)`, all read once from
  the application's environment (a missing variable is named, never a value; a client built outside an
  application reads the process's). `price` is now `costPerCall` (also on `A2AClientContract`), charged to
  the calling step once per call, under the call's ledger identity, even when the call fails after the
  accept; `[a2a.price-invalid]` is `[a2a.cost-per-call-invalid]`. `timeout` is how long a call waits for the
  task unless the call says. `getHeaders()` may return a record or a promise, and declared headers, the
  `headers` option and `getHeaders()` merge without regard to case, the last winning; `X-AGBoss-Mesh` is
  never a client's. A call without a `signal` ends with the running step's, as an MCP server's call does.

- **`@A2AEndpoint`: one typed skills list, a `ttl` of its own, and its own rows** (#1320): an A2A
  contract is `@A2AEndpoint({ name, version, description, ttl: { tasks, messages }, skills, defaultSkill?,
provider?, cardFileFields? })`, listed in `@Application({ endpoints })` (was `exposes`) and served by
  `a2aHttpListener(app, { endpoint, publicUrl })` (was `expose`). `skills` is one list of
  `@WorkflowStart` classes or `{ start, tags?, examples?, filePolicy?, reply?, cardFileFields? }` — the
  `exports` list and the map of skills by the start's name are gone, and so is the listener's `provider`
  (it is the endpoint's). `ttl` is required: `tasks` is how long a finished task is kept after its last
  status change (`Ttl.Forever` keeps it), `messages` how long a direct reply is kept and its `messageId`
  deduplicated (above the 30 s lease): `@Application({ retention: { a2aTasks, a2aMessages } })` is
  gone, and the card advertises the endpoint's own. Each endpoint's rows are its own: `A2ATaskRecord`,
  `A2AMessageRecord` and `A2ADirectMessageRecord` name their `endpoint`, the sweep of one endpoint never
  removes another's (`A2ATaskRepository.deleteExpired(cutoffsByEndpoint)` and
  `A2ADirectMessageRepository.deleteExpired(cutoffsByEndpoint, limit)` replace
  `deleteTerminalByStatusAtBefore` and `deleteByCreatedAtBefore`; a direct reply is swept by when it was
  kept), and a task or a message id of one endpoint is "not found" or "reused" at another that shares its
  store. `publicUrl` may be a function, asked at the first request (a server that listens on port 0).
  Rules: `[a2a.ttl-invalid]`, `[a2a.duplicate-skill]`; renamed `[a2a.endpoint-description-required]`,
  `[application.not-an-endpoint]`, `[application.duplicate-endpoint]`,
  `[application.endpoint-unknown-start]`, `[application.endpoint-unlisted]`. `@A2AExpose` (the form of
  0.1.0) stays only as a shim that records an endpoint until its test users are flipped.

- **A2A types of its own, stores in `/stores`, one caller error, `Cancelled`** (#1320): `@agboss/core/a2a`
  no longer re-exports the official SDK's generated types (`Part` with `$case`, `Message`, `Task`, `TaskState`,
  `Artifact`, `AgentCard`, `AgentSkill`). It gives `A2APart` (`text`, `data`, `raw`, `url`, `A2APart.fromFile`),
  `A2AMessage`, `A2AArtifact`, `A2ATask`, `A2AAgentCard`, `A2AAgentSkill` and `A2AStreamEvent`, discriminated by
  `kind`, with `Date` times; `getTask`, `cancel`, `agentCard`, `onEvent` and `A2ATaskResult` give them. `send` and
  `reply` take `A2AMessageInput` — a text, or `{ text?, data?, files? }` with at least one of them, or parts —
  and read a stored file (`fileId`) before sending it. Every public method of `A2AClient` rejects, never throws
  before its promise. `A2ATaskRepository`, `A2ADirectMessageRepository` and their in-memory and SQLite classes
  are exported by `@agboss/core/stores`, no longer by the root or `/a2a`. `A2ACallerRejectedError` is
  `A2AError.CallerRejected`. Every `Canceled` is `Cancelled` (`A2ATaskState.Cancelled`, `A2ACancelOutcome`,
  `A2AError.TaskCancelled`, `A2AErrorKind.TaskCancelled`, `isCancelled`); the wire's `TASK_STATE_CANCELED` is
  unchanged. `A2AError.Deadline.deadlineAt` and `A2ATaskStatus.cancelRequestedAt` are `Date`s.
  `A2ATaskState` gains `AuthRequired` and `Unspecified`, a remote agent's. `@A2AExpose` is gone: use
  `@A2AEndpoint`. `a2aHttpListener({ maxTaskDuration })` is gone.

- **The contract snapshot of `agboss describe --json` says `endpoint` and `costPerCall`** (#1320, #1322, #1324): in `application.contracts`, an export's `expose` is `endpoint` (`A2AExportContract`, `McpExportContract`), an `@McpServer`'s `target.expose` is `target.endpoint` (`McpImportContract`), and an `@A2AAgent`'s `price` is `costPerCall` (`A2AImportContract`, `A2AForeignImportContract`; a USD amount or `null`). `agboss check --federation` reads the new names only: a snapshot written before, with `expose` or `price`, is refused as `[federation.snapshot-schema]` — write it again with `agboss describe --json`. The Mesh Hub's federation view reads the same names.

- **`@Mesh` is a component; the mesh signs HTTP too** (#1320): `@Application({ mesh })` takes a
  `@Mesh({ signingKey, inboundMode, deduplicationTtl, maxHops, envelopeTtl?, maxClockSkew?, peers })`
  class. `maxMeshHops`, `retention.meshAnswers`, the field-name `signingKey` and a peer's `verifyKey`
  are gone: keys are `defineEnv` references (`secret(…)`), a peer lists `verifyKeys` (any of them
  verifies, for a rotation), `allowEndpoints` and `propagateTenant`. Every HTTP request of an
  `A2AClient` and an `@McpServer` carries `X-AGBoss-Mesh` (EdDSA JWS over issuer, audience, origin,
  method, path, body hash, dates, a one-time `jti` and the tenant), signed even for the handshakes
  before any step runs; a receiver verifies the signature first, then audience, origin, the date window
  (`maxClockSkew`, `envelopeTtl` as the cap), that it is this request, and admits each `jti` once
  (shared `MeshRequestRepository`; unavailable → refused). Refusals are typed codes (`mesh.peer-unknown`,
  `mesh.signature-missing`, `mesh.request-mismatch`, `mesh.replayed`, `mesh.replay-check-unavailable`,
  `mesh.endpoint-forbidden`, `mesh.tenant-mismatch`), never a peer's text. A verified peer's tasks are
  owned by `mesh:<peer>`. `a2aHttpListener({ authenticator })` is optional for an application with no `tenantContext` of its own
  (`ConfigError` `[http.authenticator-required-for-tenant-context]` otherwise). New rules: `[mesh.not-a-mesh]`, `[mesh.limit-invalid]`, `[mesh.peer-without-keys]`,
  `[mesh.unknown-endpoint]`. `McpService.handleSse(req, res, …)` takes the request: with a `@Mesh` every
  HTTP request to an MCP endpoint goes through the same gate as an A2A one (an unsigned request to a
  `Strict` endpoint, an endpoint outside `allowEndpoints`, a replay: refused), and a `Strict` mesh serves
  no endpoint `@Application({ exposes })` does not list. The MCP client never follows a redirect with its
  header to another origin. No migration: 0.1.0 has no users.

- **The audit log's rows are removed only for trees that have ended** (#1321b): a takeover reads the hand-over rows of its tree to charge the passes the previous holder lost (#853), so the sweep never removes a row of a tree that is live or paused, whatever `auditLogTtl` says. `ExecutionAuditLogRepository.deleteExpired(cutoff, isEnded)` takes the check of an ended tree and removes the rows older than `cutoff` of the trees it answers `true` for; `Ttl.None` removes a tree's rows at the first sweep after the tree ends. Audit rows are always written.

- **An ended tree's checkpoints are deleted with it** (#1321d, Q11): `forgetTree` removes the root's checkpoint thread and every child thread (`<root>/child/<id>`, at any depth) through the application's saver, so `deleteThread(rootExecutionId)` of a saver now removes the whole tree and only it (the checkpoint saver contract has a case). A finished tree is read from its kept record alone: `DurableExecutionStatus.Finished` read from an answered record has the finish of its route's last node and its cost, no output and no tokens; the A2A task projection takes the finish and output from its end event. A tree whose end is still being recorded (record not yet answered) is still read from its last checkpoint.
  **A tree is deleted by its root id, never by a range of thread ids; `/child/` is reserved** (#1321d, security): a client that could pick an id holding the child separator or sharing its prefix could have deleted another tree's checkpoints. (1) `KeyTextRule.ReservedSeparator` (`reserved-separator`): no key text — a thread id, an execution id (A2A and MCP provided ones, `withReservedExecutionId`), a minted id, a tenant id, a business key — holds `/child/`; it is refused with the rule named, never the id. (2) Every checkpoint and pending write stores its tree's root execution id (`configurable.root_execution_id`, written by the framework for every run, child and remote child; else the first segment of the thread id) in a `root_id` column of the SQLite baseline tables (edited in place), and `deleteThread(root)` of the SQLite and in-memory savers deletes `thread_id = ? OR root_id = ?`. `childThreadRangeOf` and `isChildThreadOf` are removed.
  **Store follow-up (T-train):** a saver of a store package stores the tree's root with each checkpoint and write (`configurable.root_execution_id`, a column / field / key set of its own, indexed) and `deleteThread(rootExecutionId)` deletes the thread and every thread whose stored root is that id — PostgreSQL `root_id` column created after `PostgresSaver.setup()` (not in a numbered migration), MongoDB a field with an index, Redis a set of the root's threads; never a range or a prefix. The `checkpointSaverContract` case puts threads with `root_execution_id` and keeps `root/child/x-evil` and `root0` trees.

- **Under `@ClusterStorage` the database's lease row is the authority for the token, the stop mark, the external pause and its fence, written before the cluster acknowledges** (#1321e, D6). Added: `ClusterExecutionLeaseRepository` (the order of the two writes: a take is mirrored into the row before it is handed out, an end is written to the row before the cluster's key changes, a mark is written to the row and then pushed; a failure to mirror ends the call, fail closed), `ClusterLeaseCoordinator` (what a cluster driver implements), `ClusterLeaseMirror` (`syncClusterLease`, `endClusterLease`, `mirroredLeaseOf`: what a database lease store mirrors a cluster lease with), `ClusterLeaseSyncOutcome`, `MirroredLeaseState`, `CLUSTER_LEASE_EXPIRY`, `InMemoryCluster` (a double), `StoreError.ClusterLeaseBehind` (`store.cluster-lease-behind`), the contract `executionLeaseClusterContract` (`@agboss/core/testing/contracts`). Changed: `ExecutionIdStore` also carries `requestPause`, `unpause`, `pauseOf`, `markedOf` and the mirror; the fencing stores are checked against the lease store bound to `EXECUTION_ID_STORE` (`[application.store-backend-mismatch]` no longer pairs them with the cluster's lease store).
  **Store follow-up (T3):** the Redis lease store extends `ClusterExecutionLeaseRepository` with a `ClusterLeaseCoordinator` (Lua scripts, `raiseEpoch` for the durable epoch sync, `publishMarks` as cache and Pub/Sub, no `PEXPIRE` on a paused release); Postgres, MongoDB implement `ClusterLeaseMirror` on the lease row (state `'c'`: held, `expires_at` at the far future, `fenced_through_token` and the marks kept, retire written before the cluster's key changes); they pass `executionLeaseClusterContract`.

- **`agboss migrate db` and the durations of a networked driver** (#1321f, core side). Added: `agboss migrate db [--application <path>] [--profile <list>] [--allow-live-leases]` runs the migration of the application's `@DatabaseStorage` driver on its resolved settings, the profile's config loaded before the storage is resolved (a driver with no migration, SQLite, migrates nothing; live leases refuse it with `store.live-leases` unless `--allow-live-leases`, which only the command line can say); `StorageDriver.migrate`, `StorageMigrate`, `StorageMigration`, `StorageMigrationOptions`, `DriverTimeouts` (`watchLiveness`, `commandTimeout`, `idleInTransactionTimeout`, each `Milliseconds`, `env.duration` gives one), `DEFAULT_WATCH_LIVENESS` (`sec(10)`), in `@agboss/core/stores`.
  **Store follow-up (T4):** the store packages' drivers pass `migrate`, take `DriverTimeouts` in place of `watchLivenessSeconds` / `commandTimeout` numbers and `DEFAULT_WATCH_LIVENESS_SECONDS`, drop the `allowMigrationWithLiveLeases` setting, remove the `agboss-postgres` / `agboss-mongodb` bins and their flag parsers, add `migrateMongo`, replace `client.topology` with SDAM events (`MongoDriverInternalsError` gone), route background `pool.on("error")` / client errors to `Logger`, wrap `RedisClient` in an exported interface, move `@langchain/*` from peer to dependencies, and unexport the internals (`StepIndexResult`, `PostgresStepIndexError`, `checkpointMigrations`, `Collections`, the Postgres/Mongo pause helper classes); Postgres adds the missing A2A and audit repositories (P6.3).

- **Store listings page with `Page` / `PageQuery`** (#1321b): `ExecutionRecordRepository.findByStatus({ status, cursor?, limit? })` gives a `Page<Turn>` (it was `findByStatus(status, limit, after?)` giving an array); `ExecutionHistoryRepository.findAllByStartedAtBetween({ from, to, cursor?, limit? })` and `findAllByTenantIdAndStartedAtBetween({ tenantId, from, to, cursor?, limit? })` give a `Page<ExecutionHistoryRecord>`. `ExecutionHistoryPage` ({ offset, limit }) is removed; `ExecutionRecordStatusQuery`, `ExecutionHistoryQuery` and `TenantExecutionHistoryQuery` are added. A cursor is the `nextCursor` of an earlier page, never one a caller builds: a store that cannot read it refuses it. Store follow-up: Postgres, MongoDB and Redis implement the new shapes (the contract cases in `execution-record.contract.ts` and `execution-history.contract.ts` page through three records by cursor).

- **The SQLite schema is one 0.1.1 baseline, created when the connection opens** (#1321c): `SqliteConnection` runs every store's DDL at open — one transaction, all `CREATE … IF NOT EXISTS`, no store creates a table of its own — and the schema version in `agboss_schema` is reset to `100` (above every number an earlier build wrote: `1`, `2`). The migration steps for files 0.1.0 wrote are gone (the lease and fenced-effect columns, the pauses' rebuilds, `execution_cancel_requests`, the checkpoints' stored `step`, the Turn tables' sixteen migrations squashed into one): a file that predates the baseline — one with agboss tables and no stamp, or an older stamp — is refused at open with `StoreError.SchemaMissing` (`store.schema-missing`) and must be recreated; only a file with no table of the baseline is stamped. `SqliteConnection.addColumn` and `uniqueIndexesOf` are removed; `ensureSchema` stays for an application's own tables.

- **`@DatabaseStorage`, `@ClusterStorage` and `@ObjectStorage` with `*Driver` factories** (#1321, #1324): `@Application({ storage })` takes
  `storage: AppDatabaseStorage` or `storage: { database, cluster?, objects? }` — storage components that hold the driver (`SqliteDriver({ path })`,
  `SqliteDriver.inMemory()`, `S3Driver`, `LocalDiskDriver`, `InMemoryObjectDriver()`; the store packages bring `PostgresDriver`, `MongoDriver`,
  `RedisDriver` with `defineStorageDriver` from `@agboss/core/stores`) with `env(…)` / `secret(…)` references read once when the application
  starts. The stores come from the drivers, so a store class listed in `providers` beside `storage` is `[storage.providers-conflict]`; with a
  cluster the leases, the child queue and the rate limits go to it and its lease keeps its execution ids in the database's lease row.
  `@DatabaseStorage({ auditLogTtl, ledgerEntriesTtl })` (required; `Ttl.Forever` never swept, `Ttl.None` for the audit log swept at the next look)
  replaces `retention.auditLog` and `retention.costLedgerEntries` (`[storage.retention-conflict]` when both are set); `idempotencySecret`,
  `previousIdempotencySecret` and `piiSecret` replace the key fields. `InMemoryDatabaseStorage` is the built-in in-memory database. `SqliteConnection`
  moved from the root to `@agboss/core/stores`. `agboss describe` lists each storage component.

- **The sweeps of the audit log, the kept executions and the mesh requests are `deleteExpired(cutoff): Promise<number>`** (#1321b, #1343d): `ExecutionAuditLogRepository.deleteByOccurredAtBefore`, `ExecutionHistoryRepository.deleteByEndedAtBefore` and `MeshRequestRepository.deleteByCreatedAtBefore` give the number of rows they removed, and the recovery sweep tells what each look removed (`removeExpired` returns it). `ExecutionTreeRepository.findById` and `saveIfAbsent` (they read the tree from the running execution) are removed: every call names its tree (`findByIdInTree`, `saveIfAbsentInTree`). `TurnStep.content` is `string`.

- **The generated types are the namespace `AGBossTypes`, and every component class is branded `{ name, kind }`** (#1324g): `.agboss/types.d.ts` fills `AGBossTypes.Inputs`, `.Outputs`, `.ProducerOutputs`, `.WorkflowStarts`, `.Routes`, `.RouterAnswers`, `.ChannelRoles`, `.PauseTargets`, `.AgentTools` and `.DtoBrands`, and the root exports `AGBossTypes` instead of those names (`Inputs`, `Outputs`, `ProducerOutputs`, `WorkflowStarts`, `Routes`, `RouterAnswers`, `ChannelRoles`, `PauseTargets`, `AgentTools`, `DtoBrands` are removed). `[agbossComponent]` carries `{ name, kind }` (`kind` is the flow component's `ComponentKind`); `NameOf` and `KindOf` read it off an instance or a class (`InstanceOrSelf`), so a component's kind no longer comes from its name's suffix — `KindOfName` is removed. `agboss check` types every decorated class under `src/` — a component no workflow reaches (under test), a tool-only application's — and skips tests, declarations, `scripts/` and `bin/`; a class that needs a type no module exports is left out of the tables, not a failure.

- **`App<TApp>` asks for the tenant in its types and refuses a call without one at run time** (#1324e): `createApp` returns `App<InstanceType<TApplication>>`. When the application declares a `tenantContext`, the point calls (`resume`, `cancel`, `setPauseTimeout`, `reassignPause`, `getExecution`) take `{ tenantId }` as a required options argument, and a listing (`listExecutions`) takes one `tenantId` or `allTenants: true`, never both; an application not branded by the generated `.agboss/types.d.ts` counts as tenanted, so the tenant is never silently the default. At run time every call that needs a tenant (`execute`, `resume`, `cancel`, `setPauseTimeout`, `reassignPause`, `getExecution`, `listExecutions`, `listPauses`, `auditLogOf`, `outboundCallsOf`, `pendingOutboundCallsOf`) and names none rejects at its entry with `ValidationError.TenantRequired` (`validation.tenant-required`, `{ operation }`), before any store is read; without a `tenantContext` the tenant stays optional (`"default"`).

  **Added:** `app.getExecution(executionId, { tenantId? })` and `app.listExecutions({ tenantId? | allTenants?, startedAfter?, startedBefore?, workflow?, status?, cursor?, limit? })` returning `Page<ExecutionHistoryRecord>`, over the kept root executions (`ExecutionsQuery`, `Date | string` bounds); `createApp({ handleSignals, processEnv })`. **Changed:** `createApp` no longer listens for SIGTERM / SIGINT unless `handleSignals: true` (the CLI passes `true`).

- **Five deprecated entries, the `Tern*` aliases and the test channels leave the root** (#1324d). The
  entries `@agboss/core/core`, `/graph`, `/router`, `/tool` and `/channels` are removed
  (`package.json#exports` and `deprecatedExports` is empty), with their API reports; import from
  `@agboss/core`. The deprecated `Tern`, `NewTern`, `TernOutcome`, `TernStatus` and `TernStep` aliases
  are removed: use `Turn*`. `AutoApproveChannel` and `AutoRejectChannel` move from `@agboss/core` to
  `@agboss/core/testing`. `COMPONENT_DECORATORS` (the `agboss/no-component-state` list) also holds
  `Application`, `Workflow`, `WorkflowStart`, `WorkflowFinish`, `Agent`, `Mesh`, `McpEndpoint`,
  `A2AEndpoint` and `EvalSuite`.

- **One `ComponentKind` for every component; `NodeKind` is removed** (#1324): the enum has all 41 kinds (`Application`, `Workflow`, `WorkflowStart`, `WorkflowFinish`, `Agent`, `Action`, `Router`, `Arbiter`, `Tool`, `ToolInterceptor`, `ToolApproval`, `ExternalTask`, `Channel`, `ChannelSelector`, `WorkingCalendar`, `ChannelListener`, `ChannelInterpreter`, `Memory`, `Rag`, `RagReranker`, `Guardrail`, `Injectable`, `PiiPolicy`, `FilePolicy`, `FileMasker`, `FileTranscriber`, `Judge`, `EvalSuite`, `Budget`, `ModelProvider`, `DatabaseStorage`, `ClusterStorage`, `ObjectStorage`, `Mesh`, `HttpAuthenticator`, `Observer`, `HealthCheck`, `McpServer`, `McpEndpoint`, `A2AAgent`, `A2AEndpoint`), and every value is the exact kebab-case name of its decorator, the suffix of the component's `name`. Two stored strings change: `ComponentKind.ExternalTask` is `"external-task"` (was `ComponentKind.Question`, `"question"`) and `ComponentKind.ChannelInterpreter` is `"channel-interpreter"` (was `"reply-interpreter"`). A stored `ComponentRecord.kind` (execution records, `agboss describe --json`, eval reports, observer events, the `component.kind` of a trace) carries the new strings, and nothing reads the old ones: a record written by an earlier build keeps its old `kind`, and a store that holds such records must be emptied or migrated by its owner. Removed: `NodeKind` (`Start` is `ComponentKind.WorkflowStart`, `Finish` is `ComponentKind.WorkflowFinish`, `Question` is `ComponentKind.ExternalTask`, the others keep their names) and `ComponentKind.Question`. The kinds of a flow path stay one internal union, `FlowNodeKind`, so a `switch (node.kind)` in the flow engine is still exhaustive for TypeScript. The brand `.agboss/types.d.ts` puts on a component class is `{ name, kind: ComponentKind.X }`; regenerate it with `agboss check`. The channel interpreter's vocabulary follows: the rule `[reply-interpreter.decision-model]` is `[channel-interpreter.decision-model]`, its cost caller `reply-interpreter:<name>` is `channel-interpreter:<name>` (`spend.byCaller`, `TurnUsage.caller`, `ModelStartEvent.caller`, and the key of `mockModel(...).scriptOf(...)`), and the model-call user kind the scripted gateway reads is `"channel-interpreter"`; `TurnFor` (and so `mockModel(X).thenReturn(...)`) finds an interpreter by its `ComponentKind`, not by a `-reply-interpreter` name suffix, and the layout of an interpreter is `channel-interpreters/<name>/<name>.channel-interpreter.ts`. **Before updating, merge or cancel the open runs:** a run checkpointed by an earlier build (the checkpointer / state store) holds `kind: "question"` inside its state, and a pause row or history record with an old `kind` is refused (`StoreError.UnreadableRecord`); no marker or compatibility reader is added.

- **`defineEnv`** (#1324, part b, additive) — one reader of the process's variables: a frozen, method-free dictionary
  of `env.*` / `secret(…)` references (`EnvRef<T>`, `SecretRef`, `OptionalSecretRef`) that is also a dependency token
  (`deps: [appEnv]` injects `InferEnv<typeof appEnv>`, resolved when the application starts, every missing or
  unparsable variable named at once and never its value). The readers: `env` (= `env.text`), `env.integer`,
  `env.number`, `env.boolean`, `env.duration` (`30d`, `24h`), `env.ttl` (`forever`; `none` with `{ allowNone: true }`),
  `env.bytes` (`64kb`, `10mb`), `env.usd`, each with `{ default }` and `.optional("VAR")`, and `secret.optional("VAR")`.
  Also `configureEnv(appEnv, overrides)`, `bearer(secretRef)`, `ApplicationContext.profiles` and `Ttl`
  (`Ttl.Forever`, `Ttl.None`) from the root and `@agboss/core/units`.

  - **Added:** `defineEnv`, `configureEnv`, `bearer`, `EnvRef`, `SecretRef`, `OptionalSecretRef`, `InferEnv`,
    `EnvContract`, `env.text/number/boolean/duration/ttl/bytes/usd`, `secret.optional`, `Ttl`, `ApplicationContext.profiles`.
  - **Renamed (types):** `EnvironmentValueOptions` → `EnvOptions`, `EnvironmentValueReader` → `EnvReader`,
    `EnvironmentVariableReader` → `EnvReaders`.

- **The environment contract is gone; a profile selects the configuration and `defineEnv` holds the variables** (#1324, part b flip) — `@Application({ environment })`, `AppEnvironment` classes, `EmptyEnvironment`, `EnvironmentField` / `@Injectable({ environmentFields })`, `SecretFieldOf`, `@Application({ piiKeyField })`, `env.flag`, `ApplicationContext.environment` / `.environmentName`, the generated `Environment` type and the `environments/<name>.environment.ts` files with their loader are removed, and so is `EnvironmentErrorCode`; `ConfigError.Environment` keeps `envCode` (`"environment.missing-variable"` or `"environment.invalid-value"`, the rule the message names). `createApp`, `studioOf`, `describeApplication`, `testWith` and `testModule` select by `{ profile?: string | readonly string[] }` (`src/config/<name>.config.ts|yaml`, as `agboss --profile`); the old `{ env: "prod" }` that named an environment file is gone. The `env` option of `testWith`, `testModule` and the unit runners now takes only `configureEnv(appEnv, { … })` overrides of `defineEnv` variables. A component reads the resolved values with `deps: [appEnv]` (`testApp.get(appEnv)` in a test); `ApplicationContext` keeps `name`, `version`, `instanceId`, `startedAt`, `profiles` and `host`, and gains no `env`. A `defineEnv` variable that is unset or does not parse is `ConfigError.Environment` (`config.environment`), its message naming the rule `[environment.missing-variable]` or `[environment.invalid-value]`, the variable and never a value. `SqliteConnection`, `S3FileRepository` and `LocalDiskFileRepository` read their settings only from the application's storage (`@DatabaseStorage({ driver: SqliteDriver({ path }) })`, `@ObjectStorage({ driver: S3Driver(…) | LocalDiskDriver(…) })`) — no store field of the environment, and with no such storage a SQLite store fails the start naming the storage to declare. The PII key is `@DatabaseStorage({ piiSecret })` and the idempotency key `idempotencySecret`; the rules `[environment.contract-value]`, `[environment.missing-field]`, `[environment.conflicting-field]` and `[storage.key-conflict]` are gone, and `EvalRunReport` no longer has `environment` (it has `profile`). The fault suite's `FaultStoreSet.environment` is `storage` (`{ backend, settings }`). Migration: replace each environment file with `defineEnv` and a `src/config/<name>.config.ts` profile (`configureEnv` for the values that differ), read it with `deps: [appEnv]`, and move a store's file or bucket into the storage's driver.

- **`@agboss/core/eslint`: `AGBoss*` names, `agboss/no-process-env`, `agbossPlugin.configs.recommended`** (#1324):
  `AgbossPlugin`, `AgbossRules` and `AgbossPluginMeta` are `AGBossPlugin`, `AGBossRules` and `AGBossPluginMeta`.
  New rule `agboss/no-process-env` fails a raw `process.env` in a project's `src/` (`defineEnv` instead;
  `processEnv: process.env` in an entry point and test files are allowed), `ProcessEnvMessageId` is exported, and
  `agbossPlugin.configs.recommended` holds the flat-config blocks `agboss create` now spreads. `agboss/no-direct-time`
  also flags `process.hrtime`. `agboss/no-component-state` lets the lifecycle hooks (`onInit`, `onReady`,
  `onBeforeDestroy`, `onDestroy`) wire a field, and flags destructuring targets, `delete this.x` and `this.#x`.
  Migration: rename the three types; replace a raw `process.env` read with a `defineEnv` field.

- **No LangGraph type is public: `SqliteCheckpointSaver`, `LatestByStepCheckpointSaver` and `hasLatestByStep` moved to `@agboss/core/internal`** (#1324): the root and `@agboss/core/stores` no longer export them, so `agboss-stores.api.md` imports nothing from `@langchain/langgraph`. `@agboss/core/stores` keeps the pure functions `stepOf`, `NO_STEP`, `compareCodePoints`, `newestFirstOrder`, `childThreadOf`, `isChildThreadOf` and `childThreadRangeOf`. An application takes its checkpoints from the `@DatabaseStorage` driver (`SqliteDriver`, the store packages' drivers), not from a listed saver class.

- **Paging and tenant-safety types** (#1324, part e-types, additive) — the foundation the listings and the tenant-safe `App` build on.

  - **Added:** `PageQuery` (`{ cursor?, limit? }`) and `Page<TItem>` (`{ items, nextCursor? }`), from the root and `@agboss/core/stores`; `HasTenantContext<TApp>` (fail-safe: `true` unless the application is branded `false`), `TenantContextBranded`, `agbossTenantContext`, `TenantIdOption`, `TenantListScope`, `TenantPointArgs<TApp, TOptions>` and `TenantListArgs<TApp, TQuery>`.
  - `ValidationError.TenantRequired` (`validation.tenant-required`) was already in the family; nothing changes there.
  - **Still there until their owners:** `ExecutionHistoryPage`, `OutboundCallPage`, `A2ATaskPage` (the consumers migrate to `Page`).

- **`ResumeDecision` is an `enum`** (#1324): `ResumeDecision.Resume` and `ResumeDecision.Reject`; an `onIncompatibleResume` policy returns it instead of the strings `"resume"` / `"reject"`.

- **`services` and `injectAs` wire the application's classes to its ports** (#1324a, additive; `providers` and `provide(TOKEN, Class)` go in the flip): `@Application({ services })` and `@Workflow({ services })` list `@Injectable`, `@McpServer` and `@A2AAgent` classes and `provide(TOKEN, value)` values; a class names the abstract ports it implements with `injectAs: Port | [PortA, PortB]` (checked by the compiler: the class must be assignable to every port). A workflow's own `services` resolve in a container of that workflow alone — no sibling sees them, what depends on them is created once per workflow — and bind a port over the application's. Everything else stays in the application's root container: the stores, the rate-limit gate, the lease table, the observers and every service that reaches no port a workflow binds itself (a per-workflow copy would multiply every cap by the number of workflows). A decorated class reached through `deps` needs no listing; an undecorated one is `[di.unregistered-token]` instead of being `new`-ed. A workflow's own `agboss check` and `describe` container resolves its application's modules and the framework's defaults. `OnReady` and `OnBeforeDestroy` join the lifecycle hooks next to `OnStart` and `OnStop`. Added: `ServiceEntry`, `InjectAs`, `OnReady`, `OnBeforeDestroy`.

- **`TerminalUserChannel` is removed** (#1324): an approval or a task the thread's owner answers needs no channel — a `@ToolApproval` or `@ExternalTask` with `respondent: PauseRespondent.Owner` pauses the run, `agboss chat` / `agboss run` ask the owner for each pending pause, and code answers with `app.resume({ pauseId, decision })`. A test that wants no pause names `AutoApproveChannel.for(Target)` / `AutoRejectChannel.for(Target)` from `@agboss/core/testing`. Migration: replace `@Tool({ channel: TerminalUserChannel })` with `@Tool({ approval: OwnerApproval })` and declare `@ToolApproval({ name, description, respondent: PauseRespondent.Owner, timeout })`.

- **Tracing is vendor-neutral OpenTelemetry; Langfuse moved to `@agboss/langfuse`** (#1324f).
  `createApp(App, { tracerProvider })` takes an OpenTelemetry `TracerProvider` (yours: `app.close()`
  only flushes it) or a `TracingAdapter` (the application's: `app.close()` flushes and shuts it down;
  `TracingAdapter` and `TraceLinkContext` are exported). `@agboss/core` no longer depends on
  `@langfuse/*` and no longer reads `LANGFUSE_*`: without a `tracerProvider` nothing is traced.
  `LangfuseTracer` (`new LangfuseTracer({ publicKey, secretKey, baseUrl, projectId })`, or
  `LangfuseTracer.fromEnv()`) is in the new package `@agboss/langfuse`. The framework now emits its
  own spans and **masks every value with the workflow's PII policies (a child's: its ancestors' too)
  before it is set on a span**, so an external provider never sees an unmasked value — nothing relies
  on a processor that rewrites finished spans. `ExecutionOutput.traceUrl` is the adapter's link, on
  every status. `AppOptions` is renamed `CreateAppOptions`. The pause metrics are labelled `workflow`,
  `target` and `channel` (not `role`); `agboss.instance.pauses.extended` is replaced by
  `agboss.instance.pauses.timeout_changed`, and `agboss.instance.pauses.reassigned` is added;
  `PauseTally.extended` is `timeoutChanged`, with `reassigned`.

- **The A2A client's errors are variants of `A2AError`** (#1325, #1320): `A2ARemoteCallError`, `A2AProtocolError`, `A2AContractError`, `A2ATaskFailedError`, `A2ATaskCancelledError`, `A2ATaskInterruptedError`, `A2ACallDeadlineError`, `A2AOriginError`, `A2AMeshUnsupportedError` and `A2AUnexpectedFinishError` are removed, with their `…Options` types, from `@agboss/core/a2a`. They are `A2AError.Remote`, `A2AError.Protocol`, `A2AError.Contract`, `A2AError.TaskFailed`, `A2AError.TaskCancelled`, `A2AError.TaskInterrupted`, `A2AError.Deadline`, `A2AError.OriginRefused`, `A2AError.MeshUnsupported` and `A2AError.UnexpectedFinish` (`A2AErrorKind`, the same `a2a.*` codes), each carrying its facts as typed fields (`agent`, `taskId`, `contextId`, `rpcCode`, `httpStatus`, `remoteCode`, `rule`, `origin`, …); `.onError(A2AError.TaskFailed, …)` and `error.kind` take the place of `instanceof` on the old classes. A request that got no answer, or was never sent, leaves the client as `A2AError.Unavailable` (`sent: false` when it certainly never left). `A2AContractRule`, `A2AClientOperation`, `A2ARemoteCallReason`, `A2ATaskEnd`, `A2ATaskInterruption`, `A2ACancelOutcome`, `A2AOriginSite` and `A2AMesh` stay. A variant's `details` now hold all its plain facts (the `contextId` of a task error, the `application` of a mesh refusal, …).

- **`ExecutionCancelFencedError` is `ExecutionError.CancelFenced`, a cancel and no hand-over** (#1325b, #909): a write refused after its tree's durable cancel is unwound as cancelled under the lease the instance still holds — it is no longer in the hand-over kinds, and no `.onError` takes it, as none takes a cancel. The class and its static `of(key)` are removed; a store builds the refusal with `cancelFencedOf(key)` from `@agboss/core/stores` (with `CancelFencedKey`). `ExecutionCancelledError` and its subclasses (`ExecutionStoppedError`, `ExecutionPausedError`, `ExecutionStopFencedError`, `ExecutionPauseFencedError`) are internal abort reasons now: gone from `@agboss/core`, in `@agboss/core/internal` with `isExecutionCancelled(error)`, the one test for a cancel, a stop or a fenced cancel. `isStoreOutcomeUnknown` and the `StoreOutcomeUnknown` type are also exported from `@agboss/core/stores`.

- **Twelve more configuration errors are variants of `ConfigError`** (#1325b): `GraphRuleError` is `ConfigError.GraphRules` (`violations`; `config.graph-rules`, was `graph.rules`), `ConfigurationError` is `ConfigError.ModelSettings` (`problems`), `EnvironmentError` is `ConfigError.Environment` (`config.environment`; the reason moved from `error.code` to `error.envCode` (`"environment.missing-variable"` or `"environment.invalid-value"`), and the option is `envCode`, not `code`), `EvalCaseInvalidError` is `ConfigError.EvalCase` (`suite`, `issues`; `config.eval-case`, was `eval.case-invalid`), `NotAWorkflowStartError` is `ConfigError.NotAWorkflowStart` (`config.not-a-workflow-start`, was `workflow.not-a-start`), `WorkflowLoadError` and `ApplicationLoadError` are `ConfigError.WorkflowLoad` and `ConfigError.ApplicationLoad` (`config.workflow-load`, `config.application-load`, were `load.workflow`, `load.application`), `RagScopeError` is `ConfigError.Component`, `ModelKindError` is `ConfigError.ModelKind` (`model`, `modelKind`, `call`; `config.model-kind`, was `model.wrong-kind`), `ToolCallingUnsupportedError` is `ConfigError.ModelKind` and `ProviderCapabilityError` and `ModelListError` are `ConfigError.ModelProvider`. The classes and their `…Options` types are removed from `@agboss/core`; the sentences are as they were. `DecisionError` now lives in its own file of the families. `agboss` keeps its own CLI codes (`graph.rules`, `application.load`, …) in the error envelope, and an environment problem still reports `environment.not-found`, `environment.missing-variables`, … as its code.

- **Fifteen configuration errors are variants of `ConfigError`** (#1325b): `ComponentError`, `InvalidToolNameError`, `UnknownToolError`, `UnknownAgentToolError`, `MissingAgentPromptError`, `MissingJudgeError`, `MeshKeyError`, `ModelCostError` and `InvalidToolCostError` are `ConfigError.Component` (code `config.component`; the sentences, `[mesh.invalid-key]` and the other bracketed rule codes among them, are as they were); `NoDefaultRouterError` is `ConfigError.NoDefaultRouter` (`config.no-default-router`), `PromptError` is `ConfigError.Prompt` (`config.prompt`, with `problems: readonly PromptProblem[]`), `FlowSyntaxError` is `ConfigError.FlowSyntax` (`config.flow-syntax`, was `flow.syntax`), `ModelProviderError` is `ConfigError.ModelProvider` (`config.model-provider`) and `GoldenSetError` is `ConfigError.EvalCase` (`config.eval-case`). The classes and `PromptErrorOptions` are removed from `@agboss/core`, `@agboss/core/models` and `@agboss/core/components`; `.onError(ConfigError.Component, …)` and `error.kind` take the place of `instanceof` on the old classes. `agboss check` and `agboss run` classify the three assembly variants as `workflow.assembly`, as before.

- **Four error variants that nothing threw are removed** (#1325): `ExecutionError.LeaseLost`, `ExecutionError.ApplicationStopping`, `StepError.ToolTimeout` and `GuardrailError.Failed`. Catch the classes the runtime throws: `ExecutionLeaseLostError` (`execution.lease-lost`, `execution.lease-lost.not-started`), `ApplicationStoppingError` (`app.stopping`), `ToolTimeoutError` (`tool.timeout`, which the agent loop hands to the model and which never fails a step), and `StepError.Guardrail` for a guardrail that could not decide. `GuardrailError` is the blocked guardrail only (`GuardrailError.Blocked`). Both lease-lost codes and `app.stopping` stay hand-over codes: no `.onError` takes them.

- **Diagnostics and backtraces** (#1325, part c) — `agboss check` draws a broken assembly rule as `rustc`
  does: the flow step (`.toAgent(X)`) or the decorator where the node is written, in the user's own source,
  under `^^^` (the node the rule is broken at) and `---` (the others it names), with a `= note:` and a
  `= help:` from the skills' catalog. `agboss explain <code>` (and `--list`, `--json`) prints what any
  assembly rule, check code or error code means and how to fix it, with the class that throws it.

  Every `AGBossError` is a `DiagnosedError` that reports itself: `error.format(options?)` and
  `console.log(error)` print the chain of causes (`error.chain()`), `Location:`, a logical `Span trace:` (the
  step and workflow runs around the error, kept across `await`) and a Rust-style `Stack backtrace:` per
  `AGBOSS_BACKTRACE=0|1|full` (`RUST_BACKTRACE` when unset; `0` under `NODE_ENV=production`, `1` elsewhere,
  `full` with `--debug`). A report never prints `details`, a field of an error, a foreign cause's message,
  the values of an execution, a tenant or any stored or model text. A thrower may add `help`, `notes`,
  `suggestionPatch`, `location` and `secondarySpans`, which a family variant's constructor takes too.

  - **Removed:** the `chain` property and option of `MeshLoopDetectedError` and `HopsLimitExceededError` —
    `error.chain()` is now the method of every error; the call chain is `callChain`.
  - **Added:** `DiagnosedError`, `BacktraceMode`, `ErrorFormatOptions`, `ErrorDiagnostics`,
    `DiagnosedErrorOptions`, `SourceSpan`, `LabeledSpan`, `ExecutionSpanFrame`; on `AGBossError`:
    `location`, `secondarySpans`, `spanTrace`, `notes`, `help`, `suggestionPatch`, `chain()`, `format()`;
    the command `agboss explain`.
  - **Changed:** `agboss check` prints a snippet instead of the one line `file code message` for a rule whose
    place in the source is known (`--json` keeps `{ file, code, message }`); `--debug` prints the full report.

- **Error families and `Result<T, E>`** (#1325, part a) — fifteen families of errors as one `type`, one
  namespace of variants and one constructor each: `StepError`, `LimitError`, `GuardrailError`,
  `PiiError`, `PauseError`, `IdempotencyError`, `OutboundCallError`, `FileError`, `ExecutionError`,
  `ConfigError`, `ValidationError`, `DecisionError` in `@agboss/core`, `StoreError` in
  `@agboss/core/stores`, `A2AError` in `/a2a`, `McpError` in `/mcp`. `err instanceof LimitError` narrows to
  the union, `switch (err.kind)` (`LimitErrorKind.Budget`, …) is exhaustive, `err instanceof
LimitError.Budget` and `.onError(LimitError.Budget, …)` take one variant; every variant is named
  `Family.Variant`, so two families never collide on a name. A project's error class without its own
  `static code` is caught by its class name, never by every `AGBossError` through an inherited `agboss`.
  `StoreError.of(kind, options)` builds a genuine `StoreError` for the store packages. A hand-over
  (`ExecutionLeaseLostError`, `ApplicationStoppingError`, `ExecutionError.Fenced`) reaches no `.onError`,
  not even `.onError(ExecutionError)`. `RecordedError` is an `AGBossError`.

  `Result<T, E = AGBossError>` is a utility: `Result.ok`, `Result.err`, `Result.try(fn)` (keeps only an
  `AGBossError` as an `Err`; a `TypeError` is thrown again) and `Result.tryAll(fn)` (keeps anything), with
  `.unwrap()`, `.unwrapOr()`, `.map()`, `.mapErr()`. No `App` method returns one.

  - **Removed:** `DecisionRequestError` and `DecisionResponseError` — they are `DecisionError.InvalidRequest`
    and `DecisionError.InvalidResponse`; the old class `DecisionError` is the family.
  - **Added:** the families above with their `…Kind` enums, `Result`, `ResultFactory`, `TryOutcome`,
    `ErrorVariant`, `PaidErrorVariant`, `FamilyConstructor`, `VariantOptions` and their helpers.
  - **Not yet moved:** the old error classes (`BudgetExceededError`, `StepFailedError`, …) are still thrown;
    each family's owning ticket moves its throw sites and removes the old class.

- **Nine execution errors are variants of `ExecutionError`** (#1325b): `UnknownThreadError`, `InvalidThreadIdError`, `ThreadIdsExhaustedError`, `ThreadOwnerError`, `DuplicateExecutionIdError`, `InvalidMintedIdError`, `OutputInvalidError`, `IncompatibleResumeError` and `CompensationFailedError` are removed, with their `…Options` types, from `@agboss/core`. They are `ExecutionError.UnknownThread` (`execution.unknown-thread`, was `run.unknown-thread`), `ExecutionError.InvalidThreadId` (`rule`; `execution.invalid-thread-id`), `ExecutionError.ThreadIdsExhausted` (`generator`, `tries`; `execution.thread-ids-exhausted`), `ExecutionError.ThreadOwnerMismatch` (`execution.thread-owner-mismatch`, was `run.thread-owner`), `ExecutionError.DuplicateExecutionId` (`generator`; `execution.duplicate-execution-id`), `ExecutionError.InvalidMintedId` (`generator`, `method`, `rule`; `execution.invalid-minted-id`), `ExecutionError.OutputInvalid` (`execution.output-invalid`, was `step.output-invalid`), `ExecutionError.IncompatibleResume` (`threadId`, `executionId`, `paused`, `current`; `execution.incompatible-resume`, was `resume.incompatible`) and `ExecutionError.CompensationFailed` (`failures`; `execution.compensation-failed`, was `compensation.failed`). `.onError(ExecutionError.CompensationFailed, …)`, `error.kind` and `error.code` take the place of `instanceof` and the old codes; the sentences are as they were. The `details` of a thread-ids or duplicate-id error no longer repeat the `method`.

- **Seven pause errors are variants of `PauseError`** (#1325b): `UnknownPauseError`, `PauseClosedError`, `PauseExtensionContendedError`, `ReplyInterpreterMissingError`, `ExpiryHandlerError`, `WorkingCalendarError` and `UninterpretableReplyError` are removed, with their `…Options` types, from `@agboss/core`. They are `PauseError.UnknownPause`, `PauseError.Closed` (`pauseId`, `tenantId`, `reason`, `closedAt`; the pause id and the tenant stay out of its `details`), `PauseError.UpdateContended` (`pauseKey`, `attempts`), `PauseError.ChannelInterpreterMissing` (`channel`), `PauseError.ExpiryHandlerFailed` (`channel`, `problem`), `PauseError.WorkingCalendar` (`calendar`, `problem`) and `PauseError.UninterpretableReply` (`reason`) — the same `pause.*` codes and sentences; `.onError(PauseError.Closed, …)`, `error.kind` and `instanceof` take the place of the old classes.

- **`SqliteSchemaTooNewError` is `StoreError.SchemaTooNew`** (#1325): opening a SQLite file stamped by a newer build fails with `StoreError.SchemaTooNew` (code `store.schema-too-new`, the stamp and the build's version as `details.applied` and `details.expected`); it was `SqliteSchemaTooNewError` (`sqlite.schema-too-new`). `SqliteSchemaTooNewError` and `SqliteSchemaTooNewErrorOptions` are removed from `@agboss/core`.

- **The step, limit, guardrail and PII errors are variants of `StepError`, `LimitError`, `GuardrailError` and `PiiError`** (#1325b): `PaidStepError`, `StepFailedError`, `LimitExceededError` and every class below them are removed from `@agboss/core` with their `…Options` types — `AgentFailedError`, `AgentAnswerInvalidError`, `QualityGateError`, `GuardFailedError`, `ActionFailedError`, `QuestionFailedError`, `RouterFailedError`, `RouterDecisionError`, `ArbiterError`, `QuorumNotReachedError`, `ChildExecutionFailedError`, `PauseExpiredError`, `ToolBlockedError`, `RerankFailedError`, `ModelFileLimitError`, `FileRedactionFailedError`, `GuardrailBlockedError`, `PiiRefusedError`, `PiiDetectionFailedError`, `BudgetExceededError`, `DeadlineExceededError`, `StepsLimitExceededError`, `VisitsLimitExceededError`, `DepthLimitExceededError`, `HopsLimitExceededError` and `MeshLoopDetectedError`. They are `StepError.Agent`, `.AgentAnswerInvalid`, `.QualityGate`, `.Guardrail` (`guardrail`, `reason`; `step.guardrail`, was `step.guard`), `.Action`, `.ExternalTask` (`externalTask`; `step.external-task`, was `step.question`), `.Router`, `.RouterDecision`, `.Arbiter`, `.QuorumNotReached`, `.Child`, `.PauseExpired` (`pauseKind`), `.ToolBlocked`, `.RerankFailed`, `.ModelFileLimit`, `.FileMaskingFailed`; `GuardrailError.Blocked` (`guardrail`, was `guard`); `PiiError.Refused` (`piiKind`, was `kind`) and `PiiError.DetectionFailed`; `LimitError.Budget`, `.Deadline`, `.Steps` (`workflow` is the name, `workflowRecord` the record), `.Visits`, `.Depth`, `.Hops` and `.MeshLoop` (`entry` is the line `application › start`, `meshEntry` the object, `callChain`), and `LimitError.Agent` for an agent's own limits (`maxModelCalls`, `maxToolCalls`, …). `.onError(StepError, …)` and `skip()` take exactly what `StepFailedError` took (no limit, guardrail, PII, cancel or hand-over), `.onError(LimitError, …)` any limit; a variant is no longer a subclass of another (`StepError.RouterDecision` is not a `StepError.Router`, `StepError.QualityGate` not a `StepError.Agent`). The `step.failed` link of an error record's lineage is gone: it is `[variant code, "step", "agboss"]`. A step error made inside its step names it itself (`component`, `nodeId`, `visitNumber`, `itemIndex`), and `usage` stays out of `details`.

- **Six store errors are variants of `StoreError`** (#1325b): `StoreOutcomeUnknownError` is `StoreError.OutcomeUnknown` (`store`, `operation`, `source`), `StoreCallTimeoutError` is `StoreError.CallTimeout` (the same facts and `timeout`; it is a variant of its own now, no longer a subclass of the first — `isStoreOutcomeUnknown(error)` is true for both), `StoredNamesUnreadableError` is `StoreError.UnreadableRecord` (`record`, `ids`, `fields`; `store.unreadable-record`, was `stored.unreadable`), and `CostLedgerEntryInvalidError`, `CostLedgerCutoffInvalidError` and `CostLedgerEntryExpiredError` are `StoreError.LedgerEntryInvalid` (`index`, `reason`), `StoreError.LedgerCutoffInvalid` (`reason`) and `StoreError.LedgerEntryExpired` (`ledgerIds`, `prunedBefore`) with the codes `store.ledger-entry-invalid`, `store.ledger-cutoff-invalid` and `store.ledger-entry-expired` (were `cost-ledger.*`). The classes and their `…Options` types are removed; a store of your own builds them with `new StoreError.CallTimeout({ … })` or `StoreError.of(StoreErrorKind.CallTimeout, { … })`. The sentences are as they were.

- **Eval: judges are classes, one spend split, report schema 5** (#1328): `@EvalSuite({ judges, tools, modelProvider? })` and `evalCase({ judges, tools, input, pauses, expectedStatus })` take `@Judge` classes; `checkTrajectory`, `judgedBy`, `EvalCheck`, `JudgeEvalCheck`, `TrajectoryEvalCheck` and `EvalSuiteOptions.checks` are removed (a case's `tools` always run first). A single-turn case is `input` (with its `pauses`); `answerPause(Target, decision, { actor? })` and `replyToPause(Target, reply, { actor? })` resolve a pause of a turn; the last turn must end as `expectedStatus` (default `Finished`), else the run fails with `execution.status-mismatch`. `EvalSuiteOptions.modelProvider` pins the model judges' provider (judge, then suite, then application; a candidate workflow's own binding of a judge is no longer used). `ExpectedToolCall.arguments` and `EvalExpectedToolCallTrace.arguments` are `input`, `ToolArgumentsOf` is `ToolInputPartialOf`. `EvalRunResult.spentUsd` and `EvalRunSpend` are `{ executionUsd, judgeUsd, totalUsd }` (a baseline's `avgSpendUsd` is the execution spend); `EvalCheckResult.kind` (`EvalCheckKind`); `EvalExecutionTrace.status`; `EvalPauseTrace` is `{ nodeId, target, resolution, actor?, output? }`; `startedAt`/`endedAt` of reports, comparisons and steps are `Date`s (ISO 8601 in the file); `EvalRunReport.judges`. `EVAL_RUN_SCHEMA_VERSION` is 5 and the compact baseline's schema is 2; older files are refused, not converted.

- **`pastTurn({ start, input, finish, output })`, and an eval suite's `cascade` and `description` are optional** (#1328, part d): `pastTurn` takes one options bag in place of four positional arguments; `agboss generate eval-case` writes it that way. `@EvalSuite({ cascade })` defaults to `EvalCascade.StopAtFirstFailure` and `description` may be left out. Added: `PastTurnOptions`.

- **Fault and contract helpers: `ClockSkew.None`, `StoreHoldPoint.PauseSetTimeout`, a `Date` payment time** (#1328): `ClockSkew.none` is `ClockSkew.None`; `StoreHoldPoint.PauseExtend` (`"pause.extend"`) is `StoreHoldPoint.PauseSetTimeout` (`"pause.setTimeout"`); `FakeGatewayPayment.madeAt` is a `Date`, not epoch milliseconds.

- **`HoldPoints.reach({ point, phase, key?, signal? })` takes one options bag** (#1328, part e): the four positional arguments of `reach(point, phase, key, signal)` are fields of one object, `key` and `signal` optional. A project's own `*.fault-stores` that reach a hold point change their calls the same way. Added: `HoldReach`.

- **The mock fixtures are named alike: `mockModel`, `mockService`, `mockMcp`; `.respondWith` and `.reset()`** (#1328, part a): the `testWith` fixtures `mockLlm`, `mockOf` and `mcpOf` are `mockModel`, `mockService` and `mockMcp` (as on `testModule` and `testAgent`), and `ModelScript.thenAnswer(handler)` is `respondWith(handler)`. `ModelScript`, `ToolScript`, `ActionScript` and `McpStub` got `reset()` (as `mockRag` and `mockA2A` have): it forgets what was scripted and what was called. `mcpServerStub` is removed: stub an MCP server with `mockMcp(Server).thenReturn({ … })`.

- **Every test application names its `modelProvider`** (#1313, #1328, flip F2). `/testing` makes no provider of its own: an application, or a workflow assembled alone, that names none is `[model.missing-provider]`. `TestModelProvider` (`@agboss/core/testing`) is the provider a test names: `@Application({ modelProvider: TestModelProvider })` serves the chat agents, and the test's script answers every call before it is reached. The built-in transcriber and redactor models of an agent are served by the agent's provider.

- **One unit runner, `testUnit`, and `services` in place of `override`** (#1328, part b): `testUnit(Class, options?)` runs any component on its own — a tool, an action, a router, an arbiter, a judge, a knowledge base, a guardrail, a memory's compaction, a tool interceptor, a role's reply interpreter; `testUnit([PolicyA, PolicyB])` is the PII policies one element lists. It replaces `testTool`, `testAction`, `testRouter`, `testArbiter`, `testRag`, `testJudge`, `testPii`, `testGuardrail`, `testToolInterceptor`, `testCompaction` and `testReplyInterpreter`. `testDto(Dto)` gives `{ validate, mask, jsonSchema }` of a DTO; `testService(Class)` runs a multi-method service (`.service`, `.run`, `.get`, `.mockService`, `.start()`, `.stop()`). `override(Class, Replacement)` and the `overrides` option of `testWith` and the unit runners are gone: `services: [Replacement]` takes a fake that `extends` the real class or names its port with `injectAs`, and `provide(TOKEN, value)`; `AutoApproveChannel.for(Role)` and `AutoRejectChannel.for(Role)` answer a channel role. `testWith(App, { only: [Workflow] })` assembles just those workflows and their children. `TestApp.get(token)` gives a class, a token's value or a `defineEnv` dictionary's values (`app.get(appEnv)`). `streamWith(chunks)` and `failStreamAfter(chunks, failure)` script a model's stream. Added: `testUnit`, `testDto`, `testService`, `UnitRunnerOf`, `DtoTestHarness`, `ServiceRunner`, `streamWith`, `failStreamAfter`, `StreamTurn`, `StreamFailureTurn`, `TestWithOptions.only`, `TestWithOptions.services`, `UnitOptions.services`, `TestApp.get`. Removed: `testTool`, `testAction`, `testRouter`, `testArbiter`, `testRag`, `testJudge`, `testPii`, `testGuardrail`, `testToolInterceptor`, `testCompaction`, `testReplyInterpreter`, `override`, `Override`, `overrides`.

- **`VcrMode` is PascalCase with kebab-case values** (#1328): `VcrMode.Auto = "auto"`, `Record = "record"`, `RecordStale = "record-stale"`, `Replay = "replay"`; `AGBOSS_VCR_MODE` takes those values (`AGBOSS_VCR_MODE=record-stale npm test`). The deprecated `VCRMode` alias is removed. Cassettes keep their format; nothing to re-record.

- **A cancel is an outcome, not an error** (#1341, part a): `app.execute` and `app.resume` of an
  execution that `app.cancel`, an `AbortSignal` or a cancel request stops now resolve with
  `ExecutionStatus.Cancelled` once what it had undoable is undone, instead of rejecting with
  `ExecutionCancelledError` (an undo that fails still rejects with `CompensationFailed`).
  `ExecutionOutput` is a union on `status` — `FinishedExecutionOutput`, `PausedExecutionOutput`,
  `StoppedExecutionOutput`, `CancelledExecutionOutput` — so `output` and `finish` exist only when
  `Finished`. New: `ExecutionStatus.Stopped` / `Cancelled`, `onExecutionCancel` and `onExecutionStop`
  on `@Observer` (a root's cancel no longer reaches `onExecutionError`), the `cancelled` execution
  record and `stopped` / `cancelled` history, child and durable statuses, and the `cancelled` /
  `stopped` outcomes of `agboss.instance.executions.ended`. A cancelled run's record is `cancelled`
  (not `failed`); historical cancelled runs are not backfilled. Store follow-up: the stored values
  `stopped` and `cancelled` of an execution record, `stopped` of the history and of a child.

- **The external pause and its fence** (#1341, part c, store layer and guards): the lease row of a tree carries
  an external pause — `ExecutionLeaseRepository.requestPause(tree, { mode, reason? }, transition?)`,
  `unpause(tree, transition?)`, `pauseOf(tree)` (and `markedOf`, which now also answers `pause` and
  `fencedThroughToken`: `TreeMarks`, `PauseMarks`, `PauseRequest`) — and `fencedThroughToken`, **monotonic
  (`GREATEST`) and never cleared on the same token**: an `Immediate` pause fences the row's current token, a
  write of the root lease at that token or below is refused with `ExecutionFencedError` (a cancel marked
  after it, an undo's key too — the stale step stays fenced), a lease taken again at `token + 1` (an unpause, a
  cancel's unwind) is not; `unpause` clears the pause and its reason and never lowers the fence. The mark and
  the status-history row are one transaction.

  `dual_paused` guards (a tree paused from outside while a business pause is open): `app.resume` of an answer
  is refused in stage 1, before it is recorded, with `ExecutionError.ExternallyPaused` — the pause stays open
  and the same answer works after the unpause; an expiry look and the sweep's wake of an answered pause skip
  the tree (a timer or an answer never undoes the operator's freeze). Every other answer path — a channel's
  decision, an A2A or MCP answer — meets the same check at the lease take (`endedAtTake`, which a resume, a
  recovery and an expiry all pass): the answer stays recorded (the pause `Resolved`, never lost), the tree
  is not resumed and its record goes back to `paused`, and the sweep's wake takes the answer once, after
  the unpause.

  Not in this part (open in #1341): `app.pause` / `app.unpause` themselves — parking a running execution at its
  next checkpoint, `PausedExecutionOutput.isExternallyPaused`, `ResumeReason.Unpaused`, `PauseRequestState`,
  the `Pausing`/`DualPaused` history rows written by the commands, the cancel that takes `token + 1` while the
  holder still runs, propagating the fence to child leases, the orphan look of a crashed pause, `InterruptReason.Paused`.

  Store follow-up (train T3): on the lease row `is_externally_paused`, `external_pause_reason`,
  `fenced_through_token` (written by `requestPause` / `unpause` with the history row in one transaction; the
  fence is `GREATEST` — `MAX(COALESCE(old, 0), lease_epoch)` — and survives every release, retire, take and
  unpause); the fenced-effect and outbound-call checks refuse a write of the root lease with
  `token <= fenced_through_token` with `ExecutionFencedError` (observedToken = the fence); `markedOf` answers
  all three marks in one read; Redis keeps the fence in its lease hash too and re-pushes `requestPause` /
  `unpause` on every call, the database row the authority (D6). New contract cases:
  `execution-lease-pause.cases.ts`, `fenced-effect-pause.cases.ts`.

- **An `Immediate` pause fences the tree's children, and a write that races it parks the holder** (#1341,
  part c): a write of a child lease (a `ChildPlacement.AnyWorker` child, on any instance) is refused while
  the root's current token is the fenced one — every write of a tree looks at the root's lease row — and
  runs once the root's lease is taken again at `token + 1`. A fenced write of the holder, refused before
  the holder is told (a pause asked on another instance), is `ExecutionPauseFencedError`
  (`execution.paused.fenced`), not `ExecutionError.Fenced`: the holder parks, `app.execute` and
  `app.resume` resolve `ExecutionStatus.Paused` with `isExternallyPaused` and never reject with a hand-over.
  A claimed child whose tree is paused is parked too (`Immediate` aborts its step at the next look,
  `AfterStep` lets it finish and starts none): its row stays `Running` and an unpaused parent has a worker
  take it from its checkpoint. A parked tree whose `app.unpause` died after it cleared the mark and before it
  marked the record `running` is woken by the recovery sweep's orphan look (by the `paused` status, not through
  an open pause). The pause mark now carries its `mode` (`PauseMarks.pause.mode`). Store follow-up: build
  `ExecutionPauseFencedError.of(key)` for a write at or under the root's fence, check the root's row for a
  child key (`fenced_through_token >= the root's lease_epoch`), the `external_pause_mode` column
  (`mode` only escalates while the pause lasts, cleared by `unpause`); contract cases
  `execution-lease-pause`, `fenced-effect-pause`.

- **`app.pause` and `app.unpause`** (#1341, part c, the commands): `app.pause(threadId, { reason, mode,
ownerId, tenantId })` freezes an execution where it stands — `InterruptMode.AfterStep` (the step in
  flight finishes and commits, none starts) or `Immediate` (aborted, the tree's token fenced) — and its
  `execute` / `resume` resolves `ExecutionStatus.Paused` with `isExternallyPaused: true`
  (`PausedExecutionOutput.isExternallyPaused`, `reason`; `ExecutionPauseEvent.isExternallyPaused`,
  `reason`). The thread's record goes `paused`, its checkpoint is kept, nothing is undone; the status
  history reads `running`, `pausing`, `externally-paused` (`dual-paused` for a tree resting at a business
  pause), each row in the transaction of its change. `app.unpause(threadId, { reason, … })` continues it
  from the checkpoint (`ResumeReason.Unpaused`, `ExecutionResumeEvent.unpauseReason`) or, at a business
  pause, lifts only the operator's freeze and takes what was decided or expired meanwhile; it waits for a
  pause that is still parking (the lease is the one place the freeze is lifted). Both return/throw:
  `PauseRequestState` (`Paused` | `Pausing` | `NotRunning`), `PauseError.NotPaused`,
  `ExecutionError.AlreadyTerminal`, `ExecutionError.ExternallyPaused`. `Cancel > Stop > Pause`: a stop or
  cancel ends a parked tree under a lease taken at a token above the pause's fence (the fence is never
  lowered); a pause of a tree being cancelled or stopped is refused. `ExecutionOperation.Pause` /
  `Unpause`, `TestApp.pause` / `unpause`, `InterruptReason.Paused` told to `onInterrupted` cleanups,
  which are now bounded all together by `executionLimits.shutdownTimeout` (a cleanup past it is reported
  by `onInterruptCleanupError` and the step goes on).

  **Removed:** the legacy `ExecutionFencedError` class. `ExecutionError.Fenced` is the hand-over and the
  rejection; a store builds it with `fencedRefusalOf({ scopeKey, token, observedToken })` (the key read
  into its tenant and execution). It is no `ExecutionLeaseLostError`.

  Store follow-up (train T3, postgres and mongodb): the stores build `fencedRefusalOf(...)` instead of
  `ExecutionFencedError.of(...)`; the contract cases and fault scenarios of the core already do.
  Nothing else is new for the stores in this part: `requestPause` / `unpause` / `pauseOf` are as in the
  `1341c` store layer fragment, and the status history reads the `pausing`, `externally-paused` and
  `dual-paused` values.

- **A reclaim under an `Immediate` pause inherits the fence; a finish is conditional on no stop or cancel mark**
  (#1341, money review 2026-11-25, findings 1 and 5).

  `ExecutionLeaseRepository.reclaim` (#516: a holder takes back the lease it yielded while it waited for
  remote children) now writes `fencedThroughToken = GREATEST(itself, token + 1)` **in the same atomic step**
  while an `Immediate` external pause is set on the tree's row. Before, the reclaimed token was above the fence,
  so after an `app.pause(…, { mode: Immediate })` from another instance the root's `runOnce` on it and every
  child's write (checked against the root's row) committed for up to one renewal. Now the holder's first write
  is refused with `ExecutionPauseFencedError` and the holder parks. `acquire` is unchanged (the unpause take and
  a cancel's unwind take `token + 1` unfenced), and so is a reclaim under an `AfterStep` pause or after
  `unpause`. A cancel or stop mark already fenced by the row, whatever the token. The cluster path mirrors it:
  `ClusterLeaseMirror.syncClusterLease(lease, take?)` takes `ClusterLeaseTake` (`{ isReclaim }`, new in
  `@agboss/core/stores`), and a reclaim's mirror raises the fence in its own upsert.

  `ExecutionRecordRepository.completeUnlessInterrupted(turnId, outcome, context?)` (new, abstract) completes a
  record only while its tree (`tenantId`, `runId`) carries no stop or cancel mark on its lease row, read in the
  write's own transaction. The finish uses it, so a remote `app.cancel` that lands between the finish's look and
  its write makes the run end cancelled, as the cancel answered, never `answered`. The in-memory records read the
  in-memory lease rows in the same synchronous step, and the SQLite records read the file's `execution_leases`
  inside the write's `BEGIN IMMEDIATE`. A `TurnStoreRecordRepository` takes the marks as its second argument
  (`isInterrupted`), and none given means no mark is seen.

  Store follow-up (T-train):

  - postgres, mongodb, redis `reclaim`: while `is_externally_paused` and `external_pause_mode = 'immediate'`,
    the reclaim's one statement (MongoDB: its update pipeline; Redis: its script) also sets
    `fenced_through_token` to `GREATEST(COALESCE(fenced_through_token, 0), lease_epoch + 1)`.
  - postgres, mongodb `syncClusterLease(lease, { isReclaim: true })`: the same in the upsert, with the mirrored
    token.
  - postgres, mongodb `ExecutionRecordRepository.completeUnlessInterrupted`: a conditional `UPDATE`, refused while
    the row of `execution_leases` for the record's `tenant_id` and `run_id` has `cancel_requested_at` or
    `stop_mode` set, with the history row in the same transaction (MongoDB: the lease row read inside the
    write's transaction).
  - New contract cases: `execution-lease-pause.cases.ts`, `fenced-effect-pause.cases.ts`,
    `execution-lease-cluster.contract.ts`, `execution-record-status-history.cases.ts`.

- **`app.stop` and structured interruption** (#1341, part b): `app.stop(threadId, { reason?, mode?, ownerId?,
tenantId? })` halts a thread's execution where it stands — what it did is kept, nothing is undone (no
  `compensateWith`), and its `app.execute` / `app.resume` resolves `ExecutionStatus.Stopped` (with the `reason`,
  the spend, no `finish`), its record is `stopped`, its pauses close as `TreeEnded`, `onExecutionStop` is
  observed once. It returns `{ state: StopRequestState }` (`Stopped`, `Stopping`, `NotRunning`). `mode` is
  `InterruptMode.AfterStep` (the default: the step in flight finishes and commits, no step starts after it) or
  `Immediate` (the step in flight is aborted and every new write of the tree is refused with
  `ExecutionStopFencedError`). `Cancel > Stop`; a repeated stop writes again, so one that died half way is
  completed. **A finish never lands over a durable stop or cancel mark**: a run that reached its finish after
  the mark ends `Stopped` / `Cancelled`, never `answered`. A cancel takes `reason` into its output and its
  history; the thread's history reads `running`, `stopping`, `stopped`.

  `executionContext.onInterrupted(cleanup)` registers a cleanup of the current step or tool call that runs only
  if it is interrupted (`InterruptReason`: `Paused`, `Stopped`, `Cancelled`, `TimedOut`, `HandedOver`), awaited,
  newest first, before the frame closes and before the lease is released or an undo starts; one that throws is
  reported to the new `@Observer` hook `onInterruptCleanupError` and never fails the execution; refused inside
  `Idempotency.runOnce`. `TestApp` has `stop` and `getStatusHistory`.

  Added: `app.stop`, `StopOptions`, `StopOutput`, `StopRequestState`, `InterruptMode`, `InterruptReason`,
  `ExecutionContext.onInterrupted`, `ExecutionObserver.onInterruptCleanupError` / `InterruptCleanupErrorEvent`,
  `ExecutionOperation.Stop`, `ExecutionLeaseRepository.requestStop` / `stopOf` (and `StopMark`),
  `ExecutionStopFencedError`. Not yet (1341c): `app.pause` / `unpause`, `fencedThroughToken`, `dual_paused`,
  `InterruptReason.Paused` delivery, the cleanup bound by `shutdownTimeout`.

  Store follow-up (train T3): on the lease row `stop_requested_at` and `stop_mode` (`after-step` /
  `immediate`, escalating, never lowered, never cleared) written by `requestStop(tree, mode, transition?)` in
  one transaction with the status-history row (only when the call set or escalated the mark), read by `stopOf`;
  the fenced-effect and outbound-call checks refuse a non-compensation or compensation write with
  `ExecutionStopFencedError` when `stop_mode = 'immediate'` and no cancel mark is set (else the cancel's rules);
  a Redis lease store re-pushes the stop's state on every `requestStop` (also when the database row was already
  set) and delegates the durable write to the `EXECUTION_ID_STORE` store. New contract cases:
  `execution-lease-stop.cases.ts`, `fenced-effect-stop.cases.ts`.

- **A thread's status history** (#1341, part d): every change of a thread's status is one row of
  `thread_status_transitions` — `ThreadStatusTransition` (`seq`, `fromStatus`, `toStatus`, `trigger`,
  `reason`, `actor`, `leaseToken`, `at`) — written in the very transaction of the change: a record's
  status write (`append`, `complete`, `completeIfStatus` of `ExecutionRecordRepository`) or a lease
  mark (`ExecutionLeaseRepository.requestCancel(tree, transition?)`), so a crash between the change and
  its row is impossible. `app.getStatusHistory(threadId, …tenantArgs)` (also on `TestApp`) reads it,
  oldest first. `app.cancel(threadId, { reason })` keeps its reason and `ownerId` (as `actor`) in the
  history. A repeated command and a write that leaves the status as it was add no row. The history is
  removed with its thread (`deleteIdleThreads`) and, for an application that keeps no execution history
  (`historyTtl: Ttl.None`), when its tree ends (`forgetTree`).

  Removed / changed: `ExecutionRecordRepository` gains the abstract `statusHistory(tenantId, threadId)`
  and `forgetStatusHistory(tenantId, threadId)`, and an optional `StatusContext` last argument on
  `append`, `complete` and `completeIfStatus`; `ExecutionLeaseRepository.requestCancel` takes an
  optional `NewStatusTransition`; `InMemoryExecutionRecordRepository` now has the deps `[Clock,
IdGenerator, IN_MEMORY_DATABASE]` (it shares its history with the in-memory lease store).

  Store follow-up (train T3): a table `thread_status_transitions (tenant_id, thread_id, seq, from_status,
to_status, trigger, reason, actor, lease_token, at)` keyed and indexed by `(tenant_id, thread_id, seq)`;
  the record store's three writes and the lease store's `requestCancel` write the row in their own
  transaction (reading the thread's last row for `from_status` and `seq`, writing none when the status
  is unchanged); `statusHistory` / `forgetStatusHistory`; the deletion of a thread's rows with it. New
  contract cases: `execution-record-status-history.cases.ts`, and the transition case of
  `execution-lease-cancel.cases.ts`.

- **`@HealthCheck` options are optional, `check` may be sync and takes a context, and the reasons are plain strings** (#1343): `@HealthCheck()` is valid (the name is the class name in kebab-case, `timeout` defaults to `seconds(5)`), a class needs no `implements HealthCheckHandler`, and `check(ctx?: HealthCheckContext)` may return the result synchronously; `ctx.signal` aborts when the check passes its `timeout`. `HealthCheckResult.unhealthy(reason)` and `.degraded(reason)` take the reason itself — `HealthCheckResultOptions` is removed. `JudgeVerdict.failed(reason, { metrics? })` takes the reason as its first argument (was `failed({ reason, metrics? })`).

  **`HealthReport` has `isBusy`, `isAlive` and `isReady`**: a full instance (`@Application({ executionLimits: { maxConcurrentSteps } })` with no free slot) is `isBusy` — and not `isReady` — while `status` stays what its components say; the `step-slots` component and `HealthComponentKind.StepSlots` are removed (a `Degraded` component is no longer hidden by a full queue, and a `Degraded` instance is still ready). Map a readiness probe to `report.isReady` (200, else 503) and a liveness probe to `report.isAlive`.

  **`LogLevel.Debug = "debug"`** is added next to `Info`, `Warn` and `Error`.

- **`@Observer` replaces `@Injectable` + `implements On…` on execution observers, and the 33 single-hook `On*` interfaces are removed** (#1343): an observer is `@Observer({ name?, description?, workflows?, agents?, deps? })` on a class with a method per hook; `@Application({ observers })` is the only place observers are registered, and a listed class without `@Observer` is `[observer.not-an-observer]` (a repeated name is `[observer.duplicate-name]`, a misspelled `on…` method is still `[observer.unknown-hook]`). `workflows` and `agents` pass only the events of those workflows or agents to the observer, so a hook needs no `if (event.workflow.name !== nameOf(W)) return;`; app-level events reach only observers without that filter. `ExecutionObserver` stays, with every hook optional. Removed: `OnAgentStart`, `OnAgentEnd`, `OnActionStart`, `OnActionEnd`, `OnRouterStart`, `OnRouterEnd`, `OnToolStart`, `OnToolEnd`, `OnGuardrailStart`, `OnGuardrailEnd`, `OnJudgeStart`, `OnJudgeEnd`, `OnModelStart`, `OnModelEnd`, `OnRagStart`, `OnRagEnd`, `OnChannelStart`, `OnChannelEnd`, `OnExecutionStart`, `OnExecutionEnd`, `OnExecutionError`, `OnExecutionPause`, `OnExecutionResume`, `OnExecutionRejected`, `OnExecutionLeaseTakeover`, `OnCompensationStart`, `OnCompensationEnd`, `OnFencedEffect`, `OnOutboundCall`, `OnQuorumDecided`, `OnStepHandedOver`, `OnValuesOutdated`, `OnLaunchItemsTruncated`; `AuditLogHooks`, `OBSERVER_HOOKS`, `ObserverClass`, `ObserverHook` and `HookResult` move to `@agboss/core/internal`.

  **New `onAgentRetry(event: AgentRetryEvent)`** (`agent`, `reason: AgentRetryReason` — `InvalidAnswer`, `InvalidToolInput`, `JudgeRejected` —, `attempt`, `maxAttempts`, `feedback`): one call each time an agent's own retry loop corrects itself.

  **Event fields renamed**: `ToolStartEvent` has `tool`, `agent?` (absent for a standalone tool call) and `input` (was `toolName`, `agentName`, `arguments`); `ToolEndEvent` has `tool`, `agent?` and `output` (was `update`); `JudgeStartEvent` / `JudgeEndEvent` have `judge` and `agent` (was `name`, `agentName`) and `JudgeEndEvent.output` (was `update`); every `EndEvent` (`AgentEndEvent`, `RouterEndEvent`, `RagEndEvent`, `GuardrailEndEvent`, `ActionEndEvent`, `ChannelEndEvent`) has `output` instead of `update`; `ExecutionEndEvent.output` is new (what the finish produced). Model events keep their names until #1313.

- **`name` and `description` are optional on the components that nothing stores by name; the `-kind` suffix is gone from them** (#1343): `@HealthCheck`, `@PauseListener`, `@WorkingCalendar`, `@ToolInterceptor`, `@InputGuardrail`, `@OutputGuardrail`, `@PiiPolicy`, `@Arbiter`, `@ChannelInterpreter`, `@Reranker`, `@ModelProvider` and `@Judge` take `name?` (default: the class name in kebab-case, `CrmHealthCheck` → `crm-health-check`) and `description?`. `[name.kind-suffix]` is no longer raised for them, for `@Tool` / `@McpTool`, `@A2AAgent` or `@A2AExpose` (a tool's name keeps the model-API character and length rules, `[tool.name-invalid]`, `[tool.name-too-long]`); a name that is not kebab-case is `[name.not-kebab-case]`. `@Workflow`, `@WorkflowStart`, `@WorkflowFinish`, `@Agent`, `@Action`, `@Router`, `@ChannelRole`, `@Application`, `@Budget`, `@EvalSuite` and `@Compaction` keep a required `name` ending with its kind. `NameKind` loses `Tool`, `Arbiter`, `ModelProvider`, `ReplyInterpreter`, `HealthCheck`, `PauseListener`, `WorkingCalendar`, `A2AAgent` and `A2AExpose`. Migration: nothing breaks for a name you wrote, except that a name which is not kebab-case now fails assembly; leave `name` out to take the class name.

- **`PromptValue` is gone: `prompt` is a `PromptSource`; an arbiter's `prompt` is read like any prompt** (#1347, conformance) — a bare text no longer compiles on `@Agent`, `@Router`, the guardrails, `@Memory` compaction, `@ChannelInterpreter`; write `inline("…")` or a `./x.prompt.md` path. A JavaScript caller's bare text is `[prompt.bare-text]` at assembly.

  - **Removed:** `PromptValue`; a route's `prompt` is still its own plain string.
  - **Added:** the prompt problem `[prompt.bare-text]`; `ModelArbiterOptions.prompt` is a `PromptSource`, read at assembly with the workflow's variables, and part of the prompt version.

- **`promptVariables` cascades and takes `defineEnv` references; a secret is refused** (#1347): `promptVariables: Record<string, string | EnvRef<string>>` (new type `PromptVariables`) is set on `@Application`, `@Workflow` and every prompt-bearing component (`@Agent`, `@Router`, `@InputGuardrail`, `@OutputGuardrail`, a `@Memory` compaction, `@ChannelInterpreter`); the nearest level wins. An `env(…)` reference is read once at assembly, from `createApp`'s `processEnv`; one that is unset or no text is `[prompt.invalid-variable]`. A `SecretRef` at any level is `[prompt.secret-in-instructions]`: assembly fails closed and nothing is rendered, so a secret never reaches a prompt or a model. A key a component sets that none of its prompt texts uses is `[prompt.unused-variable]` (assembly, so also `agboss check --prompts`): delete it. A model reply interpreter's rendered instructions are part of `promptVersion` and `configHash`; a workflow without one keeps its hash. Added: `PromptVariables`, `@Application({ promptVariables })`, `promptVariables` on the guardrails, `@Memory` compaction and the interpreters.

- **`promptUrls` and `ToolOptions.prompt` are gone** (#1347b): a prompt is `prompt: "./x.prompt.md"`, `inline("…")` or a list of them (`prompt: [inline("…"), "./tone.prompt.md"]`, read in order and joined with one blank line, so the rendered text and every prompt version are as with the old `prompt` + `promptUrls`). `promptUrls` is removed from `@Agent`, `@Router`, `@InputGuardrail`, `@OutputGuardrail`, `@Compaction`, `@ChannelInterpreter` and `@Tool`; `@Tool({ prompt })` (never read at run time) and `ToolMeta.prompt` are removed. The loader names a missing file as `prompt of @Agent "…"`.

### Changed — breaking for stores outside the core

- **The pause store contract v2: deadlines, notices, not-taken answers** (#935, part of #910;
  `PausedExecutionRepository`, `@agboss/core/stores`):
  - a pause keeps `expiresAt`, `expiryBound`, `remindAt`, `expiryProblem` and `boundAt`; its
    `channel` is a column/field of its own. `resolve…` is refused at or after `expiresAt` in the same
    atomic step that would record it; `cancel…` returns the closed record (`PauseRecord | undefined`,
    was `boolean`) and records `Expired` for a cancel or a tree end at or after the deadline.
  - `markSent…`, `resolve…`, `cancel…` take `recipients` (`NO_RECIPIENTS` keeps today's behaviour);
    new methods `expire…`, `closeUntaken…`, `extend…`, `remind…`, `noticeOnce…`,
    `findByTenantIdAndRootExecutionIdAndStepKey`, the scans `findPendingByExpiresAtBefore`,
    `findPendingByRemindAtBefore`, `findOpenAfter`, `findPageByTenantId`,
    `findClosedByResolvedAtBefore`, `deleteByTenantIdAndThreadIdAndRunId`, and the notices'
    `claimNoticesDue`, `ackNotice`, `retryNotice`, `setAsideNotices`, `setAsideStaleNoticesBefore`,
    `countNotices`. Every change writes its notices in the same transaction, one ordered mailbox per
    pause and receiver; `markSent…` sets `isSent` whatever the status.
  - `PauseResolution` gains `TreeEnded`, `Expired`, `DecidedOnExpiry`, `Reassigned`;
    `PauseClosedReason`, `ExpiryProblem`, `pauseKeyOf` (root) and `PauseExpiryBound`,
    `pauseClosedReasonOf`, `closedAtOf`, the notice types (`/stores`) are new. `ExecutionRecordRepository`
    gains `markPauseAnswerNotTaken` (abstract: a store of yours implements it).
  - the contract suite grows by the deadline, closer-race, notice, delivery, scan and retention
    cases (`paused-execution-*.cases.ts`) and the not-taken log cases; the SQLite store migrates a
    file written before (new `pauses` columns, new `pause_notices` table). **Migration:** pass
    `NO_RECIPIENTS` to the three methods above, read the record `cancel…` returns, implement the new
    methods and run the suite.
  - the first close of an answered pause is kept (#935 fix): `closeUntaken…` still sets `resolution`
    (`Cancelled` / `TreeEnded`) and `resolvedAt` to the untaken close, and now also sets
    `PauseRecord.closedFirst` (`{ resolution, resolvedAt }` of the answer: `Replied`, or
    `DecidedOnExpiry`), never overwriting it. The `closed` a channel is told — reason
    (`closedReasonOf`) and time (`closedAtOf`) — comes from it, so a pause told only at `markSent…`
    gets `Expired` at the deadline for an expiry-decided answer and `Answered` at the answer's time
    for a human one, as a pause sent first. **Migration:** store `closedFirst` as written. A page's
    cursor is a never-reused insertion sequence (a contract case): the SQLite `pauses` table has
    `seq INTEGER PRIMARY KEY AUTOINCREMENT` (a file written before is rebuilt, its order kept). The
    built-in in-memory and SQLite pause stores load no logic lazily (plain classes again).

- **The testing surface, reviewed** (#831, API review group 9; every name below is new in 0.1.1):
  - `@agboss/core/testing/faults` publishes the suite and the hold points only (82 symbols → 27):
    `faultSuite`, `FaultSuiteOptions`, `FaultShard`, `FaultStoreSet` (was `FaultStores`; no
    `defineFaultStores`), `FaultStoreTime`, `FaultBusinessRows`, `FaultEnvironment`,
    `FaultDatabase`, `FAULT_SCENARIOS` / `FAULT_SABOTAGE_SCENARIOS` (`FaultScenario`: id and title),
    `FaultInvariant`, `FaultInvariantError`, `FaultViolation`, `withHoldPoints`, `StoreHoldPoint`,
    `processHoldPoints` (`HoldPoints`, `HoldRequest`, `HoldPhase`, `HeldOperation`,
    `StoreAnswerLostError`), `OperationPhase`, `OperationEvent` and `reportHeldOperations({
instanceId, onOperation, onHeld })`, which returns its undo, in place of the writable
    `heldStoreSeam`. The pods, the cluster (`FaultWorld` → `FaultCluster`, internal), the gateway,
    the proxy, `ScaledClock`, `runFaultScenario` and the checkers are the suite's own;
  - `faultSuite({ storesModule })` (was `stores`, a module's path) shards itself (`shard: { index,
count } | "env"`, `AGBOSS_FAULT_SHARD=k/n`) and runs `FAULT_SABOTAGE_SCENARIOS` after the
    scenarios, each passing only when it breaks its invariant (`sabotages: false` skips them,
    visibly); its first case counts what runs, and every scenario it leaves out is a skipped case
    with its reason; `timeout` is a `Milliseconds`;
  - `storeConformance({ stores })` takes a `StoreSet` of `StoreEntry`s (were `ConformanceStores` /
    `ConformanceStore`), each built from a `StoreInstanceContext` (was `StoreSeam`); the fencing
    bundles are `FencedEffectTarget` / `OutboundCallTarget`; `InterleavingOptions.timeLimit` is a
    `Milliseconds`. A store declares its optional capabilities — `childExecutionQueue: { instance,
capabilities: [StoreCapability.WatchQueued] }`: a declared watch must pass its cases, an
    undeclared one is skipped on a store without `watchQueued` and fails on a store that has it
    (`[store-conformance.capability-not-declared]`). `VirtualClock`, `TestStoreClock` and
    `StoreCapability` come from `@agboss/core/testing/contracts` too, with `runConformanceSabotage({
root, fixtures })`, which runs a sabotage fixture in a vitest of its own and returns its cases
    (a fixture that does not load, or no case at all, rejects);
  - `@agboss/core/testing`: `leases.freeze(app)` / `leases.thaw(app)` take a `TestApp` (were
    `stall` / `resume` of any object); `testWith(App, { instances: [{ clockSkew, meterProvider }] })`
    (`TestInstanceOptions`) replaces `clockSkews` / `meterProviders`; `ClockSkew.drifting(rate)` (was
    `drift`); `callToolWithInvalidArguments` / `callToolWithTruncatedArguments` are typed like
    `callTool` (#679: a tool the agent does not list does not compile); `fence: { renewNowFails }`
    takes `boolean | Error`; `FakePaymentGateway` / `paymentGatewayChecklist` (were
    `FakeOutboundGateway` / `outboundGatewayChecklist`); `agbossVitest()` (was `agbossTest()`,
    `@agboss/core/testing/vitest`);
  - `VcrConfig.mode` is validated (#819): an unknown mode is `[vcr.unknown-mode]` before any model
    is asked, where it recorded against real models.

  **Migration:** rename as above; in a store package's fault suite pass `storesModule`, `shard:
"env"`, and drop your own shard helpers and sabotage test; give a child queue with `watchQueued`
  `capabilities: [StoreCapability.WatchQueued]`; replace `heldStoreSeam` writes with
  `reportHeldOperations`.

- **The fencing contracts' statics, paging and helpers** (#825, from the 0.1.1 API review):
  - one `static store: StoreDescriptor = { backend, leaseCheck? }` on `ExecutionLeaseRepository`,
    `FencedEffectRepository`, `OutboundCallRepository` and `A2ATaskRepository` (#824's `static
backend`) replaces `static backend`, `static leaseCheck` and `static leaseRepository`
    (`leaseCheck` absent is `LeaseCheck.Atomic`); one that is no descriptor — a backend that is no
    text, an unknown `leaseCheck`, a getter that throws — is `[application.store-descriptor-invalid]`
    at assembly, never read as undeclared or atomic; a unit runner finds a store's lease store by its
    `backend` — the runner's own, a listed one, or the core's SQLite one;
  - `findAllByTenantIdAndStatus({ tenantId, status, limit, after? })` → `OutboundCallPage { calls,
next? }`: keyset paging on an immutable order of the store's own (the core's SQLite store a
    declared `seq INTEGER PRIMARY KEY AUTOINCREMENT`, which a `VACUUM` or a restore keeps — a file
    written before is rebuilt with it), an opaque cursor, `next` absent on the last page, a limit
    that is no whole number from 1 a `RangeError` — the new conformance cases (`paged listing by
status`) fail a store that pages by an offset, names its cursor by a row that may be removed or
    takes any limit;
  - `checkedEffectName` / `checkedBusinessKey` → `assertEffectName` / `assertBusinessKey`;
    `fingerprintErrorOf` beside them, and `replayedFromOf` matches the previous idempotency key's
    fingerprint during a rotation (a store passes the row's facts as before); keys are made with
    `effectKeyForTesting(fields, changes?)` (a key is not spread: `effectKeyForTesting(key, { token })`);
    `markCompleted` / `markFailed`'s parameter is `attemptOwner`; the core's
    fencing stores take `Pick<StoreClock, "now">`.
    **Migration:** `static store = { backend: "postgres" }` in place of the three statics; page
    `findAllByTenantIdAndStatus`; `OutboundCallLeaseState.LeaseClosed` for `Superseded`.

- **The testing surface no longer passes what it did not check** (#799) — five fail-open defaults
  of the store author's suites:
  - a fault store set declares the time its fencing stores decide by, `FaultStoreSet.storeTime:
FaultStoreTime.Database | FaultStoreTime.Host` (required; `@agboss/core/testing/faults`), and
    the `linearizable` invariant reads the run's history on it — at 1 on a database's own clock,
    at the pods' `timeScale` on the host's. `FaultScenarioOptions.storeTimeScale` is removed: a
    database-clock set run at `timeScale: 5` without it was read five times too fast. A set without
    the field does not start its pods (`[fault-suite.store-time]`, `FaultStoreTimeError`);
  - `ragConnectorContract` reranks under `RerankFailurePolicy.FailStep`: a reranker that throws or
    returns a passage that is no candidate fails the cases, where the fallback to the retrieval's
    order passed them;
  - `storeConformance`'s explorer: `interleavings: false` shows `interleavings (<name>)` with one
    skipped case; a `depth`, `walks` or `walkDepth` that is not a whole number of at least 1 (`walks: 0`, a
    negative depth, a fraction), a seed not whole, a `timeLimit` not positive or an unknown key is refused, `[store-conformance.invalid-interleavings]`; a set with
    a fenced-effect or outbound-call store explored below depth 4, 20 walks of 16 steps — or not at
    all — fails `store set (<name>)`'s case `explores its fencing stores at least at the floor …`
    (`[store-conformance.interleavings-below-floor]`);
  - `store set (<name>)` lists every contract the set does not claim as a skipped case, `does not
claim stores.<key>`; the child queue's two watch cases are skipped, with the reason, for a store
    without `watchQueued` — they passed — and fail for one with it on one instance only;
  - `paymentGatewayChecklist`'s `isPassed` means every requirement was probed and passed: G3
    skipped for lack of a clock is no longer a pass, and G5 passes only when the same amount
    under a fresh key goes through after the refusal — a gateway that is down refuses everything.

  **Migration:** add `storeTime` to your `faultStores` (`FaultStoreTime.Database` for a store that
  reads its database's clock — PostgreSQL, MongoDB —, `FaultStoreTime.Host` for one on the process's
  clock) and drop `storeTimeScale`; explore a fencing set at least at the floor; read a checklist
  report's `results` for what was skipped.

- **A pause record stores its `kind` and names its `step`** (#801) — `PauseRecord.kind: PauseKind`
  is written by the step that pauses and kept as written; `isQuestionPause` reads it, and a store no
  longer tells a question from an approval by `component?.kind`. `PauseRecord.agent` is `step`. The
  paused-execution contract checks it (`a pause's kind is kept as written — never inferred from its
component`: a question with no component, an approval whose component reads as a question); a store
  that drops `kind` and infers it fails that case. The SQLite store rewrites a row written before at
  open (`agent` → `step`; `kind` `question` for a question role's component, `approval` otherwise) —
  a file opened by 0.1.1 is not read by 0.1.0 again. A `kind` other than the two throws when read,
  never taken for an approval; `questionAskOf` (a store's read-back of a question's ask) throws on
  anything but an object.
  **Migration:** a pause store of your own persists both fields (agbossjs/postgres: migration
  `0024`; agbossjs/mongodb reads a record written before by the same rule).

- **A lease store keeps every execution id handed out** (#591) — `ExecutionLeaseRepository` has a
  new abstract `claimExecutionId({ executionId, tenantId }): Promise<boolean>`: one atomic
  insert-if-absent by the id alone (across tenants: a step's idempotency key and the key an
  outbound call sends with no business key carry no tenant), `true` for a new id, `false` for one
  any execution ever had; never removed. The lease contract checks it (`an execution's identity`:
  once, across tenants, a race of eight claims on two instances with one winner, exact comparison,
  kept after the lease is released or finished). The SQLite store's `execution_ids` table is filled
  on a file of an older version, with its first new id, from `execution_leases` and (#638) from
  `outbound_calls` — the executions that made a call, a `ParentInstance` child's too: its step-keyed
  key reached the other system, which would answer a new execution of that id with the old call's
  response. **Migration:** a lease store of your own implements the method on its lease backend, its
  ids of before from its leases and its outbound calls (agbossjs/postgres: migrations `0018`, `0019`).

- **An opted-out store is never conformant for fencing** (#543) — `storeConformance` (and
  `fencedEffectContract` / `outboundCallContract`, `{ acceptWithoutDoubleChargeProtection }`) fails
  every fencing case of a store that declares `LeaseCheck.WithoutDoubleChargeProtection`
  (`[store-conformance.opted-out-store]`) unless the call says
  `acceptWithoutDoubleChargeProtection: true`; then those cases are skipped — never passed — with
  "store opted out of the lease check: no double-charge protection", every other case runs, and the
  set shows `gives NO double-charge protection for fenced effects | outbound calls`; a fencing
  contract run on its own with the flag shows `gives NO double-charge protection: its store opted
out of the lease check (acceptWithoutDoubleChargeProtection)` in its own suite — passing for an
  opted-out store, failing (`[store-conformance.opt-out-not-declared]`) for one that does not opt
  out —, so a report that hides skipped cases still says it (#543 acceptance). Before, an
  atomic store with the flag on passed every case and an honest one could pass none. The start's
  `[application.lease-check-not-atomic]` links Wiki → Your-own-store. **Migration:** a set with an
  opted-out store adds `acceptWithoutDoubleChargeProtection: true`.

- **One transactional backend, checked at assembly** (#526) — `ExecutionLeaseRepository`,
  `FencedEffectRepository` and `OutboundCallRepository` declare `static store = { backend }` (#825; `"in-memory"`,
  `"sqlite"`; `"postgres"`, `"postgres:billing"` for a store of your own): a listed fenced-effect or
  outbound-call store and the application's lease store must declare the same one —
  `[application.store-backend-mismatch]` names both classes and backends, a store that declares none
  fails `[application.store-backend-undeclared]` (it used to be skipped). The explicit opt-out
  `static store = { backend, leaseCheck: LeaseCheck.WithoutDoubleChargeProtection }` is not checked and warns
  `[application.lease-check-not-atomic]` (an error under `agboss check --strict`). Rate limits, the
  child queue and the lease log may be on any backend. `[application.fenced-effect-lease-store]` is
  gone; unit runners find a store's lease store by its backend (#825). **Migration:** add
  `static override readonly store: StoreDescriptor = { backend: "<your backend>" }` to your lease,
  fenced-effect and outbound-call stores.

- **A lease is over at its expiry, for its holder too** (#534) — a lease is live while
  `expiresAt > now`, and only then: at `now >= expiresAt` `renew` (held or yielded) and `yield` are
  `undefined`, `reclaim` is `undefined`, `fence.renewNow()` loses the lease and every fenced write and
  outbound-call write under it is `ExecutionFencedError` — whether another instance took it or not;
  the holder takes its tree again only by `acquire`, at a new epoch, a takeover from itself. The
  in-memory and SQLite stores renewed a lease past its expiry when nobody had taken it, PostgreSQL
  refused it (except at the exact instant); every store now draws the same line as `acquire`,
  `leaseStateOf` and the fence checks. New contract cases at `expiresAt − 1 ms`, exactly at it and
  `+ 1 ms` for `renew`, `yield`, `reclaim`, the framework's `renewNow()` and renewal, a fenced
  write, an outbound call's intent and `leaseStateOf`; the cases "a lease renewed exactly at expiry,
  not taken meanwhile, is kept" and "a yielded lease reclaimed exactly at its expiry…" are gone.
  **Migration:** a store of your own matches `expires_at > now` (not `>=`, not holder and epoch only)
  in `renew`, `yield` and `reclaim`. In tests, one `clock.advance` of a whole lease (30 s) or more is
  a holder frozen past its expiry, so its lease is lost even when no one took it: to let time pass
  for a live holder, advance in steps shorter than the lease (`seconds(10)`).
  `ExecutionLeaseLostError`'s message no longer says another instance took the lease (#551): since
  #534 a renewal or a reclaim at the expiry is refused whether or not one did, so it says the lease
  is over — expired, or taken — and that the next take continues the execution. Nor do the other
  ways a lease ends (#567): a fenced write the core's stores refuse for an expired, released or
  missing lease (`ExecutionFencedError`, the same token seen) says the lease is over, not "another
  instance holds the lease" — only a newer token seen names a newer take and its holder — and a
  holder whose lease ran out here with no renewal confirmed (frozen, or its store not answering)
  says the next take continues, not "another instance continues". Fields and codes unchanged. An
  execution `app.close()` interrupts at its shutdown timeout (`ApplicationStoppingError`, #582)
  says it stays running and the next take of its lease continues it — another instance, or this
  application once it starts again — not "another instance continues it".

- **The store's time decides a lease's expiry; the holder fences itself on elapsed time** (#533) —
  instances whose wall clocks disagree no longer disagree on when a lease ends.
  `ExecutionLease.remaining` (new, required) is the time the store says the lease has left;
  `ExecutionLeaseRepository.renew` answers it (`Promise<Milliseconds | undefined>`, `undefined` once
  the lease is over) instead of `true` / `false`, and `acquire` and `reclaim` return it on the lease.
  The holder trusts its lease until `sentAt + remaining − LEASE_SAFETY_MARGIN` (1 s), `sentAt` its
  time when it sent the request, counted on its monotonic clock (`Clock.monotonicNow()`, new:
  `performance.now()` unless a clock overrides it) and on its wall clock, the earlier ending it — an
  offset moves neither, a step back is bounded by the monotonic count, a step forward or a host
  suspend by the wall count; a `remaining` that is not a finite number ≥ 0 is 0 (the holder fails
  closed), one above the lease asked for is that lease; the margin covers
  the drift of the holder's and the store's clocks over one lease, ≤ 1 s / 30 s together. The
  framework's renewal now reaches the store with 19 s of trust left (9 s after a failed one), and an
  outbound call's `send` starts only while the holder's fence holds. `StoreClock` (new; `TestStoreClock` in `@agboss/core/testing`) is the time a
  store decides by: a networked store's database time in production, the host's clock for in-memory
  and SQLite — and in `testWith` and the contract suites the test's clock, unskewed, injected through
  the seam (`StoreInstanceContext.storeClock`). `testWith(App, { instances: [{}, {
clockSkew: ClockSkew.ahead(seconds(300)) }] })` (new) skews an instance's clock — wall time, monotonic time and
  sleeps — over the test's. New contract cases run on real time with the other instance's clock off
  by ± lease/2, ± lease and ± 10 × lease: a store that decides by the caller's clock fails them.
  **Migration:** return `remaining` (`remainingOf(expiresAt, now)`, both on the store's clock) from
  `acquire`, `renew` and `reclaim`; a networked store compares and writes `expires_at` with its
  database's time inside each statement (PostgreSQL `clock_timestamp()`) unless
  `StoreClock.source` is not `StoreTimeSource.Database` (a test's clock), and builds from `seam.storeClock` in its
  contract target. A test that expected a holder to trust its lease for the full 30 s counts 29 s.

- **The rules of a fenced key are exported** (#526) — `checkedEffectName`, `replayedFromOf` (a row's
  `null`s taken, a stored step checked: `StoredKeyFacts`), `storedKeyFactsOf`, `effectKeyIdentityOf`
  and `pendingOutboundCallOf` from `@agboss/core`, so a store outside the core keeps no copy of them.
  `FencedEffectStoreMismatchError` and `FencedEffectResultTooLargeError` moved modules (still exported
  from the root).

- **A store's connection need not be listed** (#526, found by agbossjs/postgres#8) — with
  `OutboundCalls`, or a component that injects a store's own class, an unlisted `SqliteConnection` or
  `PostgresConnection` no longer fails assembly with `"…Connection" is not registered`: the workflow
  graph check takes an unlisted class under an infrastructure implementation as its own registration,
  as the container creates it.

- **`storeConformance`** (#526) in `@agboss/core/testing/contracts` — one call runs every contract a
  store set claims (`stores: { executionLease, fencedEffect, outboundCall, executionLeaseEvent, … }`)
  and the `store set (<name>)` cases (each fencing store declares its `static store` backend, one with its
  lease store's); a set with a lease store that leaves a fencing contract out throws
  `StoreConformanceError` unless `without` says it has none. New contract cases, which a store
  outside the core must pass: every lease-log row kind and #508 field read back as it was, a
  fenced-effect key built by hand with an invalid name refused (`InvalidFencedEffectNameError`, also
  for an empty name, which was a `TypeError`), and a zombie's write racing the new holder's leaving
  one business row. The Wiki's [Your own store](https://github.com/agbossjs/agboss/wiki/Your-own-store)
  page: what each contract must make atomic, recipes for SQL, MongoDB, Redis, DynamoDB and Cassandra.

- **The ledger's entries are pruned, and a write of one it may have pruned is refused** (#771) —
  every tallied spend is an entry under its `ledgerId` (#727), dated by its `madeAt`.
  `CostLedgerRepository` has a new abstract `deleteByMadeAtBefore(cutoff: Date)` (#817: the house
  verb `deleteBy<Field>Before`): it raises the store's pruning mark to `cutoff` (never lowers it) and
  removes the entries made before it, atomically against a save; the recovery sweep calls it every
  look with `now − @Application({ retention: { costLedgerEntries } })` (default `hours(24)`, above the
  lease — `[application.retention-invalid]`). `saveAll` refuses an entry made before the mark
  that it does not hold — `CostLedgerEntryExpiredError` (`cost-ledger.entry-expired`), nothing of
  the save added — so a lost answer retried after its entry was pruned is never counted twice (the
  pass's reads fail with it); one retried within the retention counts once, as before. The
  `costLedgerContract` checks the prune, the refusal, the mark that never goes back (to the
  millisecond, #817) and saves racing a prune. **Migration:** a ledger of your own keeps each
  entry's `madeAt` and a pruning mark read with the insert; the SQLite store dates the entries of a
  #727 file "never" (agbossjs/postgres: migration `0023`; agbossjs/mongodb: `madeAt` on
  `agboss_cost_entries`).

- **A ledger saves ledger entries only** (#817) — `CostLedgerRepository.saveAll(counters, entries:
readonly LedgerEntry[])`: a `LedgerEntry` is a `UsageRecord` with its `ledgerId`, its `madeAt:
Date` and its `costUsd: Usd`, so a record without an identity — which the contract before added on
  every save, a retry counted again — does not compile, and a JS caller's (or a cast's) is refused
  at run time: `CostLedgerEntryInvalidError` (`cost-ledger.entry-invalid`: `index`, `reason`),
  nothing added, by `assertLedgerEntries(entries)` — what every store calls first; a prune's cutoff
  that is no valid `Date` likewise: `CostLedgerCutoffInvalidError` (`cost-ledger.cutoff-invalid`:
  `reason`, #869), nothing pruned, by `assertLedgerCutoff(cutoff)`. The core saves
  every spend as an entry, a step's end and an evaluation's judge calls too. The store helpers take
  and give `Date`: `unrecordedEntriesOf(entries, isNew: (ledgerId, madeAt: Date) => boolean)` (was
  `newEntriesOf`, its callback given ms) and `expiredEntriesOf(entries, prunedBefore: Date |
undefined, isHeld)`, now exported (the half that refuses); both in the root for now. New contract
  cases: anything but an entry refused before anything is added (with counters or none), the mark
  kept to the millisecond, a prune whose cutoff is no valid `Date` refused with the mark where it was
  (each with a naive store that fails it). **Migration:** a ledger of your own takes
  `readonly LedgerEntry[]`, calls `assertLedgerEntries` first, renames `deleteEntriesByMadeAtBefore`
  to `deleteByMadeAtBefore` and `newEntriesOf` to `unrecordedEntriesOf` (its callback's `madeAt` a
  `Date`); the stored tables are unchanged.

- **`ChildExecutionQueueRepository.countByStatus()`** (#485) — a new abstract method: one read of
  the queue's `ChildExecutionQueueCounts { queued, running, oldestQueuedAt? }`, which the cluster
  gauges of the autoscaling metrics read once per collection. **Migration:** a child queue of your
  own answers it in one query (agbossjs/postgres, agbossjs/mongodb and agbossjs/redis do).

### Changed

- **Federation pairs by skill; a foreign `@A2AAgent` is listed, not compared** (#812): `agboss check
--federation`, the Hub CLI and `describe --json` pair an `@A2AAgent`'s `(target.application,
target.skill)` with an export `skill` (the exported start's name) — `application.contracts.exports[]`
  of an A2A export has `skill` where it had `start`, `imports[].target.skill` where it had `start`.
  An `@A2AAgent` without `target.application` (a foreign A2A agent, typed or not) is listed in
  `imports` with `foreign: true` (`target: null`; `input` / `output` `null` when untyped) and skipped
  by `check --federation`, which never reports `[federation.missing-target]` for it; every other
  import has `foreign: false`. A snapshot saved by 0.1.0 (`start`, no `foreign`) is still read.
  Migration: a tool that reads `describe --json` reads `skill` and `foreign`; re-save the
  checked-in snapshots (`agboss describe --json > snapshots/<app>.json`).

- **Cancel is a hard fence for effects** (#909): a cancel request is written to the store first (`ExecutionLeaseRepository.requestCancel(tree)`, a new abstract method every lease store implements), and once it is durable no fenced effect starts or commits and no outbound call is recorded, intended or sent for that tree, compensations included: the write throws `ExecutionCancelFencedError` (code `execution.cancelled.fenced`, an `ExecutionCancelledError`). A send already claimed may still be answered and recorded. A local `app.cancel` resolves only once the mark is durable and may reject on a store error. Migration: a custom `ExecutionLeaseRepository` adds `requestCancel`, and a custom fenced-effect or outbound-call store checks the mark with `cancelTreeOf(key)` (both from `@agboss/core/stores`); the conformance suites carry the cases.

- **A marked thread's latest checkpoint is one indexed read** (#962, from the tails audit of #682):
  after the host's clock stepped back, the checkpointer reads a thread's latest by `(step, id)`, and
  listed and sorted the whole namespace to do it, on every read for the thread's life. A checkpoint
  saver can now have the optional `latestByStep(config)` (`LatestByStepCheckpointSaver`,
  `@agboss/core/stores`; contract `StoreCapability.LatestByStep`, passed with
  `checkpointSaverContract`): the checkpoint of a thread's namespace with the greatest
  `metadata.step`, ties by the greatest `checkpoint_id` by code point, a missing step counting as -2.
  The in-memory default and `SqliteCheckpointSaver` have it (SQLite: a VIRTUAL generated `step` column and an index on it, made
  when the file is opened, #1035); a saver without it keeps the
  scan, correct and slow. On 10 000 checkpoints a read went from 26 ms (in memory) and 120 ms
  (SQLite) to under 0.1 ms. The scan's tie order is now by code point, as every store's index.

- **Changelog entries are fragments** (#981): a PR adds `changes/<issue>-<slug>.md` instead of
  editing `CHANGELOG.md`, and `scripts/changelog-assemble.mjs` folds them into the release section
  (`changes/README.md`). CI fails a PR that edits `CHANGELOG.md` unless its branch is `release/*`.
  Nothing for an application using the package.

- **A store error whose outcome is unknown hands the tree over, as a timeout does** (#1017): a store call can fail after its write reached the database — a COMMIT applied, then the connection reset — and until now that surfaced as an ordinary store error: the step failed, and `.onError` and the undo of earlier steps ran for an order whose charge had committed. A store that finds such an error now throws `StoreOutcomeUnknownError` (`source: StoreOutcomeSource.Transport`), and under a lease the framework hands the tree over exactly as for a timeout: the lease is abandoned, nothing is undone, no failed record is written, and the next holder reconciles (the fenced effect's row is replayed, a pending outbound intent is reconciled, the latest checkpoint is resumed). Unleased, the error passes through as it is; an error whose outcome is known (nothing was sent, or the database refused the statement) still fails as before. The SQLite stores classify their own: a COMMIT that fails with anything but `SQLITE_BUSY` or `SQLITE_CONSTRAINT` (the transaction stays open, nothing was applied), and a single write outside a transaction that fails with an I/O error, are of unknown outcome; the in-memory stores have nothing to classify. A new log code, `store.outcome-unknown`, says which call was read that way, and a store method that throws it synchronously (not `async`) is handed over like one that rejects. For store authors: `fencedEffectContract` gains a case (the effect's work throws `StoreOutcomeUnknownError`: it must reach the caller as it is, the effect rolled back), and the fault suite gains scenario 23 and its sabotage; a store set over TCP gets the lost answer from `DatabaseProxy.dropAfter`. The PostgreSQL, MongoDB and Redis packages classify their transport errors in their own releases.

- **An upgrade that changes a store schema is stop → migrate → deploy; a SQLite file knows its version** (#1104): there is no rolling upgrade across a schema change in 0.1.x
  ([ADR-0034](https://github.com/agbossjs/agboss/wiki/ADR-0034-Schema-upgrades-stop-the-old-version-first)).
  A SQLite file is stamped with its schema version (table `agboss_schema`); a build that finds a stamp
  above its own refuses the file at open with `SqliteSchemaTooNewError` (`sqlite.schema-too-new`),
  before it writes a row, as the PostgreSQL and MongoDB stores do. A file with no stamp is a 0.1.0 file
  and is migrated and stamped. The published 0.1.0 never reads the stamp, so stop its processes before
  upgrading. The pause `channel` is filled at every open, and a page filtered by channel finds a pause
  that an older process wrote without it. The Wiki pages on upgrading, Running on PostgreSQL, MongoDB and
  Kubernetes say stop → migrate → deploy and restrict the `pre-upgrade` / `PreSync` hook examples to
  upgrades without a schema change. Migration: before upgrading a SQLite file, stop every process still
  on 0.1.0.

- **A child workflow is masked by its chain's PII policies** (#1150): the application's, the root's,
  every ancestor's and its own `@Workflow({ piiPolicies })` mask its models (agents, routers,
  rerankers, reply interpreters, compactions) and everything observed of it — spans, logs, events,
  its part of `result.record` and of the kept history, its outbound calls and pause notices — on its
  parent's instance or any other (a queued child's launch carries its chain's policy names; a name
  the worker does not know fails the child). This replaces #120 AC11, under which a value a parent
  masked reached its child's models and traces as it is. `excludePiiPolicies` on an agent or a router
  may name an ancestor's policy, and the new `@Workflow({ excludePiiPolicies })` removes one at a
  child's models — never at observability. Assembly checks exclusions and `[pii.conflicting-rules]`
  on every static way into a child; `agboss describe` (`pii chains`) and the start log show each
  way's sets. Also fixed: an `AnyInstance` child's spans were masked by its root's policies only, a
  root's `result.record` and history masked its children by the root's only, a child's start and end
  events went through its parent's mask, and its outbound calls and pause notices through its own
  only. Migration: Wiki → Upgrading-to-0.1.1.

- **Scenario 23 is true of a store whose client retries a commit** (#1188, #1017) — MongoDB's
  `commitTransaction` is idempotent per transaction, so after one reset after the COMMIT its retry
  learns the real outcome and nothing is unknown: the scenario asked for a hand-over that such a store
  rightly never makes. A store set may declare `FaultStoreSet.resolvesCommitByRetry: true` (optional,
  `false` by default: PostgreSQL and SQLite are unchanged). On it scenario 23 asks that the charge
  lands once on the pod that made it, with no hand-over, and the new scenario 23b —
  `DatabaseProxy.dropAfterRepeated` cuts the answer of the retry too — is the truly unknown commit: the
  holder hands over, the other pod replays the row, one charge; its sabotage (the classifier off) must
  fail `no-undo-on-hand-over`. Sets that do not declare it skip 23b. A sabotage that cannot run on a
  set is now a skipped case, as a scenario is.

- **`ExecutionIdStore` (the type of `EXECUTION_ID_STORE`) now includes `requestCancel` and
  `isCancelRequested` beside `claimExecutionId`** (#1198). A coordination lease store
  (`RedisExecutionLeaseRepository`) hands the tree's cancel mark to the durable store under that token
  (#1117), and a store without those methods now fails at compile time instead of at construction. Every
  durable lease store already has them: the change is additive for `PostgresExecutionLeaseRepository`,
  `MongoExecutionLeaseRepository` and `SqliteExecutionLeaseRepository`.

- **The unit project's default test and hook timeout is 20 s** (#1225): 5 s only caught a slow machine
  (ordinary cases ran 5-11 s in a loaded full gate and failed, eight files at a time), while 20 s still
  catches a hang. A test that asserts a timing keeps its own tighter bound. The fault project and the
  mutation configs are unchanged.

- **A quorum join undoes the branches it went on without** (#1281b): an undoable `@Action` branch that
  completed yet was not counted — an `@Arbiter` refused it, it belonged to a losing `.onGroup`, or it finished
  after the quorum was decided — is undone at the join, once, by its compensation key, before the winning path
  continues (`CompensationReason.QuorumExcluded`; `CompensationEntry.branchIndex` names the branch). A branch that
  never completed has no entry, so nothing is undone for it; counted branches stay open until their committer or
  a finish. A quorum that is not reached (`QuorumNotReachedError`) now undoes every completed undoable branch
  like a failed join does (`JoinFailed`), notifies the branches' pauses, and starts `.onError` with the settled
  answers as `optional(…)`.

- **A failed step's `.onError` undoes what its children held first** (#1281, D8, DSL review 10). When a plain step of a parent fails and an `.onError` edge takes the error, the runtime — before the side path's first node — undoes every open entry its finished children left to this execution (`CompensationReason.StepFailed`): newest first by the tree's durable order, each in its child's own workflow and container, as a failed join does, once across takeovers (the same marks). The parent's own entries stay the side path's to undo (`[flow.uncompensated-action]`), and a child the side path launches commits normally. Before, the side path's finish committed the child's reservations, though the side path cannot name a child's own undo. An undo that fails ends the execution with `CompensationFailedError`, never taken by a side path.

- **Arbiter answers of every target kind, and a rule for `model` without `ArbiterModel`** (#1283b). A text
  `@Agent` (no `output`) gives `@Arbitrate(…)` its reply as a `WorkflowFinishTextDto`: `answer instanceof
WorkflowFinishTextDto` and `Metadata.createdBy(answer)` hold at run time and in `testUnit`, and
  `ArbiterAnswerOf<TextAgent>` is `WorkflowFinishTextDto` rather than a refused `NoAnswerToJudge`. An
  `@ExternalTask` target answers its output DTO and a `@Workflow` target its finishes' output, both typed.
  New assembly rule `[arbiter.model-without-arbiter-model]`: a code `@Arbiter` that names `model` or
  `modelProvider` without `ArbiterModel` in `deps` (past the types, from plain JS or parsed options).

- **A tool call is checked before anyone is asked about it** (#1295c): the call's arguments are checked
  against the tool's input, then searched by the PII policies, then given to the tool interceptors'
  `beforeAnyTool` and `@BeforeTool` hooks — all of it before the `@ToolApproval` pause, before
  `onToolStart` and before the stream's `ToolCall` event. A call that does not pass (invalid input, a PII
  block rule, a hook's `reply` or `block`, a hook that fails, a rewrite that is no input of the tool or holds
  a blocked value) never pauses and never runs its tool. The approver sees the arguments as the hooks left
  them, masked by the PII policies; an `allow({ input })` rewrite is what is approved and what runs. What was
  decided is kept by call id in the loop's new `prepared` channel, so a resume or a restart at the approval
  reuses it: no hook is run again and nothing is masked again. An approver's `overrideArguments` are
  arguments nobody checked: they go through the same checks once more after the decision. The spend and the
  step counts are unchanged; a call with invalid arguments no longer meets `beforeAnyTool`.

- **A federation snapshot written before 0.1.1 is refused by name** (#1320): `agboss check --federation` and the hub, handed a `describe --json` file that still has an export's `expose`, an `@A2AAgent` import's `price` or an MCP import's `target.expose`, say it was written by agboss before 0.1.1 and to re-run `agboss describe --json` (0.1.1 renamed `expose` to `endpoint` and `price` to `costPerCall`), instead of a schema message about a missing field.

- **`agboss check`, `describe` and the types need no variable and no key; `--strict` verifies the variables** (#1324, part b CLI) — every command that builds the application takes `--profile <list>` (`--env` is gone from every command, help text and template; `generate eval-case` takes it too), and `studio`, `replay`, `golden`, `eval score` and `compare` resolve `defineEnv` with the profile's `configureEnv` values, as `createApp` does. The report of `agboss check` lists the process variables of every `defineEnv` reference the application reads, the `deps: [appEnv]` of its agents, tools and services included ("the application needs N process variables:", `not set` where they are), and checks every profile of `src/config/` schema-only, the inactive ones too (`[profile.invalid]`). `agboss check --strict` fails with `[environment.missing-variable]` on a required variable the process does not set (a secret's only together with `--models`), a set variable its reference cannot read `[environment.invalid-value]`, a variable the profile's `configureEnv` gives counts as set. The check and `describe` build the tools with a placeholder for an unset required value (empty text, 0, false, a zero of its own type for `env.number` / `duration` / `ttl` / `bytes` / `usd`) and an unresolved secret — only these two commands, every other path fails on an unset variable; a component that cannot be built on placeholders is `[environment.placeholder-failed]`; no output, error or JSON report of either carries a value.

- **`[storage.secret-shared]` covers the whole application** (#1324, B1b) — the variable of a `@DatabaseStorage`'s `piiSecret`, `previousPiiSecret`, `idempotencySecret` or `previousIdempotencySecret` may not be read by anything else the application holds: a model provider's `apiKey`, the `@Mesh` `signingKey`, a PII policy's key or any other `secret(…)` / `env(…)` of a component, driver or `deps: [appEnv]`. Rotating a provider's or the mesh's key never changes every stored token or fingerprint. Two model providers on one key are fine. The fault suite's `FaultStorage` gains `cluster?: DriverSettings`: the pod then declares a `@ClusterStorage` with those settings, for a store set whose coordination stores (Redis) are on another backend than its database (SQLite).

- **A call that cannot be accounted is `ConfigError.ModelCost`** (#1325b): a model call with no reported cost and no price, a fallback with neither, and tokens that price at no amount throw `ConfigError.ModelCost` (`config.model-cost`, facts `model` and `field`) instead of the broad `ConfigError.Component`; the router's and the reranker's recording of a paid call that cannot be priced, and the partial-usage record of a failed call, catch exactly it. A tool's invalid cost stays a `ConfigError.Component`.

- **`StoreError.SchemaTooNew` carries `applied`, `expected` and `store`** (#1325b): the schema version the data is at, the newest this build knows and which store refused (`sqlite`, `postgres`, …), as typed optional facts — `error.applied` instead of a look into `details` (they are still there). `isStoreOutcomeUnknown(error)` and the `StoreOutcomeUnknown` type are exported by `@agboss/core/stores` as well as `@agboss/core`.

- **`npm run check` fails a `Stryker disable` that hides more than one mutant** (#1353, #619): `scripts/stryker-disables.mjs` (run by `check:suppressions`, on the `@stryker-mutator/instrumenter` Stryker itself uses, under a second) accepts only `// Stryker disable next-line <Mutator>: <reason>` — no `disable all`, no range, no `restore` — and only when exactly one mutant sits on the next line; a file's ignored mutants must be its disables. The A2A file path, the A2A task store's pages and keys, the client's transport and echo, the server's admission, the held lease and the clock were rewritten so each disable left hides one equivalent mutant, and each mutant it used to hide that was not equivalent is killed by a test. No allowlist; no behaviour changes; no migration.

- **The `assembly-rules` mutation shard is split in five** (#1356): its cold run on CI hit the 4 h limit of a job and never produced a report. Its files now run as `assembly-rules` (the application's rule list and limits, the count limits, a question's deadline and working time, a tool's expiry), `assembly-flow` (a flow's step and concurrency limits), `assembly-infra` (a provider's mode, the health check, the storage assembly, the tenant gate) `assembly-options` (the rule that refuses an option a decorator does not take) and `assembly-option-lists` (the key lists of the decorators' options), balanced by mutant count; every file is still mutated whole and exactly once, and the break threshold stays at 100 %.

- **The last equivalent mutants of the budget and `@Rag` shards are gone by rewrite** (#1356): `budgetOf` and `overlaidBudget` answer a missing class as they answer a class that is no budget, so the budget a workflow attaches is read in one expression (`overlaidAttachedOf`) with no `=== undefined` branch beside it, and the `@Rag` classes a tool injects are found by `componentOf` alone. Behaviour is unchanged. No migration.

- **The money, fence and cancel rules the completeness test hid are mutated** (#1356): the cancel fence of the in-memory and SQLite stores and the lease table's schema (`cancel-stores`), which visits the budgets check, a child's own spend and its failure, the router's spend counted at the call, the ledger ids of lost passes and the spend a failure carries (`money-runtime`), and what a call across the mesh is charged (`mesh-charge`) are three new Stryker shards at 100 %. `tests/docs/non-sharded-src.ts` names each remaining file with a reason that is its own, and says so when the file holds a rule that only the end-to-end runs test.

- **The `a2a-server` and `a2a-tasks` mutation shards are killed by real tests** (#1356): the A2A server, its MCP HTTP listener and the mesh's HTTP gate now catch their mutants with tests that assert exact HTTP statuses, codes and fixed texts, the owner a request acts as, the sessions' caps and their idle clock, the mesh's assembly rules (every number's edge, the replay window, the peers), what a signed request leaves in the replay store and until when, and where a task is from a record that says a stop or an answer with no result. Equivalent mutants were removed by rewrites that behave as before (an absent owner read through one helper, a recorded error's code read as it is because it already carries `internal`, the sessions' idle clock on `Clock.sleep` directly, a body's JSON read as `{ isJson, value }`, the MCP listener's failure answer in `mcp-http-failure.ts`, one unqualified predicate for the SQLite sweep's two deletes). No behaviour of the framework changes. No migration.

- **The cancel, lost-lease and fence modules are mutated at 100 %** (#1356): the new `cancel` shard of
  `packages/agboss/stryker.config.mjs` mutates the cancel of a thread and of a resting tree (its durable mark, a paused tree's
  undo and end, the sweep of a request that died half way, a request on another instance) and what a lease reports and
  releases when it is lost; the `fenced-reach` shard mutates the fenced effects a component injects (#890), the execution's
  fence a step reads and the components that reach a writer under business keys. No behaviour changes. No migration.

- **The `cancel` mutation shard is at 100 %** (#1356): the stop, pause and unpause of a thread (`app.stop`, `app.pause`,
  `app.unpause`), the request a tree's keys and lease row keep, the holder's watch over it, the tree an operator's pause froze
  and the errors of a stop, a pause and a lost lease have unit tests that pin what each does — what is admitted and refused
  first, what is written for which tree, which error ends the run. The shard runs them through its own vitest config
  (`vitest.mutation-cancel.config.ts`). No behaviour changes. No migration.

- **The `files-pii` mutation shard is killed by real tests** (#1356): the files for models and the PII key hierarchy now catch their mutants with tests that assert the file policy's problems word for word (sizes, count, timeout, media types, origins, pool, ttl), the ttl and pool a narrower policy may have, a profile's overlay of a policy, the inline cap's edges and its largest-first order, the size a refusal reports, what an offloaded file is saved with, how deep a payload is walked and what a failed new run cleans up, which targets the image redactor accepts and under which caller its failed calls are billed, which provider is "the same" for the redaction values (headers, base URL variables, dialect, request fields, unknown uses), the key a stored output's tokens are made under and the class an item of several is masked as, the keys a rotating policy set hashes under, and the digest of a redacted copy kept in the cache. Equivalent mutants were removed by rewrites that behave as before (the inline cap reads each file's text and size once, a claimed digest is compared to the bytes' own without a second pattern, a token's free prefix is one no other value holds, the request fields' keys are sorted by the default order, a narrower policy that is none exceeds nothing without its own guard). No behaviour of the framework changes. No migration.

- **More mutation shards of money, budgets and the ledger are killed by real tests** (#1356): the `budget-flow`, `spend`, `ledger-retention` and the files of `stream` that account for a call that failed mid-way (#1399) now catch their mutants with tests that assert exact amounts, records, messages and error fields — the arbiters of a branch and the visit's interrupt bounds, a profile's overlay of budgets and the rules of attached budgets, a budget's limits and the cap a spend has reached, the cost report, the idle-thread sweep and the audit rows that go with it, a `@Rag`'s scope and reranker, and the spend of a stream that was cut. Equivalent mutants were removed by rewrites that behave as before (one lookup instead of two for an arbiter, an absent cap read as `Infinity`, an absent list read with `?.`, the carriers of a failed call's spend following its causes without an object check). No migration.

- **The mutation shards of money, budgets and the ledger are killed by real tests** (#1356): the `rate-limits`, `ledger-branch`, `ledger-memory`, `money-runtime`, `money`, `budget-reply`, `ledger-run` and `budget-loop` shards now catch every mutant of their files with a test that asserts the exact value, error class and message — the rate limit policy's balancing and weight rules, a branch's entries and spend when its arbiter fails it, a compaction's mid-way spend, a visit's limits and side path, an execution's budgets, a ledger entry's token checks, a reply interpreter's settings, a finished run's stop mark, and the preparing of a move's tool calls. No behaviour changes; the rewrites that removed equivalent mutants (a tokens-left check without a guard, one parse of a call's arguments, a reply observer that returns after the lookup) behave as before. No migration.

- **The mutation shards run in GitHub on pull requests, and on demand from any branch** (#1356): a `mutation-plan` job
  (`scripts/mutation-changed.mjs`) lists the shards whose mutated files, tests, vitest config or definition the pull
  request changes, and the reusable `mutation-shards.yml` runs only those, up to 10 at once. The result is informational:
  `check` fails on a red shard only when the repository variable `MUTATION_BLOCKING` is `true`. `mutation-nightly.yml`
  takes a `shards` input (`gh workflow run mutation-nightly.yml --ref <branch> -f shards=a,b`, or `all`), and every shard
  job writes its survivors and the lines no test runs (file:line) as a job summary, with its JSON report as an artifact.
  No behaviour of the framework changes. No migration.

- **The `fence-tree`, `pauses-sqlite` and `pause-notices` mutation shards are back at 100 %** (#1356): an externally paused tree's expiry look releases its lease and ends (#1341c), the SQLite mailbox statements refuse an Invalid Date naming the field and the record, a mailbox that does not read is set aside as dead with its problem (or fails loudly when not even its key reads), the `pauses` table's seven indexes are made, the `reassigned` hooks of a channel and a listener are told, and what an event says of a pause's tool call, assignees, external reference and deadlines is pinned. One equivalent mutant (the id keys of a notices array) carries a `Stryker disable` with its reason.

- **The `cancel-x-pauses` and `recovery` mutation shards are back at 100 %** (#1356): how a pause step opens its record and picks a channel (what a `@ChannelSelector` is given and may answer), a channel decision that lost its write, a pause moved to another target's channel, what `onExpired` is told and how an expiry's reassignment is moved, counted or falls back to `fail()`, a stop's end of a tree's pauses, the wake of a parked or an answered root (frozen, business rest, the operator's history), a drained tree's kept record, an unstarted run's hand-over and the lift of an operator's pause are pinned with exact values. **An expiry no longer treats every failure of the target lookup as a removed target:** only `UnknownPauseTargetError` (a deploy removed the target) expires the pause as `fail()`; any other failure of the lookup (a container error) is the look's to retry, so no decision is recorded against the pause for it.

- **The built-in pause stores, their notices and the rate limits are mutated at 100 %** (#1356): the new `pauses`,
  `pauses-sqlite`, `pause-notices` and `rate-limits` shards of `packages/agboss/stryker.config.mjs` mutate the in-memory and SQLite
  pause stores (transitions, closers, mailboxes, scans, reassignment, migrations), the delivery of a pause's notices and the
  rate limit stores and policy. Every file of `packages/agboss/src` is now in a shard or named, with a reason, in
  `tests/docs/non-sharded-src.ts`. No behaviour changes. No migration.

- **The `pauses` mutation shard is at 100 % locally** (#1356): the permission hooks of a pause's target (what each is told, how a throw, a rejection, an unresolvable target and any value but `true` refuse), the reassignment's plan, deadline, limits and expiry, the timeout change and its request, every `Invalid Date` refusal with its field and record, and the shapes of the pause records (stored JSON, the log entry, the replacement and the timeout change's chain entry) are pinned with exact values. Three equivalent-mutant rewrites: `isReached(count, max)` replaces three `max !== undefined && count >= max` tests, the replacement's dropped keys are two named lists, and the canonical instant text is the `toISOString()` length (24) plus its round trip instead of a regex whose anchors the round trip made redundant.

- **Every file of `src/` is in a mutation shard or reviewed as not, and the spend modules are mutated** (#1356):
  `tests/docs/mutation-shard-coverage.test.ts` fails a file of `packages/agboss/src` that no shard of
  `stryker.config.mjs` mutates and that `tests/docs/non-sharded-src.ts` does not name with a reason. The new `spend`
  shard mutates the usage record and its multiset key, the cost of a call and a service, the usage a checkpoint restores
  and a response reports, a queued child's spend, the budget's rules, periods and deadline, and the run's budgets, at
  100 %. No behaviour changes. No migration.

- **A mutation shard's tests must run what the shard mutates, and a red nightly opens an issue** (#1356): the nightly
  mutation run was red from 2026-11-25 and nobody saw it for three nights, because the include list of a shard (the tests
  Stryker runs) had not followed the files its `mutate` list gained. `scripts/check-mutation-reach.mjs` runs a shard's
  tests under coverage and fails when a file the shard mutates is run by no test of it (first step of a shard's job in the
  nightly and in a dispatch of ci.yml); `npm run test:mutation:changed` runs that check and the incremental mutation run
  on the shards a diff touches only; the nightly opens or updates the issue "Nightly mutation run is red" on its first red
  night and closes it on a green one. The shards' include lists now hold the tests that run their files. QUALITY.md and
  RELEASE_CHECKLIST.md require a green nightly on the release head. No behaviour of the framework changes. No migration.

- **A cold mutation shard may run for four hours** (#1356): six shards (`pauses`, `spend`, `takeover`, `cancel`, `sqlite-stores`, `files-pii`) were cancelled at the 90-minute job limit of `mutation-shards.yml` on a cold run of all 45 shards beside other jobs; the limit is now 240 minutes (the GitHub limit is 360), so a cold run scores them instead of cutting them off.

- **The four SQLite mutation shards are at 100 %** (#1356): the clean attempt, the gate, the guard, the open of a file, the
  file's mutex, the hold of a `runOnce`, the transaction handle, the lock wait, the cluster lease over a database row, the
  outbound call store and the child queue have unit tests that pin what each does — which call waits behind a hold, which
  error is refused and in which words, how often and for how long a busy answer is tried again. Where a check could never
  differ from its absence it was rewritten to say so (a marker kept in a set, a default left out, an invariant read with
  `definedOf`). No behaviour changes in any state a store can reach. No migration.

- **The undo mutation shard names its one hang** (#1356, #1367): the mutant that makes every place of the tree's undo
  order share the key `undefined` never ends (the claim loop of `claimedSequence` asks for a place that is never free), so
  it is listed in `scripts/stryker-proven-hangs.json` with the proof, and the shard's 100 % score no longer fails the
  timeout check. No change of behaviour in `src`. No migration.

- **The idempotency, lease and store mutation shards kill their mutants** (#1356): the nightly mutation run
  went red on `keys-and-calls`, `fencing-effects`, `fenced-reach`, `fencing`, `cancel-stores`, `cancel-x-runs`,
  `fence-checkpoint`, `fence-config`, `fence-workers` and `once-child` after the 0.1.1 rework added `Idempotency`, the
  pause and stop marks and the SQLite connection's async lock wait without tests that assert their exact errors,
  messages and branches. The new tests assert them (every option `Idempotency.runOnce` and `sendOnce` refuse with its
  text, the bound of an attempt and what a timed-out one leaves behind, a rotation of the idempotency secret over the
  in-memory stores, the SQLite connection's transactions and priority statements, the in-memory stop and pause
  fences, the effect reach of an A2A skill). Dead code that left equivalent mutants is removed with no change of
  behaviour: a call in `sendOnce` that could not throw, details an error repeated from its facts, guards that only
  narrowed a type. No migration.

- **The takeover, unwind and undo mutation shards kill their mutants** (#1356): the error-family machinery (what a
  variant keeps as facts and `details`, its sentence and cause, the reserved fact names, how a family is declared or
  refused, how a paid family reads its spend), the cancel hooks of a lease, the unwind of a failed join and of a step's
  failure (held entries, the durable order of the tree's undo, a stopped tree, `maxItems` and `skip()`) now have tests
  that assert their exact values. Dead code that left equivalent mutants is removed with no change of behaviour: a
  `Date` fact with a fallback no `Date` could reach, a type guard whose `null` side the spread already ignored, a
  `typeof` check `WeakSet.has` repeated, a length check `some` repeated and a bound read twice. No migration.

- **The `sqlite-stores` mutation shard is four shards** (#1356): the one shard of 1324 mutants was cancelled at the 240-minute job limit of a cold run (run 46294883581) and never scored; it is split by file into `sqlite-stores` (the lease and fenced-effect stores, the attempt, the cancel mark), `sqlite-tx` (the mutex, the hold, the transaction handle), `sqlite-gate` (the gate, the guard, the open, the cluster's lease mirror) and `sqlite-calls` (the lock wait, the outbound-call store and its tables, the queue's claim), about 250 to 350 mutants each, on the same tests and at the same 100 % threshold. No source changes.

- **The sabotages that survived acceptance are killed, and the three guards a rewrite dropped are back** (#1366, round 5 of acceptance AA): the signed run report states what the run spent (`runReportMetaOf`, the figure a trusted caller charges from, now mutated at 100 % in the `once-mesh` shard), the PII answer check's and detection's usage is kept on an invalid answer and on a refusal, a paid launch decision that fails to parse and the masking of a reply reading record their spend, a transport's output tokens count in the per-minute window and a window at exactly its limit admits nobody, a message's files may add up to `maxTotalFileSize` and not a byte more, a later, longer `close({ timeout })` never pushes back an earlier stop deadline, a tie of the run's deadline with a pause's is the run's, a quorum's reason respects the time its branches waited in the queue, and an execution's own budget is no period budget — each with a test that fails on the sabotage. The checks `cls !== role` (channel roles), the undefined and class source of a working calendar and the workflow check of the recursion walk are back, each with one equivalent mutant hidden under a single-mutant `Stryker disable`. A step weight that is no number (NaN) now counts as unbounded in the `maxSteps` walk, so a path through it fails every hand-set bound instead of being left out.

- **The assembly's rules on a price, a limit and a deadline are mutated at 100 %, and none can hide in an unmutated file again** (#1366): a new Stryker shard, `assembly-rules`, mutates whole the files that hold them — a provider's price, timeout and mode rules (`provider-mode-rules.ts`, which the #1385 price check had left in `NON_SHARDED_SRC` under a reason that said it held no spend rule), the application's rule list and its limits, the step and concurrency limits of a flow, the count limits of components and question roles, a question's deadline and working time, the limit handler that may not spend, a tool's expiry and the health check's timers. `maxStepsOf`, the steps limit a run takes, moved into `steps.ts` so that it is mutated with the bound it is held against. `tests/docs/mutation-shard-coverage.test.ts` now also fails a file named in `NON_SHARDED_SRC` that declares or registers a rule on a money or limit code (`*.price-invalid`, `limits.*`, `budget*`), and the reasons of the files left out that hold a limit or a deadline of their own say so.

- **The functions that refuse a step, a call or a reply for a budget are mutated at 100 %** (#1366): three new Stryker shards, `budget-loop` (an agent's loop: the check before each model call and after the one that asks for tools, the model-call and tool-call limits, the exhausted signal on a call in flight, the spend of a tool, of the input's guardrails and files and of the judges counted at once, the check before a question is asked, the mesh budget a tool call hands on), `budget-flow` (the flow's visits and launches: the limits a visit checks and the spend a visit and its owed undo carry, the exhausted signal a branch watches, the check before an arbiter's model call, a guardrail's check of an answer's files) and `budget-reply` (the reading of a free-text reply against the tree's budgets). A file mutated only in its budget functions is named in `PARTLY_SHARDED_SRC` of `tests/docs/non-sharded-src.ts` with the reason the rest is not.

- **The fence, lease and cancel rules acceptance of #1356 listed are mutated** (#1366, #1065, #1165): six new Stryker shards at 100 % — `fence-checkpoint` (a checkpoint is written only after the lease was renewed, the thread's latest checkpoint after a step back of the clock, a leg is announced only while its lease is held), `fence-tree` (the end of a tree whose instance died, the pause deadline's move and drain, a child's failure announced by the pass that holds the tree), `fence-workers` (the queued children's workers under a lease each, the lease and the slots a step runs under), `fence-config` (the pairing of a fencing store with the lease store at assembly, the retentions above the lease), `cancel-x-runs` (the runs a cancel aborts by thread and by tree, a branch's cancelled end, the remote task cancelled at its deadline) and `cancel-x-pauses` (a tree's end that closes its pauses, the expiry a cancel beats, the pauses a launch withdraws, the pause step's answer). The sixteen files leave `NON_SHARDED_SRC`.

- **The functions that write money to the ledger are mutated at 100 %** (#1366): five new Stryker shards, `ledger-run` (the spend a run records as it is made, a turn's cost, what a recovered or a resumed pass starts from and does not record again, the spend a failure's record carries), `ledger-memory` (the strategies' update after a turn, the compactions before an execution: every model call recorded once, the cost a summary is stored with, the budget left for the next), `ledger-branch` (the spend of one branch of a launch: its node, its arbiters' decisions, its services, a failed or a cancelled branch's), `ledger-a2a-client` (the price an A2A call charges at the accept and settles after the wait, a refused call charged for neither) and `ledger-retention` (what the sweep removes once its retention is over, the ledger's entries among it, and a knowledge base's search spend). A file mutated only in its money functions is named in `PARTLY_SHARDED_SRC` of `tests/docs/non-sharded-src.ts` with the reason the rest is not.

- **What is counted once in a child's execution is mutated** (#1366): the channels of an execution's and of an agent loop's state, where the spend is appended and the counters added (`once-state`); a child's step in its parent, a child on any instance and the wait of its parent, the queued child's pass and the end its worker announces (`once-child`); an outbound call's envelope and a trusted MCP call that runs once (`once-mesh`) are three new Stryker shards at 100 %. A queued child's pass is tested for which spend its budget starts from and which it takes as in the ledger already — fresh, recovered and resumed with a reply. `src/mcp/**` is listed file by file in `tests/docs/non-sharded-src.ts`.

- **Every spend, rate-limit and deadline site of the files no mutation shard reaches fails a test when it is sabotaged**
  (#1366, acceptance round 7): 245 sabotages across the files of `NON_SHARDED_SRC` — each place that pushes, adds, merges
  or returns usage or spend, each token, request or slot that is reserved, released or counted, each `min`, `max`, sort or
  comparison that combines two deadlines or two limits — were run against the whole unit project. The 83 that survived
  now fail a test of their own (the usage of a custom compaction's and a model boundary's masking, the tokens a streamed
  call releases on success and on a failed read, the earlier of a pause's run and quorum deadlines, the provider gate's
  slots, calls and tokens, the eval run's spend, the model, router, guardrail and reranker spend records, and the limits on
  an A2A message's files, among others); four were found equivalent. A file's reason in `NON_SHARDED_SRC` now names the
  tests that fail when its sites are sabotaged, and a reason that names a test must name one that exists.

- **The assembly's price check reaches every `@A2AAgent` that an application, a workflow, a child workflow or a token provider (`provide(TOKEN, Agent)`) lists, and the choice of those agents is mutated** (#1366): `providersOf` and `isClass` of `a2a-rules.ts` are no longer left out of the `ledger-a2a-client` shard, with a test that an agent with a bad price is refused at `[a2a.price-invalid]` from each place. An `@A2AAgent` given for a token is now checked at assembly too, as one that is listed is. The suppression check counts `as never as` in tests like `as unknown as` (budget 0), and the tests that used it build typed fixtures. The stale `rag.ts` proven-hang entry of `ledger-retention` is removed.

- **Every place that records, forwards or drops spend is mutated at 100 %, and tested** (#1366, acceptance S of
  the ledger and budget groups): the spend a tool call's arguments guardrail and result closing carry (`guardedCall`,
  `endedTaskOf`), the masking spend of a failed model call (`observedCall`), the spend of a router whose decision names
  no route of its own (`exitOf`, now in `visit-write.ts`), and — found by auditing every file mutated by ranges — the
  router's visit, a visit's records and services, a lost pass's records, the cost a child's record reports, a turn's
  cost, a paused loop's spend, the approvals', input guardrails' and judges' spend, a branch's state, a mesh report's
  charge and its ledger identity, and a policy set's detector spend. Four sabotages that no test caught now fail one.
  `PARTLY_SHARDED_SRC` names every file mutated in part, with what it leaves out. The `stopBy` second-call guard of the
  instance's stop is killed by its test, not hidden by a crash of the shard. No behaviour changes.

- **Stryker lists every mutant of the money, limit and deadline files no shard mutates, and each one that lived is tested, proved
  equivalent or classed as message text** (#1366, acceptance round 8): the seven sabotages the round-7 acceptance found alive
  (the ledger record of a failed join's undo, the budget check before a judge's paid file reading, the tool task's budget, the
  file count summed across a loop's tool calls, a trusted caller's deadline passed on, an inline file over `maxSize`, and the
  file slots of a single owner under a smaller listener limit) now fail a test of their own, and the untrue reasons of those
  files in `NON_SHARDED_SRC` are corrected. The sweep itself ran over 74 of the 655 files of `NON_SHARDED_SRC` whose source
  matches the broad grep for money, limit and deadline words (the other 581 are listed in the sweep's notes): about 1 700
  mutants that lived the first run now fail new tests under `tests/sweep-1366h/`, 246 are equivalent with a reason and 98 are
  message text only.

- **Every file that holds a number, a limit, a deadline, a step count, spend, a ledger id, a fence or a cancel is mutated whole, and what it was not mutated for is tested** (#1366, acceptance S and T of the budget and ledger groups): the shards of the 48 files named by acceptance R and of every file that was mutated in part now take each of them from its first line to its last — the "no spend is decided there" ranges that hid a launch branch's step (`branchVisitOf`: a branch counted as no step, so `maxSteps` let a paid call through) and an inner quorum's deadline (`withQuorumDeadline`: not capped by the outer quorum's) are gone. Both are killed by tests of their own: a run with `maxSteps: 9` that refuses its tenth paid call, and an inner quorum whose deadline is the outer one's when that is earlier. `PARTLY_SHARDED_SRC` is gone with the ranges; a declaration left out of a mutated file is named in `wholeFile(file, { name: reason })` (`scripts/stryker-ranges-whole.mjs`) with why it holds none of those, and `tests/docs/mutation-shard-coverage.test.ts` reads that list. The tests that the whole files asked for cover the side path a failure takes, a paused run's loops, the SQLite connection's busy retry, the retention option, the implementations' choice, a step's frame and its idempotency key, the mesh's seam and replay window, the stall bound of a stream, the A2A client's reads, the policy set's masks and the framework's error classes. The stale `#stopDeadline` entry of `cancel-x-runs` is out of `scripts/stryker-proven-hangs.json`. No behaviour changes: four rewrites that remove a branch no input can tell apart (`withQuorumDeadline`'s two-instant minimum, a router's request with no hidden route, an `AIMessage`'s empty `invalid_tool_calls`, an error's `details`) are listed in the pull request.

- **A Stryker Timeout of the clock that is not listed is run again alone before it fails a mutation job** (#1367, agbossjs/mongodb#103): which static mutants end as Timeouts moves from run to run on a loaded CI runner (12 of the 13 entries listed in mongodb's `scripts/stryker-proven-hangs.json` were Killed in 0.3-11 s when run alone), so a list only hides it. `scripts/stryker-timeouts.mjs --rerun` (wired into `ci.yml` and `mutation-nightly.yml` for every shard, and the CLI's stream path) runs each such mutant again in a fresh Stryker process (`--concurrency 1 --force --mutate <file>:<lines>`, the shard's own config, a 10 min `timeoutMS`, its own report, incremental file and temp dir): Killed is told and passes; Survived, a second Timeout of the clock, an error or a mutant the rerun does not find fails, unless the mutant is listed. A listed mutant is not rerun and keeps the rules (a Survived one, a stale entry, fails); more than 10 unlisted Timeouts of the clock is no flake and fails without a rerun. The script and its helper `scripts/stryker-rerun.mjs` stay self-contained, so the stores copy both as they are. Test-only and CI changes; no product behaviour changes; no migration.

- **A Stryker Timeout in a mutation shard is a hang, not a hidden survivor** (#1367, agbossjs/mongodb#103): Stryker's limit for one mutant is `timeoutFactor` x the net time of the tests that cover it + `timeoutMS` (1.5 x, 20 s), and the net time leaves out hooks and setup, so a mutant no test kills could not finish within it, read as a Timeout, and counted as killed. `scripts/stryker-timeouts-ms.mjs` now gives each shard its own `timeoutMS` (3 x the shard's overhead on CI, 60 s at least; a shard without one fails to load) beside a `timeoutFactor` of 3, so the limit is 3 x the shard's whole run, the dry run being one worker and the mutants three. `scripts/stryker-timeouts.mjs` fails a shard's job in `ci.yml` and `mutation-nightly.yml` on any Timeout the time limit ended, and on any RuntimeError or CompileError, that is not in `scripts/stryker-proven-hangs.json` (shard, file, mutator, replacement, an anchor of the line, kind, reason; never an id or a line), and on an entry that matches no mutant of its shard; a Timeout of Stryker's hit limit (a loop that does not end) is counted, not listed, because whether it ends that way or in a failing test is a race. The CI cache of each shard's incremental run is keyed by the limits and the vitest configs, so a change of them runs every shard cold. The `pauses`, `pauses-sqlite` and `rate-limits` shards no longer set `testNamePattern`, which vitest keeps as an override of the pattern Stryker sets for each mutant, so every mutant ran every test of the shard: the conformance files leave the other contracts out by the shard (`MUTATION_SHARD`). Every `vitest.mutation*.config.ts` sets `testTimeout` and `hookTimeout`. The shards re-run cold under it found one survivor, the clock of the root's unwind (`deps.clock ?? systemClock`), killed by a test. Test-only and CI changes; no product behaviour changes; no migration.

- **The mesh request stores' once-only claim is a mutation shard at 100 %** (#1374) — `saveIfAbsent` of the in-memory and
  the SQLite `MeshRequestRepository` is the whole guarantee behind a trusted MCP call that runs once, and no lease stands
  behind it. Both files are now in the `once-mesh` shard, with their own tests (the claim by each part of the key, a repeat
  refused with the first row kept, an answer and a delete for that key only, the sweep's cutoff, the copies the in-memory
  store keeps). The reasons of `NON_SHARDED_SRC` for the execution tree's key store and the execution record store no longer
  say "no spend, lease or cancel state": they name what each holds and where its fence is.

- **The mutation shards' table is short again, and its lint limit is back** (#1376): the inline shards of
  `stryker.config.mjs` moved to `scripts/stryker-ranges-core.mjs` and `stryker-ranges-a2a.mjs` as functions, like the
  newer groups', and the `max-lines: off` override of `eslint.config.js` is gone. No shard changed.

### Deprecated

- **`answeredBy` as who may answer** (#934) — on `@ChannelRole` options, `PendingPause` and
  `PauseRecord`; and `PauseAnswerRecord.responder` and `EvalPauseTrace.responder`: `@deprecated`
  aliases of `answerer` / `answeredBy`, removed in 0.2 (table in **Changed — breaking**).
- **`VCRMode` → `VcrMode`** (#802) — the cased-as-a-word name, as `VcrConfig` and the `vcr` option.
  `VCRMode` stays a deprecated alias of the same enum until 0.2 (its value, its type, a member as a
  type); `npx agboss migrate imports` rewrites the import.
- **The deprecated entry aliases are removed in 0.2** (#802) — `@agboss/core/channels`, `/core`,
  `/graph`, `/router` and `/tool` (each re-exports the root, `package.json#deprecatedExports`) go in
  0.2; import from `@agboss/core` (`npx agboss migrate imports` rewrites them).

### Security

- **An A2A client talks to its own origins only** (#809): an Agent Card interface on another
  origin than the client's `url` (or its `allowedOrigins`) is refused, no request — and so no
  credential header — goes elsewhere, and redirects are never followed off those origins.
- **A signed mesh envelope always names its audience** (#809): senders sign only when they name the
  receiving application (else the envelope is an unsigned, untrusted claim), and the receivers'
  shared check (`audienceRefusalOf`) refuses a signed envelope with no `audience`
  (`mesh.audience-missing`) or another's (`mesh.audience-mismatch`) before its signature is
  verified — today an MCP server's (an error result with that code); the A2A server's mesh check
  comes with #810. A signed claim could otherwise be replayed to another application. An MCP or A2A client without a target application
  is no longer trusted by its receiver. `signedMeshEnvelope` takes a required `audience`.

- **No CI install takes a release nobody reviewed** (#523): every workflow installs from its
  lockfile (`npm ci`); an install that must resolve ranges — `npm run check:packed`'s probe project
  — takes no release younger than three days (`npm install --before`, `AGBOSS_NPM_BEFORE` for the
  maintainer at release time); an `npx` only at an exact version. `npm run check:installs` (in
  `make check`) enforces it; the same in agbossjs/postgres and agbossjs/agboss-examples.
  `RELEASE_CHECKLIST.md` → Dependency installs states the policy.

- **`@agboss/cli` no longer installs `extract-zip`** (#791) — it came with `@langchain/langgraph-cli`
  (its `langgraphjs new` template download, through `create-langgraph`), which `agboss studio` never
  used, and has two high advisories with no fixed release (GHSA-jmr9-qjv8-65gv,
  GHSA-7pqw-9j4j-h8q3). `agboss studio` now starts the LangGraph dev server on
  `@langchain/langgraph-api` (pinned at 1.5.5) itself, doing what `langgraphjs dev` did — the same
  command, options, server, Studio URL and browser tab; no usage analytics are sent. A fresh install
  of the CLI audits with no high or critical finding (`npm audit --omit=dev`); the two moderate ones
  left are `@hono/node-server` 1.x, which `@hono/node-ws` (under `@langchain/langgraph-api`) requires
  and no 1.x release fixes. `check:packed` fails on an install that holds `extract-zip` again.

- **A model the framework calls for an agent reads through that agent's PII policies** (#708) —
  the core's LLM reranker sent the query and the candidates to its model unmasked, and so did a
  model judge in an agent's quality gate and a model arbiter. Each now reads as the agent's own
  model does: its PII policies, its execution's sensitive values and key; a block rule refuses
  before any model reads the text. A launch's copy (`agent#2`) reads through its agent's policies
  and an element no list names through the workflow's, never none; only a real image part's
  `data:` URL is exempt from a judge's masking.

- **File bytes never leave as text** (#899 §0): an `A2AFileDto`'s `inline` was rendered, base64, into
  an agent's prompt without a PII runtime, into a tool result, a code router's message, `onToolEnd`,
  `ToolCallRecord`, `result.record`, observer events, traces and the turn lines. Every renderer now
  shows `{ mediaType, filename?, sizeBytes?, sha256?, source }` (`redactedFileOf`) — always on, with
  or without policies; a turn keeps the descriptor but not its bytes (`inline`).

- **A file fetch makes its own connection, and its deadline settles it by itself** (#916, after the
  re-acceptance of #932): a file fetch took its connection from `https.Agent`, so a class that
  replaced `https.Agent` before the core loaded and added `proxyEnv` made the file agent itself a
  tunnelling one: Node sent `CONNECT` for the denied name and a ClientHello through the tunnel
  before the request's `socket` event, and, against a target that never answers, the fetch never
  ended (the tunnel ignores the abort signal). The fetch no longer has an agent. It resolves the
  name with the guarded resolver, connects a raw `net` socket to an allowed address, checks that
  socket's remote address before a byte is sent, and only then starts TLS on it and sends the
  request. No proxy setting, global agent or `https.Agent` replacement can reach it. The fetch
  timeout (and the end of the request) now settle the fetch on their own timer, whatever the
  transport does with the abort signal. Pinned by child-process tests that go red on the previous
  code (the replaced `https.Agent` class, a silent target) and by sabotage of each guard. (An earlier
  version of this entry also said the fetch refuses when `net.connect`, `tls.connect` or
  `ClientRequest` is patched; that probe is gone, see 916-sni: the guarantee is the peer check.)

- **The PII detection model's answer no longer reaches the user's stream** (#1004): with
  `detectWithModel`, the detector's JSON — the raw value it found, such as `{"found":[{"kind":
"person-name","text":"Dana Cohen"}]}` — was a `textDelta` of `onStream` and of the A2A task's
  artifact, before and after the answer, exactly what the masking layer exists to keep out of view.
  It is silent now like every internal model call. Its own call stays visible to tracing, as before.

- **Text a blocking check rejects is never streamed** (#1006): an answer an output `@Guardrail` blocked
  or a PII block rule refused (`blockWithRefusal`, a card number) was already on `onStream` and in the
  A2A artifact when the run failed. An agent with such a check now holds its text until its checks
  passed — judges, the PII block rule, the guardrails — and a refused answer never reaches the
  stream, not one byte. This cannot be switched off. A task that ends FAILED, CANCELED or REJECTED
  after streamed text no longer keeps it in the client's view: its stream ends with an empty last
  artifact chunk before the final status.

- **PII pseudonym tokens no longer reach the user's stream** (#1007): a token (`<email:9cf08e>`) is an
  HMAC of the value under the application's key, meant for models, logs and traces — `onStream` and
  the A2A artifact showed it to end users and let them compare it across answers. The stream carries
  the revealed value, or a made-up token's kind, never a token.

- **A run's trace is masked by its own workflow's PII policies** (#1130): Langfuse's LangChain
  handler exports through one process-wide provider, and every workflow replaced it with its own, so
  the spans of every run were masked by the policies of the workflow the application built last — a
  workflow without a policy let another workflow's raw values (span input, output and metadata) reach
  Langfuse — and with two applications in one process, one's spans went to the other's Langfuse
  project. Every workflow's tracing is now a route of one span processor: a span is bound at its
  start to the application that started it and exported only to that application's project, masked
  by the policies of the workflow its step belongs to (a span naming none of them by all of the
  application's; a route that closes keeps masking its open spans; a span with no live destination
  is dropped), every string attribute included (Langfuse's flattened `metadata.*` attributes were not masked at
  all). The provider is released only when the last application in the process closes, so a closed
  workflow no longer drops the others' spans to the global OpenTelemetry provider. The application's
  own log and audit log are masked by the union of every workflow's policies, not the application's
  alone. No migration.

- **A file fetch by url makes one TCP connection, to the vetted address only — never through
  `node:http(s)`** (#1138, after #916): a replaced `http.ClientRequest` that put the request on a
  keep-alive agent — one that drops `createConnection` (Node then falls back to `http.globalAgent`),
  assigns `http.globalAgent`, or sets the url's name back — let that agent make its own DNS lookup
  and a TCP connection to whatever it answered: a rebound `127.0.0.1` port got one connection
  (0 bytes), at first through the pool, and still after the first fix whenever the resolver answered
  within the same tick (an in-memory cache, a stub). The fetch now constructs no `ClientRequest` and
  no agent at all: it resolves the name once with the guarded resolver (every answer checked, one
  denied address refuses the name), connects a raw socket to the vetted address with a `lookup` that
  answers only that address (a `net.connect` wrapper that puts the name back makes no lookup of its
  own), checks the socket's remote address at `connect` before any byte, starts TLS on it (SNI and the
  certificate for the host), and writes its own HTTP/1.1 `GET` on it (`Connection: close`; the
  response read strictly — the status line, the headers, a `chunked`, `Content-Length` or
  close-delimited body), so nothing a replacement of `ClientRequest`, an agent or an interceptor does
  is ever asked, and nothing is pooled or reused. A redirect hop goes through the same steps. What
  stays outside: a patch of `net` or `tls` itself — one that connects elsewhere is refused at the peer
  check with nothing sent, one that lies about `remoteAddress` cannot be detected — and `ClientRequest`
  wrappers (APM) no longer see the request (the fetch's own span stands for it, #1021).

- **A policy a child inherits is in its root's `configHash`** (#1150, acceptance H): a workflow that
  launches another workflow fingerprints the PII policies it hands down — the application's and its
  own `@Workflow({ piiPolicies })`, as declared — under `handedDown`, also when it has no agent or
  router of its own. Before, a policy that reached a child's models only by inheritance was in no
  hash when the workflow listing it had no element of its own (an orchestrator root): a deploy that
  switched it from `PiiFileAction.Mask` to `AllowOriginal`, or changed its rules, resumed a tree
  paused inside the child without `IncompatibleResumeError`. A child's own hash still covers only
  what it declares. **Hashes change once** for workflows that launch a child and whose application or
  own `@Workflow` lists a policy: their paused or running trees resume only where
  `onIncompatibleResume` accepts it (Wiki → Upgrading-to-0.1.1); every other workflow keeps its hash.

- **The A2A file fetch's own HTTP/1.1 client is strict where a hostile origin could desync it** (#1244,
  the review of #1241): header whitespace is only SP and HTAB, and a control byte in a header, a reason
  phrase or a chunk extension is refused; two different `Location` headers, a `Transfer-Encoding`
  other than a lone `chunked`, `Transfer-Encoding` beside `Content-Length`, a malformed trailer, and a
  2xx with a `Content-Encoding` other than `identity` (the request now sends
  `Accept-Encoding: identity`) each fail the fetch. At most 4 interim (`1xx`) responses are skipped,
  none with a body, and they share the head's 16 KiB with the final one. A 2xx with neither
  `Content-Length` nor `chunked` is refused, since a truncation of a body that ends with its connection
  cannot be told from its end. A port of 0 or a host that is no visible ASCII is refused before any
  socket. A mutation shard (`a2a-files`) now covers `src/a2a/files` at 100%.

- **One PII key hierarchy: every digest under a key of its own purpose, none an oracle** (#1269): the PII
  key (`piiKeyField`, a policy's `pseudonymKey`, or an execution's own) is now a root that no digest is
  made with directly. Each use derives its own key by HKDF-SHA256 under a label of its own — tokens
  (`agboss/pii/pseudonym/v2`), a policy set's hash, a cached redacted copy's key, a loop's masked texts —
  and each digest is an HMAC under it. A policy set's hash (part of a cached file transcription's key) was
  a plain SHA-256 over the policies, the key and the sensitive values; a loop's masked texts were kept by
  a plain SHA-256 of the text; a cached redaction was keyed by an HMAC under the execution's own key,
  which its checkpoint kept beside it. Now every digest kept in a checkpoint is under the application's
  (or the instance's) key, which no store holds, and the execution's own key roots its tokens only. The
  application's own `FileRedactor` and `FileTranscriber` are part of `configHash` by class name, so a run
  paused under one is not resumed blindly under another (`IncompatibleResumeError`); workflows of an
  application without one keep their hash. **Tokens change once:** one value gets another token than
  under 0.1.0 (see Upgrading to 0.1.1); a 0.1.0 token map is still revealed as it is.

- **The eval judge's model reads the stored output, through the application's PII policies** (#1301,
  #1328): the task line was already masked, but the judged answer reached the judge's model raw — a
  `sensitive` field of the finish DTO and an email the policies hide from models went to the judge's
  vendor as they were. The output is now the stored one (`tokenize()` as its token, `mask()` as its
  mask, the observability policies applied, the DTO's class kept for a code judge) and the judge's
  model reads through the same model-reading mask the agents' own judges use, so one value has one
  token in the task and in the answer. No migration.

- **A tool's approval is never skipped** (#1307a): a tool that named its approval only with the new `approval` (a `defineTool({ approval })` or a hand-built `Tool`) ran without asking, because the loop read only `channel`. `approval` and `channel` now name the same wait (different names in one definition throw). New pause settings the runtime does not read yet — the `assign` and `resolveTimeout` hooks, `escalationLimits`, a `@ChannelSelector`, a `@Channel({ timeout })` — are refused at assembly with `[pause.setting-not-enforced]` instead of being ignored.

- **`A2AError.Protocol` keeps only versions in `protocolVersions`** (#1325, #1320): the A2A versions a remote Agent Card declares are filtered (the ones that read as a version, at most five) inside the variant itself, so no text of a remote card reaches the error's fact or its persisted `details`, however the error was constructed. `A2AError.Unavailable.sent` is documented: `false` the request never left, anything else it may have arrived.

- **A mesh limit read off the wire is a verified peer's word only, and never text of a remote** (#1402): any MCP
  server or A2A agent could return a `limit.mesh-loop` / `limit.hops` body whose names (any characters, up to 200
  each, 64 hops) became the message of a local error, then reached logs and was relayed to this application's own
  callers. The shape is now read only from a peer the call was addressed and signed to (`target.application`, the
  mesh echoed); any other server's is an ordinary `McpError.Unavailable` / `A2AError.TaskFailed`. Names are limited
  to 128 printable characters of the name charset, and the error's message is fixed text: the peer's names stay in
  `entry` and `callChain` (new `isRemote` on both errors). Migration: a limit from an unaddressed server is no
  longer rebuilt as `MeshLoopDetectedError` / `HopsLimitExceededError`; declare its `target.application`.

### Fixed — guarantees and safety

- **An unknown key inside a pending pause was dropped on SQLite, PostgreSQL and MongoDB** (#960) —
  the task status kept the keys it does not know at its top level, but each `pendingPauses` item
  was still a plain schema that strips them, while the in-memory store kept them. One rule now holds
  at every nesting level of a status: an unknown key round-trips, a known field stays validated.
  The `a2aTask` contract has a case for a key inside a pause (`@agboss/core/testing`), so a store
  that strips it fails; SQLite is fixed here, `@agboss/postgres` and `@agboss/mongodb` with their
  next pin. A MongoDB orphan sweep that deleted by `_id` alone could remove the message of a new
  task a resend had just created (two instances sweeping at once), and the next resend was a second
  task, charged twice: fixed in `@agboss/mongodb` (the delete re-checks what the sweep read).
  `src/infrastructure/sqlite/sqlite-a2a-task-sweep.ts` is now in the `a2a-tasks` mutation shard.
- **A tree's end closes its pauses** (#939, the original #910): when a tree ends its stored paused
  run is removed (only the ended run's, never a later run of the thread) and every pause it still has
  is closed — a waiting one `Cancelled` (a cancel) or `TreeEnded`, an answer no step took (its
  answer no step consumed) closed _not taken_ with the answer kept and the
  answer log saying so; a step marks its answer `Taken` the moment it consumes it, before it acts, so
  an answer whose tool ran stays `Taken` whatever fails after (a recovery runs such a step again). A pod that dies in the middle of it is finished by
  another instance: each recovery sweep reads a page of open pauses and, under the tree's lease, runs
  the whole idempotent end of a tree whose root's record ended. Before a closed pause's record is
  removed by `retention.pauseRecords`, its log entry is written if a crash lost it.

- **A resume of a tree that a cancelled drain had ended ran the answer, charged and paid, after the
  cancel** (#901, #907, #929) — an A2A follow-up (`SendMessage` after `INPUT_REQUIRED`) racing a
  `CancelTask`: the pass that took the answer was stopped by the cancel, its tree was ended and its
  keys (the cancel request among them) forgotten, and the follow-up's resume then took the free lease
  and ran the answer on the ended tree, its record written `answered` over `failed`. A resume now
  reads the root's record once it holds the lease: a failed root (a cancel too) or a guarded one is
  final — the lease is given back and the resume is rejected with `NotPausedError` (`-32004` on A2A),
  nothing charged, the record stays failed. A finished root keeps its path (the current output is
  returned). Holds on every store; no contract changes. The fault suite proves it: scenario
  `s18d-a2a-drain-took-answer-cancel` forces the interleaving with hold points and a kill, and a
  store that reads an ended root as running fails it (`a2a-tasks-once`). Additive in
  `@agboss/core/testing/faults`: `StoreHoldPoint.PauseMarkTaken` (`pause.markTaken`).
- **A resume that died after recording its answer left the pause `Resolved` and the tree `paused`
  for good** (#850, #857) — the resume recorded the answer (`Pending` → `Resolved`) while the root's
  record still said `paused`, so the recovery sweep (which lists `running` roots) never saw the
  tree and nothing took the answer. A resume now marks the resting root `running` before it records
  the answer: if it dies in between, the sweep continues that root under its lease with the resolved
  pause, exactly once, and the pause ends `Taken`. The pause is read once more right before the
  mark, so a resume whose pause was answered meanwhile (during a reply interpreter's model call) is
  refused before anything is marked; one refused after its mark logs `resume.refused-after-mark` and
  the root rests at its pause again at the next recovery, the pause reused, nothing sent twice. No
  store contract changes. The published fault suite has no pause workflow yet: the kill is proven by
  two-instance interleavings on SQLite and a `kill -9` run on PostgreSQL.
- **A call to an A2A agent that rejected it before anything ran charged the price** (#849) — an
  `@A2AAgent` call whose task an AGBoss peer (reached over the mesh) answers `REJECTED` with a mesh
  limit at the accept (a loop, past `maxMeshHops`: nothing ran there) is charged nothing, as in
  0.1.0 — neither the price nor a report; the accept stores the refusal, so a takeover that replays
  it charges nothing either. The refusal is the peer's word, so it fails closed: such a task is never
  waited on and none of its output is used; `GetTask` reads it once more — still refused: the limit
  error, no charge; anything else: the price is charged and `A2AProtocolError` is thrown; a failed
  read: its error, no charge. Any other `REJECTED` (a foreign agent, an unmeshed call, no mesh-limit
  code) is charged as accepted, and an accepted call that then fails is still charged its price. The
  tool call's record says `remote: { application, executionId, refused: true }`
  (`ToolCallRemote.refused`).
- **A task completed by A2A read repair charged its caller the price alone** (#844) — read repair
  completes a task whose end event was lost, but its status carried no spend, so the trusted caller
  got no signed run report and was charged the contract price instead of what the run spent. A
  finished tree's durable state now carries its spend (the root record's cost once it says
  `answered`, else the last checkpoint's) and `A2ATaskStatus.spentUsd` is always set on a completed
  status. For this the agents' memory strategies now update **before** the turn's record is written
  (the record's cost is the whole spend the end event reports); a strategy whose `updateMemory`
  throws fails the execution before its record says `answered`, where before the record said
  answered and the execution then failed. A caller never silently loses the report: a meshed call
  whose completed task carries no report it can verify (an untrusted caller, a peer that signs
  nothing, a report of another body or task) is still charged the price alone, and its step record
  says `remote: { application, executionId, report: false }` (`ToolCallRemote.report`).
- **`app.close()` waited for the running executions and for every `onDestroy` while a store never
  answered** (#923, #937, after #926) — within `close({ timeout })` the running executions awaited by
  the stop (a lease release, a store call that ignores the interruption) and every `onDestroy` (a
  connection's close) are now given up at the stop's end, and a workflow's `app.close()` does not wait
  for them again. Each abandoned piece logs `app.stop-store-call-pending` naming what is pending;
  late failures of abandoned work are dropped (no unhandled rejection). No per-call bound is added.

- **`app.close()` ends within its shutdown timeout while a store call is never answered** (#923) —
  the recovery sweep's look at the running executions and a child worker's claim of the queue each
  wait on a store, and a call to a server that went quiet never returned: the stop waited for them
  for ever. The stop now gives them up at the stop's end (the shutdown timeout) and logs
  `app.stop-store-call-pending`; the late answer, if one comes, is dropped.
- **A refused child lease take is not retried at store speed** (#923) — a worker that claimed a
  queued child and found its lease held by another live worker put the row back and woke the other
  instances of its process (and, through the queue's watch, of other processes) at once; they
  claimed it, were refused and woke the first in turn: hundreds of claim → refused take → re-queue
  rounds a second against the queue's and the lease store's backends until the lease ended. A worker
  now looks at the queue again only after one `Clock` second past its last refused take (a wake-up
  within it is held until then); the sweep stays the safety net.
- **A pause's decision carries no file descriptor** (#900, after #859) — a follow-up message that
  resumes an `INPUT_REQUIRED` task with `{ pauseId?, decision }` holding an object shaped as an
  `A2AFileDto` (a `mediaType` with a `fileId`, `sha256`, `inline` or `url`) at any depth is refused
  `-32602 a2a.file-field-in-data`, nothing resumed, as a start's data part naming a file field is:
  a file's descriptor is the server's, made when a file part is admitted. The scan is iterative and
  bounded (64 levels, 10 000 values, else `-32602 a2a.answer-shape`).
- **A file by url is never fetched through a proxy** (#916, after #904) — with `NODE_USE_ENV_PROXY=1`
  (or `--use-env-proxy`) and `HTTPS_PROXY` set, the fetch went through Node's global agent and its
  proxy: the guarded lookup checked the proxy's address only, and the proxy resolved the file's host
  itself, so a name resolving to a loopback or private address was reached through the tunnel
  (directly and by a redirect). The fetch now has its own `https.Agent` — its own pool, the guarded
  lookup, no proxy, whatever the environment or `https.globalAgent` say — so such a name is refused
  `-32602 a2a.file-address-denied` and the proxy is never asked to tunnel to it. A deployment whose
  egress must go through a proxy cannot take files by url (raw file parts are unaffected).
- **The card describes the file fields of a skill's outputs too, and a `Marker` card declares each
  one** (#916): a finish's file fields are out of its output schema and declared in the skills
  extension's `outputFiles` by finish (`Extension`), or marked in it (`Marker`); a `Marker` is now
  `{ "x-agboss-file-part": { list, optional, mediaTypes }, description }` (was `true`), so the AGBoss
  client's card check finds a missing required file field, a file field declared as text, one file
  against a list and an optional file the skill requires under `Marker` as under `Extension` — and
  checks its output DTO's file fields against each finish's.
- **A2A files hardened after the acceptance of #859** (#904):
  - **No file by url from a special-purpose address**: every range of the IANA special-purpose
    registries that is not globally reachable is refused (`100.64.0.0/10`, `192.0.0.0/24`,
    `198.18.0.0/15`, the documentation ranges, `240.0.0.0/4`, multicast, `fec0::/10`, `fc00::/7`,
    `fe80::/10`, `2001::/23`, `64:ff9b:1::/48`, …), and an IPv6 address carrying an IPv4 one — IPv4-mapped,
    -translated, -compatible, NAT64 `64:ff9b::/96`, 6to4 `2002::/16` — is checked as that IPv4
    (`[64:ff9b::a9fe:a9fe]` was connected to). A url with a user or a password is refused
    (`-32602 a2a.file-origin-denied`), on a redirect too — it was sent as `Authorization: Basic`.
  - **Concurrent duplicates of one message fetch its file once** on a listener: they join the fetch
    in flight; the last request to leave aborts it. Across instances each fetches at most once.
  - **`S3A2AFileRepository` keeps every valid id**: every key segment within 255 bytes and every key
    within 1024 (a long id in pieces, one past 300 characters as its digest), the metadata in the
    object's body (S3 and MinIO refuse user metadata above 2 KB); `a2aS3Prefix` is at most 99 bytes
    (refused at start otherwise). A tenant id above 191 characters was `XMinioInvalidObjectName`.
  - **The card never asks for a file field in the data part**: `@A2AExpose({ cardFileFields })` —
    `A2ACardFileFields.Extension` (default: out of the skill's `input` schema and `required`, declared
    in the skills extension as `files: { <field>: { list, optional, mediaTypes } }`) or
    `A2ACardFileFields.Marker` (in it as `{ "x-agboss-file-part": … , description }`, never
    required; #916: the declaration as its value); a skill may set its own (`skills: { [id]: { cardFileFields } }`,
    `[a2a.file-options-invalid]`); `describe --json` names it per export; the AGBoss client's
    schema check reads either. `outputModes` list what `A2AFiles.save` takes (the application's
    media types), and a skill's settings are read from its own expose when two export one start.
  - `agboss check` types an application whose finish returns `WorkflowFinishFileDto` (the generator
    knew `@agboss/core/dto` only); `[application.retention-invalid]` names only the fields at fault;
    `A2AClient` reads a card without `capabilities.extensions` as one declaring none (it threw).
- **A business key's fingerprint is required, and keyed by an idempotency secret of its own** (#825,
  from the 0.1.1 API review, G1b and G5) — under a business key a fenced effect without a
  `fingerprint` had none, so two effects with the same business key and other work (a charge and a
  refund of `order:42`) silently replayed each other; and every fingerprint was keyed by the PII key
  (`pseudonymKey`), with no rotation and an unkeyed SHA-256 without one:
  - `effectKeyOf(executionContext, name, { businessKey, fingerprint })` — or `fingerprintPolicy:
FingerprintPolicy.None`, the explicit opt-out for work the business key fixes by itself — for a
    fenced effect; `{ businessKey }` alone is an `OutboundCallKey`, which only `OutboundCalls.send`
    takes (its request is its fingerprint, as before). A fenced effect under a business key without
    either does not compile; a JavaScript caller or a cast is refused before any transaction
    (`FingerprintRequiredError`, `fenced-effect.fingerprint-required`, `reason`: `FingerprintProblem.Missing`
    / `Contradictory`; `fingerprintErrorOf` for a store of your own) — at the store's entry and again
    in the core stores' own transaction, so a subclass's entry cannot skip it; `OutboundCalls.send`
    refuses `FingerprintPolicy.None` (a call's request is its fingerprint); a fingerprint that is not
    plain JSON (a DTO instance, a `Date`) is `FingerprintNotJsonError`
    (`fenced-effect.fingerprint-not-json`, naming the effect and the path, never the value);
  - `EffectKey` and `OutboundCallKey` are marked by a private member, which an object literal and a
    spread lack: `effectKeyOf` is the only maker for an application, a forged key (`{ ...key, token:
key.token + 1 }`, `{ ...key, fingerprint }`) does not compile, and a key the framework did not
    make (a JavaScript caller's, a cast) is refused at run time before anything runs; a store's or a
    contract's tests make one with `effectKeyForTesting(fields, changes?)`
    (`@agboss/core/testing/contracts`; `EffectKeyFields` its fields);
  - an automatic undo — a root's, a child's in its parent's node — makes its business keys as its
    step did: its frame carries the application's idempotency keys and the PII key of the
    handle (#825 acceptance: a refund under `refund:<charge>:1` in an undo was
    `IdempotencyKeyMissingError`, the undo `CompensationFailedError`);
  - `@Application({ idempotencyKeyField })` names a `Secret` field used only for business-key
    fingerprints (`HMAC(HMAC(key, "agboss/fingerprint/v1"), canonical JSON)`) — required once a
    component or a listed service reaches `OutboundCalls`, a fenced-effect store or the outbound-call
    store through its `deps` (an abstract dependency by the listed class it is given, an
    `InjectionToken` by its value's class)
    (`[application.idempotency-key-required]`), never an unkeyed digest (a key made without it is
    `IdempotencyKeyMissingError`, `fenced-effect.idempotency-key-missing`). `previousIdempotencyKeyField`
    rotates it: fingerprints are compared under both keys (`EffectKey.previousFingerprint`, never
    stored, `isKeyFingerprint`) and stored under the current one, so an intent recorded before the
    rotation and retried during it replays or is reconciled — no conflict, no second call — and once
    the previous key is removed what was stored under it fails closed (a conflict, nothing sent);
    `testWith` and the unit runners give a key field with no value a test key — the test
    environment may leave it out —, as #778 does the PII key;
  - `pseudonymKey` is `piiKeyField`, typed as a `Secret` field of the environment contract
    (`SecretFieldOf<TEnvironment>`: a typo or a text field does not compile; the idempotency fields
    too); a key field that is also a model provider's `apiKey` (the built-ins' `openRouterApiKey`
    when none is listed), the mesh's `signingKey`, a `Secret` a listed class reads or another key
    field is `[application.pii-key-shared]` / `[application.idempotency-key-shared]`, and a key
    field whose `Secret` reads another key's variable fails the start, naming both fields; a named
    key field without a value fails the start, naming it (a named `piiKeyField` too — it no longer
    falls back to a key of the instance), and one that holds no `Secret` too.
    **Migration:** a fenced effect under a business key names its `fingerprint` (or
    `fingerprintPolicy: FingerprintPolicy.None`); `pseudonymKey` → `piiKeyField`; an application that
    uses business keys adds `idempotencyKey?: Secret` to its contract, `idempotencyKey:
secret("IDEMPOTENCY_KEY")` to each environment it runs on (not `test`) and `@Application({ idempotencyKeyField:
"idempotencyKey" })` (business keys are new in 0.1.1: no released row is keyed otherwise).

- **Reads and names of the outbound-call surface** (#825, from the 0.1.1 API review) —
  `app.pendingOutboundCalls(tenant)` returned every pending intent of a tenant at once; it is
  `app.pendingOutboundCallsOf({ tenantId, limit?, after? })` → `OutboundCallPage { calls, next? }`
  (default 100, at most 1000, `dto.invalid` otherwise — a cursor the store never gave too; the store
  itself refuses a limit that is no whole number from 1 with a `RangeError`), keyset-paged on the store's record order: a
  call pending for the whole read is listed exactly once, whatever is recorded, ends or is pruned
  between pages. `OutboundCalls(repository, settings, logger, clock)` takes every parameter (it
  logged nothing and ran on the wall clock when built by hand; a JavaScript caller's missing one is a `TypeError`), and a logger that throws is said once on the process (`process.emitWarning`, `AGBOSS_LOGGER_FAILED`), never swallowed in silence); `OutboundCallReconciliation` is a
  union by `verdict` (`CompletedReconciliation { result }`, `NotSentReconciliation`,
  `UnknownReconciliation { reason }`), still built only by `completed` / `notSent` / `unknown`.
  Names: `JsonResult` → `JsonValue`; `OutboundCallOutcomeStatus` → `OutboundCallSendStatus`; the three
  meanings of "superseded" apart — `OutboundCallLeaseState.Superseded` → `LeaseClosed`
  (`lease-closed`), the lease log's `OutboundCallEventOutcome.Superseded` → `AttemptSuperseded`
  (`attempt-superseded`) and `LeaseSuperseded` → `LeaseClosed` with `closedLease`
  (`OutboundCallClosedLease`, was `supersededLease`), the warning `outbound-call.lease-closed`; rows
  written before are read with the new names (`app.leaseEventsOf`, kept records).

- **The outbound-call contract fails closed** (#795, from the 0.1.1 API review) — three defaults
  that failed open and two names that misled, changed before the surface is published:
  - every `OutboundCalls.send` says how far its `notSent()` is trusted, a required `notSent`:
    `{ trust: NotSentTrust.Lookup }` (the lookup reads a record that does not expire, trusted at any
    age) or `{ trust: NotSentTrust.KeyReplay, keyRetention: hours(24) }` (the other system's replay
    of the key, refused past its retention as `keyRetention` was). The optional `keyRetention` —
    "unset: `notSent()` is trusted at any age" — is gone; leaving `notSent` out does not compile,
    and a JavaScript caller without it, with an unknown trust or a bad retention is refused before
    anything is recorded or sent (`InvalidNotSentTrustError`, `outbound-call.invalid-not-sent-trust`);
  - an attempt answered after a newer one took its intent over — both reached the other system —
    fails the step with `OutboundCallSupersededError` (`outbound-call.superseded`, a
    `StepFailedError`: `call`, `target`, `operation`, `idempotencyKey`, `attempt`, `supersededBy`),
    never a normal outcome; `OutboundCallOutcomeStatus.Superseded` is removed (the lease log's
    outcome stays, named `OutboundCallEventOutcome.AttemptSuperseded` by #825);
  - `new OutboundCallSettings({ …, requiresMask })` takes one options bag whose `requiresMask` is
    required (`OutboundCallSettingsOptions`), where a positional boolean defaulted to `false`; a
    JavaScript caller without it gets `true`;
  - the shared key is `effectKeyOf` / `EffectKey` / `EffectKeyOptions` / `effectKeyIdentityOf`
    (was `fencedEffectKeyOf`, `FencedEffectKey`, `FencedEffectKeyOptions`, `fencedKeyIdentityOf`);
    options are the input and settings the resolved value — `FencedEffectOptions` +
    `FencedEffectSettings`, `OutboundCallOptions` + `OutboundCallSettings` (was
    `FencedEffectsOptions`, `OutboundCallsOptions`), the per-call options of `send`
    `OutboundCallSendOptions` (was `OutboundCallOptions`). The fault suite's sabotage
    `s15-sabotage-retention-undeclared` is `s15-sabotage-replay-trusted-as-lookup`; a
    superseded definite failure and a call joined to a superseded one fail so too.

- **MongoDB: a missing ledger pruning mark counted spend twice** (#798, agbossjs/mongodb) — the
  #771 mark was created by the first prune, so a mark deleted by hand read as "never pruned", and a
  pruned entry saved again by a late pass was counted a second time. The mark is now made with
  `agboss_cost_entries`, in the transaction that creates it, and a save or a prune without it — or
  with a `prunedBefore` that is no date — fails closed with `MongoLedgerMarkMissingError`
  (`mongodb.ledger-mark-missing`), adding and deleting nothing, as `PostgresLedgerMarkMissingError`
  does. A restart never seeds it again. The message is the remedy.
  `@agboss/redis` keeps no ledger.

- **Another tree's approval was dropped from the history** (#676, after #663) — the pause answer
  log kept one answer per tenant and step key, and a step key names no tree: a pause of another
  tree under the same key (an id minted again that the kept ids miss) was asked again since #663,
  but its answer never reached `record.pauses`. The log is now one answer per pause of a tree
  (tenant, `rootExecutionId`, step key): the SQLite record store's migration 15 rebuilds
  `pause_answers` with every row and rowid kept; `executionRecordContract` gains the case.

- **A child's result lost when the host's clock stepped back** (#661) — a child's end was read at
  its thread's latest checkpoint, the greatest id — LangGraph's UUIDv6 of `Date.now()`. After a
  backward step of the wall clock (an NTP `settimeofday`: −50.8 ms where it was seen) the child's
  newest checkpoints sorted before older ones, the one before its action looked ended, and the
  parent got `undefined` for its result (a `DtoValidationError` at the parent's finish, or a value
  missing on the path). Now a child's end is read at the checkpoint its own run wrote last — a
  re-entered child and a remote child's parent at its thread's leaf —, on either placement.

- **A resume after the host's clock stepped back skipped the approved call** (#682) — LangGraph
  continues a resume, a recovery or a re-entered child from a thread's latest checkpoint, the
  greatest id. After a backward step it continued from the checkpoint before the step: the agent
  ran its earlier tool again and the approved charge never ran, though the run finished
  "Charged.". The application's checkpointer — whatever saver is listed, PostgreSQL's too — now
  reads the checkpoint written last: a write whose id sorts below its thread's greatest first marks
  the thread (namespace `agboss-out-of-order`), and a marked thread is read by LangGraph's step.
  An unmarked thread costs one more look per latest read. No API change.

- **An action ran without a fence after its `onActionStart`** (#662, found in the acceptance of
  #640): #640 checks the holder's fence right before an automatic undo's action; an ordinary action
  visit — the undo action a side path runs (`.onError(DeclinedError, toAction(RefundAction))`) and
  any forward step — awaited `onActionStart` (masked first, a model call with `detectWithModel`)
  and then ran with no check. Held there past its lease, its tree taken over and the action run by
  the new holder, the old holder ran it again: a refund (or a charge) paid twice when its effect is
  not fenced. Every action now checks its holder's fence right before `execute`, nothing awaited in
  between; a holder past its lease hands over.

- **A booking stopped by the budget at its refund was never refunded** (#675, a follow-up of
  #656): a main-path refund that is also a booking's undo, held back by the exhausted budget, with
  its own `.onError(BudgetExceededError, …)`, closed the booking as a failed undo — nothing was
  refunded. The forward visit stays stopped; the booking it would have closed is now undone at once
  as an undo (its own key `<step key>:compensation`, past the budget, durable once like the
  automatic undo), before the side path goes on: `Compensated`, or `Failed` only with the undo's
  own error.

- **An undo's fence was checked before its observers, not before the undo action** (#640, found
  in the acceptance of #605): the holder checked its lease, then awaited `onCompensationStart` and
  `onActionStart` — each event masked first, a model call with `detectWithModel`, and observers
  awaited one after another — before it ran the undo action. Held there past its lease, its tree
  taken over and undone by the new holder, it ran the undo a second time: a refund paid twice. The
  fence is now checked again right before the undo action, nothing awaited in between; the first
  check stays, so a holder already past its lease reports no `onCompensationStart`. #605's own test
  did not bite (its old holder was stopped at a checkpoint renewal before the undo); the new cases
  hold the old holder at the read of its undo's done mark, in `onCompensationStart` and in
  `onActionStart`, for a root's, a failed join's and a child's undo, and each check bites.

- **A failed join's undo ran again after a takeover** (#607): its undos wrote no done mark, so the
  instance that recovered the tree — from the checkpoint before the failure became durable — undid
  the booking a second time, a refund paid twice. Each undo of a failed join is now marked done
  (`@agboss/compensated/<key>`) before the next one starts and before the join's update or error is
  written; a recovering instance skips what is marked, and the join's update closes it so a side
  path's finish never commits it. Every automatic undo — a join's, a root's (failed, cancelled, out
  of budget), a child's on either placement, a recursion level's — is now proven to run to effect
  once across one and two takeovers.

- **The gate can no longer pass without the fault suite** (#630) — one run of `make check` ran 587
  files and not one of `tests/faults/`: vitest 3's forks pool skips a `singleFork` project whole when
  another fork of the pool rejects, and a test that held its fork 60 s with a synchronous child
  process made the fork's report to vitest time out. `npm run coverage` now holds vitest's JSON
  report against `packages/agboss/test-run.json` (`scripts/check-test-run.mjs`): every file of
  `unit` and `faults` ran a test, each at least its `minFiles`, else it fails naming the project and
  the files. The core's tests await their child processes (ESLint refuses `spawnSync`,
  `execFileSync` and `execSync` there). No API change.

- **An undo runs only while its holder holds the tree** (#605, found in the acceptance of #596 /
  #597) — a holder frozen right before its failed step's error reached the checkpointer, whose tree
  another instance took over and undid, ran the undo a second time when it thawed (a child's, or a
  root's own): its expiry timer had not fired yet, and nothing checked the lease before the undo
  action. Each undo action now runs only after the holder's own fence (`assertHeld`, #533): a holder
  past its lease hands over at the undo (`HandOverSite.Compensation`) and undoes nothing.

- **The linearizability checker places each operation inside its own span** (#617, found in the
  acceptance of #533) — it took an operation at the latest instant of an earlier one, past its own
  completion: a take of a live lease at 10 ms passed behind a frozen holder's renewal that answered
  at 40 s. An operation now takes effect within its span; the instants tried are the span's ends and
  just before and at each lease expiry inside it; one nobody saw answer may land any time after its
  invoke (a store applies a request whose caller is gone), so a take that landed after the expiry
  no longer fails a sound history.

- **An explorer case aborted while it shrinks a violation makes no store call after** (#618, found
  in the acceptance of #590) — the cutting down of a found schedule replayed it again and again,
  each replay resetting the store, after vitest had timed the case out and moved on. The cutting
  down, each replay and each walk now stop with the case's signal and time limit; the case still
  fails, with the schedule as found and why it was not shrunk.

- **The key-text cases catch an accent-insensitive collation** (#620, found in the acceptance of
  #533) — a store whose business-key column compares accent-blind (MySQL's `_ai_ci`, an ICU
  strength-1 collation, a unique index on `unaccent(key)`) and keeps each key as first given passed
  every case of `storeConformance`: "Zoë-17" found "Zoe-17"'s intent and replayed its payment. The
  round-trip keys now hold each one's accent-free twin ("café" and "cafe", "q̇" and "q", "straße"
  and "strasse"), each its own row.

- **A side path on a child's own error class is taken on every holder** (#598, found while fixing
  #596) — a child's failure that crossed a takeover (its claimed failure, #596; its undo's mark,
  #340) or an instance (an `AnyInstance` child's queue row) came back with its name and message
  only, so `.onError(PaymentDeclinedError, …)` matched on the instance that saw the failure and not
  on the one that took the tree over — a remote child's never. The failure's record (its class line
  by code, message and causes) is now kept there and rebuilt as a failure `.onError` routes as the
  original; a mark or a row written before this release routes as before, the same on every
  instance. A remote child's exhausted budget or failed undo now passes its parent's boundary as it
  is, as a local child's does.

- **A root's end is heard once** (#597, found in the acceptance of #562) — a root's holder that
  froze right after its tree's end became durable (its finish checkpoint, its failed step's error),
  whose tree another instance recovered and announced, announced the end again when it thawed, and
  its `app.execute` resolved with the output (or rejected with the tree's own error) as if it still
  held the tree. The end is now announced only while the pass holds the lease: the thawed holder
  stops at its own fence, rejects with `ExecutionLeaseLostError` and announces nothing.

- **An announced child failure stays the child's end** (#596, found in the acceptance of #562) — a
  `ParentInstance` child whose failure its parent's holder announced, the holder then frozen before
  its step was checkpointed, was run again by the instance that took the tree over: a step that
  now succeeded made the child heard failing and finishing and the root end instead of failing,
  and a child with an undo was heard failing twice. A child's failure is now claimed in the tree's
  store before it is announced (`@agboss/child-failure:<childExecutionId>`): one pass announces it,
  and a re-entry that finds the claim repeats it without running the step. A repeated failure keeps
  the error's name and message, not its class (as #340's unwinding mark): a side path on
  `ChildExecutionFailedError` / `StepFailedError` takes it again, one on the child's own error class
  by the cause chain does not.

- **Who calls is a key's text** (#589, found in the acceptance of #568) — an `ownerId` with a lone
  surrogate (`bob\uD800`, from `JSON.parse` of a token's `sub`) made `app.execute` on SQLite or
  PostgreSQL create a thread stored as `bob\uFFFD`'s, then refuse its own caller; the `bob\uFFFD`
  owner had the thread. `ownerId` at `execute`, `resume` and `cancel`, and a `Channel` pause's
  `answeredBy`, are now held to the key-text rules before anything is read or written:
  `dto.invalid` naming the field and the rule, never the id.

- **An empty fingerprint is not none** (#574, found by #533's mutation testing) — under a business
  key, a fenced effect with `fingerprint: ""` in flight on one instance beside one with no
  fingerprint was joined to it and got its result, though the pair made one after the other was
  `IdempotencyKeyConflictError`. Any text is a fingerprint, `""` too, and both orders are refused,
  in flight or stored; `fencedEffectContract` holds every store to keeping `""` as `""`.

- **The fault suite proves the payment's fence and refuses an opted-out set** (#584, found in the
  acceptance of #484) — no scenario let a zombie reach the outbound-call store after a takeover, so
  a store that recorded a payment's intent under any token passed all twenty; scenario 5c
  (`s05c-zombie-reaches-payment-first`) freezes a pod at its payment's intent while another takes
  the tree over and pays, and its stale write must be refused. And a set whose fenced-effect or
  outbound-call store declares `LeaseCheck.WithoutDoubleChargeProtection` passed the suite with no
  word of it: `faultSuite` now registers `fences atomically: no store declares
LeaseCheck.WithoutDoubleChargeProtection`, failing `[fault-suite.opted-out-store]`
  (`FaultSuiteOptedOutError`, naming the stores).

- **A child's end is heard once** (#562, found by #484) — a parent whose holder froze after its
  child ended, before its step was checkpointed, announced the child's `onExecutionEnd` (or
  `onExecutionError`), and the instance that took the tree over read the ended child again and
  announced it a second time (a third after a second takeover). An end is now announced only by the
  pass that ended the child, and only while that pass still holds the tree's lease: an
  `AnyInstance` child's finish by the worker whose completion of its queue row won, a cancelled one
  whose row went with its tree by the worker that stopped it, a child on its parent's instance by
  the parent's pass that ran it, a failure by the parent's pass that saw it happen (the undo runs
  there) — never by a parent that re-enters its step and only reads the end. The honest guarantee
  is at most once: a holder that freezes or crashes between the child's durable end and the
  announcement leaves it unannounced (Wiki → Guarantees-across-processes). The fault suite's
  `children-once` counts the observers' ends again — exactly one per finished child.

- **A minted thread id that never finds a free one is a typed error** (#613, found by #550's
  acceptance) — when the application's `IdGenerator` mints only ids the tenant already has (100
  tries), `execute` now fails with `DuplicateThreadIdError` (`run.duplicate-thread-id`: `generator`,
  `tries`, never an id) instead of a plain `Error` with no code, on every record store (PostgreSQL:
  agbossjs/postgres, the same error). `idGeneratorNameOf(generator)` (root entry) is the class a
  refusal names — the project's own, not the framework's check — for a store of your own.

- **A repeated execution id no longer joins another tree** (#591, found by #550) — an
  `IdGenerator` that repeats `newExecutionId()` (a sequential one restarted on a kept database, two
  tests on one file) gave a new root, child or recursion level the id of an older execution: one
  lease and fencing token, one lease log, one step key space — a fenced effect or an outbound call
  keyed by `<executionId>:<nodeId>:<visit>` replayed the other tree's stored result, and a finished
  tree's id could never take its lease. Every execution id the framework mints is now kept by the
  lease store before anything else of the execution is written (before its budgets' amounts, its
  thread, its lease, a child's marker): an id any execution had — of any tenant, running, paused,
  finished, failed or cancelled — is `DuplicateExecutionIdError` (`run.duplicate-execution-id`:
  `generator`, never the id), the root refused and a child's or a level's launch failed before it
  starts; of two instances minting one id at once, one runs. A resume or a recovery keeps its id and
  is not a create. A create that fails after its id was kept leaves the id taken, and nothing else.

- **An id the project's own `IdGenerator` mints is a key's text** (#578, found by #568) — the ids
  the framework mints (a root's, a child's or a recursion level's execution id, a new thread's id —
  at `execute`, a workflow run on its own and the eval runner) were never held to the key-text rules
  every id that comes in follows: a generator minting `x\uD800` and later `x\uDFFF` made two trees
  one lease, one lease log, one queue row and one fenced-effect scope on SQLite and PostgreSQL
  (both `x�` in UTF-8). Every minted id is now checked at the mint (`keyTextRuleOf`): one that
  breaks a rule (or is no string) is `InvalidMintedIdError` (`run.invalid-minted-id`: `generator`,
  `method`, `rule` — never the id), before it is used or stored. The built-in `RandomIdGenerator`
  and `SequentialIdGenerator` are unaffected; `app.resolve(IdGenerator)` gives the checked generator
  (`app.resolve(<its own class>)` the listed one).

- **A minted thread id is always a new thread** (#550, found by #533) — a store's `createThread`
  without a `threadId` handed out an id the tenant already had when its `IdGenerator` repeated one
  (two tests on one database both minting from `thread-1`): another workflow's thread, so the pass
  failed with `UnknownThreadError`, or another owner's thread of the same workflow, whose history the
  new execution joined. The core's stores mint the next id instead.

- **A tree whose undo a takeover finished keeps its undo actions** (#541, found by #484) — its kept
  record (`ExecutionHistoryRecord.compensations`, what `agboss records export` writes) listed none;
  it lists every undo action that ran, as its `onExecutionError` does.

- **A lone surrogate** (#530) is no business key or thread id (`InvalidBusinessKeyError`,
  `InvalidThreadIdError`): SQLite and PostgreSQL keep text as UTF-8, where two such keys were one
  row, and an outbound call's key threw `URIError`.

- **Keys with look-alike spaces are refused** (#547) — a business key and a thread id are refused
  when they hold a space other than U+0020 (Unicode `Zs`: U+00A0, U+1680, U+2000–U+200A, U+202F,
  U+205F, U+3000) or a line or paragraph separator (U+2028, U+2029) — `KeyTextRule.SpaceSeparator`,
  `space-separator` — and when a U+0020 starts or ends them or two come in a row —
  `KeyTextRule.Spacing`, `spacing`: `" order-1"`, `"order-1 "` and `"order  1"` were keys of their
  own beside `"order-1"` and `"order 1"`. The same entry points and messages as #538, the key never
  named. **Migration:** trim keys and thread ids, collapse runs of spaces and replace other spaces
  by U+0020 where they are made. A text that breaks several rules is named by the first in
  `KeyTextRule`'s order (`length`, `lone-surrogate`, `control-character`, `format-character`,
  `space-separator`, `spacing`, `not-nfc`), wherever each breach stands — the enum is declared in that
  order now (#547 acceptance).

- **Keys with invisible, private or unassigned characters are refused** (#556) — a business key, a
  thread id and a tenant id are refused when they hold a code point Unicode says renders as nothing
  (`Default_Ignorable_Code_Point`, whatever its category: the combining grapheme joiner U+034F, the
  Hangul fillers U+115F / U+1160 / U+3164 / U+FFA0, every variation selector — U+FE0E / U+FE0F too,
  so `"order:❤\uFE0F"` is refused —, the Mongolian free variation selectors and the property's reserved
  code points) — `KeyTextRule.Ignorable`, `ignorable` —; a private-use character or a noncharacter
  (U+FDD0–U+FDEF, U+xFFFE / U+xFFFF) — `private-or-noncharacter` —; a code point unassigned in the
  runtime's Unicode (`Cn`) — `unassigned`: a later Node may assign it a decomposition or make it a
  format character, refusing a key stored before; a code point never becomes unassigned again, so
  this rule never refuses a key it accepted (the categories the other rules read may change in a
  later Unicode — a refusal then, never a second charge, #587) — and U+2800 BRAILLE PATTERN BLANK — `blank`. The same entry points and
  messages, the key never named; in `KeyTextRule`'s order, after `spacing` and before `not-nfc`. During
  a rolling upgrade a key holding a character only the newer runtime's Unicode assigns is refused by
  an older instance — closed, nothing charged. **Migration:** drop variation selectors (an emoji
  without U+FE0F) and these characters where keys, thread ids and tenant ids are made.

- **A tenant id is a key's text too** (#552) — the rules of #538 hold a tenant id at
  `app.execute` (`tenant: { tenantId }`), `app.resume` and `app.cancel` (`dto.invalid`, the field
  and the rule named, never the id): a tenant id with a lone surrogate was written to SQLite and
  PostgreSQL as U+FFFD, so two tenants shared one thread, lease and business-key row, and its first
  execution failed with a raw `URIError` after binding the thread; an NFD or a zero-width tenant id
  was a second tenant of one customer. `app.cancel`'s thread id is checked as `execute`'s is
  (`InvalidThreadIdError`, the id kept out of the message and `onExecutionRejected`).
  So are the operator's reads (#568): `app.leaseEventsOf`, `app.outboundCallsOf` and
  `app.pendingOutboundCalls` refuse such a tenant id (`dto.invalid`) before the store is asked — on
  SQLite `t\uD800` read `t\uFFFD`'s pending charges and lease log —, and a trusted A2A request or MCP
  call under one is never deduplicated (its refusal was kept as the answer, under the merged key);
  its `onExecutionRejected` names the tenant `"default"`, as the event's documentation says, never
  the refused id. A tree's reads check its root execution id the same way (#580) (`dto.invalid` naming
  `rootExecutionId`: `r\uD800` read root `r\uFFFD`'s lease log), and `agboss records export
--tenant` and `agboss generate eval-case --tenant` refuse a tenant id that is no key's text (exit 2,
  `usage.option-value`, the rule named, never the id) instead of reading nothing.

- **Look-alike keys are refused, never charged twice** (#538) — a business key and a thread id
  are refused when they hold a C1 control (U+0080–U+009F, beside C0 and DEL), a format character
  (Unicode `Cf`: zero-width space and joiners — so emoji joined by U+200D too —, bidi controls,
  U+FEFF, the soft hyphen, tag characters) or are not NFC ("e" + U+0301; refused, never normalized
  silently, which would no longer replay a key stored before). `InvalidBusinessKeyError` and
  `InvalidThreadIdError` name the rule (`rule: KeyTextRule`, `keyTextRuleOf(text)` from the root),
  never the key; an invalid thread id is no longer echoed in `onExecutionRejected`. Checked by
  `effectKeyOf`, `OutboundCalls.send` and at every store's entry for a key built by hand
  (`checkedBusinessKey`, exported for a store of your own); new contract cases: keys of many scripts
  round-trip byte for byte and are each their own row, and a key built by hand breaking a rule is
  refused by every method. **Migration:** normalize a key where it is made (`text.normalize("NFC")`)
  and strip invisible characters from imported identifiers; `InvalidBusinessKeyErrorOptions` takes
  `rule` instead of `problem`.

- **A parent waiting for `AnyInstance` children is no longer taken over by another instance**
  (#516) — while it waited, the parent released its lease and only its own process knew the tree
  was live, so another instance's recovery sweep took the root over and the caller of a successful
  `execute` got `ExecutionLeaseLostError` or a "no longer queued" error. The yield is now visible in
  the store: `ExecutionLeaseRepository` gains `yield(lease)` / `reclaim(lease, duration)` (a yielded
  lease stays its holder's, is renewed, is refused to every other `acquire` until it expires, and is
  taken back at the next `token`). A holder that dies while waiting stops renewing, so its
  lease expires and the tree is recovered as before. **Breaking for a store of your own**: implement
  the two methods; `executionLeaseContract` checks them. The in-memory and SQLite stores implement
  them (SQLite adds the `yielded` column to an existing file).

- **A test that hangs fails fast** (#509): `testWith` bounds each app's close at the end of a test to
  10 s of real time — a run still frozen there (a step, a frozen lease, a wait on the
  `VirtualClock` nobody advances) fails the test with `AppCloseTimeoutError` (`test.close-timeout`,
  `@agboss/core/testing`) instead of hanging the run: vitest bounds no fixture's teardown.

- `checkpointSaverContract`'s `put` passes the changed channels' versions, as LangGraph does: a saver
  that writes values only for those versions (LangGraph's `PostgresSaver`) passes as it is (#511).

- **`workflowOf(W)` on the package installed from npm** — the application next to `W` was imported
  by Node, outside vitest (no decorators). A vitest preset, `agbossVitest()` from
  `@agboss/core/testing/vitest`, loads AGBoss and every file it loads by path through vite, in the
  test's module graph, and registers the matchers; `agboss create` writes it. Without it
  `workflowOf(W)` throws `TestSetupError` naming the fix. An existing project changes one line:
  `test: agbossVitest({ … })` in `vitest.config.ts` (the `setupFiles` entry may go). CI checks the
  packed packages in a project of their own (`npm run check:packed`) (#497).

- **A tree's kept record is saved before its cleanup** (#699) — the history record
  (`retention.executionRecords`) was saved after the tree's keys, its queued children and its pauses
  were removed, so a pod killed during that cleanup's round trips lost the record of a tree that had
  ended: nothing writes it later. The record is now saved first. Found by the fault suite's scenario
  12 on agbossjs/redis (a Redis child queue beside SQLite fencing).
  A tree ended without a pass (a paused tree cancelled, an unwinding takeover, a cancel request)
  keeps its record first too, pinned by a test (#787).

- **The explorer on a lease store alone** (#694) — a store set with a lease store and no
  outbound-call store (the coordination stores of Redis, `without` its fenced-effect and
  outbound-call stores) registered no `interleavings (<name>)` case at all: its leases were never
  explored. The world "every lease operation" now runs on the lease store alone — every schedule of
  two instances, seeded walks of three, every skew, no `leaseStateOf` step — with the two lease
  races (`retire` and `release` against another instance's take).

- **A child on any instance waits for its siblings' spend too — now pinned by a test, and the
  checkpoint write that waits for the pass's spend is mutation-tested** (#776) — the `settled()`
  before a child on any instance is queued (#732) covers spend a sibling branch tallies after the
  launching step's checkpoint, which the checkpoint gating does not: a test now holds a sibling's
  $60 write while a grandchild is about to be queued (without the wait it pays $50 twice beside it,
  $160 of $100). `SettledSpendCheckpointSaver` joins the `money` mutation shard.

- **A ledger write whose answer was lost is counted once by the pass's own checks too** (#770) —
  the write of a tallied spend (#727) that landed while its caller heard an error was held by the
  pass's next read of the counters while its tally still counted it: a check or a tally before the
  write was retried counted it twice, and a launch beside a step that paid $60 stopped with
  `BudgetExceededError` at "$146" for $86 spent of $100. A read now writes such spend again first,
  and fails when that write fails again.

- **A worker claims children on any instance up to its free step slots** (#767) — an instance with
  `maxConcurrentSteps` counted each `AnyInstance` child it ran twice while the child's step ran (its
  slot and its claim), so under a backlog it kept fewer children at work than it had slots. A claimed
  child now counts once — by the slot it holds, or as a claim while it holds none —, never more
  children than slots.

- **A spend that reaches a budget exactly exhausts it** (#728) — a float sum of costs lands a hair
  off its decimal value (eight $0.10 calls make 0.7999999999999999), so a $0.80 budget let a ninth
  step through. Spend and limit are compared in whole micro-dollars (rounded, no epsilon) before
  each step and model call, in the live tally, at a new execution's admission and for the
  application's spend outside an execution.

- **A model reply interpreter reads capped approvals** (#688) — on a cheap model "yes, up to $900" on
  a $1,200 call was read as not understood. For an approval role the answer tool names its decision
  (`approve` / `approve-with-changes` / `refuse`), the instructions say what a capped approval is in
  any language, and the answer's shape is checked, failing closed: an unknown decision,
  `approve-with-changes` without a correction, `approved` beside a decision or a correction that
  changes the call's shape (a new key at any depth, another kind of value, a list of another length)
  is not understood. A reply interpreter may change approved arguments within the call's DTO; put
  money limits in a guardrail or the action (a tool interceptor's `beforeToolCall` sees the corrected
  call before the tool runs).

- **The e-mail PII detector no longer takes a file extension into the address** (#729) —
  `anna@acme.com.pdf` was found as the address `anna@acme.com.pdf`, so its token, or the domain
  `replacePart({ keepDomain: true })` keeps, held the extension; `.mp4` cut the match inside the
  extension. The match drops its last label only when that label, with any letters or digits glued
  to it, is a common file extension that is no top-level domain (`.md`, `.zip`, `.py` are still read
  as domains) and what is left is a whole address; anything else is masked as before, so an address
  is never left unmasked (a property test holds it).

- **The linearizability checker follows a chain of expiries** (#750) — an acquire pinned by a
  renewal that the later answers pin inside its span was reported in a sound history (#660 tried one
  hop). Seeded histories the lease model answers itself (`linearizability-generated.test.ts`) are
  never reported.

- **The linearizability checker takes a renewal where the answers after it pin it** (#660, found in
  the acceptance of #617) — a renewal answered at 100 ms, then a take refused at 30 050 ms and the
  old token read as expired at 30 070 ms, is sound only with the renewal at 50–80 ms, which neither
  end of its span is: the checker failed it. An acquire, a renewal or a reclaim is now also tried
  where the expiry it sets meets another operation's span end.

- **Every dollar of a tree is counted once** (#685) — an `AnyInstance` child's spend was counted
  twice against the root's budgets ($60 spent refused as more): a counter read that overlapped a
  ledger write of the same pass, and a parent counting a remote child's spend from the ledger and
  from its own state. The meter's reads and writes now run one at a time, and a remote child's
  spend is taken in with a read of the counters before the parent's state shows it.

- **A child on any instance is never stuck behind a lease nobody runs** (#720) — a claim the store
  made whose answer was lost left the child `Running`; the reclaim kept its lease for the worker's
  next claim, and when that answer was lost too the lease was renewed for ever with nothing running
  and the tree never ended. A lease the reclaim's look did not start the child with now goes back.
  The child queue contract checks that a claim marks exactly the child it answers; the fault suite's
  `s16-claim-answer-lost` (`HoldRequest.loseAnswer`, `StoreAnswerLostError`) loses claim answers
  twice.

### Added

- **`toQuestion(…)` as an `.onError` side-path start** (#933, #950, #952; sub-issue of #910) — a
  side path may start with a question to a person:
  `.onError(StepFailedError, toQuestion(OwnerQuestion).returns(AnswerDto)…)`, exported from the root
  like the other starters.
  The question reads its `ask` from the path as `.toQuestion` does, the owner is asked with the
  drafted request and the typed answer goes on along the path (`.returns(AnswerDto)` follows the
  question; a class that is not a question role is a compile error). The same role may be on the
  main path and a side path. A side path that can catch a limit error (`BudgetExceededError`) and
  reaches a question is still `[graph.limit-handler-uses-model]`: a question is not among the steps
  that spend nothing. Additive; nothing breaks. A pause's expiry as the trigger comes with #941.
- **The A2A task store and the seams under it** (#807, phase P1 of epic #805; no wire change) —
  `A2ATaskRepository` (the contract; `InMemoryA2ATaskRepository`, `SqliteA2ATaskRepository`,
  `a2aTaskContract` in `@agboss/core/testing/contracts`, `storeConformance({ stores: { a2aTask } })`,
  readiness `ping()`): tasks by `(tenantId, taskId)`, messages unique on `(tenantId, ownerId,
messageId)`, a compare-and-set status with sticky terminal states, a paged list. `@Application({
a2a: { taskRetention } })` (default `hours(24)`) is swept by the recovery sweep; unfinished tasks
  never. Under it: a task id starts at most one execution, ever (a reserved execution id kept in
  the lease store's id arbiter; a taken id is `DuplicateExecutionIdError` before anything is
  written); a per-tree `cancelExecution` (the thread's other runs are never touched) and
  `executionStateOf` (not started, running, paused, finished, failed, cancelled, from the root's
  record, the paused run and the checkpoint thread); a projection observer, registered only when the
  application exposes an `@A2AExpose`, that writes WORKING, INPUT_REQUIRED (a channel-only pause: WORKING
  and "awaiting … out of band"), COMPLETED, FAILED and CANCELED, a terminal status only once the
  durable records show that end; and read repair — a task row left non-terminal is corrected from
  the records, and one whose execution never began past the start timeout is fenced and fails
  `a2a.start-lost`. A FAILED task carries the stable `errorCode` and the code's fixed text, never
  `error.message` (internal details, unmasked PII). It also tightens `app.cancel`: a run of the thread
  that paused while a cancel waited for the lease is never dropped. A new mutation shard, `a2a-tasks`.
  Shared by the instances, or no start: see #824 below.
- **`executionContext.fence` — fencing external writes with the step's lease** (#471) — the lease
  the current step runs under, to hand to a write the framework does not make (a SQL ledger, a
  payment gateway): its `scopeKey`, `tenantId`, `leaseExecutionId`, `token` (the lease's epoch) and a
  held-check, local and strict; a fence kept past its step refuses. A root, its `ParentInstance`
  children and its `ThisWorkflow` levels share the root's lease, an `AnyInstance` child has its own;
  a frame with no lease (a reply interpreter, `maxSpend()`, an eval judge, an MCP-exported tool)
  and `parent.fence` / `root.fence` are `ExecutionContextUnavailableError`. A write refused at a
  token the store has moved past is `ExecutionFencedError` (an `ExecutionLeaseLostError`), checked
  before the signal's reason everywhere a step ends — the holder of the fenced token is aborted
  with it, a tool's fence error runs no `onToolEnd` and no second model call, and a business error
  still takes `.onError(Error, …)`. A held lease is yielded to a child only while no step of the
  tree runs (#333). Testing: the `leases` fixture (`stall` / `resume`, a gate around the instance's
  lease calls) and a held lease in every unit runner and `testExecutionContext`. The member names
  were reviewed since: see #825 and #847.
- **The fenced effect** (#500) — one call makes a protected write exactly once per step, however
  many times the step runs: the lease, the scope's highest token, the key and the write are checked
  and made in **one transaction** of the store (a lower token is refused even when the key exists —
  the zombie writer; a key already stored replays the first result, `work` not called; two calls of
  one key join). The first stores are `InMemoryFencedEffectRepository` (the default) and
  `SqliteFencedEffectRepository` (the work gets the connection's `DatabaseSync` and must be
  synchronous), beside the lease store of their database (`[application.fenced-effect-lease-store]`
  names a mismatch, `FencedEffectStoreMismatchError` the unlisted default's first call). `@Application({
fencedEffects: { maxResultSize, retention } })` (64 KB, 24 h; `[application.fenced-effects-invalid]`;
  `FencedEffectResultTooLargeError`), swept by the recovery sweep. A unit runner holds its lease in
  the store's own lease store. `fencedEffectContract` in `@agboss/core/testing/contracts`. Its names
  were reviewed: see #890 (`FencedEffects.runOnce`) and #508 (business keys). The flow-patterns
  credit desk charges through it.
- **Calls that leave the system: an intent before the send, reconciled on recovery** (#505) —
  `OutboundCalls`, a core service: `send(key, { target, operation, request, send, reconcile })`
  records an intent in a fenced write, confirms the lease, sends under the step's signal and marks
  the intent `Completed` or `Failed`. An intent left `Pending` (a crash, an abort: nobody knows
  what arrived) is **never re-sent blindly**: `reconcile(lookup)` answers `completed(result)` (the
  step goes on with it), `notSent()` (sent once more with the same key, attempt + 1) or
  `unknown({ reason })` (`OutboundCallUnreconciledError`, the intent stays pending for the
  operator). **One sender per attempt**: an attempt has an owner, and the move back to `Pending` is a
  compare-and-set in the fenced transaction; a rival that loses sends nothing and replays the result
  or gets `OutboundCallInFlightError`; a second send of a key this instance is sending joins it.
  The request, the result and a failure's text are **masked when written**, by the calling frame's
  mask, so every read shows what is stored; `reconcile` gets the stored request and the key;
  an application with PII policies and a frame with no mask is refused
  (`OutboundCallUnmaskedError`) before anything is stored or sent. `OutboundCallRepository`
  (`InMemoryOutboundCallRepository` and `SqliteOutboundCallRepository`; `outboundCallContract`);
  `app.outboundCallsOf({ tenantId, rootExecutionId })` and `app.pendingOutboundCalls({ tenantId })`;
  `@Application({ outboundCalls: { maxPayloadSize, retention } })` (64 KB, 168 h; a `Pending`
  intent is never swept). Every move is told, never with its payload: `onOutboundCall`, the lease
  log's row and `ExecutionHistoryRecord.outboundCalls` (so `agboss records export` carries them).
  An `AnyInstance` child's run context carried no mask and a `ParentInstance` child its parent's:
  both carry the child workflow's own now. The flow-patterns travel desk books through it. The
  reads and defaults were reviewed since: see #795 and #825.
- **The store contract suites are published: `@agboss/core/testing/contracts`** (#481) — one
  function per contract (the lease, record, tree, child queue, paused execution, history, cost
  ledger, rate limit, mesh request and checkpoint saver contracts, later the fenced effect,
  outbound call and A2A task ones) over a `ContractTarget` (`name`, `instance(seam)`, `reset?`,
  `close?`) and a `StoreSeam` (`clock`, `instanceId`, `application`); each case runs on a fresh
  virtual clock after `reset()` on two instances of the store, with the core's case names. A store
  outside the core runs them on its own implementation; the core's in-memory and SQLite stores run
  the same suites. `storeConformance` (#526) runs all of them at once.
- **A lease can be retired for good** (#520) — `ExecutionLeaseRepository.retire` (first named
  `finish`, renamed by #847; a new abstract member, breaking for a store outside the core): the work
  under the lease is over, so no later take of that key gets a lease, from any instance, at any
  time (it matches the lease as `release` does, so another holder's is kept; a retired lease cannot
  be renewed, yielded or reclaimed; on SQLite `released = 3`, no migration). A child that answers or
  fails retires its lease (a `Paused` one releases, `app.resume` runs it again); a root's lease is
  never retired. Every take that could meet finished work looks twice, before it asks the store and
  once the store gives the lease (a child's claim and reclaim read its queue row, a root's takes —
  recovery, a cancel request, an undo — read its record); work over before the ask requests no
  lease, over after it gives the lease back at once, and neither writes a `Takeover` row or calls
  `onExecutionLeaseTakeover`. A failed read counts as not over. A claim whose lease was not free
  goes back to the queue only while its row is still that claim (it could re-insert a child whose
  tree had ended), and a reclaim whose re-queue fails releases its lease.
- **The store-backend errors say what to fix** (#539, #549) — `[application.store-backend-mismatch]`
  names what to list: a lease store declaring the fencing store's own backend (the core's when there
  is one, else "a lease store declaring backend "postgres:billing""), or a fencing store on the
  leases' backend; it no longer suggests SQLite stores for every backend. Two listed stores of one
  fencing contract (two fenced-effect stores, two outbound-call stores, two lease stores) fail at
  assembly with `[di.ambiguous-implementation]` naming both with their backends — before, only the
  first was checked and the second failed at its first use. All violations of every contract are
  reported together.
- **`signedMeshEnvelope(options)` and `totalCost(records)`** (#521) — `signedMeshEnvelope` in
  `@agboss/core/testing` builds the `agboss-mesh` header text a real client signs (same fields, same
  order, byte for byte), from a `KeyObject` or a PKCS #8 PEM (a key that is not Ed25519 throws
  `TestSetupError`); `totalCost` is exported from the root: the sum `CostLedgerRepository.saveAll`
  adds to each counter.
- **The fault suite's `one-owner` checks writes the pod never heard answered** (#840, #842, #876,
  #882) — a fenced write a store let through at a token no lease grant gave (a forged or stale token
  whose write found its key already there included) is a violation naming the token and the write,
  and a write whose pod was killed between the write and the record is read back from the rows the
  fixture reads at the end of the run (a fenced effect's stored token, an outbound call's row) and
  checked against the grants. A store that accepts a stale token in that window now fails; the
  published suite's checks got stricter, no API changed. Limits are in the code's comments: no store
  reads fenced-effect rows back except by key, and a stale outbound write a later write moved the
  row on from is out of reach (the later write is checked on its own).

- **A typed A2A client can take some of its skill's finishes** (#916): by default an `@A2AAgent`'s
  `output` must accept every finish of the skill (`[a2a.schema-mismatch]` names each one it does
  not, before anything is sent). `target: { finishes: ["answer-workflow-finish"] }` narrows the card
  check to those finishes — each must be one of the skill's (`[a2a.unknown-finish]`; at assembly a
  name no `@WorkflowFinish` could have, an empty list or an untyped agent) — and a task that ends at
  another finish fails with `A2AUnexpectedFinishError` (`a2a.unexpected-finish`: `agent`, `finish`,
  `finishes`, `taskId`) before its output is read, for `.onError`. `agboss describe` and `--json`
  show the list; `check --federation` compares only the listed finishes (`[federation.unknown-finish]`).

- **`provide(TOKEN, Class)`, `EXECUTION_ID_STORE`, `SchemaSetup`** (#891, API review G11): a class
  the container creates for an `InjectionToken` (`ClassProvider`), registered under the token only —
  no `new`, no second implementation of a contract it extends; `EXECUTION_ID_STORE` /
  `ExecutionIdStore`, where a coordination lease store (`@agboss/redis`) keeps the execution ids it
  hands out — `provide(EXECUTION_ID_STORE, PostgresExecutionLeaseRepository)` (or Mongo's); the
  enum `SchemaSetup { Check, MigrateOnStart }` the database store packages share
  (`postgresSchemaSetup`, `mongodbSchemaSetup`). `agbossVitest()` inlines every `@agboss` package
  (`/@agboss\//`), so a store package shares the test's core (it loaded a second, undecorated copy).

- **A2A skills that answer with a direct `Message`** (#860, epic #805) — an exported start declared
  `@A2AExpose({ skills: { [start]: { reply: A2AReply.Message } } })` (default `A2AReply.Task`)
  answers `SendMessage` with a `Message` and no task: its finish's output as text, data or file
  parts (#859), `returnImmediately` ignored, `SendStreamingMessage` one frame — the message — then the
  end, `GetTask` or a follow-up naming it `-32001`. Its workflow is stateless, checked at assembly on
  every node: no pause, no fenced effect, outbound call or A2A call through any service a node or a
  tool injects, only `@Tool({ readOnly: true })` tools and no `@McpTool`, no undo, no child workflow
  (`[a2a.message-skill-pause]`, `-effect`, `-tool`, `-compensation`, `-child`; a reply for no export
  or a `defaultSkill` that is none `[a2a.unknown-skill-option]`). `@A2AExpose({ defaultSkill })`
  runs a message that names no skill. The replies live in the new `A2ADirectMessageRepository`
  (`InMemoryA2ADirectMessageRepository`, the default; `SqliteA2ADirectMessageRepository`;
  `@agboss/postgres` and `@agboss/mongodb` ship theirs; `a2aDirectMessageContract`,
  `storeConformance({ stores: { a2aDirectMessage } })`), on the A2A task store's backend
  (`[a2a.message-store-not-shared]`): one `messageId` is one message across both reply modes — its
  id claimed among the task store's messages in the same atomic write, another message under it
  `-32602 a2a.message-id-reused`. A resend within `@Application({ retention: { a2aMessages } })`
  (default `minutes(15)`, above the lease) gets the same message, a concurrent duplicate waits for
  it — the model called and charged once; an attempt is bounded (its run aborted at 25 s and on the
  caller's disconnect, its row in flight 30 s), never continued by a recovery
  (`withoutRecovery`: an instance taking its lease over ends it as cancelled — and, for a skill
  that can call a model, keeps one call of unknown cost in its record, `spend.unknownCalls`, what
  `agboss records export` writes, under the run's ledger key `unknown:lost-run:<tenantId>:<runId>`,
  counted in `agboss.instance.costs.unknown`, as #853's lost passes), and one lost — a crash — is
  taken over once by a resend or the sweep, which removes its files. The sweep removes completed
  replies only: an attempt in flight keeps its row and its id's claim however old its message, and a
  message taken over is accepted anew (its retention counted from the takeover), so a reply a
  takeover keeps is never thrown away under a waiting resend. The card publishes each skill's `reply` and
  the mesh extension's `messageIdempotencyRetention`; a trusted caller's reply carries the signed
  run report in `message.metadata[mesh-uri].report`. The client takes a `Message` answer without
  waiting for a task, settles its report, and trusts a resend to a direct-reply skill only within
  its `messageIdempotencyRetention` (15 min by default) — past it `OutboundCallUnreconciledError`;
  a message with no readable output is `A2ARemoteCallError` `no-task`. `@Tool({ readOnly })` is new.
  The official TCK's `DM-MSG-001` passes: 67 of 67 `MUST` requirements.
- **File parts in A2A messages and artifacts** (#859, epic #805) — a skill whose input DTO holds
  `A2AFileDto` fields (`@Nested(A2AFileDto)`, `@ListOf(A2AFileDto)`) takes `raw` and `url` file
  parts: each into the field its `metadata["https://agboss.dev/a2a/skills/v1"].field` names, else
  in order; never from a data part (`-32602 a2a.file-field-in-data`), and only at a DTO's top level
  (`[a2a.nested-file-field]`). Bounded by
  `@A2AExpose({ skills: { [id]: { files } } })` over `@Application({ a2aFiles })` (`maxFileSize`,
  `maxTotalFileSize`, `maxFiles`, `allowedMediaTypes`, `allowedFileOrigins`; 64 KB, 64 KB, 5, images
  / PDF / text / Markdown / CSV / JSON, none by default; `[a2a.file-options-invalid]`), each file's
  bytes checked against its media type (magic bytes, UTF-8; `-32602 a2a.media-type-mismatch`, a
  type not taken `-32005`), a file by url fetched once at the admission — `https:` on an allowed
  origin only, redirects by hand (≤ 3, each origin checked), never a private address, the read
  stopped past `maxFileSize`, bound to the request's end and `a2aHttpListener({ fileFetchTimeout })`
  (10 s) — and a resend never fetches again. A finish whose output holds files (`WorkflowFinishFileDto`,
  `WorkflowFinishFilesDto`, any DTO with file fields) answers with file parts in its artifact; steps
  read and make files with the `A2AFiles` service (`read`, `save`, `fromUrl`); the card lists the
  media types in `inputModes` / `outputModes`; `maxBodySize` grows with `maxTotalFileSize`. Files ride
  inline in the task's records with no store listed (`[a2a.inline-files-without-store]` above 64
  KB, `[a2a.file-store-required]` above 256 KB) or in an `A2AFileRepository`
  (`InMemoryA2AFileRepository`, `LocalDiskA2AFileRepository` on `a2aFilesPath`,
  `S3A2AFileRepository` — plain `fetch`, Signature Version 4, `a2aS3Bucket` / `a2aS3Region` /
  `a2aS3Endpoint?` / `a2aS3AccessKeyId` / `a2aS3SecretAccessKey`; `a2aFileContract`
  in `@agboss/core/testing/contracts`; `[a2a.file-store-not-shared]` for one host's store on shared
  leases), removed `retention.a2aFiles` (default `a2aTasks`, at most it) after the task is over —
  never while it waits. The client sends `A2AClientFile.fromBytes(…)` / `.fromUrl(…)`, reads file
  parts into the output DTO (a foreign agent's too), gives `A2ATaskResult.files` and
  `client.downloadFile(file)`. The official TCK's `DM-ART-001` file variants pass.
- **The AGBoss mesh over A2A v1.0, both sides** (#810, epic #805) — the A2A server checks a
  `SendMessage`'s envelope (`message.metadata["https://agboss.dev/a2a/mesh/v1"].envelope`) before
  the caller resolver and before anything runs: its audience first, against the application's own
  name (fail closed, mesh settings or not), then a known issuer's signature, replay window and the
  `bodyHash` of the message as decoded — `401 mesh.*`; a chain through the skill or past
  `maxMeshHops` is a `REJECTED` task with the limit's code and facts, which the client rebuilds into
  the same `MeshLoopDetectedError` / `HopsLimitExceededError`; a trusted caller's chain, origin,
  budget and deadline bind the remote execution, and its completed task carries the signed run
  report (`task.metadata[uri].report`, also on the stream's last status update). The card declares
  the mesh extension (`idempotencyRetention` = `retention.a2aTasks`) and echoes it. The client
  charges an A2A call's price and its report's excess on every pass under the call's own ledger
  identity (`UsageRecord.ledgerKey`, `LedgerKey`): a takeover that replays the accept charges them
  exactly once (price 1, report 3 → 3); a report must name the call's task; an agent that does not
  echo the extension is called without the mesh, said in the tool call's record (`remote: { …,
mesh: false }`) and in `agboss describe` (`a2a agents`, `mesh: not guaranteed`). An action's
  remote call passes its budget down too. `A2ATaskRecord.meshBodyHash` (SQLite: a column added on
  open), `A2ATaskStatus.errorDetails` / `spentUsd`, with `a2aTaskContract` cases.
- **A2A tasks shared by the instances, or no start** (#824) — `A2ATaskRepository` declares its
  backend (`static store = { backend }` since #825; the in-memory store `"in-memory"`, `SqliteA2ATaskRepository` `"sqlite"`;
  `PostgresA2ATaskRepository` in `@agboss/postgres` and `MongoA2ATaskRepository` in
  `@agboss/mongodb` share them on those databases). An application that serves A2A (`@A2AExpose`)
  on a lease store its instances share keeps its tasks where they share them too, else it does not
  assemble — `[a2a.task-store-not-shared]`, naming the store to list: on each instance's own
  memory a message resent to another instance would start a second execution. Redis keeps no A2A
  tasks. `ListTasks` answers `totalSize` — every task the filters match before paging, the same on
  every page — and `pageSize` the page size used; `statusTimestampAfter` filters in the store. The
  store contract gains `A2ATaskQuery.statusAtAfter` and `A2ATaskPage.totalSize`, with
  `a2aTaskContract` cases and sabotages.
- **Reranking for knowledge bases** (#703) — `@Rag({ rerank: { by, candidates, topK, onFailure } })`
  fetches `candidates`, a `@Reranker` re-orders them, and the agent gets the best `topK` (one name
  with `@Rag({ topK })`, #818), in tool and context mode. `by` is a `RerankerClass`: another class
  does not compile (#818). The core's LLM reranker (`@Reranker({ name, description, model? })` on a
  class that `extends ModelReranker`, default
  `openai/gpt-4.1-nano`) runs on the application's model providers — its cost in the turn's
  `retrieval` spend and every budget, its call traced (`rerank:<name>`), scripted in tests with
  `mockLlm(Reranker)`. A dedicated rerank API plugs in as `@Reranker({ decidedBy: DecidedBy.Code })`
  - `implements RerankerHandler` on its own SDK (`rerank(query, candidates, { topK, signal, tenantId
})` → `RerankResult`; `DecidedBy` and `RagSearchResultDto` come from `@agboss/core/rag` too). A reranker's result must be a subset of the
    tenant's candidates. On a failure: the retrieval's own order with a `rerank:<name>:fallback` span
    (default), or `RerankFailurePolicy.FailStep` → `RerankFailedError` (`step.rerank-failed`;
    `new RerankFailedError({ rag, reranker, cause, usage })`).
    `ragConnectorContract` takes `rerank` to run its cases through the reranking.

- **The races the store contracts were missing** (#695, found by `@agboss/mongodb`, #527) — the
  lease contract races two instances' `acquire` of one free lease (never leased, released,
  expired), round after round in both orders: exactly one is given it. A lease store that checks,
  then writes, passed every other case. The fenced-effect contract hands the lease over **while**
  its holder's write runs: the hand-over waits for the write, or the write is refused. A store
  whose lease check takes no lock (a read in a MongoDB transaction) passed the zombie's race of the
  same key. The record contract's compare-and-set race no longer asserts which of two instances'
  writes lands, only that exactly one does and the record holds it; nor does the paused-execution
  contract's race of two resolves of one pause (#704).

- **Fault scenario 12b** (#607) — `s12b-marked-undo-not-again`: a pod frozen right after it marked
  its undo done, before it failed the tree. The next pod takes the tree over and ends it without
  undoing again: the reservation is released once. `StoreHoldPoint.TreeSaveIfAbsent` holds a tree
  key's write by its family; `no-undo-on-hand-over` also fails a declined order released twice. A
  tree store that forgets the done marks fails 12b.

- **Fault scenario 5d** (#608, the gap #584 left) — `s05d-zombie-recorded-not-sent`: a pod frozen
  right after recording its payment's intent and before sending it, thawed after another pod took
  the tree over. The new holder reconciles the pending intent and pays once; the zombie is refused
  at its renewal before the send and hands over: one gateway request, one payment. A lease store
  whose renewal says yes to a lease that is over fails it on `effects-once` and `linearizable`.

- **Mutation testing of the fencing modules** (#533) — Stryker on the leases, the holder's fence,
  the held lease, the fenced effect, the outbound call's protocol and store, and the store's clock,
  in a CI job of its own: every mutant is killed by a test or justified at the code; the job fails
  below 100 %.

- **The interleaving explorer** (#533) — `storeConformance` now runs `interleavings (<name>)` on a
  set's fencing stores: a deterministic scheduler of simulated instances that take, renew, yield,
  reclaim, release and finish a tree's lease, ask `leaseStateOf`, write the step's fenced effect and
  move an outbound call through its protocol, one operation at a time — every schedule of two
  instances up to a depth (each state once), seeded walks of three, the second instance's clock off
  by ± lease/2, ± lease and ± 10 × lease while the store keeps the run's time — and every
  two-outcome race of the contracts forced in both orders (`retire` against a take, a release, a
  `leaseStateOf`, a write against its hand-over, each compare-and-set of an intent). After each step
  it checks one live holder, no write at a superseded, closed or expired token, one effect per key,
  one charge per business key and no takeover of finished work; a failure prints the minimal
  schedule. Its budget is
  `storeConformance({ interleavings: { depth, walks, walkDepth, seed, timeLimit } })`
  (`AGBOSS_EXPLORER_SEED`), `false` to leave it out. A search that runs out of `timeLimit` (default
  8 min) or is aborted with its case stops and fails with what it explored — schedules, states and
  how many it left — never a pass, and never goes on resetting the store under later cases (#590).
  Wiki → Your-own-store.

- **The linearizability checker** (#533) — every fault run's store history is checked against the
  sequential model of the fencing stores (`faultViolationsOf` → `linearizable`): one order of the
  recorded operations, each at an instant of its span on the store's time, in which every answer is
  the model's; an operation nobody saw answer may or may not have taken effect. A part with none is
  reported with the longest order found and what could not follow it. `linearizabilityOf(history,
{ timeScale })` (`@agboss/core/testing/faults`) checks any history; the store set says
  what its stores decide by (`FaultStoreSet.storeTime`, #799: a database's own clock is read at 1). The history
  now keeps a lease's length, a claim's expected state and an ending's owner.

- **The fault suite** (#484) — `@agboss/core/testing/faults`, a published entry of its own (never
  loaded by the root): `faultSuite({ name, storesModule, database: { url, reset }, timeScale? })` runs
  the fixture application in real `node` processes on one database — SIGTERM, SIGKILL, SIGSTOP /
  SIGCONT, the database cut by a TCP proxy per pod — and checks after each of its 20 scenarios (#533:
  two of a pod whose clock is ten leases ahead or behind)
  that each tree had one owner at a time, every child and every charge happened once, a hand-over
  undid nothing and every tree finished (`FaultInvariantError`, each invariant named). Store hold
  points for any store (`withHoldPoints(Store)`, `StoreHoldPoint`) force the order of operations
  across processes, and the run's history (`OperationHistory`) keeps every store operation's
  invoke and complete. The core runs it on SQLite; Wiki → Guarantees-across-processes.

- **Business idempotency keys** (#508) — `effectKeyOf(executionContext, name, { businessKey,
fingerprint? })`: one fenced effect or outbound call per tenant, name and business key, whatever
  step, execution or thread makes it; another fingerprint is `IdempotencyKeyConflictError`; a
  business key shows only by its keyed handle. A pending call under a business key is in flight
  while the lease that wrote it is live (`OutboundCallRepository.leaseStateOf`, an expired lease
  closed by the check in one atomic step); a holder waits for its attempts within
  `@Application({ outboundCalls: { attemptTimeout } })` (default `minutes(2)`, from the attempt's
  start) — a send still hung past this bound can coincide with a reconcile and a resend; the provider must deduplicate on `call.idempotencyKey` (G1). `OutboundCallResultNotStoredError`, `OutboundCallSupersededError` (#795) and the
  `outbound-call.*` log codes; no read shows a fingerprint.

- **Handover telemetry: the lease log** (#501) — a takeover of a tree's lease is told and kept:
  `onExecutionLeaseTakeover` (`ExecutionLeaseTakeoverEvent`: the new holder and token, the expired
  holder when the store names it — `ExecutionLease.takenOverFrom`, optional for an external store —,
  `LeaseTakeoverReason`, the head checkpoint) and a `Takeover` row of the new infrastructure contract
  `ExecutionLeaseEventRepository` (in-memory default, `SqliteExecutionLeaseEventRepository`, the
  published `executionLeaseEventContract`), always written, read with `app.leaseEventsOf({ tenantId,
rootExecutionId })` and removed by the recovery sweep after `@Application({ retention: { leaseEvents } })`
  (default `hours(24)`). A step handed over (a lost lease, a fenced write, the app's stop) is told
  and kept too: `onStepHandedOver` (`StepHandedOverEvent`, `HandOverReason`, `HandOverSite`) and a
  `HandedOver` row, once per error at the innermost site, written before the moving call rejects;
  a kept `ExecutionHistoryRecord` carries its tree's rows as `leaseEvents` (and so does
  `agboss records export`). Every call of a fenced effect from a step is told and kept as well:
  `onFencedEffect` (`FencedEffectEvent`, `FencedEffectEventOutcome`: ran, replayed, joined,
  refused — never the result) and a `FencedEffect` row, so the public log alone tells a zombie
  refused at its write from one that never reached it, and a replay from a new write.
  `FencedEffectAsyncWorkError` moved to the SQLite store's module (still exported from the root).

- **A store outside the core on the public surface alone** (#511, found by `@agboss/postgres`):
  `@Injectable({ environmentFields })` + `EnvironmentField` — a class declares the environment fields
  it reads, checked at assembly for every listed class and every class its `deps` reach
  (`[environment.missing-field]`, `[environment.conflicting-field]`; `SqliteConnection` declares
  `sqlitePath` so); `VirtualClock.track(work)` and `{ settleTimeout }` — `advance` waits for tracked
  work (`UnsettledWorkError`), and the published contract suites track every store call of their
  targets; every type an infrastructure contract names is exported by the root entry (`Tern`,
  `NewTern`, `TernOutcome`, `Summary`, `NewSummary`, `ConfigSnapshot`, `VersionScore`,
  `ExecutionData`, `CostReport`, `Usd`, …), a test enforces it.

- **Tag-triggered releases** (#691) — `.github/workflows/release.yml` publishes `@agboss/core`
  then `@agboss/cli` with npm provenance on a pushed tag `vX.Y.Z`, only when CI passed on that exact
  commit; agbossjs/postgres publishes `@agboss/postgres` on `postgres-vX.Y.Z` on the core from npm.
  `RELEASE_CHECKLIST.md` is the maintainer's ordered runbook.

- **Question roles: a workflow asks a typed question and goes on with the typed answer** (#659) —
  `@ChannelRole({ ask, answer, answerer })` (a name ending with `-question`, optional
  `replyInterpreter` and `maxVisits`) is back (#647 had removed the form, nothing could ask it), and a
  flow step asks it: `.returns(AskDto).toQuestion(Role).returns(AnswerDto)` (`question(Role)` for
  its own path). The step pauses like any pause — `result.pending` (`kind: PauseKind.Question`,
  the masked ask), `answerer` (who may answer; #934 — `answeredBy` is the person who did), the pause
  records and their retention, `result.record.pauses` —
  and the answer goes on the path: `app.resume({ pauseId, decision })` validated as `AnswerDto`,
  `{ reply }` read by the role's `@ReplyInterpreter` into it (not understood → the pause stays
  pending), or the channel's `ChannelOutcome.decided(answer)` at once. Exactly one answer wins,
  another instance continues it, a cancel withdraws it. `ChannelRoles` types `ask` / `answer`,
  `agboss describe` prints where each question is asked. A failed `send` is `QuestionFailedError`
  (`step.question`). `PendingPause` is now a union on `kind` (`PendingApproval` |
  `PendingQuestion`); a pause record's `ask` is a `PauseAsk`.

- **An agent asks a question role as a tool** (#712) — `@Agent({ tools: [SpendingLimitQuestion] })`:
  the model calls the role (input = its `ask`), the loop pauses on the role's channel before the
  move's other tools run, and the typed `answer` (a decision, an interpreted reply or the channel's
  `decided(…)`) is the call's result, PII-masked; every guarantee of a question step holds, the
  role's `maxVisits` bounds one visit's calls, budgets and the fence are checked before each ask.
  `callTool(Role, ask)` scripts it; an approval role in `tools` is `[channel.approval-role-as-tool]`.

- **A child queued in another process wakes the claimers at once** (#777) — the optional
  `ChildExecutionQueueRepository.watchQueued(onQueued)` (`ChildExecutionQueueWatch`): a store that
  can be woken (PostgreSQL `LISTEN` / `NOTIFY`, a MongoDB change stream) has every instance with a
  free step slot claim a child another instance queued as soon as it is queued, instead of at its
  next sweep (every 30 s). A hint only: a wake-up lost is claimed at the sweep; a watch that does not
  open is warned (`child-queue.watch-failed`) and opened again at the next sweep. The contract suite
  checks a store's watch when it has one.

- **`testReplyInterpreter(Role, { model })`** (#644) — a role's `@ReplyInterpreter` on its own:
  `{ ask, reply }` in, `{ isUnderstood: true, answer }` or `{ isUnderstood: false, reason }` out, as
  `app.resume({ pauseId, reply })` reads it; a code one through its container, a model one on its
  script.

- **DX papercuts** (#644): `[application.pii-instance-key]` only when something makes a PII token (a
  policy, a `sensitive` field — a text start's optional `sender` is one); `[application.in-memory-pauses]` names the store left in memory; an
  OpenAI-compatible provider without `requestFields` is `[model-provider.request-fields-missing]` at
  assembly; a unit runner's `environment` takes only the fields the unit reads, and the SQLite
  error says how to pass `sqlitePath`; a cancelled launch branch keeps no raw `AbortError`.

- **`[limits.max-steps-below-worst-case]`** (#643) — `agboss check` warns (an error under `--strict`)
  when a hand-set `maxSteps` is below the worst case of a flow whose every loop `maxVisits` bounds:
  the run would fail with `StepsLimitExceededError` before the loop's own
  `.onError(VisitsLimitExceededError, …)` ends it. The message names the loop and the `maxSteps` that fits.

- **`PauseAnswerRecord.asked`** (#688) — the call as asked (an approval's tool and its own arguments,
  before any correction a reply made) or a question's ask, masked like `decision`: beside the call as
  it ran, every change a reply made is auditable. Absent on a record kept before.

- **The business-key identity and the outbound call's runtime are mutation-tested** (#626) — the
  `keys-and-calls` Stryker shard joins `fencing` and `sqlite-stores`, cold every night, failing below
  100 %. Wiki → Guarantees states each shard's counts from the cold run of `0ed7fb7e` (406, 857 and
  271 mutants; every one killed, timed out or justified where it stands).

- **Takeover, recovery, undo and the budgets' money are mutation-tested** (#633) — five Stryker
  shards join the three: `takeover` (the lease's yields, attempts and takes, the hand-over),
  `recovery` (the sweep, a root taken over, a tree's end and moves), `undo` and `unwind` (each
  automatic undo, its entries, marks and registry; a step's, a child's, a failed join's and the
  root's unwind) and `money` (the budget meter, the application's spend, the cost ledgers), cold
  every night, failing below 100 %. Wiki → Guarantees states each shard's counts.

- **Autoscaling metrics through OpenTelemetry** (#485) — `createApp(App, { meterProvider })`
  publishes the instance's metrics on a meter the application gives (none given → nothing loaded,
  no store read): cluster gauges read once from the shared child queue
  (`agboss.cluster.children.queued` / `.running` / `.oldest_queued_seconds`, the same on every
  instance), per-instance step slots, waiting steps and held leases, and counters of takeovers,
  hand-overs, ended executions and compensations, with bounded labels. Names, kinds, units and
  labels: Wiki → Metrics; one source feeds Prometheus / KEDA, CloudWatch, Cloud Monitoring and Azure
  Monitor through the standard exporters.

- **Projects created by `agboss create` come ready for graphify** (#480) — a `.graphifyignore`, a
  `.graphifyrc` and a git-ignored `graphify-out/`; the project's `AGENTS.md` and the agboss skill
  ask the code graph first when there is one. `create` says in one line how to enable it; it never
  runs graphify.

- **Assembly rules for what an A2A server says on its card** (#812): `[a2a.expose-description-required]`
  refuses an `@A2AExpose` with a blank `description`; `[a2a.skill-tags]` (a warning) names an exported
  skill with no `tags` (its card says the application's name); `[a2a.unpriced-foreign-peer]` (a
  warning) names an `@A2AAgent` without `target.application` and without `price`, whose spend is
  invisible to the budgets. Warnings are errors under `agboss check --strict`: give each skill
  `skills: { "<start name>": { tags } }` and each foreign agent a `price`.

- **`testWith(App, { profile })` runs an application under a profile** (#895, profiles are
  `src/config/<name>.config.ts|yaml` since #1318): the same option as `createApp(App, { profile })`,
  applied to every workflow of the application, the child workflows too, with the models scripted. It replaces `withProfile` of
  `@agboss/core/internal` in a test. The new read-only `app.settings` (by workflow name) gives what
  the profile applied: `app.settings["scout-workflow"]?.agents["scout-agent"]?.thinking`.

  - An unknown profile name is a `ProfileError` that lists the profiles that exist (`createApp` and
    `testWith` alike), no longer a bare `ENOENT`.
  - A model a profile switches to one no listed provider serves is `[model.unserved]` at assembly, not
    at the first call.

- **Files under PII policies, guardrails, judges and answers** (#899 PR 2): `@PiiPolicy({ files:
PiiFileAction.Mask | PiiFileAction.AllowOriginal })` (default `Mask`). A transcription — and a text
  format's own text — is masked by the agent's policies where it is made, a block rule refusing before
  anything is kept or sent (an input file fails the execution, as the text does; a tool-result file rejects
  that call and the model reads the refusal as its result); only the masked text is kept in the execution's
  state, keyed by the policies that masked it (their fingerprint), so it is never reused across another set
  of policies, execution or tenant, and the tokens it introduced join the execution's `piiTokens`.
  `FileView.Original` starts only where every applying policy says `AllowOriginal` (`[pii.original-file]`);
  `FileView.Redacted` under a policy of a project's own detector is `[pii.redacted-needs-kinds]`. PII reads
  text only: `image_url` / `file` / `input_audio` / `video_url` blocks are never handed to the mask or a
  detection model.

  Input guardrails check the content and — with `guardToolResultFiles` (default true) — the files of each
  tool result, in the views the agent's model got: a model guardrail reads them as parts (a decision model
  png, jpeg and webp images and text), a code guardrail's optional `checkContent(content: GuardrailContent)`
  gets the text and the files (without it, `check(text)` gets the text and the text of the files). A block
  on a tool result's files rejects that call, a guardrail that cannot decide fails the step; either way a
  decision lands in the step's `guardrailDecisions`. `JudgeInput.files` holds the views the model read, and
  `judgeModel.invoke` / `decide` carry them as parts. Output guardrails check the files of the answer in
  the views the model saw; no LLM guardrail is ever shown base64. A guardrail's or a judge's model that
  cannot take a file's kind (a gif or a PDF on a decision model, a text-only chat model) is
  `[model.unsupported-input]` at start where its provider reports input kinds, and a defaulted set of media
  types narrows to what every model that reads an agent's files takes.

  `AnswerFiles`: an agent's answer files are picked by number — `{ file: <n> }` in the answer tool's schema,
  files numbered once per visit across fields and sources — and mapped back to the descriptor the framework
  holds (`AnswerFiles.SeenInVisit`, the default; the original only if `FileView.Original` was among the
  views); `AnswerFiles.Any` takes the model's own descriptors, a `url` only `https:` on `allowedFileOrigins`,
  a `fileId` only one the root execution holds. `[files.answer-file-unseen]` at start for an answer with
  file fields whose agent saw no file it could return. The three interim start refusals of PR 1 are gone.

- **Files reach an agent's model — the core path** (#899 PR 1): `@Agent({ files: ModelFiles.of({
sources, views, maxFileSize, maxTotalFileSize, maxFiles, allowedMediaTypes, … }) })`
  (`FileSource.Input` / `ToolResults`, `FileView.Original` / `Transcription`; `defaults.files` on
  `@Workflow` / `@Application`, field by field over the skills', `a2aFiles` and the built-in limits;
  `megabytes` in `@agboss/core/units`). Images and PDFs ride as content parts (`ModelInputPart`,
  written for the wire in `toWireRequest`), text formats as text under a heading; a visit reads each
  file once through the guarded path (`files/file-bytes.ts`: origins, address, userinfo, size, digest,
  media type) and every model call of the loop carries the same bytes. Limits fail closed before any
  call (`ModelFileLimitError`, `step.model-file-limit`); `ModelFileUnavailableError` /
  `ModelFileRefusedError`. A transport provider's `ModelProviderMessage.parts`; its
  `ModelProviderInputError` and an HTTP provider's 4xx naming an unsupported input are `ModelCallError`
  `model.unsupported-input` — never retried, never counted by the breaker, never a fallback.
  `ModelCapabilities.inputs` (OpenRouter's `input_modalities`, the decision models'), checked at start
  for every kind an agent's files need, its transcriber and every `fallbackModels` target
  (`[model.unsupported-input]`); a defaulted set of media types narrows to what the model takes.
  `FileTranscriber` / `ModelFileTranscriber` (`files:transcriber`, a model use kind `files`),
  `CostCategory.Files` — a new key of `CostReport.byCategory` (breaking for exhaustive readers) —,
  cached per file hash in the execution. Assembly rules `[files.invalid-setting]`,
  `[files.no-redactor]`, `[pii.original-file]`. `FallbackChatModel` falls back on `model.circuit-open`
  only; `GuardFailedError` keeps its `cause`; `mockLlm` requests carry `parts`; a cassette hashes a
  part by digest.

- **Redacted copies, history files, audio and video, and `files` in describe** (#899 PR 3):
  `FileRedactor` (`supports(mediaType)`, `redact(file, { targets, values, signal, tenantId })`) with the
  built-in `ModelImageRedactor` — a cheap vision model names the regions (`defaults.files.redactionModel`), `sharp`
  (an **optional peer dependency**) turns the image upright (EXIF orientation applied), refuses a multi-frame
  image and one over 40 megapixels, and paints the regions, padded 10 %, black in a copy without metadata (png,
  jpeg, webp). `FileView.Redacted` gives the model that copy under the agent's PII policies. Where a policy has a
  block rule an image is refused whole (`PiiRefusedError`) unless the policy says
  `PiiFileAction.RedactWithModel` — a model's judgement of an image is a guardrail, not a guarantee; then a kind a
  block rule names that it finds refuses the file, an empty or malformed answer fails closed, and the exact PII
  values reach the redaction model only on the agent's own provider or `defaults.files.redactionValues:
RedactionValues.Always`. The start rule `[files.redactor-values-withheld]` and a run-time backstop keep values that cannot be sent from
  leaving an unchanged re-encode as the redacted copy. Any other failure (`FileRedactionFailedError`,
  `step.file-redaction-failed`) fails closed — never the unredacted file — and what a model wrote is in no error
  message, log or cause. A copy is made once per execution (the file store when one is listed, else inline up to
  64 KB). Start rules `[files.no-redactor]` (a type no redactor `supports`; the built-in needs `sharp`) and
  `[files.redacted-needs-store]`; `mockLlm(FileRedactor)`, spend under `files:redactor`.

  `FileSource.History`: the files of the turns the agent remembers, each read as a copy under the executing
  root execution when it belongs to a root execution of the same tenant and thread, `(removed)` once retention
  took it; `[files.history-needs-store]`. Audio (`audio/mpeg|wav|ogg|flac|aac|mp4`) and video
  (`video/mp4|quicktime|webm|x-matroska`) as parts (`input_audio`, `video_url`) with magic-byte checks, the
  limits and the start checks of images. `agboss describe` prints each agent's files and `describe --json` has
  `AgentSnapshot.files`; the config hash covers a policy's file action. Examples: `invoice-workflow`,
  `kyc-workflow` and `audio-note-workflow` in `examples/flow-patterns`; guide: Files for models, ADR-0036.

- **Every store call is bounded** (#928): a call the framework awaits that the store never answers no longer waits for ever. Under a held lease it is bounded by the time the holder still trusts the lease and, unanswered, hands the tree over with its outcome unknown: the lease is abandoned (never released, it expires in its store) and the next holder reconciles — the fenced effect's row is replayed, a pending outbound intent is reconciled with the other system, the latest checkpoint is resumed; nothing is charged twice. Any other call (the sweep's look, a child's claim, `acquire`, `requestCancel`, an answer to a pause, A2A) fails with `StoreCallTimeoutError` after 15 s; retention deletes and A2A file bodies after 5 minutes. A lease renewal that does not answer is not a hand-over: renewals are bounded at 5 s and now run every quarter of the lease (7.5 s instead of 10 s: a third more renewal writes), so of the three tries inside the 29 s the holder trusts any two may fail and the third confirm. New in the root entry and `@agboss/core/stores`: `StoreOutcomeUnknownError` (a store's call whose outcome is unknown: the base of what a store throws after a command timeout or a transport error), `StoreCallTimeoutError` and `StoreOutcomeSource`; a store package throws them with `source: Command`. A new counter, `agboss.instance.store_calls.timed_out`, and the log codes `store.call-timeout`, `execution.lease-abandoned` and `outbound-call.answer-unrecorded`. A store you list yourself is bounded too (a value given as a test `overrides` entry is not); `recoverApp()` bounds the reused stores again with the new instance's clock. No migration: a store that already answers within 15 s (a lease renewal within 5 s) never sees it. The store packages' own command timeouts follow in their releases.

- **A channel and an application's listeners are told, at least once, whenever a pause closes**
  (#940, #910): `ChannelOf.onPauseClosed(event)` — answered (by whom, the masked answer), expired,
  cancelled, withdrawn, its tree ended — and `onPauseAnswerNotTaken(event)` replace `withdraw`; a
  `@PauseListener({ name: "…-pause-listener" })` class listed in `@Application({ providers })` hears
  every pause of the application open (`onPauseOpened`) and close (`onPauseClosed`). The notices are
  written with the pause's change, in its transaction, and delivered after a crash by any instance,
  in order per pause and receiver, in the pause's execution frame under a timeout; a hook that fails
  is retried after 1 s, 2 s, 4 s … (at most 5 min), logged (`pause.notice-failed`) and set aside after
  `retention.pauseRecords` (`pause.notice-dead`, an error). Every event carries `deliveryId`, the same
  on every redelivery — deduplicate by it. A listener gets `pauseKey`, never the answering id of a
  channel pause unless it is declared `allowAnswering: true`. New: log codes `pause.notice-failed`,
  `pause.notice-dead`, `pause.notice-recipient-unknown`, `pause-timers.failed`; the health
  component `pause-timers` beside `recovery-loop`; assembly rules `[pause-listener.duplicate-name]`
  and `[pause-listener.not-a-handler]`; `agboss describe` lists the listeners.

- **A pause has a deadline: `expiresIn`, `PauseExpiration`, `PauseExpiredError`** (#941, #910):
  `@ChannelRole({ expiresIn: hours(24) })` (at least `seconds(1)`), overridable by a question step
  (`.toQuestion(Role, { expiresIn })`, also the side path `toQuestion(Role, { expiresIn })`) and a tool
  (`@Tool({ channel, expiresIn })`), fixes the pause's absolute deadline when it is made —
  `result.pending[].expiresAt`; a run's deadline bounds every pause too (the smaller wins, a tie goes to
  the run). The deadline is hard: an answer at or after it is `PauseClosedError` (`reason: expired`),
  decided atomically in the store. Within seconds the pause timers' expiry look takes the tree under its
  lease and asks the channel's optional `onPauseExpired(ask)` (`implements PauseExpiryHandler<Role>`):
  `PauseExpiration.fail()` fails the step with `PauseExpiredError` (`step.pause-expired`;
  `.onError(PauseExpiredError, …)` escalates; an agent's approval or question call fails the whole
  agent step, its spend kept) and `PauseExpiration.decide(answer)` goes on with that answer, validated
  like a resume's and recorded as answered by the channel (`PauseResolution.DecidedOnExpiry`).
  The handler runs once per expiry (again only after a crash before its decision was recorded), so it
  must only read; a throw, a timeout, a value that is no expiration or an invalid answer fails the
  expiry (`ExpiryHandlerError` as the cause, `pause.expiry-handler-failed` warned, never its message).
  A pause the run's deadline bound fails the run with `DeadlineExceededError` and asks nobody; a cancel
  always beats an expiry. New: `ResumeReason.Expired` (`onExecutionResume` announces every pass an
  expiry starts once, also one that takes no decision), `LeaseTakeoverReason.Expired`, assembly rules
  `[channel.expires-in-invalid]`, `[tool.expires-in-without-channel]`, `[question.expires-in-conflict]`,
  log codes `pause.expiry-handler-failed`, `pause.expiry-failed`; `agboss describe` prints each
  `expiresIn`. Over A2A the task goes `WORKING`, then `FAILED` (`step.pause-expired`) or `COMPLETED`.
  Reminders, extensions and the quorum bound follow (#942, #945).

- **Change a pause's deadline (named `app.extendPause` in #942, renamed and widened by #1307); remind before it: `app.setPauseTimeout`, `remindBefore`** (#942, #910):
  `await app.setPauseTimeout({ pauseId, timeout: hours(24) }, { actor })` (the `ownerId` for a
  thread owner's pause — who may answer may change it) moves an open pause's deadline to `now + timeout`
  (#1307: later or earlier, `Timeout.None` takes it away) and returns `PauseTimeoutChangeResult`
  (`expiresAt?`, `previousExpiresAt?`). Refused: a closed pause or one past its deadline
  (`PauseError.Closed`, `reason: expired`), a deadline past the one of the run (or quorum) the pause was
  made under — exactly that deadline is allowed (`PauseError.EscalationLimitExceeded`); another tenant's
  pause is `PauseError.UnknownPause`. The store applies it
  atomically against the expiry look — one wins. A target's `remindBefore: hours(2)` (a positive
  finite duration shorter than the target's `timeout`, `[channel.remind-before-invalid]`) fixes a
  reminder time `expiresAt − remindBefore` when the pause is made and again by a timeout change. The pause timers' reminder look writes
  "expiring" once per deadline whatever the number of instances, taking no lease and moving nothing of
  the run. New optional notices, delivered at least once like `onPauseClosed`: a channel's
  `onPauseTimeoutChanged(event)` / `onPauseExpiring(event)` (`ChannelPauseTimeoutChangedEvent`,
  `ChannelPauseExpiringEvent`) and a `@PauseListener`'s `onPauseTimeoutChanged` / `onPauseExpiring`; a channel that overrides any notice has
  a mailbox. `agboss describe` prints `reminds 2 h before`. Working-time durations follow (#944).

  `app.setPauseTimeout(request, options?: PauseCallerOptions)` takes the caller fields only —
  `ThreadOwnerPauseOptions` (`tenantId?`, `ownerId?`) or `ChannelPauseOptions` (`tenantId?`,
  `answeredBy`), none of a run's `CallOptions`; `ResumeOptions` still extends them, so `app.resume`
  is unchanged. Stores (`@agboss/core/stores`): the argument of `changeTimeoutByTenantIdAndPauseId`, `{
expiresAt, remindAt? }`, is named `PauseDeadlineChange` (it was `PauseTimeoutChangeResult`, unreleased — no
  published version had it); `PauseTimeoutChangeResult` now names the app's result of `setPauseTimeout`.

  `findPendingByRemindAtBefore` takes the optional keyset `after?: PauseScanAfter` like `findPendingByExpiresAtBefore`
  (stores entry; the contract suite has a case for it); the reminder look pages with it and starts each reminder
  without waiting, so another application's due pauses on a shared store never hide yours. A pause whose timeout was changed to exactly its
  run's deadline expires as the run's own (`DeadlineExceededError`, the channel's expiry decision not asked).

- **`app.listPauses` and pause metrics** (#943): an operator lists a tenant's pauses by status
  (default `Pending`), target, channel and `expiringBefore` (#1307e widened the filters), page by page
  (`limit` 1 to 1000, default 100; `cursor` is the `nextCursor` of the page before, a position in the
  order the pauses were made, so a pause that opens or closes between two pages never makes another
  skipped or repeated). A pause is
  shown as `result.pending` shows it — a `Channel` pause without its answering id, its `pauseKey`
  always — with its `ask` masked by its workflow's observability policies; closed ones carry `reason`,
  `closedAt` and who answered. New metrics on the instance's meter: `agboss.instance.pauses.opened`,
  `.closed` (by `reason`), `.time_to_answer` (a histogram in seconds, human answers only),
  `.timeout_changed`, `.reassigned`, `.answers_not_taken`, and the cluster gauges `agboss.cluster.pauses.notices.waiting` /
  `.dead`. A custom `Metric` consumer sees a new instrument kind, `MetricKind.Histogram`.

- **Deadlines in working time: `workingHours(n)`, calendars** (#944, #910): "approve within 2 hours" can
  mean 2 working hours. a target's `timeout` and `remindBefore` and `setPauseTimeout`'s `timeout` take `workingHours(n)` / `workingMinutes(n)`
  (`@agboss/core/units`, `WorkingDuration`, `isWorkingDuration`) beside `hours(n)`. A calendar turns "now + N
  working time" into a date: a target's `calendar` names it — the built-in weekly grid `WorkingWeek.of({ timeZone,
days, hours, breaks, holidays })` (`Weekday`; pointwise and DST-safe: "2 working hours" are always 2 real
  hours, no time counted twice, `"24:00"` ends a local date; time zones through `Intl`, no new dependency) or a
  `@WorkingCalendar` class (`WorkingCalendarHandler.addWorkingTime({ from, amount, tenantId, channel })`, in
  `providers`, may read the application's own data). The deadline is computed once, when the pause opens and
  before the channel is asked, into the stored `expiresAt` / `remindAt` (a re-entry never asks the calendar);
  a timeout change computes its new deadline the same way; a calendar changed later does not move open pauses. A
  working `remindBefore` before a working `timeout` is `calendar.add(askedAt, timeout − remindBefore)`;
  a plain `timeout` with a working `remindBefore` is refused at assembly on the target
  (`[pause.remind-before-working-without-working-timeout]`) and by `setPauseTimeout`.
  A calendar that throws, times out, answers no `Date` or a date not after `from` fails the step —
  `StepError.ExternalTask` / `StepError.Agent` with a `PauseError.WorkingCalendar` (`pause.working-calendar`,
  `problem`) as its cause, logged `pause.working-calendar-failed` — and nobody is asked; the run's deadline
  stays wall-clock. New rules `[calendar.required-for-working-duration]`, `[working-calendar.invalid]`
  (a grid with no working time, a class that is no listed `@WorkingCalendar`); `ComponentKind.WorkingCalendar`; `agboss describe` says `expires in 2 h of working time` (`isExpiresInWorking`,
  `isRemindBeforeWorking`).
  A deadline or reminder is at most 5 years, plain or working. Two `@WorkingCalendar` classes with one name
  are `[working-calendar.duplicate-name]`, a listed calendar's dependencies are checked at start, and
  `agboss describe` names the calendar of each target (`calendar`).
  A working span a grid cannot reach within 25 years (a sparse grid, a long span) is refused at
  start (`[working-calendar.invalid]`) and at run time (`PauseError.WorkingCalendar`), never walked.

- **Expiry in quorums and plain joins: `BranchStatus.Expired`, settled answers, `joinFailed`** (#945,
  #910): a branch whose pause expired ends `BranchStatus.Expired` — not `Cancelled`, not `Skipped` —
  with its error `step.pause-expired` kept in `result.launches`. Under a quorum it did not vote, never
  a failure of the launch; `QuorumNotReachedError` gains `expired` (the
  node ids of the branches that expired, also in `details` and the message). A pause asked in a quorum
  branch is bound by the quorum's deadline (`PauseExpiryBound.Quorum`, kept in the contexts as
  `quorumDeadlineAt`): at it the tree wakes by itself and the quorum decides. In a plain `.join()` an
  expired branch follows its `.onError(PauseExpiredError, skip())`: a `skip()` drops it, else it fails the
  launch with the branch's `PauseExpiredError` (`.onError`), withdrawing the branches still waiting. The side path of
  `.onError(…)` reads the answers already settled: each branch output of the launch is an
  `optional(…)` value of its first step's input (a per-item list stays a list), taken from the
  checkpointed branch records. Each branch that had answered is told once that the launch failed:
  `onPauseJoinFailed` on a channel (`ChannelPauseJoinFailedEvent`) and a `@PauseListener`
  (`PauseListenerJoinFailedEvent`), at least once, written once per pause. A quorum whose pauses had no
  deadline of their own now finds them `Expired` instead of `Withdrawn` when its deadline passes.

- **Reassign an open pause to another addressee: `app.reassignPause`** (#946, #910): `await
app.reassignPause({ pauseId, assignee: "deputy-3" }, { answeredBy })` (the `ownerId` for a thread
  owner's pause — who may answer may reassign; `PauseCallerOptions`) moves an open pause to another
  addressee of the same channel without running the agent or the step again, and returns
  `PauseReassignment` (`pauseKey` only — the new pause id is a capability: it goes to the channel's
  `send` and to a `@PauseListener({ allowAnswering })`, never to the caller or a log). The channel is
  asked again: `ChannelAsk` gets two optional fields, `assignee` and `replaces` (`{ pauseId }` of the old
  message), absent on a first send; its optional `onPauseClosed` hears `reason: reassigned` for the old
  message — no order is imposed, the channel decides whether to edit the old message from `send` or from
  the notice. The old id answers nothing (`PauseClosedError`, `reason: reassigned`, also
  `PauseResolution.Reassigned` on the record); the new pause keeps the deadline, the question and the
  branches; a reassignment after the deadline is refused (`PauseClosedError`, `reason: expired`); two
  reassignments, or a reassignment and an answer, at once: the store lets exactly one win. An instance
  that dies between the write and the new send, or a channel that fails there, is made up by the
  pause timers of another instance within a minute (`send` is at-least-once). A reassigned approval inside
  an agent keeps its sleeping loop, its spend and its place in `result.pending`; the old pause record is
  kept while its replacement is stored.

  Stores (`@agboss/core/stores`): `PausedExecutionRepository` gets two abstract methods —
  `reassignByTenantIdAndPauseId(tenantId, pauseId, replacement: PauseReplacement, at, recipients)` (one
  transaction: the old pause `Cancelled / Reassigned` with `reassignedTo`, the replacement `Pending` and
  unsent under the step key `<original>~r<n>`, the old pause's `closed` notices; `undefined` when it is not
  `Pending` or its deadline is at or before `at`) and `findPendingUnsentReassignedBefore(cutoff, limit, after?)` (ascending by `(askedAt, tenantId, pauseId)`, a keyset)
  — and `PauseRecord` the fields `assignee?`, `reassignedTo?`, `reassignedFrom?`; `deleteByResolvedAtBefore`
  keeps a reassigned pause while its replacement is stored. The published `pausedExecutionContract` gains
  the reassignment cases (13 groups), and the fault suite scenario 28 (`s28-pause-reassign-kill-before-send`,
  a pod killed between the reassignment and the new send). `agboss-postgres` and `agboss-mongodb` implement
  the two methods when they re-pin (#1064).

- **A connection whose `onDestroy` the stop abandons gets `onAbandon()` and destroys its socket** (#954, #923): when the shutdown timeout is used up by earlier phases (a recovery sweep's or a child worker's store call that a paused server never answers) the stop abandoned the connection's `onDestroy` while its orderly close was still running, and `close()` returned with a socket open. A component may now have the optional `onAbandon(): void` (`OnAbandon`, from `@agboss/core/stores`): the stop calls it synchronously, once, right after it abandons that component's `onDestroy`, never when `onDestroy` returned in time; a throw is dropped. The stop still never outlives its shutdown timeout.

- **The project skills are one copy in `.agents/skills/agboss/`, which every coding agent reads**
  (#983, supersedes the location of #305) — `agboss create` and `agboss check` write the skills to
  the open Agent Skills location: Codex CLI, Cursor, GitHub Copilot, Gemini CLI, Antigravity and
  Windsurf discover `agboss` there natively. The folder is part of the project and is committed;
  `.claude/skills/agboss` becomes a local link to it (a symlink, on Windows a junction) so Claude
  Code and Cline still find the skill, made on each machine by `npm install` / `agboss check` and
  git-ignored (`.claude/skills/agboss`, no trailing slash). `SKILL.md`'s frontmatter is now `name`,
  `description`, `license` and `metadata.agboss-version`, the fields every agent accepts.

  - **Existing project:** the first `agboss check` moves a real `.claude/skills/agboss/` folder to
    `.agents/skills/agboss/` (your own files in it kept) and warns once — `[skills.moved]`: commit
    `.agents/skills/agboss/`, and in `.gitignore` replace `.claude/skills/agboss/` with
    `.claude/skills/agboss`. The CLI never edits `.gitignore`.
  - **Warnings, never a failure:** `[skills.link-blocked]` (a `.claude/skills/agboss` that is yours),
    `[skills.link-failed]` (the link could not be made — the warning prints the `ln -s` / `mklink /J`
    to run; never a second copy), `[skills.outside-project]` (a `.claude`, `.claude/skills`, `.agents` or `.agents/skills` that is a link leaving the project: nothing is touched), `[skills.shadowed]` (a `~/.claude/skills/agboss` of another
    version, which Claude Code prefers). `--json` `result.skills` gains `link` and `moved`.
  - **Safer sync:** the link is checked on every run, also when the copy is current; the atomic swap's
    temporary folder lives in `.agents/` (a leftover is restored first when `.agents/skills/agboss` is missing; one idle for 5 minutes is removed only when nothing of the project's is lost with it, otherwise it is kept with `[skills.unmanaged-file]`); `EPERM` / `EBUSY`
    renames are retried; a CRLF checkout of a managed file is no local edit, and `agboss create`
    writes a `.gitattributes` line keeping the folder LF.

- **Streamed text carries its step and can be retracted** (#1006): every `textDelta` of `onStream`
  has `step: { agent, visit, branch, attempt }`, and the new `{ kind: "discarded", step, reason }`
  event retracts what was streamed for a step — a draft a judge rejected (`judge-rejected`), the text
  before a tool call (`tool-turn`), a refused move (`invalid-answer`), a call that broke after partial
  chunks (`stream-broken`), a failed visit (`failed`). The deltas of the steps not discarded, joined,
  are the reply. `StreamStep` and `DiscardReason` are exported. A consumer that wrote every `delta`
  (`process.stdout.write(event.delta)`) should apply `discarded`; `agboss run` prints
  `[Retracted: …]` to stderr. A2A: a retry or another step starts the artifact anew
  (`append: false`).

- **A transport provider may stream its text** (#1011): `ModelProviderHandler` gets an optional
  `stream(request)` returning `{ textStream: AsyncIterable<string>, usage: Promise<ModelProviderUsage> }`
  (`ModelProviderStream`, `@agboss/core/models`), the shape of the Vercel AI SDK's `streamText`. Each
  chunk is a `textDelta` of `onStream`; a provider without `stream` keeps the one delta at the end.
  The call goes through the same attempt runner as `complete()`: a failure before the first chunk is
  retried by the `retryPolicy`; one after text fails the call, is never retried and counts once in the
  circuit breaker (told at the end of the stream); a caller's abort is neither. Every wait — for a
  chunk and for the `usage` after the last — is bound by the provider's `timeout`; a stall or a `usage`
  that never settles is a `ModelProviderFailureError` (`ModelFailure.Timeout`) and the request's
  `signal` is aborted so the SDK stops. Usage, cost and budgets are the plain call's. A call with tools
  bound goes through `complete()` (a text stream carries no tool call), as does a run under `--chaos`.

- **Scenario 23c: a COMMIT's answer replaced by a server error that is no reset** (#1017) — scenario 23
  lost the COMMIT's answer only by a connection reset, which a store's blacklist of transport errors
  reads as unknown; SQLSTATE 08P01 at the COMMIT (what PgBouncer sends when its server connection
  breaks) was read as a definite failure and undid a charge that had committed. The fault suite's
  `DatabaseProxy.answerAfter(answer, ...patterns)` forwards the matched bytes (the database applies
  them), drops the database's answer, writes `answer` to the client and ends the link; `answersAfterWrite`
  counts the answered links. The new scenario `s23c-commit-answer-protocol-error` puts a PostgreSQL
  ErrorResponse (FATAL, 08P01) there: the store must read it as unknown, the pod hands the tree
  over, the other pod replays the row, one charge. It skips on a set with no TCP link, on a set that
  declares `resolvesCommitByRetry`, and on a database whose error frame the suite does not build
  (MongoDB, Redis).

- **A file fetch by url is one OpenTelemetry `CLIENT` span** (#1021, after #916): the fetch builds
  its own `ClientRequest` over a socket it checked first, so it does not go through `https.request`
  and `instrumentation-http` or dd-trace never saw it. Routing it through `https.request` would
  reopen the SSRF (an agent's `addRequest` runs before the peer is checked: a second, unguarded
  lookup, a proxy `CONNECT` with credentials, trace headers to an untrusted origin), so the span is
  emitted explicitly with `@opentelemetry/api` (`trace.getTracer("@agboss/core")`): kind `CLIENT`,
  `http.request.method`, `http.response.status_code`, `server.address`, `server.port`, `url.full`
  without the query string and the fragment (a pre-signed S3/GCS token never reaches a trace) and an
  error status with `error.type` when the fetch fails or is refused. No propagation header
  (`traceparent`, `baggage`) is injected into the file request. Without an OpenTelemetry SDK the
  API is a no-op: no overhead, no error. The span goes to the host's global provider only: the
  framework's Langfuse tracing uses an isolated provider and does not receive it. dd-trace's http
  plugin is not involved; the span reaches Datadog only when its OpenTelemetry `TracerProvider`
  bridge is registered. (Since #1138 the fetch builds no `ClientRequest` at all: it writes its own HTTP/1.1 exchange on the checked socket; the span is unchanged.)

- **`toExternalTask(…)` in parallel launches** (#1306). A committee of external parties signs side by side
  (`.inParallel([toExternalTask(Legal), toExternalTask(Security), …])`) and a list of owners is asked one
  external task per item (`.forEachItem(toExternalTask(Owner), { maxItems })`), both followed by
  `.arbitratedBy(…)` and `.joinQuorum(…)` / `.joinQuorumGroups(…)`: every branch is its own pause, only an
  approving answer counts, and the pauses left open are withdrawn once the quorum is decided.

- **A quorum's `deadline` in working time** (#1306, #1281c): `.joinQuorum({ min: 2, deadline: workDays(5),
calendar: CorporateWorkingCalendar })` and `.joinQuorumGroups({ deadline: workHours(4), calendar })` wait
  working time of the `@WorkingCalendar` class (a `WorkingWeek` grid or a class of its own — the same
  arithmetic and call as a pause's `expiresIn`), across weekends, holidays and time zones. The calendar is
  asked once at dispatch, for the execution's tenant; its instant is the launch's `deadlineAt`. A working
  `deadline` without `calendar` is `[calendar.required-for-working-duration]`; a calendar class is created by
  the workflow's container (no `providers` entry). A calendar that fails is `PauseError.WorkingCalendar`:
  nothing is dispatched, the launching step's output stays in the scope, and the join's
  `.onError(PauseError.WorkingCalendar, …)` takes it. `QuorumOptions` / `QuorumGroupsOptions` are now unions
  (`QuorumDeadline`); the printout and `agboss describe` show `deadline: workDays(5), calendar: …`
  (`isDeadlineWorking`, `calendar`).

- **An expiry may hand a pause on** (#1310, part a): `onPauseExpired` may return
  `PauseExpiration.reassign({ assignees, timeout?, reason? })` beside `fail()` and `decide(answer)`. The
  store's due-at compare-and-set (a reassignment that carries `due` applies only to a pause whose deadline
  is at or before the write) closes the old pause `reassigned` and makes a new one for the assignees: a new id,
  the old chain of custody plus a `reassigned` entry (the reason masked by the pause's workflow's PII
  policy), a new deadline (`timeout` after now, else the channel's `expiresIn`, never past the run's or a
  quorum's bound) and no reminder; the re-send look asks its channel and the tree rests paused. A request that
  is not valid (no or repeated assignees, a timeout under a second, a blank reason) or a deadline already past
  expires the pause as `fail()` (`ExpiryProblem.AnswerInvalid` is kept). A pause whose deadline is the run's or
  a quorum's is never reassigned.

  Store follow-up (T4): `PauseReplacement.due { expiresAt?, expiryBound? }` for `reassignByTenantIdAndPauseId`
  in `@agboss/postgres` and `@agboss/mongodb` (the guard is "due at the write" instead of "open at the write";
  the replacement takes the new deadline and drops `remindAt`); contract case in
  `paused-execution-reassign-trail.cases.ts`.
  Not here: a `WorkingDuration` timeout (needs the pause's calendar), `target` (needs the F2 target/channel
  split) and `escalationLimits.maxReassignments`.

- **Concise unit helpers in `@agboss/core/units`** (#1314): `bytes`, `kb`, `mb`, `gb`, `tb`, `ms`, `sec`, `min`, `days`, `workMin`, `workHours` and `workDays`, beside the existing `hours` and `usd`. Each gives the value of its verbose helper (`sec(30)` is `seconds(30)`); the verbose names (`kilobytes`, `megabytes`, `seconds`, `minutes`, `workingMinutes`, `workingHours`) still work until the flip. `workDays` counts working days of the pause's calendar (#1310).

- **MCP `resume_workflow` takes a free-text reply** (#1320, part e): `{ pauseId, decision }` as before, or
  `{ pauseId, reply }` — the pause's channel interpreter reads the reply like `app.resume({ pauseId, reply })`;
  exactly one of the two (both or neither is an error result). A2A follow-ups already took a text reply or a
  `{ pauseId?, decision }` data part. The pending pauses an A2A task shows (`INPUT_REQUIRED` status data part and
  the stored status) carry `{ pauseId, kind, input, toolCall? }` instead of `ask` (#1307d). No store change
  beyond the A2A status JSON: `@agboss/postgres` and `@agboss/mongodb` keep a status as written (any key), and
  the contract cases `a2a-task-status.cases.ts` / `a2a-task-tails.cases.ts` use the new names.

- **Core helpers for stores outside the core** (#1324): `@agboss/core/stores` exports `transitionOf`,
  `recordTransitionOf`, `statusPageOf` and `replacementPause` (with its input type
  `PauseReplacementInput`), so `@agboss/postgres`, `@agboss/mongodb` and `@agboss/redis` use the
  core's rules instead of restating them. The SQLite transaction of an `Idempotency.runOnce` stays
  `SqliteConnection.requireTransaction()` (a fault set's store gets it through its injected
  `SqliteConnection`); the checkpoint savers stay in `@agboss/core/internal`.

- **`@agboss/core/describe`: `describeApplication(AppClass, options?)`, `describeWorkflow(AppClass, WorkflowClass, options?)` and `describeApplicationData(AppClass, options?)`** (#1324): they assemble the application themselves (`options` is `{ profile?, processEnv?, source? }`), so no `AssembledApplication` is public; the first two give the text lines, the third the typed JSON projection `{ application: DescribedApplication, workflows: DescribedWorkflow[] }` that `agboss describe --json` prints. The projection types (`DescribedApplication`, `DescribedWorkflow`, `DescribedImplementation`, `DescribedWorkflowTree`, `DescribedStorage`, `DescribedModelProvider`, `DescribedChannel`, `DescribedTool`, `DescribedPiiPolicy`, `DescribedLimits`, `ResolvedModelUse`, `StepsRange`, `WorkflowSnapshot`, `ApplicationContracts`, `A2AExportContract`, `McpExportContract`, `A2AImportContract`, `McpImportContract`, `ContractDto`) are exported with them; `ContractsSnapshot` is now `ApplicationContracts`.

- **`pauseFencedOf(key)` and `stopFencedOf(key)` in `@agboss/core/stores`** (#1325), next to `cancelFencedOf`: a store outside the core refuses a write fenced by its tree's `Immediate` pause or `Immediate` stop with them, and the core takes the refusal as the pause or the stop it is (never as a cancel). They return `AGBossError`; the internal error classes stay out of the public API, and a store needs no `@agboss/core/internal` import for its fences.

- **`runEvalSuite`, `compareEvalSuite`, `beforeAttempt` / `afterAttempt`, `[eval.judge-missing-provider]`** (#1328, part d): `runEvalSuite(Application, Suite, { profile?, env?, runs?, chaos?, metamorphic?, tracerProvider?, processEnv? })` builds the application, runs the suite and closes it; `compareEvalSuite(Application, Suite, { variants })` runs it once per variant (`{ name, profile? }`) and reads each against the first (`EvalSuiteComparison`, `EvalVariantReport` with `executionUsd`, `judgeUsd`, `latencyP50`, `latencyP95`). `beforeAttempt` / `afterAttempt` on `@EvalSuite` and `evalCase` run around every repetition of a case (the suite's before the case's, the case's after before the suite's); a hook that throws fails that run (`eval.attempt-hook-failed`). A model judge with no provider pinned (`@Judge`, `@EvalSuite`, `@Application`) is `[eval.judge-missing-provider]`. A judge's calls are recorded as `judgeUsd` and are no longer billed to the application's budgets. `EvalToolCallTrace` has `startedAt` / `endedAt` `Date`s. `agboss eval run --baseline` warns when the baseline's profile, models or judges differ from the run's; `agboss generate eval-case --from-execution` writes the answered pauses (`answerPause`) and, for a stopped or cancelled run, its `expectedStatus`. `runEvalSuite` of the CLI's runner is `runSuiteOn` of `@agboss/core/internal`.

- **`testModule`, `testAgent`, `mockRag`, `mockA2A`, `mcpServer`, `answerPause`, `replyToPause`** (#1328, part b): `await testModule({ components })` assembles the workflows and services you list on one container, clock and set of stores (`runAgent`, `runAction`, `runTool`, `runRouter`, `get`, the mocks, `close`); `await testAgent(Agent, { workflow })` is one agent as a function of its input message. `mockRag(Rag)` and `mockA2A(Agent)` script the one call of a knowledge base or an A2A peer that leaves the process; `mcpServer(Endpoint, options)` serves the test's app over MCP, as `a2aServer` does over A2A. `answerPause(Target, decision, { actor? })` and `replyToPause(Target, reply, { actor? })` answer the pause the test's last `execute` left — the eval builders' own calls. `app.action(Action).run(input)` joins the app's slices. `testUnit` of a router or a judge whose generated types are missing is `MissingGeneratedTypes`, not a runner.

- **`toStopWith` and `toCancelWith` matchers** (#1341, part b): `expect(output).toStopWith("enough")` passes
  for a run that ended `ExecutionStatus.Stopped` (for that `reason` when one is given), `expect(output)
.toCancelWith()` for one that ended `ExecutionStatus.Cancelled`; both read like `toFinishWith`, name what
  the run did instead when they fail, and are registered by `@agboss/core/testing/setup`.

- **`prompt` takes a file path, `inline(…)` or a list of them** (#1347): `prompt: "./scout.prompt.md"` (a string that starts with `./`, `../` or `/` is a file, read next to the declaring file at assembly with the file named in every problem), `prompt: inline("…")` or the tagged `` inline`…` `` (drops the indentation the lines have in common), and `prompt: ["../shared/tone.prompt.md", "./scout.prompt.md"]` read in order and joined with one blank line, on `@Agent`, `@Router`, `@InputGuardrail`, `@OutputGuardrail`, `@Compaction` and `@ChannelInterpreter`. New exports: `inline`, `InlinePrompt`, `PromptFilePath`, `PromptPart`, `PromptSource`. The rendered text, and so every prompt version, is the same as for `prompt: x` with `promptUrls`. Bare text, `promptUrls` and `file()` still work until #1347b.

- **`mcpHttpListener` bounds its sessions** (#1402): sessions were kept until the client closed them, with no cap
  and no expiry, so a loop of `initialize` requests, or clients that crash without a `DELETE`, grew memory without
  end. New options with safe defaults: `sessionIdleTimeout` (30 minutes with no request or open stream),
  `maxSessionsPerCaller` (100; over it `429`, `mcp.too-many-sessions`) and `maxSessions` (10 000; over it `503`,
  `mcp.sessions-exhausted`). A refused request opens nothing.

### Fixed — other

- **A2A streaming: the model's text is chunks of the task's output artifact** (#833) — the server
  streamed text into a separate `stream` artifact that `GetTask` never returns, so a client that
  applied every event as A2A v1.0 says ended with other artifacts than `GetTask`'s. The text now
  streams as `TaskArtifactUpdateEvent` chunks of the task's one artifact, `<taskId>:output`: the
  first chunk of the stream (and of each run it hears, a resume's turn) starts it (`append: false`),
  the next ones append (`append: true`, `lastChunk: false`), and the finish's output replaces it
  (`append: false`, `lastChunk: true`, as before). A client that joins the artifacts' text reads the
  answer once. The client is unchanged. A consumer that read the old `stream` artifact by its id
  reads `<taskId>:output` now.
- **An agent's own tool calls were never streamed** (#848) — an agent's loop calls each tool itself,
  never as a LangChain tool, so the only source of `{ kind: "toolCall" }` never fired: neither
  `app.execute(…, { onStream })` nor the A2A stream (`calling <tool>`) saw a tool call in a real run.
  The loop now reports each call as it starts (through the run's callback manager: a listener that
  throws is logged and never fails the step). The event carries the tool's name only, never its
  arguments, which hold real values.
- **The Unknown-cost metric counted a lost pass only at a successful end** (#875, after #853, #872) —
  `agboss.instance.costs.unknown` (`{pass}`, `workflow`) is now counted as a pass records a lost
  pass's Unknown-cost entries, so failed and cancelled executions count too (it was added at
  `onExecutionEnd`); a re-run lost again before its checkpoint is recorded once in the ledger and
  counted again by its taker. New `agboss.instance.costs.unknown_unrecorded` (`{read}`, `workflow`):
  a takeover whose read of the lost passes failed (also logged as `cost.unknown-unrecorded`). A
  counter that throws only logs `metrics.unknown-cost-uncounted`.
- **`agboss rag index` ignored Ctrl+C in its write phase and was quadratic in it** (#891, #949) — the
  write runs on its own connection in one `BEGIN IMMEDIATE` transaction and checks the signal every
  2000 rows and right before `COMMIT`: an abort rolls back and the earlier index stays whole (readers
  keep the committed snapshot). The slow part was a `DELETE … WHERE tenant_id = ? AND source = ?`
  that scanned the whole FTS5 table once per file; one pass now (a re-index of 1500 files, 180 000
  chunks: 88.9 s → 2.3 s).
- **A root that failed in its own pass kept a record without the undos that ran** (#635, #650) — its
  `onExecutionError` listed them but `ExecutionHistoryRecord.compensations` did not (the pass kept
  the record with no undo records, and a cancel seen at rest overwrote a correct one). The kept
  record now lists what the error event lists, row by row, on a failure in the pass, a cancel at
  rest and a takeover.
- **`agboss check --application <path>` overwrote the project's `.agboss/types.d.ts`** (#468, #473) —
  checking an application other than the one `package.json` sets, outside its `src/`, generated types
  from that module alone and replaced the shared file, so the IDE lost the generated types of the
  project's own application. Such an application is typed in `.agboss/types.<module path inside the
project, without its extension>.d.ts`; the project's own application, the other modules of its
  `src/` and projects with no application in `package.json` are unchanged; a failed generation writes
  neither file.
- **A model provider without `circuitBreakerPolicy` crashed assembly; text with a NUL was cut on
  SQLite** (#521, found by `@agboss/postgres`) — a `@ModelProvider` without the policy (a JS project,
  a cast), or a breaker `fallback` without it, crashed `agboss check` and `createApp` with `Cannot
read properties of undefined`; it now fails assembly with `[model-provider.circuit-breaker-required]`
  (the policy stays required). And the in-memory and SQLite record stores cut a task, answer, stop
  reason or summary at a NUL character (`node:sqlite` reads a TEXT value only up to a NUL): free text
  in them is kept as JSON text now, and **migration 14** `json_quote`s the rows of an existing file —
  nothing to do. Every published contract suite that stores text or JSON gained a NUL round-trip
  case, so a store outside the core is checked for it.

- **Several instances starting at once on a new SQLite file all start** (#911): the second one
  failed with `database is locked` while opening — SQLite answers the switch to WAL of a fresh
  file with `SQLITE_BUSY` at once, whatever the busy timeout. `openSqliteDatabase` now sets
  `busy_timeout` first and tries the switch again while it is busy, with a growing pause bounded
  by the busy timeout (a file already in WAL is not switched); a file held locked still fails.
  The whole open is bounded by the busy timeout (#911 fix-forward): the tries run with SQLite's
  own `busy_timeout` at 0 — a lock really held on a file not yet in WAL no longer makes SQLite
  wait the full timeout inside every try (minutes of a frozen event loop at 5 s) — and the
  connection's timeout is set once the switch is done. The blocking pause is `pauseThread` in the
  Clock's module, the one `Atomics.wait`; lint `agboss/no-direct-time` now flags it elsewhere.
- **A parent waiting for an `AnyInstance` child is woken by its completion, after the child's end
  is announced** (#917): the worker signalled the waiting parent only after the lease's cleanup, so
  a slow store left it to the 1 s fallback look — and a test on a virtual clock, which nobody
  advances, hung. The worker now announces the child's end while it still holds the child's lease
  (#562: at most once, by the completion that won), then signals the parent, then retires the
  lease: on the same instance the in-process wake comes after the announcement, and the lease's
  cleanup no longer delays it. The fallback stays the safety net. The guarantee is exactly that
  (corrected by #917's follow-up): a parent's 1 s fallback look, or a parent on another instance,
  can read the finished row and end the root before the child's end is announced — no order between
  the child's end event and the parent's continuation is promised across instances or via the
  fallback, as before #922. The fault checker `children-once` now holds a finished child's end to
  at most once, never twice (a pod killed between completion and announcement leaves it
  unannounced).
- **`agboss rag index` is atomic per tenant and stops on Ctrl+C; the terminal answers questions
  in an explicit mode** (#891, API review G11): `SqliteFtsConnector.index()` reads every document
  first and writes every change in one transaction — an interrupted run (an abort, an unreadable
  document) leaves the tenant's index as it found it, never a partial one the first retrieval would
  take as built; SIGINT / SIGTERM abort the signal `agboss rag index` indexes under (`rag.interrupted`,
  exit 1; was a signal that never aborted). A question pause's answer in the terminal is the typed
  answer only on a line starting with `{` — which must be JSON, else it is asked again — and a
  free-text reply otherwise (`42`, `["a"]` too), as the prompt says; the request is built typed (no
  cast). `--tenant`'s help reads "without it: the tenant "default""; `agboss migrate`'s summary
  names `@agboss/core`; `agboss create`'s `tests/services/api.service.test.ts` runs on
  `testWith(<Project>Application)`.

- **`agboss rag index` without `--tenant` built the `default` tenant's index in a multi-tenant
  application** (#797) — and reported success, while the tenant meant stayed unbuilt; `records
export` already refused the same omission. In an application that declares a tenant context
  (`@Application({ tenantContext })`) the bare command is now exit 2, `rag.tenant-required`,
  nothing built; name the tenant with `--tenant <id>`. An application without one still builds
  `default`, its only tenant. `agboss help rag` and the CLI's README say so (the help said "default:
  default").

- **An agent with only an answer tool answers with one call** (#649) — OpenAI models call tools in
  parallel by default, and gpt-4.1-nano answered with three `answer-…` calls in one move: every
  attempt was refused and the step failed. An agent whose only tools are its answer tools (not a
  list of variants, which may answer with several) now sends `parallel_tool_calls: false` to
  OpenAI-compatible servers. A move that still holds several answer calls is one answer when they
  repeat it exactly, and refused — never one picked — when they differ: the model reads why, and the
  step's `AgentAnswerInvalidError` names "N different answers in one move".

- **No "Sourcemap … points to missing source files" under `agbossVitest()`** (#645) — `@agboss/core`
  and `@agboss/cli` ship their `src/` beside `dist/`, so the source maps vite reads once the core is
  inlined find their TypeScript: a new project's `npm test` printed ~700 such lines, and a stack
  trace inside the core named files that did not exist; now it names lines of the installed
  package. `npm run check:packed` fails when a shipped map names a source the tarball lacks, when
  the probe project's test run prints the warning, or when a failure inside the core names a frame
  the package does not have.

- **The store-backend hint names no function** (#554) — a backend named like an object's own
  member (`"constructor"`, `"toString"`) made the hint of `[application.store-backend-mismatch]` print
  `(function Object() { [native code] })` as the core store to list; it is now a name with no core
  store, like `"postgres:billing"`.

- **`circuitBreakerPolicy: null`** (#529) is a missing policy: `[model-provider.circuit-breaker-required]`
  at assembly and in `agboss check`, never a `TypeError` in `createApp`.

- **`check:installs` and `check:real-time`** (#531) miss no common form: `npm install-test`, a line
  continued with `\`, every `--package=`, `["i", …]` and `"npm install …"` in scripts; a duration
  through a second variable, a limit named by a constant.

- **No test asserts real elapsed time against a fixed number** (#523, after #509): the model
  call and Jev timeout tests run on a `VirtualClock`; `npm run check:real-time` (in `make check`)
  fails on a new real-time threshold.

- **The packages keep their commands on npm 12** (#691) — `bin` is `bin/agboss.js`, not
  `./bin/agboss.js`, which npm 12's publish rejects; found by the release workflow's dry run.

- **A question role's pause is stored and read back on SQLite** (#746) — `SqlitePausedExecutionRepository`
  read every pause's `ask` as an approval's tool call (`callId`, `tool`, `arguments`, `summary`),
  so a question asked by a flow step (#659) or by an agent's tool (#712) on the SQLite stores failed
  its execution reading its own pause back. A question's ask is kept as written, told apart by the
  pause's `component.kind`. `pausedExecutionContract` gains the case (a question's pause found,
  sent, answered and taken on the other instance as written), which a store that reads only an
  approval's ask fails — as `@agboss/postgres` and `@agboss/mongodb` did.

- **No store is called before the components started** (#747) — `createApp` wrote each workflow's
  config snapshot (the config-drift warning) through the record store before any component's
  `onInit`, so a store readied there failed first: on a fresh PostgreSQL `createApp` died on
  `relation "agboss_config_versions" does not exist` instead of `PostgresSchemaMissingError`, and
  `postgresMigrateOnStart` could never migrate. The snapshot is now written after every `onInit` →
  `onStart`; its warning is still in `app.warnings` and the start log.

- **An application that calls no model no longer needs the OpenRouter key** (#716) — `createApp`
  read the key of every model provider at start, so an application of actions only failed without
  `openRouterApiKey`. A provider is now connected at start only when a model of the workflow
  resolves to it (or it is that provider's breaker fallback); another connects on its first call.
  An application that uses a model still fails at start without its key, naming the field.
  Every kind of model use counts — agents, compactions, judges, the default and flow routers, model
  arbiters (which the first fix left out: their missing key failed on the first arbiter call, mid-run),
  PII detections, reply interpreters, guardrails, rerankers, decision models and breaker fallbacks —
  from one list of the kinds (`MODEL_USE_KINDS`) that a test walks, so a new kind cannot be left out.
  A breaker fallback the application does not list in `providers` is connected at start too: its
  missing key failed `createApp` only when listed, else on the first fallback call, mid-outage.

- **`testWith` gives the application's PII key field the test key** (#778) — a fixed test key
  covered a PII policy's own `pseudonymKey`, but `@Application({ pseudonymKey: "piiPseudonymKey" })`
  with `piiPseudonymKey: secret("PII_PSEUDONYM_KEY")` in the test environment failed as a missing
  variable, so every project set `PII_PSEUDONYM_KEY` in its vitest `env`. The field's variable now
  gets the test key when the test process does not set it (a test that sets it keeps its value);
  `createApp` and the CLI still refuse to start without the real key.

- **`agboss check --strict` reports every analyser warning as an error** (#769) — it kept only
  three codes of a hand-written list, so `[limits.max-steps-below-worst-case]` (#643),
  `[limits.child-concurrency-above-parent]` and `[flow.committer-unreachable]` printed under a plain
  `agboss check` and vanished under `--strict`, which exited 0. The analyser's own warnings are now
  the errors `--strict` reports; there is no list to fall behind.

- **`callTools(…)` is an agent's typed turn; a scripted call names a tool the agent lists** (#679) —
  two calls in one move needed a cast with generated types. `.agboss/types.d.ts` now has
  `AgentTools`, the tools each agent may call, and brands each tool class with its name, so a
  `callTool` / `callTools` turn of a tool the agent does not list does not compile.
  `ToolCallTurn` / `ToolCallsTurn` take the tool's name as a type parameter.

- **`agboss studio` loads a project under a symlink** (#666, #671) — the generated
  `.agboss/studio.ts` imported the application by a path computed between the paths as given, and
  the module loader resolves a relative import from the importer's real path, so a project or
  `.agboss/` under a symlinked folder (macOS's `/var` → `/private/var`, a linked checkout) loaded
  nothing. The specifier is now computed between the real paths of both.

- **`@agboss/core/testing/faults` is imported from the build outside vitest** (#721), and three
  tests that flaked under load are fixed (#717 flow-patterns' coverage run, #722 the knowledge
  base's tenant isolation, #762 the store's-time authority cases judge only timed attempts).

- **The redaction model's values, answer files and padding, after the spec review** (#899, post-#1224):
  "the same provider" for `RedactionValues.SameProvider` is now decided fail-closed — the same provider, or the
  same base URL with the same key field, never a display name; not when the two models are of different vendors
  behind one aggregator (the default OpenRouter with the default `google/gemini-2.5-flash-lite` no longer
  counts as the agent's own provider for an `anthropic/…` agent), and not when the redaction provider's circuit
  breaker can fail over to another provider: an application that relied on the old reading now stops at start
  with `[files.redactor-values-withheld]` — pick a `redactionModel` of the agent's vendor, or set
  `RedactionValues.Always`. An agent that reads files only as `FileView.Redacted` and answers with files is
  `[files.answer-file-unseen]` (its pick failed at run time), and `AnswerFiles.Any` on an agent whose files a
  PII policy masks, without `FileView.Original`, is `[pii.original-file]` (the model could return the unmasked
  input). The redaction model is told to name a kind by the kind's own name, so a blocked kind is not read as a
  value; a redacted region's padding is at most 5 % of the image's height and at least a quarter of its height
  sideways. `FileRedactor` documents that an implementation never caches by `sha256` alone.

- **A file fetch holds against a patched HTTP client, and its connected address is re-checked**
  (#916, after the acceptance of the above): `global-agent` (and any code that patches
  `https.request` and forces its own agent) swapped the fetch's agent for a proxying or unguarded
  one, so the guarded lookup never ran. The fetch no longer goes through `https.request`: it builds
  a `ClientRequest` with its own agent and refuses unless the request really uses it, and, as soon
  as the socket's TCP connection is made, before TLS starts (no ClientHello, which names the host,
  and no request byte reach a refused peer), checks the remote address again. A denied address
  (embedded IPv4 forms included), an address the guarded lookup did not answer for that connection
  (a proxy in the way), or a socket that did not come through the file agent is destroyed and
  refused `a2a.file-address-denied`. File fetches bypass any HTTP(S) proxy and global agent. (Superseded in part by 916-own-connect and
  916-sni: the fetch has no agent of its own any more, and the peer check is on a raw socket made
  before TLS; a patch below the request that redirects the TCP connection is stopped by that check.) (Since #1138 there is no `ClientRequest` either: the fetch writes its own HTTP/1.1 exchange on the checked socket.)

- **A file fetch names its host in the TLS handshake, and no longer refuses under APM agents**
  (#916, after the spec review of #1010): the own connection of the file fetch started TLS on an
  existing socket, which sends no SNI, so a CDN or virtual host (Cloudflare, CloudFront, GitHub, S3)
  aborted the handshake or served its default certificate and the fetch failed with a certificate
  mismatch. The ClientHello now carries the host as `servername` (none for an IP-literal url, which
  TLS does not allow). The "stack probe" that refused when `net`, `tls` or `ClientRequest` looked
  patched is removed: APM and tracing agents (dd-trace, New Relic, OpenTelemetry) wrap exactly
  these, so every file fetch under them failed with a false `a2a.file-address-denied`. The guarantee
  is the check of the raw socket's peer — its remote address compared exactly with the address the
  guarded resolver returned, plus the deny list, before any byte — so a wrapper that preserves
  behaviour works, and one that reroutes the connection is refused with nothing sent. The
  connection is now made before the request is built, so a denied address never constructs a
  request, and a request that has an agent (a replaced `ClientRequest`) is destroyed together with
  the connection and refused. Pinned by tests with a local TLS server that serves by SNI, an
  APM-style wrapper, a rerouting wrapper and a request with an agent.

- **The store-call bound, after its acceptance** (#928, #1058, #1060, #1061): a bounded call that returns an async iterator (the checkpoint saver's `list`) no longer waits for ever: each `next()` is bounded on its own, a step that does not answer ends the consumer's `for await` with `StoreCallTimeoutError` (or the hand-over, under a lease), and the source's `return()` is started, never awaited behind the hung step. A store's own command timeout (`StoreCallTimeoutError` with `source: StoreOutcomeSource.Command`) is now counted in `agboss.instance.store_calls.timed_out` (`source="command"`) and logged as `store.call-timeout`, as the framework's bound is. The lease renewal's own bound is 5 s, below the 15 s of any other call: a store's command timeout above 5 s never fires first for `renew`. The explorer's watchdog names the action that hung, not the first one it watched. Once a tree's terminal record is durable (finished, failed or cancelled), a lease release that fails or hangs no longer replaces the run's result with a store error: the caller gets the real result, the failure is logged as `execution.lease-release-failed`, and the lease expires in its store (a client without an idempotency key would otherwise retry a run that had charged). The fault suite gained bounded variants of its freeze scenarios (5, 5b, 5c, 5d, 17, 17b) and scenarios 17c and 17d, and a frozen pod now stops itself between two turns of its event loop (a stop from outside could land inside a SQLite transaction and leave the file locked: a rare hang of the scenarios). A bounded call now settles on every path: a lease whose `abandon` rejects (logged `execution.lease-abandon-failed`, the lease expires in its store), a log or counter that throws, or a clock whose sleep fails no longer leave the caller waiting or an unhandled rejection behind; a subclass of the lease store or the file store gets the same limits as its base.

- **A resend of an accepted follow-up whose reply was lost gets the task, not `a2a.task-over`** (#939):
  when the kept reply of a follow-up was lost (a failed write, a crash) and its task had finished since,
  the resend was refused as `-32004 a2a.task-over`, and that refusal was kept — though the answer had been
  taken and charged. A resend is now told apart by its kept message, not by the task's state: it gets the
  task as it is (also for a lost `pause-closed` refusal whose task was cancelled since), and nothing is
  charged again. A NEW message to a finished task is still `a2a.task-over`. No migration.

- **An `execute()` or `resume()` the shutdown gives up on settles, and the stop logs nothing after it returned** (#954, after #923): when `close({ timeout })` reached its end with a run still waiting for a store that did not answer, the run was left behind and its caller's promise stayed pending for ever (or, once the connection was destroyed, rejected with the driver's raw error, such as node-redis's `Disconnects client`). The caller now gets an `ApplicationStoppingError` (`app.stopping`) at the end of the shutdown timeout: the run is given up, it stays `running`, and the next take of its lease (another instance, or this application when it starts again) continues it. The late answer or failure of the abandoned work is dropped. The warning `app.step-still-running` for a step body still running at the end of the stop is now logged before `close()` returns, never after it (it came when the abandoned work finally returned, sometimes minutes later).

- **Fault scenario 18 no longer fails once in a while under load** (#980): its follow-up was sent as soon as the task's `INPUT_REQUIRED` was readable, while the first pass still held the tree's lease (a pass announces its rest before it releases, #901), so a drain could take the answer and the resume ended `-32004`. The scenario's task helper now holds that release until the rest is read. A test-side fix of the published fault suite; no change to the application or the stores, no migration.

- **The project skills sync is crash-safe, contained and serialised** (#983 acceptance): a crash
  between the two renames of the folder swap no longer loses the project's own files — the next run
  puts the newest complete leftover (`.agents/.agboss-skills-*`, `-old`) back before planning, and a
  leftover that holds files of the project's own which the live folder lacks is never deleted (kept,
  with a `[skills.unmanaged-file]` naming it). The move of a 0.1.x folder no longer writes through a
  symlinked subfolder of `.agents/skills/agboss/`: it is refused with `[skills.outside-project]` and
  nothing is written (a dangling or foreign link at a file's place is never written through). Syncs of
  one project take a lock (`.agents/.agboss-skills-lock`, stale after 10 s), so a `dev` pass beside
  `npm install` no longer prints a false `[skills.sync-failed]` or `[skills.link-failed]`; a link
  another run just made is `current`. The READMEs say a fresh clone prints `linked`, and that
  `agboss create` writes `.gitattributes` too.

- **`onStream` and the A2A artifact carry the answer only** (#1004): a judge's verdict, a chat-model
  router's routing JSON, a compaction's summary and every other model the framework calls for itself
  were streamed as `textDelta`s beside the answer (on A2A, appended to the task's output artifact and
  left in a FAILED task's view). The stream is no longer a callback of the run, so a model does not
  hear it by inheriting one: it is reached only through the agent's own answering model call
  (`callModel`) and the agent's tool calls. Routers, judges (`invoke` and `decide`), guardrails,
  arbiters, PII detection models, compaction, rerankers, reply interpreters and launch deciders are
  silent — and so is any model call a later component makes. An agent with an `output` DTO streams no
  text. Tracing (Langfuse) still sees every call. A listener that throws no longer risks the run. No
  migration: a consumer that filtered internal text by content can drop the filter.

- **HTTP providers stream the answer token by token** (#1005): with the default OpenRouter provider
  (and any OpenAI-compatible one) `onStream` heard no `textDelta` at all — the call was never a
  stream — so `agboss run "<task>"` printed no answer and an A2A stream gave statuses and the final
  artifact only. In a run that has `onStream` the call now goes out as a server-sent stream with
  `stream_options.include_usage` (usage, cost and budgets are exactly a plain call's), each token is a
  `textDelta` (empty ones are left out), and a run without `onStream` is a plain call as before.

  - **A failed stream is never a success.** An `{error}` inside the HTTP 200 or a cut before the first
    text is a failed attempt: retried under the provider's `retryPolicy`, a 429 pauses the provider
    as a 429 status does. After text it is not retried (the text is out): the call fails and counts
    once in the circuit breaker, which is told at the end of the stream, not at its headers. A stream
    that ends without `[DONE]` or a finish is a failure too; a caller's abort is neither.
  - **Metadata survives the chunks**: the host that served the call (`servedBy`) when only early
    chunks name it, `usage.cost`, and `finish_reason` (a streamed answer cut at the token limit says so).
  - **A fallback model streams** like the primary. A primary that dies mid-stream with its breaker
    open is answered by the fallback from the start, after a `discarded` event (`stream-broken`, #1006).
  - **`agboss run`** without `--json` prints the answer from the result when nothing streamed.

  A cut stream is a `ModelFailure.NetworkError`, which the default `TRANSIENT_FAILURES` does not list: add it to `retryOn` to retry a cut before the first text. A transport provider's `complete()` still streams the whole answer as one delta at the end.

- **The stream shows the revealed value, not the PII token** (#1007): an agent with a
  `replaceWithToken` policy streamed `Write to <email:9cf08e>.` while its output said `Write to
alice@example.com.`, and the internal pseudonym reached the user's screen. The stream now reveals
  tokens with the run's map as the reply is revealed — also a token the model writes in pieces: a `<`
  is held only while what follows can still be a token (`<kind:hex>`, at most about 96 characters), so
  `if (a < b)` is not delayed. A token the run never minted (a hallucinated one) is shown as its kind
  (`<email>`) and its attempt is refused as an invalid answer, as before. The stream is trimmed as the
  reply is (no leading whitespace, trailing whitespace held), so the deltas of the steps that were
  not discarded, joined, are exactly `output` (#1006).

- **A slow SSE reader no longer grows the server's memory; a throwing stream listener is logged**
  (#1008): the A2A server's SSE writer now waits for `drain` when the socket did not take a write
  (a reader that takes nothing for 60 s is cut), each subscriber's queue joins the text deltas of
  one step into one chunk and is bounded (1 MiB of text, 1000 events) — a subscriber over the bound
  is dropped with a clean close and `stream.subscriber-dropped` in the log, and may subscribe again;
  the run never waits for a reader. An idle stream writes the comment `: keep-alive` every 15 s of
  the application's clock, so proxies with idle timeouts do not cut it. A listener of `onStream` that
  throws is reported once per execution through the `Logger` (`stream.listener-failed`, Warn, with the
  `executionId` and `tenantId`, never the text) instead of LangChain's console line; the run and the
  listeners after it go on, also in the A2A server's fan-out.

- **The skills sync lock holds against a live sync, however slow** (#1013, follow-up of #983): the lock records the owner's pid, host and start time; a lock is stale only when its owner is dead on this host (taken over at once, no 12 s wait), or, for another host or an unreadable owner, after 10 minutes. A waiter never breaks a live lock: after its wait it only reads, and says one honest `[skills.sync-failed]` unless the folder is current. A sync releases only its own lock, two waiters on one stale lock cannot both take it, and Ctrl-C releases it. Also: the project's own symlinks inside `.agents/skills/agboss/` are no longer dropped silently (a link that stays inside the project is kept and never followed, all are named in `[skills.unmanaged-file]`), and an interrupted move that finds one own file with different bytes in both folders saves the old one as `<name>.legacy` instead of losing it. No migration.

- **SQLite classifies every write by the whitelist rule** (#1017): an autocommit write read through
  `get` or `all` (an `UPDATE … RETURNING`) bypassed the classifier, which only wrapped `run`, and an
  autocommit write failing with `SQLITE_FULL`, `NOMEM`, `INTERRUPT` or `PROTOCOL` was called known
  although it runs the same WAL commit phase as `COMMIT`. A write is now recognised from its prepared
  SQL whichever method runs it, and its error is known only for the codes that guarantee nothing was
  applied (`BUSY`, `LOCKED`, `READONLY`, `TOOBIG`, `CONSTRAINT`, `MISMATCH`, `MISUSE`, `AUTH`,
  `RANGE`); every other code is `StoreOutcomeUnknownError`. Reads are unaffected. No migration.

- **A refused file request no longer leaves its TLS connection open** (#1022, after #916): when the
  `ClientRequest` could not be built (a replaced `ClientRequest` that gives the request an
  `https.Agent` throws `ERR_INVALID_PROTOCOL`), the TLS socket to the allowed peer stayed connected
  and kept the process alive. Every failure after the connection is made now destroys it: the
  constructor throwing, a request that has an agent, a request on a socket that is not the module's
  own, and the request's `error`. A constructor that throws is refused `a2a.file-address-denied`,
  the same as a request that has an agent. Supersedes the "destroyed together with the connection"
  sentence of `916-sni`, which did not hold for the throwing case. (Superseded in part by 1138-file-fetch-pinned-agent: there is no `ClientRequest` to build or refuse any more; every failure of the fetch's own exchange still destroys the TLS socket.)

- **The file fetch's guarantee is stated exactly** (#1023, after #916): **0 bytes to a denied peer**
  (no TCP payload, no ClientHello, no request). **An allowed peer whose request gets an agent swap
  may see a TLS ClientHello, but no HTTP byte.** A wrapper that keeps behaviour unchanged (APM) works,
  and one that reroutes the connection is refused with nothing sent. The known limit stays: a `net`
  patch that lies about `remoteAddress` cannot be detected. `CLAUDE.md` no longer says the fetch is
  refused when `net`, `tls` or `ClientRequest` are patched: that was the stack probe, removed in
  `916-sni`; the guarantee is the peer check on the raw socket.

- **SQLite: 0.1.0 can still write to a file 0.1.1 has opened, and a huge step no longer makes a thread
  unreadable** (#1035, #1036, follow-ups of #962): the `checkpoints.step` column the first #962 build
  added to the file broke the positional `INSERT` of 0.1.0 and every older version ("table checkpoints
  has 10 columns but 9 values were supplied"), so a rollback or a second process on the old version
  failed every checkpoint write. `step` is now a VIRTUAL generated column read from the metadata's
  JSON, with the index on it: SQLite leaves it out of a positional `VALUES`, no row is rewritten, and
  the backfill is gone. A file a pre-release build gave a stored `step` column is converted when it
  is opened. The column is a double, and the saver reads named columns instead of `*`: a step of 2^53
  or more (an integer SQLite stored, which `node:sqlite` refuses to read as a number) is sorted
  like any other, `getTuple`, `list` and `latestByStep` of its thread succeed. The 0.1.0 package
  itself is the writer in the tests.

- **The `LatestByStep` contract cases put valid LangGraph checkpoints** (#1037, a follow-up of #962):
  the published cases (`checkpointSaverContract` with `StoreCapability.LatestByStep`) put a channel
  value without a version, so a saver that keeps a channel's value only as a blob of a version listed
  in `newVersions` (LangGraph's `PostgresSaver`) returned `{}` and failed two of the five. The cases
  now put the marker as a channel with its own version (`channel_versions` and `newVersions`), so any
  `BaseCheckpointSaver` that follows LangGraph's blob semantics can declare the capability. The
  concurrent case stops its writer and awaits it when a read fails, instead of leaving it running
  (an unhandled rejection from a closed pool), and ends with the writer's error when the writer fails.

- **An `onStream` listener no longer fails a run on a server that ignores `stream: true`** (#1049): an
  OpenAI-compatible server or proxy that answers a streamed request with a plain `application/json`
  completion made the run fail (`Received empty response from chat model call`, through a fallback
  `config.model-provider`), while the same run without `onStream` answered. Such an answer is now the
  call's completion — one `textDelta`, the plain call's output, usage, cost and `finish_reason`. A
  streamed answer that is neither a stream nor a completion (an empty body, another content type, an
  `{error}` inside the 200) is a failure of that one call, retried and counted by the breaker as any
  other, never `config.model-provider`. No migration.

- **A store call that rejects with a value that cannot be read as text settles** (#1069): a store that
  rejected with an object whose `toString` throws left the bounded call waiting for ever (and an
  unhandled rejection behind it), and the same value from the close of a given-up iterator was an
  unhandled rejection. The call now ends with an `Error` that carries the value as its `cause`. The
  store-call bound and the unknown-outcome handover are in their own mutation shard (`store-bound`). No
  migration.

- **Due pauses nobody here can move no longer starve the ones behind them** (#1070, #1072, #941): the
  expiry look reads the due pauses page by page with a keyset cursor `(deadline, tenantId, pauseId)`
  within a sweep, and starts again from the earliest at the next one, so 50 or more pauses of another
  application's trees, of a removed workflow, of an incompatible version or of trees in use no longer
  hide a later deadline. Custom `PausedExecutionRepository` stores: `findPendingByExpiresAtBefore(at,
limit, after?)` takes the optional `after` keyset (`PauseScanAfter`: the last pause of the page
  before, `{ at, tenantId, pauseId }`) and returns only the pauses past it in the same order; the
  contract cases check it.

- **An expiry's continuation no longer runs inside the pause timers' tick** (#1071, #941): the expiry
  look starts each root's expiry (the channel's handler and the pass that goes on after it) and moves
  on, at most `maxConcurrentSteps` at once, as the recovery sweep starts its recoveries. A long step
  after an expiry no longer makes `app.checkLiveness()` report `pause-timers` stuck, and other due
  pauses are asked near their own deadlines. `app.close()` still waits for the expiries in flight. No
  migration.

- **`app.cancel` during a pause's expiry always wins** (#1073, #941): a cancel of a paused tree now
  writes its request where every path reads it (the tree's cancel key, beside the lease store's mark), so
  one that arrives while the channel's `onPauseExpired` runs, or after its decision was recorded and
  before the run goes on, drops the decision: the run ends cancelled, `app.cancel` returns
  `{ cancelled: true }` and nothing of the decided or escalation path runs. No migration.

- **A run that ends after its pause expired is not warned about** (#1074, #941): the run deadline
  reached after an expiry and an uncaught `fail()` of the expiry end the run as its record and
  `onExecutionError` say, so `pause.expiry-failed` is no longer logged for them; it stays a warning for a
  real failure of the expiry machinery. No migration.

- **The skills sync lock heals itself in more cases** (#1075, #1076, #1077, follow-up of #1013): a lock whose owner file is empty, garbage or unreadable, or whose folder holds only some other file, is taken over once it is older than 10 minutes (it used to block every `agboss check` for 12 s, forever); a `.agents/.agboss-skills-lock-new-*` left by a crash is removed when it is older than that. An own link in `.agents/skills/agboss/` is judged by real paths, so a link spelled through an alias such as `/tmp` is kept when it lands inside the project. In an interrupted 0.1.x move a legacy file is never lost when `.agents` has a link or folder at the same path (saved as `<name>.legacy`), and the own links of `.claude/skills/agboss/` are kept or named, never dropped silently. No migration.

- **A DTO that holds itself is a start error, not a stack overflow** (#1080): a DTO graph with a cycle (a DTO referencing itself through `@Nested` or `@ListOf`, directly or via other DTOs) crashed `createApp` with a raw `RangeError: Maximum call stack size exceeded` while the answer-tool JSON schema was built. Now every component of a workflow (agent, action, router, start, finish, question) whose input or output DTO graph has a cycle fails the start rules with `[dto.cyclic]`, naming the component and the cycle (`reader-agent: PingDto → PongDto → PingDto`); a tool's DTOs, and any other DTO walk (runtime validation, JSON Schema, A2A, MCP), fail with a `DtoError` `dto.cyclic` naming the cycle. A DTO used twice (not a cycle) and a deep finite nesting are unaffected. Recursive schemas are not supported: break the cycle with an id field or a flat list. No migration.

- **Recovery no longer reports a tree finished while it still has steps to run** (#1090): when a
  holder lost its tree after a task's writes were saved and before the next checkpoint, the next
  holder read LangGraph's empty `next` list as "the graph finished", skipped the remaining steps
  (a charge never ran), and recorded the run as answered with no error. A graph has finished only
  when its checkpoint triggers no task (`tasks` is empty); the next holder applies the saved writes
  and runs what is left, once. The same reading is fixed for a remote child's pass, an own-thread
  child (whose answered interrupt is no longer read as open) and a read of a resumed tree's output.
  A run whose graph stops at no finish node and waits for nothing now fails loudly instead of being
  recorded as answered. A new run handed over before its first checkpoint tells its caller that it
  did not start (its record ends failed). No migration.

- **Pauses no instance can move no longer delay the movable ones when `maxConcurrentSteps` is set**
  (#1092, #941): a due pause of another application's tree, of a removed workflow, of an
  incompatible version or of a tree another holder has took a place of the expiry look's cap for a
  whole 5 s tick, so the movable pauses behind N of them waited about N / cap ticks. Only an expiry that
  took its tree (the channel's handler and the pass after it) counts against the cap now; the look
  goes past the others within the same tick. The reminder look (#942) follows the same rule: a pause nobody here can remind
  takes no place of its cap. No migration.

- **A pending public call keeps the process alive** (#1093, #941): `app.cancel` of a tree another
  instance holds, `app.resume`, `app.setPauseTimeout`, `app.execute`, `app.close()` and `app.checkReadiness()` wait on timers
  that do not keep Node running, so in a script that only made the call the process exited with code
  13 in the middle of it. Each call now holds a handle until it settles and releases it in `finally`;
  an idle application is as killable as before. No migration.

- **A resume that waited for a tree's lease moves the tree on when its holder lost it mid-pass**
  (#1098): when the holder that took the answer lost the tree after the answered step's writes were
  saved and before the next checkpoint, a second `app.resume` waiting on another instance took the
  lease, found no answer left to take and returned a stale `paused` result (or `NotPausedError`)
  with nothing pending, leaving the tree to the recovery sweep. It now continues the tree from its
  checkpoint, as recovery would — the saved writes applied, the remaining steps run once — and
  returns where the tree got (finished, or paused at its next pause). A tree that rests at an open
  pause is still only read, never moved. No migration.

- **Two concurrent `app.setPauseTimeout` calls can no longer shorten a pause's deadline** (#1099): the
  store's compare-and-set now applies an extension only over the deadline the caller read
  (`PauseTimeoutChange.previousExpiresAt`, new and required — the argument of
  `changeTimeoutByTenantIdAndPauseId` was added in #942 and is unreleased) and only to a later one, in the one
  atomic statement; a caller that lost re-reads and is refused (`DtoValidationError`, "not later") or
  extends over the new deadline, and `PauseTimeoutChangeResult.previousExpiresAt` and the `extended` notice are
  the deadline the winning write replaced. The store contract has cases for it (two extends at once, an
  extension racing the expiry and an answer, the deadline's source reset to `pause`). New warning
  `[channel.remind-before-below-tick]` (an error under `--strict`): a role's `remindBefore` shorter
  than the pause timers' 5 s tick, whose reminder a tick can skip. A custom store's
  `changeTimeoutByTenantIdAndPauseId` must compare `previousExpiresAt` and refuse a not-later deadline.

- **`app.setPauseTimeout` that loses the store's compare-and-set 8 times in a row now throws a typed
  `PauseExtensionContendedError`** (`pause.extension-contended`, `attempts`; #1099) instead of a plain
  `Error`. The call changed nothing, so retrying is safe. The cap is the named constant
  `MAX_EXTEND_ATTEMPTS`.

- **SQLite: a checkpoint saver whose serde names its metadata type anything but `json` no longer
  answers `latestByStep` by id** (#1101, a regression of #1035): the generated `step` column reads
  `metadata.step` from JSON only, so every checkpoint written by an encrypting or otherwise renamed
  serde sat at step -2 and the greatest id won, which is the wrong checkpoint on a marked thread.
  `latestByStep` now finds, with one probe of a small partial index, whether the thread's namespace
  holds a row whose metadata is not `json`; if it does, it reads each row's step through the saver's
  own serde and answers what the scan answers. Every other thread keeps the one-walk indexed read.

- **The skills sync lock and links, round two** (#1105, #1106, #1107, #1108, follow-up of #1013): a lock dated more than a minute in the future (a clock set back, a folder from a host that runs ahead) ages out `staleMs` after it was first seen instead of blocking every `agboss check` until the clock catches up, and a live holder on this host is never judged by time; a dead holder's lock is cleared whole, so a stray `.DS_Store` in it no longer delays the take-over by 10 minutes. An own link in `.agents/skills/agboss/` is judged by where the kernel leads it (each link followed before the next `..`), so `docs/symlinked/../x` is no longer kept when it leaves the project. A 0.1.x `.claude/skills/agboss/` behind a linked `.claude` or `.claude/skills` gets a warning that says so (`[skills.link-blocked]`), only the move is refused and `.agents/skills/agboss/` is still synced. No migration.

- **SQLite: a checkpoint saver whose serde keeps the metadata type `json` but changes the bytes
  (encrypts, compresses, wraps them in an envelope) no longer answers `latestByStep` by id** (#1114,
  the rest of #1101): SQL reads `metadata.step` from plain JSON only, so every such checkpoint sat at
  step -2 and the greatest id won. A thread's namespace that holds any row whose step SQL reads as -2
  (bytes that are not plain JSON, another type, or no step) is now read through the saver's serde, and
  answers what the scan answers; the probe is one lookup in a small partial index, `checkpoints_unreadable_step`
  (it replaces `checkpoints_foreign_metadata`; opening a file drops the old one). On 1 000 000 checkpoints
  the index costs about 0.3 s to build, nothing measurable per write, and 0.3 microseconds per probe.
  Namespaces whose checkpoints all have a step (LangGraph always writes one) keep the one-walk indexed read.

- **`latestByStep` tie order, stated: equal steps go to the greatest `checkpoint_id` by code point (UTF-8 byte order), not by UTF-16 code unit, on every path**
  (#1115): the contract said code unit (JavaScript's `<`), while SQLite's index, PostgreSQL's
  `COLLATE "C"` and MongoDB's string order compare bytes, which is code point order, so one saver
  answered differently per path when an id held a character above U+FFFF. The contract is now code point
  order; the scan, the in-memory saver and the serde read of the SQLite saver compare by code point
  (`compareCodePoints`), and the conformance cases cover `"\u{10000}"` against `"￿"`, so the
  PostgreSQL and MongoDB savers inherit the check. LangGraph's own ids are ASCII, so nothing changes for them.

- **A tree's cancel mark is permanent and lives on its lease row** (#1117): the fencing stores'
  retention lifted a mark once the tree's root lease was retired, while a child lease of the tree
  could still be live — its write was then accepted after the cancel. No retention, release, retire,
  take or takeover lifts a mark now: a child of a cancelled tree, running or taken later, is refused
  for good (this replaces #909's unreleased "lifted once its tree is over" rule). The mark is
  `cancel_requested_at` on the tree's own lease row (a seed row, token 0 and released, for a cancel
  before the first acquire); `execution_cancel_requests` is gone. SQLite
  migrates at open — the marks moved onto the lease rows, the table dropped, the file stamped schema
  version 2 (a build of version 1 refuses it); stop the older processes first. A store of your own:
  `requestCancel` keeps its signature; its mark must survive every retention pass and every write of
  the lease row (`fencedEffectContract` and `outboundCallContract` check it).

- **The release changelog fold handles a BOM, lone-CR line endings and a failed run** (#1118): a UTF-8 BOM before the version heading or CR-only line endings made `changelog-assemble` miss the section and write a second one (even for a released version); the file is now parsed as LF and written back in its own form, the written file is verified before it replaces CHANGELOG.md (a failed run leaves it byte-identical and keeps the fragments), a bullet with trailing spaces is not written twice, and the release checklist's static chain check also sees `a&&b` and `a &&\` and each block's first line.

- **A stored record whose text is not JSON fails with `StoredNamesUnreadableError`** (#1121): a paused
  run, a pause (and its answer column), a pause answer and a history record whose stored text was no
  JSON failed with a plain `Error` with no `code`, while one that failed the schema check was
  `StoredNamesUnreadableError` (`code: "stored.unreadable"`) — one condition, two error types. Both are
  the coded error now, with the record's ids; its `cause` is a `SyntaxError` that keeps no stored text
  (the parser's own message quotes it). `parsedStoredJson` (from `@agboss/core/stores`) is what a store
  reads a stored text with, so a store's refusal is the core's.

- **A held agent streams its answer on an HTTP provider** (#1122 acceptance): an agent with an output
  guardrail or a PII policy with a block rule — also an application-wide one — went out as a plain
  (non-streamed) call and so streamed nothing: `onStream` got zero `textDelta`s while the result held the
  answer. Its model call is now a stream like any other agent's, its tokens go to the holding buffer and
  the answer reaches `onStream` (and an A2A artifact) once its checks passed; a refused answer still never
  reaches it. The deltas of a held agent, joined, are its reply.

- **`agboss run` prints the answer after a pause** (#1123 acceptance): the run resumed after an approval
  or a question now streams to the terminal like the first leg, and a text that was retracted before the
  pause (the sentence before a tool call) no longer stops the CLI from printing the result — the answer is
  printed from the result whenever the text that streamed and was not retracted is not it. A line piped at
  once (`echo y | agboss run …`) is kept for the approval prompt instead of being lost while the agent works.

- **An `async` `onStream` listener that rejects no longer crashes the process** (#1124 acceptance):
  its rejected promise was dropped and Node's default `unhandledRejection` handler killed the process
  mid-run, with nothing logged. A listener whose returned promise rejects is now handled like one that
  throws — the run goes on and the first failure of a run is logged once as `stream.listener-failed`
  (the error's class only) — for `onStream` and for the A2A streaming fan-out alike. The listener is
  not awaited; the type and the README say so.

- **A provider's `timeout` bounds a model call after its first token too** (#1125 acceptance): the timeout
  ended when the response head came, so a streamed answer that stalled halfway (a hung provider, a
  half-open connection) waited forever, holding its lease and rate-limit room. It is now a stall bound: a
  streamed answer quiet for the `timeout` after its first content fails as `ModelFailure.Timeout` (the text
  so far is retracted as `stream-broken`; no retry, as for a cut stream; one breaker failure; the room is
  given back), and the clock restarts at every chunk, so a long answer that keeps coming is never cut. A
  plain call's body is read inside the attempt under the same timeout: a body that stalls after the headers
  times the attempt out and is retried as a timeout.

- **A fault hold after the store answered waits for a claim that found something** (#1126): scenario
  22f's hold on `childQueue.claim` was consumed by the empty claim a store with a watch (PostgreSQL's
  `LISTEN`) makes at start-up, so the claim that found the child was not held. The same for the pause
  notice claim's hold (scenario 21). Test support only.

- **A pause notice is never delivered twice at once, whatever the receiver's timeout** (#1131, #940):
  the claim of a mailbox held 60 s and was not renewed, so a channel hook running under its tool's
  `timeout` (minutes) or a chain of notices longer than a minute was called again by the next look —
  on the same instance or another — beside the first call. The delivery now renews its claim while the
  receiver runs (every 20 s, each renewal bounded to 5 s; a renewal never revives a lapsed or lost
  claim). At least once stays the guarantee: a receiver that died is told again, under the same
  `deliveryId`, once its claim lapsed. **Store authors:** `PausedExecutionRepository` gains
  `renewNotice(claim, at, claimFor)`, checked by the contract case "renew extends the claim for its
  token only" (the PostgreSQL, Redis and MongoDB stores get it with their re-pin, #1064).

- **`app.cancel` of a resting tree that dies in the middle leaves no pause open** (#1132, #939): the
  cancel dropped the tree's paused run and closed its pauses before it moved the root's record off
  `paused`, so an instance that died between the two left a pause `Pending` under a root still
  recorded `paused` — the orphan look skipped it and a second cancel found no run. The cancel now
  marks the tree unwinding and moves its record first, then drops the run and closes the pauses, so a
  death at any point is finished by the recovery sweep, or by a second `app.cancel`, which answers
  `true` while it ends the tree itself. A cancel that died before its record moved only left its
  request: the tree rests until a retry of the cancel or an answer reads it.

- **A file fetch that fails after a 2xx status line ends its span with an error** (#1139, after
  #1021): the span ended with the response and marked an error only for a status of 400 and above,
  so a body cut at `maxFileSize`, cut by the deadline or reset by the peer ended `UNSET` with status 200. It now ends `ERROR` with `error.type` `a2a.file-too-large`, `ABORT_ERR` (the deadline or the
  request's end) or the body's error code (`ECONNRESET`). A body the peer resets is now refused
  `a2a.file-fetch-failed`, as a failed request is, instead of failing the message with an error
  that has no stable code.

- **A single delta over 1 MiB no longer drops an A2A stream subscriber** (#1140): a transport provider's
  whole answer is one delta, and one larger than the subscriber's bound ended the stream of a reader that
  was keeping up (`stream.subscriber-dropped`). A delta that finds nothing waiting is always taken, and a
  large delta is queued as chunks of at most 16 384 characters, so no frame is larger than a chunk; a reader
  that is already behind is still dropped at its bound.

- **Every timer-backed duration setting has a documented maximum** (#1141): a value above 2^31 − 1 ms
  made Node fire the timer at once (a shutdown that gave up immediately, an undo that timed out
  immediately). `shutdownTimeout`, `compensationTimeout`, `outboundCalls.attemptTimeout`, a tool's, a
  health check's and a model provider's `timeout`, a retry policy's delays, `fileFetchTimeout`, an A2A
  call's `timeout` and `app.close({ timeout })` are refused above 24 hours; `maxTaskDuration`, a
  quorum's `deadline` and `execute({ deadline })` above 24 days — each naming the field (the table is
  on the Wiki's Configuration page). The system `Clock` also waits out a longer delay in parts. A value
  that long was never working; no other value changes.

- **The checkpointer compares checkpoint ids by code point, as the stores order them** (#1143): a new id in U+E000..U+FFFF written after an id above U+FFFF was compared by UTF-16 code unit, so the thread was not marked out of order and `getTuple` kept returning the older checkpoint. `OrderedCheckpointSaver` now uses the code-point order of #1115, and the in-memory saver's `getTuple` and `list` order ids the same way. LangGraph's own uuid ids are unaffected. No migration.

- **One step-less row no longer makes SQLite's `latestByStep` read the whole namespace** (#1144): a row whose SQL step reads -2 (metadata without a step, a type the default serde does not name, bytes a wrapping serde wrote) sent every latest read to a full load of the namespace with its checkpoint blobs (1M rows: 8.7 s, +4 GB per call). The read now takes the index's newest row among the readable ones, decodes only the rows at -2 through the serde, ranks them together as before, and reads the winner's whole row. The answer is unchanged. No migration.

- **`app.setPauseTimeout` with working time decides at the instant of its write** (#1148, #944 acceptance):
  the working calendar may take seconds, and the compare-and-set used the clock read before it, so a
  deadline that passed meanwhile was still extended — even while the expiry was being handled. The write
  now takes the clock read after the calendar answered; a deadline that has passed is `PauseClosedError`,
  as for a plain extension. The start check of a working span now counts the grid's holidays
  (`[working-calendar.invalid]` when the grid cannot reach the span within 25 years), and the walk's
  stall guard and day limit are pinned by tests.

- **The fault suite's store-time check no longer fails on a loaded host** (#1149): the probe that
  measures a store set's clock rate against its declared `storeTime` took the real time between its two
  lease reads as one number, so a host that held the calls up read a database-clock set as a host-clock
  one. The reading now carries the bracket of real time the store's two reads fall in, and a declaration
  is contradicted only when the rate is nearer the other time's span than the declared one's.

- **A cancel that dies after its durable request but before the record moves is finished by the
  sweep** (#1152, #1132, #1117): `app.cancel` writes the tree's cancel mark (on its lease row) before
  it moves the root's record, so an instance that died in between left a tree resting `paused` with a
  cancel nobody finished — only a retry of the cancel or an answer read it. The orphan look now reads
  the mark of every resting root it visits, and a root that carries it is ended as cancelled under the
  tree's lease, exactly as `app.cancel` ends it: the same record states and events, the pause closed
  so a late answer gets the typed refusal, the children dropped. Two sweeps, or a sweep and a retried
  cancel, end it once. A take of a tree's lease (a resume, a recovery, an expiry) now reads the mark
  too, so an answer that arrives in that window is refused instead of running the cancelled tree.
  `ExecutionLeaseRepository` gains `isCancelRequested(tree)`: a store reads the tree's mark from the
  lease row `requestCancel` writes (in-memory and SQLite do; PostgreSQL and MongoDB add it with their
  part of #1117).

- **The docs tests that spawn scripts no longer fail under machine load** (#1160): the release
  checklist, changelog and wiki-overlay tests run bash, git and node processes, and their cases and
  hooks now carry timeouts sized to those spawns instead of vitest's 5 s default, which a loaded
  machine exceeded (`#1084 AC1` ran 5191 ms). The global timeout is unchanged.

- **Every other stored text that is not JSON fails with `StoredNamesUnreadableError` too** (#1166, after
  #1121): an outbound call's stored result, a mesh request's response, an a2a task's status and a
  message's reply, an audit event, an outbound call record, an execution tree value, a fenced effect's
  result, a pause notice mailbox, a direct message's reply, an a2a file's metadata (disk and object
  store) and a queued child's run or failure were parsed with a plain `JSON.parse`: a corrupt row threw
  a `SyntaxError` with no `code` whose message quotes the stored text (PII in logs and spans, #906
  D4-b). They are the coded error now (`code: "stored.unreadable"`, the record's name and ids), its
  `cause` a `SyntaxError` that keeps no stored text.

- **The contract case "two concurrent extends from one read" holds for either winner** (#1167) — the
  case assumed the longer extension is applied first, which is true of the in-memory and SQLite stores
  (calls in order) and false of a store whose two instances race for real: MongoDB failed it in most
  runs, the shorter one winning and the longer one's retry from the stored deadline then going through
  as the contract says it must. The case now expects exactly that for either winner; the rule it states
  is unchanged. A store author's `storeConformance` run needs nothing.

- **The fault suite waits for the closed notice of a tree that ended failed or cancelled** (#1178): the
  run's settle before its facts are read looked only for `end` events, so a tree ending `failed` (a
  cancel) was waited for not at all and its `closed` notice, still on its way, was judged lost — red on
  a correct store by timing, green on a broken one. It now treats `end` and `failed` of a root alike and
  waits, up to the scenario's bound, for every pause of an ended tree to be told. No migration.

- **A resume's `running` mark can no longer land on a tree that already rests again** (#1179): a
  resume wrote its record `running` once more before it held the tree's lease. A holder that had taken
  its answer meanwhile, run the step and rested the tree at its next question had already written
  `paused`; the late write turned the record back to `running` while the tree waited at an open
  pause. The write is now made under the lease, only when an answer is there to take. No migration.

- **A tree whose holder dies after its rest, while it takes an answer recorded meanwhile, is continued**
  (#1187): a drain whose pass rested (its record written `paused`) and went on with an answer recorded
  during that pass ran its next pass with the record still `paused`; a holder killed in that pass
  left a tree no recovery continued (only `running` records are) and no resume could move (its pause
  was no longer pending) — stuck, never charged, never ended, on every store (a resume waiting on
  another instance read it as paused and returned a stale paused result). The drain now marks the
  record `running` before it takes the answer, and the recovery sweep's look at the open pauses wakes
  a `paused` root beside an answer no pass took — under the tree's lease, the answer still untaken —
  for recovery to continue, the answer taken once. No migration.

- **Three test and CI gaps closed** (#1190, #1205, #1186): the opted-out conformance tests' nested contract
  runs give a case 10 s, not 2 s, where the lease contract's clock-skew cases wait one real second
  (a loaded machine exceeded 2 s); the SQLite outbound-call `seq` tests carry a timeout sized to
  file I/O instead of the 5 s default; and `mutation-nightly.yml` lists the `a2a-direct` shard the cold nightly run skipped, with a test that
  the nightly shard list equals the PR list and the shards `stryker.config.mjs` defines.

- **A channel's decision for a reassigned send is a decision, not a person's reply** (#1193): the
  pause answer log said `replied` and `pauses.time_to_answer` timed the channel's own answer as a
  human wait, and `pauses.closed` counted a replacement that `pauses.opened` never counted. It is now
  logged `decided`, like the first send's decided-at-once outcome, and neither timed nor counted
  closed; a person's answer of a replacement is counted as before. No migration.

- **The SQLite turn store's stored texts that are not JSON fail with `StoredNamesUnreadableError` too**
  (#1194, after #1166): a turn's task, answer, stop reason, route and steps, and a summary's text were
  parsed with a plain `JSON.parse`, so a corrupt row threw a `SyntaxError` with no `code` whose message
  quotes the stored text (PII in logs and spans, #906 D4-b). It is the coded error now
  (`code: "stored.unreadable"`, the record and the row's ids). `parsedStoredJson` and the error moved
  to the core's leaf layer (`src/core/stored-json.ts`); `@agboss/core/stores` exports them as before.

- **A channel's decision of a reassigned send stays a decision after a crash** (#1197): the stored
  answer carries an optional `byChannel` marker, so the retention repair of a log write a crash lost
  writes `decided`, not `replied` (#1193 did so for the write that did not crash). The field is
  additive and optional; a store keeps the answer as written. No migration.

- **The S2a sabotage waits for its own effect, and a scenario that fails otherwise is not reported as a
  passing sabotage** (#1219, #1228): the S2a case ("a store that never answers, the payment sent again")
  let pod b take over and end the tree without waiting for pod a's second charge, so on a loaded
  machine, with a's timers starved, a's late charge could come after b or after the check and the
  sabotage went uncaught; it now waits for a's resent payment first. `sabotaged` now reports a scenario
  that failed on something other than an invariant (a wait that ran out, a pod that died) with its own
  error instead of "the sabotage passed — the suite does not bite". The `generate.test` check:types
  spawn carries a 240 s bound (4.9 s alone, over 60 s in a full run beside the fault suite).
  The `fenced-effect-sqlite` and `cancel-resting-sweep` suites got a 60 s case bound too (0.1-0.15 s a case alone, 4.4-6.6 s once in a loaded run).

- **Six test files no longer time out in a full gate** (#1225, #1214): `idempotency-key-rotation`,
  `lease-skew`, `writes-window-takeover` and `compensation-unwind` carry a 60 s case bound (they ran
  5.7-11 s against vitest's 5 s default beside other gates, and 0.6-3 s alone); the `docs/skills` bound
  is 300 s (147 s in a full gate, 19-25 s alone); and the published-0.1.0 install fixture removes its
  folder asynchronously under a 120 s hook bound (the synchronous removal of the install ran past the
  10 s hook default). The global timeouts are unchanged.

  Two more load flakes of the same gate: the file-fetch child processes (`a2a-file-pinned-agent`,
  `a2a-file-leak-span`) called a child "lingering" when its loop was alive 1.5 s after its report, which
  a cold `tsx` compile or a starved process exceeds with no socket open; they now look for an open TCP
  socket (`reportIfSocketLingers`, tested), and `child-channel` carries a 60 s case bound.

- **Main's CI names a failing test in a sharded run, and the first sharp render no longer times out**
  (#1225 follow-up): `coverage:shard` runs the `default` reporter beside `blob`, so a shard's failure is
  readable in the job log instead of only in the blob. The first case of `redaction-safety` (the first
  text rendered by sharp, which loads librsvg and builds the fonts' cache) timed out at 5 s on CI's clean
  runner (run 43916824156, `tests (unit 2/6)`); a `beforeAll` now warms it under a 60 s bound.

- **`engines.node` is `>=22.16.0`, and `SqliteFtsConnector` fails closed without FTS5** (#1226): `node:sqlite` of Node 22.13, 22.14 and 22.15 has no FTS5 module ("no such module: fts5"), which the connector needs, so the former `>=22.13` was false for it. `@agboss/core` and `@agboss/cli` now require Node 22.16 or later. On a Node without FTS5 (an install that ignores `engines`) the connector's first `retrieve` or `index` throws `RagFts5UnavailableError` (`rag.fts5-unavailable`), naming the Node it needs, instead of SQLite's raw error; nothing is written to the index file.

- **A streamed answer on OpenRouter is recorded at its real cost, not twice it** (#1231): OpenRouter
  sends a stream's usage on its last chunk, beside the finish choice. The streamed answer is its chunks
  merged, and the merge added that usage to the one LangChain reports again, so a streamed call's
  `usage.cost` was counted twice (the run's spend, the cost ledger, every budget, `agboss run`'s
  `cost:` line) and its `servedBy` read `DekaLLMDekaLLM`. A provider that repeats its usage on several
  chunks was counted once per chunk. Now the usage of a streamed call is the provider's last report,
  taken once — whichever chunk carries it — and its host is set, never joined: a streamed call records
  what a plain call of the same usage records.

- **A streamed call of an agent with tools is recorded at its real cost too** (#1231): the first
  fix lived in a subclass of LangChain's OpenAI client, and `bindTools` —
  how an agent's tools are bound — makes a plain `ChatOpenAI` through `withConfig`, so an agent with a
  tool, streamed on OpenRouter, still recorded each call at twice the wire's `usage.cost` (the run's
  spend, the cost ledger, every budget) and its `servedBy` as `OpenAIOpenAI`; its finish reason was
  lost too. The usage is now taken once where the client reads the wire — its fetch, which every copy
  of the client keeps: a stream reaches LangChain with one usage report, the provider's last, in a
  chunk of its own. `bindTools`, `withConfig`, `withStructuredOutput`, `withRetry` and `withFallbacks`
  all record what the plain call records, and `withConfig` keeps the client's class.

- **The skills sync lock no longer sticks when the clock was set back after a check had seen it** (#1235, follow-up of #1105): the marker a waiter leaves in a lock it cannot judge by time (`seen-future`) was itself dated ahead when the clock was ahead as it was written, so it counted as nothing and was never rewritten, and every `agboss check` waited 12 s and skipped until the clock caught up. Lock aging is now monotonic and self-healing: the marker records the host's monotonic time besides its own mtime, and its age is the shorter of the two, so a clock set forward cannot age a lock early and one set back (or a reboot) cannot freeze it. A marker or lock dated ahead of this clock by more than a minute is untrusted: the marker is rewritten to now, and the lock is taken `staleMs` of real time after. A live holder on this host whose start fits is still never taken. No migration.

- **A transport provider's `stream()` reports the call's cost and why it stopped** (#1249, after #1011): the
  settled `usage` of a `ModelProviderStream` may now carry `cost` (the plain call's `cost`) and `finishReason`.
  Before, a provider with `ModelCost.fromResponse()` that implemented `stream()` streamed every plain-text
  answer to the caller and then failed the call with `ConfigError.Component` (no cost, no price), and a streamed answer
  cut at the output limit could not say so. A streamed call without a cost under `fromResponse()` still fails
  (as `complete()` without one does). An empty first chunk no longer ends the attempt's retry window: a failure
  right after it, before any text, is retried. No migration: both fields are optional.

- **`SqliteFtsConnector` keeps the real error when SQLite already ended its transaction** (#1250):
  opening the index file rolled back unconditionally, so an error after which SQLite had ended the
  transaction itself (a full disk, an I/O error) was replaced by "cannot rollback - no transaction is
  active". The rollback now runs only while the transaction is open. No migration.

- **An A2A listener fetches at most 16 files by url at once, across all messages** (#1256, after the
  review of #1241): `FileFetches` joined only the duplicates of one message, so K messages of
  `maxFiles` urls to a slow origin held `maxFiles × K` TLS sockets for the fetch timeout. A fetch now
  takes a slot of the listener's `a2aHttpListener({ maxConcurrentFileFetches })` (a whole number from
  1, `[a2a.file-fetch-limit-invalid]`; 16 by default); without one it waits in a queue of four per
  slot, its wait counted in `fileFetchTimeout`, and past the queue it is refused at once
  (`-32602`, `a2a.file-fetch-busy`) — nothing grows without a bound. One tenant holds at most
  `maxConcurrentFileFetchesPerTenant` of the slots (a quarter of them by default, at least 1) and four
  queue places per slot of its share: a tenant over its share is refused at once, so one caller's flood
  leaves the others their turn.

- **The built-in image redactor is bound by the image's header and by the number of regions**
  (#1257, after the review of #1241): a PNG of 40 MP is about 18 KiB, and every region the model gave
  allocated a full box of pixels — 150 boxes could take gigabytes of native memory. The size in the
  header is now checked before a pixel is decoded (over 40 MP: `FileRedactionFailedError`, "the image
  has more than 40000000 pixels"), an answer of more than 200 regions fails the redaction, and all
  regions are painted in one pixel buffer: memory is one full-size image, however many regions there
  are (a 6324 × 6324 PNG with 500 regions: 2315 MB peak before, 329 MB after). The reason names
  counts only, never the model's text.

- **A streamed model answer that sends only comments after its first content is timed out** (#1125's bound, #1266): the provider's `timeout` between two chunks was restarted by every read of the body, so a provider that sent content once and then only `:` comment lines (a proxy's keep-alive, a hung provider) never stalled out — a hang. Only a data line (or another non-comment field) restarts the bound now; comments and blank lines do not, and the call fails as `ModelFailure.Timeout` at the bound, as for silence.

  **`RagFts5UnavailableError` and `RagIndexVersionError` are exported from `@agboss/core/rag`**: the SQLite FTS connector throws them (a Node without FTS5; an index file of a later version), and a caller could not `catch` them by class.

- **The undo order of a tree is durable** (#1281). `CompensationEntry.sequence` is one counter per root tree across the parent and every child at any depth: each place is claimed in the tree's own store (`ExecutionTreeRepository.saveIfAbsentInTree`, key `@agboss/compensation-order/<n>`) before the entry is written in its checkpoint. A resume in a fresh process (a takeover, a restart) no longer starts a child's count from nothing, so a parent's entry, its child's and the parent's next are undone newest first exactly. An entry moved up from a child keeps the place it was written with; a store that fails keeps the process's own place (an entry is never lost).

- **A launch's failure leaves nothing done for good** (#1281): a quorum branch whose undoable action,
  or child workflow, had succeeded lost its undo when its arbiter threw (`ArbiterError`) or its
  arbiter's model call met a spent budget — the entry was opened only after the arbiters ran, so the
  reservation was never released. The branch now opens its entries as its node answers and fails with
  them; its join undoes them (`CompensationReason.JoinFailed`) and counts the node's spend. And a join
  that fails into its `.onError` — a failed branch, a quorum not reached, a list past `maxItems`, a
  quorum deadline's calendar — now undoes what the execution's finished children left open before the
  side path (`CompensationReason.StepFailed`), as a plain step's failure does; before, the side path's
  finish committed it. Durable once across a takeover. An undo visit held back by a limit (#675) no
  longer takes a child's moved entry for its own. No migration.

- **The A2A file-fetch share named `maxConcurrentFileFetchesPerTenant` is a tenant's now, not a tenant-and-owner's** (#1297, found by the acceptance of #1256): each owner of a tenant had its own quarter of the slots, so one tenant with many owners took every slot and the whole queue, and every other tenant was refused `a2a.file-fetch-busy`. The shares are two levels now: a tenant holds at most `maxConcurrentFileFetchesPerTenant` of `maxConcurrentFileFetches` (a quarter by default, at least 1) and four queue places per slot of it, however many owners it has; inside it each owner holds at most the new `a2aHttpListener({ maxConcurrentFileFetchesPerOwner })` (a whole number from 1, `[a2a.file-fetch-limit-invalid]`; a quarter of the tenant's share by default, at least 1) and four queue places per slot of that. A caller with no owner is its tenant's one anonymous owner. A fetch over either share is refused at once (`a2a.file-fetch-busy`). With the defaults (16 slots) a tenant runs 4 fetches and an owner 1, where an owner ran 4 before.

- **The eval judge sees the masked start input** (#1301): the task line an eval judge's model reads is the stored one, so a start DTO's `tokenize()` field is its token and its `mask()` field its mask, never the raw value.

- **Sensitive fields of a start DTO and of a child execution are masked in every stored copy** (#1301): a start DTO's `tokenize()` fields are stored as their tokens and its `mask()` fields as their masks in the task line of the execution record (so in the thread's memory the next turn's model reads), in the `input` of the history record and in an eval case's past turns; a child execution's input and output are stored so in its record (`history.children`, `result.record.children`) and in the output of its end event. The execution itself still works on the real values. Without a PII runtime a token field is stored as its placeholder (fails closed). Replaying a stored start line (`agboss eval replay`) therefore starts from the masked values.

- **Sensitive fields of a final output are masked in every stored copy** (#1301, #1321d): the finish DTO's `tokenize()` fields are stored as their tokens and its `mask()` fields as their masks in the finish line of the execution record (so in the thread's history and in what a late resume of an ended tree reads back), in the `output` of the history record, in the output of the end event (and so of the A2A task written from it), in the reply a direct A2A skill keeps and sends, in the state read from a tree whose end is still being recorded, and in the past turns of an eval case. Without a PII runtime a token field is stored as its placeholder (fails closed). The caller of `execute` keeps the values it was given. `ServedOutput` has the output's `classes`.

- **Pause compare-and-set hardening** (#1307, store authors): `PauseInPlaceReassignment.seen` and
  `PauseReplacement.seen` are now required, and a reassignment without one applies to nothing (the core
  always sets it; `isAsSeen` takes a `PauseSeen`). `decideByTenantIdAndPauseId` (a channel's decision at
  once) takes the pause only while its deadline is after `at`, like an answer: the core's `decideChange`
  is the shared transition, and the in-memory and SQLite stores use it; before, a decision landed on a
  `Pending` pause at or after its deadline. An in-place reassignment made while the pause's first send ran
  (an expiry's) now reaches the channel: `markSent…` writes a `reassigned` notice to the channel and the
  listeners after `opened`. Contract cases: the decision's deadline, a reassignment racing a decision, a
  reassignment without `seen`, the notice after a first send. Store follow-up: postgres and mongodb
  require `seen`, decide with the deadline and write the notice after the first send.

  Review of #1421: `decideByTenantIdAndPauseId` takes a required `seen` (the record the step sent) and
  `resolveByTenantIdAndPauseId` an optional one (`app.resume` always sets the pause its `permitAnswer` was
  asked over): a decision or an answer over a pause changed in place since (an expiry's reassignment during
  the first send, an operator's reassignment during the permit) is refused; a resume then fails with
  `PauseError.UpdateContended` (retry asks the permit again). A decision refused on a still-pending,
  unmarked pause marks it sent. `isSeenAs` is exported from `@agboss/core/stores`; `isAsSeen(pause, undefined)`
  is `false`, no longer a `TypeError`.

- **A pause changed while its first send is in flight** (#1307, bug hunt 2026-11-25):
  `app.reassignPause` of a pause whose channel is still being asked for the first time is refused
  with `PauseError.UpdateContended` (retry is safe once the send returned) — before, a move during
  the send made the asking step take its pause for withdrawn and fail the run, and an in-place change
  never reached the channel. A channel that decides at once (`ChannelOutcome.decided`) while the
  pause was answered, withdrawn or moved during `send` no longer acts on its own decision: the step
  takes what the store recorded. A reassignment that sets a `timeout` counts against
  `escalationLimits.maxExtensions` when it moves the pause to another target or channel too (a
  `timeout-changed` entry in the replacement's chain of custody). Store follow-up: `PauseSeen.isSent`
  is part of the reassignment's compare-and-set, and a replacement made with `countsAsExtension`
  appends `timeout-changed` after `reassigned` and is refused at `maxExtensions` in the same write.

- **A transport stream's chunks are live, its failover is in the stream, and a held answer goes out
  masked** (#1311, part b): `TransportChatModel` streams (`_streamResponseChunks`), so a caller that
  streams the model — a breaker's fallback among them — hears each chunk as the provider sends it, the
  usage, cost and finish reason in the last chunk. A primary that fails and opens its breaker is
  answered by its `fallback` inside the same stream: before any text transparently, after text with a
  `StreamEventKind.Discarded` event (`StreamDiscardReason.StreamBroken`) first. An agent whose stream is
  held back (an output guardrail, a PII block rule) releases its answer as the text its checks read —
  masked by its PII policies — never as the model's own tokens: `AgentStream.release(finalText?)`.

- **A model guardrail and a router's launch decision on a decision model name their provider** (#1313): a guardrail (or a router's launch decider) on a decisions provider of its own, in an application whose `modelProvider` differs, failed `[model.missing-provider]` on its first call: the yes / no decision did not carry the provider its cascade resolved. No migration.

- **Every model use is priced by its own provider and model; two providers of one name and a driver's unknown option are refused at assembly** (#1313; bughunt 2026-11-25, findings 1, 2, 5 and 6) —

  - **Prices.** Only agents, judges and compactions were priced by their provider's `ModelCost.fromPrices` table. A model router,
    a guardrail, an arbiter, a launch decider, a reply interpreter, a model reranker, a `detectWithModel` PII policy and the built-in
    file transcriber and redactor on a price-table provider failed every call with a `ConfigError.Component` — or, when an agent on
    another provider used a model of the same name, were billed at that agent's price. Each is now priced from the provider its
    cascade resolved, keyed by the provider and the model, never by the model's name alone; a provider with no `cost` makes its
    calls unpriced (0 USD, tokens counted) — the reranker now carries that mark too. A `DecisionModel` decision (and a decision
    router, judge, guardrail or arbiter) whose decisions provider reports no cost is priced by that provider's table. A router or
    reranker call the provider answered and no price accounts keeps its tokens (`CostSource.Unpriced`) on its failure instead of a
    0-token record, so a `Fallback` reranking and a failed router still count against token budgets.
  - **`[model.duplicate-provider-name]`** (new rule code): two `@ModelProvider` classes among those a workflow reaches — listed,
    named by a component or a cascade level, a profile's, a breaker's fallback — with one `name`. A use resolves to its provider's
    name, so `modelProvider: ProviderB` sent the prompt to provider A's upstream with A's key. The provider directory also never
    picks one of two providers of a name.
  - **A driver's unknown option** is `[decorator.unknown-option]` at assembly, under the provider that uses it:
    `OpenRouterDriver({ baseURL })` left `baseUrl` at its default, so the proxy's key and every prompt went to public openrouter.ai.
    `OpenAiCompatibleDriver`, `OpenRouterDriver` (and its `routing`) and `DecisionsDriver` each list the keys they take; a stray key
    is never kept in the driver's settings.
  - **A model reranker** is resolved through the workflow's cascade resolver like every other model use: a profile's
    `modelProviders` overlay, its `ragRerankers` override and the levels' `defaults.models.model` reach it at assembly and at the call.

  - **Existing project:** rename one of two providers that share a `name`; fix a misspelt driver option (`baseURL` → `baseUrl`,
    `apikey` → `apiKey`). `WorkflowServices.rerankModel` takes the reranker's resolved model use (`{ name, model, modelProvider?, unpriced? }`).

- **A fresh `agboss create` project passes `check --models` and starts against OpenRouter** (#1313, scaffold bug #1301):
  the scaffolded workflow set `defaults.router: { model: "typesafe/jev-1.13" }`, which resolves as a
  chat model on the application's OpenRouter provider and fails `model.unknown-model` (also in
  `createApp`). The router names its own model and provider, so the default is dropped. Existing
  projects: remove `router` from the workflow's `defaults` when no router relies on it.

- **A SQLite repository's statements after an `await` wait for an open `runOnce` too** (#1317, bug hunt 2026-11-25
  finding 1) — the file's gate covered a repository method only up to its first `await`, so a statement after it
  could run while another run's `runOnce` held the transaction and failed with an "unreachable" error that was not
  retried: the gateway charged, `markCompleted` threw, the intent stayed Pending and the run failed. The outbound
  call's `markPending` / `markCompleted` / `markFailed` / `leaseStateOf`, `claimExecutionId`, the checkpoint
  saver's `put` / `putWrites` / `getTuple` / `list` / `latestByStep`, the audit log's `deleteExpired` and the idle-thread
  sweep now run each group of statements after an await through `connection.serve(…)`, queued behind the hold and
  retried on another process's lock. A statement of a repository operation that runs after one of its awaits outside
  `connection.serve` now fails at once, every time, instead of only when a hold opens in the gap. No migration.

- **A SQLite instance starting beside a writer waits for its lock** (#1317): the record store's
  startup migration and `SqliteConnection.ensureSchema` ran with SQLite's `busy_timeout` at 0 once the
  file was open, so an instance that started while another process held the write lock died with
  `database is locked`. The synchronous startup work now waits for the lock for the 5 s busy window,
  as the open does, and past it fails with `StoreError.LockTimeout` (nothing applied). No migration.

- **`agboss check --application` with two `@Application` classes that list one workflow** (#1324): the
  workflow's container outside an application took the storage of the one loaded application that
  lists it, and with two loaded it took none, so the SQLite repositories failed with "need the
  application's `@DatabaseStorage`". An assembled workflow now remembers the application that
  assembled it (`AssembledWorkflow.application`) and its storage; a run on its own (`check`, eval,
  replay) reads that application's storage, budgets and providers, and looks the application up by
  the workflow only for a workflow assembled on its own.

- **A fault suite with `FaultStorage.cluster` starts its pods** (#1324b): the pod's `@DatabaseStorage` driver now names the set's durable lease store (`leaseStore`: the set's own `ExecutionLeaseRepository` class on the database's backend, such as `SqliteExecutionLeaseRepository`) when the set gives a `cluster`; before, every pod of such a suite ended with `[storage.cluster-needs-durable-lease-store]`. A set without a `cluster` is built as before.

- **`studioOf` builds the application's storage as `createApp` does** (#1324): `studioOf`, and the standalone `createAppDeps` (eval, replay, golden, compare), created a workflow's components outside the application's container, so a repository on `SqliteConnection` failed with "the SQLite implementations need sqlitePath" for an application on `@DatabaseStorage(SqliteDriver)`. Its components now share the container the storage's settings are in, read from the given `processEnv`. No migration.

- **Error families, review fixes** (#1325, PR #1413): an action that throws an error of any family but a limit, a cancel, a pause, a hand-over, a failed automatic undo or a step's own fails its step as `StepError.Action` with the original as `cause` — so `.onError(StepError, …)`, `skip()` and `joinQuorum` take a failed `A2AError`, `StoreError`, `ConfigError` or `ValidationError` again, and `.onError(A2AError.TaskFailed, …)` still takes it through the cause. A cancel record (`execution.cancelled`, `execution.cancelled.fenced`) is taken by no `.onError`, not even `.onError(AGBossError)`. `StoreError.UnreadableRecord` keeps `ids` out of `details` and names a pause by its key, never its id. Remote and model text stay out of `details`: `A2AError.Contract.differences`, `A2AError.OriginRefused.allowedOrigins`, `StepError.RouterDecision.reason` and `StepError.Guardrail.reason`; a remote task id is checked before it is kept. `A2AError.Deadline` writes `deadlineAt` as ISO text again. The record of the standalone `ApplicationStoppingError` is a hand-over record. An error fact named `kind`, `code`, `name` or `spend` is refused.

- **The stream guard reads the last event of a body that ends without its blank line** (#1329): since the scanner read an event only at its blank line, a body that ended on `data: {"error":{"code":429,…}}\n` was no longer a rate limit but "the stream ended before any content", and a complete answer whose finish event ended in one `\n` failed as "stream ended before it was complete". The scanner now reads the cut last event whole at the end of the body, as the clients do (a cut JSON is still no signal).

- **A streamed event is bounded, and the stream readers take a payload as the OpenAI client does** (#1329 follow-up): an event of a model's stream that grows past 16 MiB without its blank line fails the call with a typed `EventTooLargeError` (its message names no text of the stream), where it was buffered without a bound. `[DONE]` is where a payload starts, after the one space `data:` drops — no trimming, so the usage report and the stream guard agree with the client on what ends a stream. A refused A2A file fetch (any status but 200, a redirect that stops it) now ends its OpenTelemetry `CLIENT` span as an error, and a 200 that carries a `Content-Range` is refused as a part of a file (#1021, #1312). No migration.

- **A streamed answer whose provider cuts one event's JSON over several `data:` lines is recorded at its real cost, with its host** (#1329): the stream's lines were read one by one, so the JSON of such an event was no JSON on any line: its usage was not taken once (the streamed call recorded twice the wire's cost) and its host was lost. An event is now what the SSE spec says — its lines up to a blank line, its `data:` lines joined with a newline, `\n`, `\r\n` and `\r` all ending a line — and one reader of events serves the usage-once and served-by rewrites and the stream guard's signals (an `{error}` cut over two lines is an error again, not silence).

- **A project made by `agboss create` lints clean on typescript-eslint 8.73** (#1330): 8.73 added
  `@typescript-eslint/no-unsafe-class-instance-assignment` to `strictTypeChecked`, which flags an object
  literal where a DTO class is the parameter type (`execute(Start, { text })`, an `AppEnvironment`
  literal): the documented call shape. The generated `eslint.config.js` turns the rule off, with the
  reason in a comment.

- **An A2A file by url is a file only when its origin answers `200`** (#1331, found by the acceptance of
  #1244): any 2xx was taken as the whole file, so a `206` (we never send `Range`: its body is part of
  one) gave a partial file and a `204` an empty one. Any other status, a 2xx too, is now the refused
  fetch `a2a.file-fetch-failed`, with none of the response in its message; a `200` whose body ends
  short of its `Content-Length` was already one.

- **A model's read of a file by url takes a fetch slot** (#1332, found by the acceptance of #1256): the
  download in `file-bytes.ts` passed no slots, so it had no concurrency cap and no tenant or owner
  share. It now takes a slot of the application's slots, under the keys an A2A listener uses (the
  tenant's, and the thread owner's inside it); over them it fails as a download failure whose cause is
  `a2a.file-fetch-busy`, and the slot goes back when the read ends or is aborted. A listener with no
  `maxConcurrentFileFetches*` option shares those slots with the models' reads; one with an option
  keeps slots of its own.

- **`app.unpause` after a park that followed an answered pause** (#1341, bug hunt 2026-11-25): a
  tree resumed from a business pause and then parked by `app.pause` is read as parked from its open
  pauses, never from the stale paused run of its earlier rest — `app.unpause` continues it from its
  checkpoint (`running/unpause`, `ResumeReason.Unpaused`) instead of returning a `paused` state with
  nothing pending, and a second `app.pause` of it is `externally-paused`. The operator's `reason` of
  `app.cancel`, `app.stop`, `app.pause` and `app.unpause` is kept through the workflow's PII policy
  (status history, lease row, request key), as a reassignment's reason is.

- **A `Stryker disable` hides exactly one equivalent mutant on the money, takeover and streaming paths** (#1353, #619): a disable on a line also hid the mutants that were not equivalent — `if (false)` on the pruned-mark guard of both cost ledgers (#771), the held usage chunk of a streamed answer, the empty-`try` and empty-function-body mutants of six JSON readers, the 8 and 7 mutants of the two token patterns of the stream's unmasker, the dropped `signal`, `usage_metadata` and `id` of a fallback's streamed answer. Each such line is rewritten (a tested helper, an operand on its own line, the `try`/`catch` ending in `return undefined`) so no disable is needed or exactly one equivalent mutant sits under it, and each newly visible mutant is killed by a test. No behaviour changes; no migration.

- **The A2A client, mesh-charge and once-mesh shards are mutation-tested to the bit** (#1356): exact tests for an MCP
  call's id and ledger key, a remote run's reported tokens, the mesh request store's lease and fence, a trusted call's
  lease renewal, the tenant and tokens an envelope carries, the MCP signed fetch's redirects and the A2A client's
  bounds. Behaviour is unchanged; a few redundant conditions were removed so no equivalent mutants remain.

  The `a2a-files`, `a2a-direct` and `ledger-a2a-client` shards get the same: exact tests for what a turn line keeps of a file, the file tier, the ttl of a saved file and the pool share of a read by url, a direct attempt's cancel, mask and tokens, the direct-message sweep, and the endpoint rules. A kept file's slots are numbered with a map, a download's bounds and the sweep's selection of completed messages are written so no equivalent mutant remains.

- **A change of a pause's deadline keeps both guards of I3** (#1361, #1356; the transition is `timeoutChange` since #1307, which lets a deadline move earlier or be set or taken away): the change is refused unless its deadline is after the moment of the write, and the one it is made over (`previousExpiresAt`, absent: none) is the stored one; a change that leaves `previousExpiresAt` out at runtime is no longer given one. No migration.

- **A node whose `maxVisits` is `null` is refused on its first visit again** (#1365): options from untyped code or parsed JSON that carry `maxVisits: null` reach the runtime node, and the analysis counts it as a bound. Since 0.1.1's rework the run took it for no bound, so a cycle the analysis passed looped up to `maxSteps`, each visit a paid model call. The guard holds `null` to a bound of 0 as it did before, and fails closed. A node with no `maxVisits` is still held to none.

- **A count limit that is no whole number can no longer turn a budget off** (#1373) — `maxVisits: NaN`, `"five"` or `{}`
  (options built from JSON, `Number(process.env.X)` or `parseInt`) counted as a bound in the build analysis, but the run never
  applied it: a review loop ran up to `maxSteps`, a paid model call at each visit, with no error. Assembly now refuses it with
  `[limits.count-invalid]` (an agent, a router, a question step, and a question role an agent asks as a tool), and the
  same for the siblings found with the same hole: `@Workflow({ maxSteps })`, `maxToolCalls` (an agent's and
  `defaults.tools.maxToolCalls`) and `maxRetries`. A value that is a whole number from 0 is unchanged; one that got past assembly (untyped code that never
  assembled) is a bound of 0 at run time, as `null` is (#1365): the first visit, step, tool call or retry is refused, never
  endless ones. A budget's `maxSpend()` that gives no finite amount of dollars from 0 refuses the execution before its first
  step with a `UnitError` naming the budget. No message quotes a value's text: a number is printed, anything else by its
  kind; `usd(...)`, `seconds(...)` and the other units, and the timers, do the same.

  - **Existing project:** a `maxVisits`, `maxToolCalls`, `maxRetries` or `maxSteps` that is a fraction (`1.5`) or a negative
    number now fails assembly (it was read as given); `maxSteps` of `Infinity` too. Use a whole number, or leave the field out.

- **A synchronous throw of the turn store's `byIds` no longer replaces the drain's error after an expiry** (#1375): the
  read that tells whether a rejected drain ended the run (`endedByRun`) swallows any failure of the read again — a
  store that throws before it returns a promise (the SQLite turn store, `node:sqlite`), a null record, no list — and the
  error the look raises is the drain's, as its doc says. A rewrite of #1370 had answered only an asynchronous rejection.

- **A budget meter's write of unwritten spend can no longer call itself for ever** (#1379): `BudgetMeter`'s read of the counters first wrote the spend whose write had failed, and that write read the counters after it, which wrote the unwritten spend first, and so on. Only one line (`if (records.length === 0) return;`) ended the chain, and a change that lost it made a loop of microtasks that no timer, test timeout or heap limit ended in time: the process grew to its 4 GB heap before it died. That is why two mutants of the line were a Timeout of 180 s in every full run of the `money` mutation shard and Killed in 4 s when run alone (which tests ran first decided whether anything still ran a timer). The write of the unwritten spend now reads the counters without writing it again (it has just taken it out of the unwritten), so the chain has no cycle; behaviour is the same. The mutants are Killed in a cold run, and their two entries are out of `scripts/stryker-proven-hangs.json`. No migration.

- **An A2A contract price that is no amount can no longer inflate a charge or throw after the peer accepted** (#1382) —
  `@A2AAgent({ price })` and `A2AClient({ contract: { price } })` are typed `Usd`, but a price from untyped code, a config file or
  JSON was used as it came: a negative price was not charged at the accept and the settle added its size (a $3 report with a price
  of -1 was charged $4), and a `NaN` or `Infinity` price threw `UnitError` only after the peer had accepted the task. Assembly now
  refuses an `@A2AAgent` price that is not a finite number of dollars from 0 with `[a2a.price-invalid]`, and a client built with such
  a `contract` refuses its call with a `ConfigError.Component` `[a2a.price-invalid]` before the card is read, anything is sent, accepted or
  charged. The charge itself (`chargeOf`, the accept's and the settle's) throws a `UnitError` for a price or an already-charged
  amount that is no amount, never a number. The messages name the value's kind, never its text. The same hole in a sibling:
  `ModelCost.fromPrices({ … })` refuses a model price (input, output, cached input) that is negative, `NaN` or `Infinity` when the table
  is made, naming the model and the field. Prices a peer or a config file supplies were already safe and are now tested: a peer's
  signed report with a total that is no amount counts as the price alone, a config `price` of `NaN`, `Infinity` or a negative number
  fails `validateAgentsConfig`, a tool's or a provider's reported cost that is no amount throws.

  - **Existing project:** an `@A2AAgent` or `contract` price that is negative or not finite now fails assembly or the call; use
    `usd(...)` of a finite amount from 0, or leave `price` out. A `ModelCost.fromPrices` table with such a price fails when it is built.

- **A model price that is no amount from 0 can no longer lower a recorded cost, however the table was made or changed** (#1385) —
  #1382 checked a price table only inside `ModelCost.fromPrices`, but `ModelCost` is a public union: a literal
  `{ kind: "from-prices", prices: { m: { inputPerMillion: -5, outputPerMillion: 1 } } }` type-checks, never passed that check, and
  was costed as it came (100 input and 1000 output tokens recorded $0.0005 instead of $0.0015). `fromPrices` also froze its table
  shallowly, so each entry stayed the caller's own object and could be set negative afterwards. Now a price is checked wherever it
  enters or is used: `ModelCost.fromPrices` refuses a price that is not a finite number of dollars from 0 (input and output are
  required, cached input is optional) and keeps its own frozen copy of every entry; assembly refuses a listed provider's (or a breaker
  fallback's) literal table with `[model.price-invalid]`; `priceOf` checks the entry it returns, so a table changed after it was made
  throws a `UnitError` `[model.price-invalid]` before any cost is computed; and the cost of a call (`costOf`, which every price
  reaches: a config `price`, a provider's table, a fallback's) throws a `ConfigError.Component` for a price field that is no amount, so a
  negative price can never offset a positive one. A model named like `Object.prototype` members (`constructor`) has no price. The
  messages name the field and the value's kind or number, never the model or any text; `ModelCost.fromPrices` no longer names the
  model either. A provider's `fromResponse()` cost and a config `price` (zod) were already checked.

  - **Existing project:** a `ModelCost` literal or a `fromPrices` table with a negative, `NaN` or `Infinity` price, or one without an
    input or an output price, now fails assembly or the call; give every model `usd(...)` of an amount from 0.

- **A remote A2A card with a malformed interface entry is refused, not a TypeError** (#1394): a card
  whose `supportedInterfaces` holds a `null`, a non-record, or an entry without a string `url` or
  `protocolVersion` is refused with `A2AError.Protocol` (fail closed, no card text in the message)
  instead of crashing the client with a raw `TypeError`.

- **A remote agent card is untrusted input, read with bounds** (#1394, #1396, #1397): `A2AClient` refuses with
  `A2AError.Protocol` (fail closed, nothing sent, none of the card's text in the error) a card whose
  interfaces, `skills`, `capabilities`, extensions or an interface's `tenant` are not shaped as a card, or
  that the SDK's own reader cannot read — never a `TypeError`. The card body is read as a stream and cut off
  at 1 MB (a declared length over it is refused unread), a card lists at most 100 interfaces, and the
  interface filter keeps the usable entries themselves in linear time (an interface of a binding the client
  does not speak is not in the checked card, even on a usable URL).

- **A failed model call is charged what it used in every component, and by the provider that served
  it** (#1399): the partial spend was recorded only for the agent loop's model node. Judges, routers
  and arbiters, guardrails, PII detection, rerankers, compactions, file transcribers and redactors,
  reply interpreters and launch deciders now record a call that fails mid-way the same way: the
  provider's report if it gave one, else the tokens counted from the chunks that came, priced or
  `CostSource.Unpriced`, never both. A call served by a fallback records its spend under the provider,
  model and price that served the chunks (not the primary's), and a primary that streamed text before
  it died keeps its own share, recorded separately under it.

- **A model stream that fails mid-way charges what it used** (#1399): the provider bills the tokens
  it produced before it failed, and a budget under-counted them. The partial usage is now a record of
  the call: the usage the stream's `result` settled with after the failure, else the usage counted from
  the chunks that came (about 4 characters a token, the prompt's size the request's), with its cost
  (the provider's, else the price table's; one that cannot be priced is `CostSource.Unpriced` tokens,
  never dropped). It is counted in every budget at once, as a completed call's is, and carried to the
  ledger by the failed agent step; the error stays the stream's own failure.

- **The idle-thread sweep no longer starves, and its audit rows go with it** (#1402): a look took the 100
  longest-idle threads of a workflow and skipped the ones with a live or paused run, so 100 paused threads hid every
  older-than-ttl thread behind them and the memory `ttl` stopped working. A look now pages past the threads it kept
  (a keyset cursor kept per workflow, bounded per look). The audit-log rows of a tree whose record the idle sweep
  removed read as live (no record) and stayed for ever; they are now removed with their thread. No migration.

- **An exported `@Tool` called over MCP runs for its session's tenant and owner** (#1402): the call's frame
  carried the application's default tenant and no owner, and its execution id (so `step.idempotencyKey`) came
  from the client's `_meta.callId` alone, so two tenants sending `callId: "c-1"` got one key. The frame is built
  from the session's tenant, owner and execution values, and the execution id is `mcp_` plus a hash of tenant,
  caller, tool and `callId`: the same caller repeating a call still gets the same key, no other tenant or caller
  can reach it. No migration; a tool that keyed on the old `mcp_<callId>` text sees a different key.

- **A removed MCP session stays removed** (#1403): a request still in flight when its session was removed re-armed
  the session's idle clock when its response closed, so the removed session kept a timer alive. A removed session is
  now marked closed, and a late close does nothing to it.

- **Review fixes of the 0.1.1 bug-hunt integration** (#1410): the audit rows of a swept idle thread are no
  longer left behind for good when the process crashes or the audit store fails between the thread's
  removal and its rows' (a tree with no record whose rows are all older than the retention and a day is
  treated as swept); a failed join that cannot start its side path writes the spend of the held entries
  it undid to the ledger; `agboss` releases stdin after any command other than `run` and `chat` even when
  the command throws. An MCP call's execution id and idempotency key follow the caller's stable identity
  (tenant, owner, peer, tool, `callId`) instead of the MCP session, so a retry with the same `callId` in a
  new session (idle timeout, restart, failover) is the same call (an anonymous caller, no tenant, owner or peer, is no one principal: its key stays
  per session); the dedupe slot of a trusted MCP call
  now includes the owner; a mesh limit's `executionId` on the wire is read up to 200 characters of any
  key text (as an `IdGenerator` makes it), so a real loop or hop limit arrives as its typed error. No migration.

- **The flow-patterns example names a model the OpenRouter catalog lists** (#1483): the audio-note agent used
  `google/gemini-2.5-flash`, which OpenRouter no longer lists, so `agboss check --models` failed. It now uses
  `google/gemini-3.6-flash` (audio, image, file and video input). No migration.

- **The working-days test oracle counted a 25-hour date one minute short** (#1488): a random seed of
  the #1310 property found it on Pacific/Chatham, where the oracle's minute scan began a day before
  the start and missed the first minutes of the start's own date. The calendar was right; only the
  test oracle changed. No migration.

### Docs

- **The guarantees page** (#533) — Wiki → Guarantees: the five guarantees of several instances
  (one owner per tree, one effect per business key, one send per attempt, no takeover of finished
  work, compensation only on real failure), the eleven assumptions they rest on with what breaks
  when one does not hold, every proof with where it bites, and what no checker reaches.

- **The READMEs and the agboss skill stated the budget's overrun bound narrow** (#686, after
  #664): the root README, the package README and the skill's FinOps reference now state the same
  bound as CLAUDE.md — the calls in flight, plus the steps it never holds back, plus, across
  instances, other trees' steps before the spend is in the ledger.

- **Wiki → Guarantees says what each proof bounds** (#625, found in the acceptance of #533) — a
  stepped database clock can make two instances trust one lease (A3); the explorer covers P2 for the
  step's key only, up to its depth and over its listed races; on PostgreSQL it explores the SQL on
  the test's clock, and database time is proved by agbossjs/postgres' clock tests; the mutation row
  names its scope and its over-broad comments; P5 rests on store conformance, with its proofs.

- **Running on PostgreSQL** (#482) — the README and Wiki → Running-on-PostgreSQL: installing
  `@agboss/postgres` (released with the core, its version), wiring its 13 stores, migrations, the
  one-backend check of the fencing stores, connection limits, what the guarantees assume of the
  database (`clock_timestamp()`, one slewed clock) and how the stores are proved
  (`storeConformance`, `faultSuite`).

- **The idle scale-in signal does not see a root that waits for the recovery sweep** (#751): a
  root handed over by a graceful stop (or left by a crash) is on no gauge until another instance's
  sweep takes it, so idle can read true for up to one sweep. Wiki → Metrics and Autoscaling say so,
  and keep `minReplicaCount ≥ 1` (`tests/metrics/hand-over-window.test.ts`).

- **Wiki → Running-on-PostgreSQL's wiring compiles; Several-instances links the gateway notice**
  (#749) — _Wire the stores_ imported `days` from `@agboss/core/units`, which exports `seconds`,
  `minutes` and `hours` only (`retention: { executionRecords: hours(24 * 30) }` now; agbossjs/postgres's
  README the same); Several-instances names Adyen and Stripe (`keyRetention`, #658) and now links
  the notice, as #686 asked of every page naming a gateway.

- **A fenced effect's `work` may run more than once per call** (#730) — `FencedEffectWork`,
  `saveResultIfAbsent` and CLAUDE.md now say what `@agboss/mongodb` documents: a store may run
  `work` again within one call (MongoDB re-runs an aborted transaction), keeping the last attempt's
  writes, so `work` writes only through its transaction and calls no other system.

- **The README lists all 14 examples of agbossjs/agboss-examples** (#420).

## [0.1.0] — 2026-10-26

The first substantive release of the framework, published to npm on 2026-10-26. Everything below is new compared with the `0.0.1` placeholder;
the Wiki's Changelog lists the breaking changes made between pull requests on the way.

### Added

- **Applications and dependency injection** — `@Application` with its workflows, infrastructure,
  budgets, defaults and environment contract; one container per application instance with
  constructor injection (`deps`), lifecycle hooks and `createApp(App)` → `app.execute` / `resume` /
  `cancel` / `close` (#261).
- **The flow as paths** — `@Workflow({ flow })` with `start(…)`, `.returns(…)`, `.toAgent` /
  `.toRouter` / `.toAction` / `.toFinish`, `.chooseOne`, `.switch(caseOf(…))`, `.onError`, typed by
  the generated `.agboss/types.d.ts`, every assembly rule reported at once before any model call
  (#272, #270, #299); outdated values tracked on the path scope (#271).
- **Components** — `@Agent` (its own tool loop), `@Router` decided by a model or by code (#280),
  `@Action`, `@Tool`, `@WorkflowStart` / `@WorkflowFinish`, DTO classes (`@agboss/core/dto`) for every
  value that crosses a boundary.
- **Parallel work** — parallel launches and joins (#273), quorums with arbiters (#279), child
  workflows (#263), recursion with `ThisWorkflow` and `maxDepth`, the tree's and the instance's
  concurrency caps (#264, #332).
- **Pauses and approvals** — channel roles, durable pauses answered by id, free-text replies read by
  reply interpreters, pause answer records (#267).
- **Declared compensation** — `compensateWith` / `committedBy`, checked at assembly, and the
  automatic undo of a failed join or a failed execution, finished by recovery (#339, #340).
- **Several instances** — the execution lease with fencing, recovery of interrupted executions, the
  graceful stop, SQLite implementations of every store, health checks (`app.checkLiveness()` /
  `app.checkReadiness()`) (#265, #335, #360, #367, #300). Execution history (#401): with
  `@Application({ executionRecordRetention })` every root execution's record — with its identity,
  masked like its traces — is kept in the new `ExecutionHistoryRepository` (in memory or
  `SqliteExecutionHistoryRepository`) and swept after it; `agboss records export` writes it as JSON
  Lines.
- **Models and FinOps** — model providers as infrastructure (OpenRouter and the Decisions API built
  in) with retry, rate-limit and circuit-breaker policies; `@Budget`s per execution, tenant and
  application; cost accounting of every model call (#266, #261, #338).
- **Safety and quality** — PII policies masked at the model boundary, input and output guardrails
  decided by a model or by code, judges on an agent's answer as its DTO, memory compaction with
  built-in or custom strategies (#120, #262, #382, #383).
- **Testing** — `testWith(App)` with scripted models, the virtual clock, deterministic ids, class
  matchers, recorded runs and unit runners for every component kind (#262, #313); tool-call
  trajectories on results, records and `JudgeInput`, and one record per step (#395).
- **Eval suites** — `@EvalSuite` (`@agboss/core/eval`) with typed cases, trajectory checks and code or
  model judges under a declared cascade; `agboss eval run --suite <name> --runs <k> --report
<run.json>` runs each case k times on the application and reports pass@k / pass^k per case, the
  unstable ones flagged, into a run artifact (`agboss.eval-run`); `agboss check` assembles the suites;
  `--baseline <run.json> --fail-on-regression` compares each case with a run of `main` and exits 5
  (`quality`, `eval.regressed`) when a stable case regressed — a case flaky there is quarantined
  (#396). `--html <file>` and `agboss eval show <run.json> --html <file>` render a run as one
  self-contained HTML page — summary, unstable cases, attempt dots and every run's checks (#397);
  the artifact (`schemaVersion` 2) keeps each run's trajectory, masked, and the page shows it as a
  timeline, with the baseline diff and the node where an unstable case's attempts part ways;
  `agboss eval ui` serves a folder of runs on 127.0.0.1 behind a token, where people label a judge's
  verdicts into `eval/labels/<suite>.jsonl` and see κ recomputed, and save a run's kept execution
  (on its thread, of its tenant — each run's `tenantId`, `schemaVersion` 4) as a golden case of its suite — written into the suite's file, refused on a duplicate name or a
  file changed since the page was made (#397).
  `agboss eval calibrate --report <run.json>` reads a run's judges against people's labels
  (`eval/labels/<suite>.jsonl`) — Cohen's κ per labeler and between labelers, the confusion and the
  disagreements by the judge's metrics (#396).
  `agboss compare` judges each pair in both orders (a flip is a tie, `positionFlips`), and a
  judge of its agent's own model family warns `[judge.same-model-family]` (#396). Breaking on the
  way: `compareProfiles(Workflow, …)` is `compareProfiles(Application, { start, … })`.
  `agboss eval run --chaos <rate> --chaos-seed <n>` injects 429s, timeouts and truncated answers
  into the run's model calls (`ChaosFailure`; `eval run` only, never a `createApp` option) (#396).
  `agboss eval run --metamorphic` runs each case's `variants` (its last turn reworded) and checks
  they call the same tools with the same required calls — the check `metamorphic` (#396).
  `agboss generate eval-case <name> --from-execution <executionId>` drafts a case from a kept
  execution (#401's history) into its suite — the turn, the contexts, the thread's earlier turns,
  the calls it ran as `tools.required` — masked as kept, nothing run (#396).
  `agboss hub show <path…> [--html <file>]` reads many applications' describe snapshots, eval runs
  and exported executions into one mesh — the applications, the calls between them, each one's
  health from its files — and one self-contained page; no project, nothing runs (#401).
  Its page shows each execution tree that crosses applications, stitched from their exports by each
  receiver's `origin` (the calling execution and its call's idempotency key) — a receiver that
  exported nothing is a stub (#401).
  Its crystallization radar ranks the mesh's model steps by spend × stability — how often one
  input gets one decision — and names the candidates to turn into code; each step record gains its
  `decision` (`route:` / `launch:` / `variant:` / `answer:<hash>`) for it (#401).
  `agboss hub ui <path…>` serves the Hub on 127.0.0.1 behind a token — `eval ui`'s own server and
  rules, read-only — with a search of the kept executions and a JSON API (#401).
  Both draw each contract the snapshots declare as an edge consumer → producer, and list the
  problems `agboss check --federation` finds between them — the same check — with their blast
  radius, and who calls an application whose latest eval run lost pass^k (#401).
- **The CLI** (`@agboss/cli`) — `agboss create`, `agboss generate`, `agboss check`,
  `agboss describe`, `agboss dev`, `agboss studio`, `agboss chat` / `agboss run`, evaluations and
  comparisons (#268). Breaking on the way (#396): the bare `agboss eval` is now `agboss eval score`
  (`agboss eval` lists its subcommands `run` / `score` and exits 2).
- **Skills for coding agents** — `SKILL.md` and thirteen references shipped in the package and synced
  into a project by `agboss check` (#305), among them a step-by-step guide to migrating LangGraph
  code — state, edges, `Send`, `interrupt` — to AGBoss (#424).

## [0.0.1] - 2026-10-10

### Added

- A placeholder published to npm to reserve the `@agboss/core` and `@agboss/cli` names; it holds no framework code.

[Unreleased]: https://github.com/agbossjs/agboss/commits/main
[0.0.1]: https://www.npmjs.com/package/@agboss/core/v/0.0.1
