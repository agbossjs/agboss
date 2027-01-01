# Examples: `agboss-examples` (01–17) & `flow-patterns`

AGBoss provides two complementary repositories of runnable, CI-verified examples so you can prove compile-time and runtime guarantees locally for `$0` and inspect production-grade reference architectures.

1. **[`agbossjs/agboss-examples`](https://github.com/agbossjs/agboss-examples) (`01-hello-agboss` through `17-browser-bot-bypass`)** — seventeen standalone, runnable applications that depend on the published `@agboss/core` and `@agboss/cli` packages, enforce the canonical `1 class = 1 file` component subfolder layout and symmetric Spring-style `tests/` mirroring `src/`, and verify every framework guarantee offline (`$0`). [`08-job-scout`](https://github.com/agbossjs/agboss-examples/tree/main/08-job-scout) is the job scout that lived in this repository until #489 ([ADR-0025](ADR-0025-Examples-live-in-agbossjs-agboss-examples)).
2. **The in-repository package (`examples/flow-patterns/`)** — [flow-patterns](#flow-patterns-a-review-loop-and-a-code-router), the zero-cost harness of the public surface, the one example `make check` runs.

<a id="how-the-8-standalone-verified-applications-work-agbossjsagboss-examples"></a>

## How the standalone verified applications work (`agbossjs/agboss-examples`)

Every project in [`agbossjs/agboss-examples`](https://github.com/agbossjs/agboss-examples) follows **`Promise → Failure Injection → Reproducible Proof`**:

| Project | Primary Engineering Proof |
| :--- | :--- |
| **[`01-hello-agboss`](https://github.com/agbossjs/agboss-examples/tree/main/01-hello-agboss)** | Clean `agboss create` project layout (`1 class = 1 file`, `src/workflows/hello-agboss/`, `src/agents/<name>/` with `.prompt.md`), real async HTTP service DI (`PricingCatalogService` passing `ExecutionContext.signal` + `step.idempotencyKey`), production HTTP server (`src/http/server.ts` with `202 Accepted` on pauses and `/health/live` + `/health/ready` probes), and symmetric `tests/` (`mockService`, `testWith`). |
| **[`02-path-scope-proof`](https://github.com/agbossjs/agboss-examples/tree/main/02-path-scope-proof)** | Static dataflow proof across 4 cases (`01-missing-input`, `02-outdated-data`, `03-parallel-invalidation`, `04-uncompensated-action`) showing `[input.missing-on-path]`, `[input.outdated-on-path]`, `[launch.branch-outdates-sibling]`, and `[flow.uncompensated-action]` passing `tsc --noEmit` in raw LangGraph (`langgraph-broken/`) while caught before runtime by `agboss check` (`agboss-broken/` vs `agboss-fixed/`). |
| **[`03-support-refund-desk`](https://github.com/agbossjs/agboss-examples/tree/main/03-support-refund-desk)** | Reversible `@PiiPolicy` (`tokenize()`, `revealPii: true`, `PiiError.Refused`), `@ToolInterceptor` (`reply`, `block`), `@InputGuardrail` (`DecidedBy.Code`), `@OutputGuardrail`, in-memory BM25/TF-IDF `@Rag` (`InMemoryKnowledgeIndexService` + `RefundPolicyRetriever`), `PolicyAwareCompaction` vs policy drift, and 5-layer `@EvalSuite` with compact git-tracked `eval/baseline/main-baseline.json` and `agboss eval calibrate` (Cohen's $\kappa$). |
| **[`04-travel-booking-saga`](https://github.com/agbossjs/agboss-examples/tree/main/04-travel-booking-saga)** | Reverse-order LIFO saga compensation (`@Action({ compensateWith, committedBy })`) across `payment-saga`, `budget-saga`, `quorum-saga` (`.joinQuorum({ min: 2, max: 2 })`), and `hitl-hold-saga` (the approval message closed by the channel's `onPauseClosed`, `NotPausedError`), idempotent external ledgers (`step.idempotencyKey`), SQLite WAL crash recovery, and HTTP `202 Accepted` pause adapter. |
| **[`05-cluster-work-stealing`](https://github.com/agbossjs/agboss-examples/tree/main/05-cluster-work-stealing)** | Distributed child work-stealing (`.forEachItem(toWorkflow(ChunkWorkerWorkflow, { placement: ChildPlacement.AnyWorker })`, `SqliteChildExecutionQueueRepository`), recursive `() => Self` (`maxDepth: 2`), 30s SQLite leases & fencing (`ExecutionLeaseLostError`), `maxConcurrentSteps: 2` backpressure (`isBusy` / `isReady` of the `HealthReport`), `@HealthCheck`, and `ExecutionError.IncompatibleResume`. |
| **[`06-enterprise-agent-mesh`](https://github.com/agbossjs/agboss-examples/tree/main/06-enterprise-agent-mesh)** | 3-service mesh (`apps/1-order-gateway`, `apps/2-billing-a2a`, `apps/3-catalog-mcp`) over `@A2AAgent` / `@A2AEndpoint` and `@McpServer` / `@McpEndpoint`, Ed25519 mesh envelope (A2A message metadata / MCP `_meta`), the billing Agent Card tested and called by the official SDK client, `LimitError.MeshLoop` & `LimitError.Hops`, MCP `_meta.callId` deduplication (`SqliteMeshRequestRepository`), and `agboss check --against` Blast Radius. |
| **[`07-langgraph-migration`](https://github.com/agbossjs/agboss-examples/tree/main/07-langgraph-migration)** | Side-by-side comparison of raw `@langchain/langgraph` (`before-langgraph/support.graph.ts` with 15-field `Annotation.Root` God State, string-keyed `addConditionalEdges`, unbounded `Send()`, dynamic prompt interpolation) vs AGBoss (`after-agboss/src/` + `after-agboss/tests/` with 10 narrow `@Dto`s, `@Router`, `@Action`, `@Channel`, and `agboss check`). |
| **[`08-job-scout`](https://github.com/agbossjs/agboss-examples/tree/main/08-job-scout)** | A real multi-step agent, offline: resume → proposed search brief → Greenhouse jobs ranked by Jev → explained with the user's company notes (`@Rag`) → the chosen ones saved to a shortlist through the filesystem MCP server after the user approves the write — typed child workflows, per-item launches, a quorum and a budget; `check`, `test` and `demo` offline at $0 against the published `@agboss/core` (recorded cassettes, a fixture Greenhouse board), `demo:live` with `OPENROUTER_API_KEY`. |
| **[`09-review-loop-and-routing`](https://github.com/agbossjs/agboss-examples/tree/main/09-review-loop-and-routing)** | A code router and a model router onto the same routes, `[router.routes-mismatch]`, and a critique and editor loop bounded by `maxVisits` and `historyOf`. |
| **[`10-quorum-groups-and-replies`](https://github.com/agbossjs/agboss-examples/tree/main/10-quorum-groups-and-replies)** | `.joinQuorumGroups(…)` behind arbiter chains, `StepError.QuorumNotReached` on a deadline, and a free-text approval read by a `@ChannelInterpreter`. |
| **[`11-safe-payments`](https://github.com/agbossjs/agboss-examples/tree/main/11-safe-payments)** | Every payment race of [Payment scenarios](Payment-scenarios) (PS1–PS23) done wrong and done right against a fictional stub gateway at three support levels (`Full`, `NoLookup`, `NoKeys`), every number from the stub's own records; PS2 and PS5 also on two real processes, `SIGKILL`ed; each right assertion run on its wrong version (the bites); "check your own gateway call" by swapping one `PaymentOperations` class (#654). |
| **[`12-payment-gateways`](https://github.com/agbossjs/agboss-examples/tree/main/12-payment-gateways)** | The [ten gateways](Payment-gateways#the-ten-gateways)' verdicts, and the right wiring on the five supported gateways' official SDKs (Stripe, Adyen, PayPal over TLS, Checkout.com) or HTTP API (CardCom), each run through its relevant failures against a stub of its documented behaviour (#655). Independent examples, not affiliated with or endorsed by any gateway ([the notice](Payments#the-notice)). |
| **[`13-rag-reranking`](https://github.com/agbossjs/agboss-examples/tree/main/13-rag-reranking)** | A knowledge base reranked before the agent reads it (Cohere Rerank behind a code `@Reranker`), its cost in the budgets, a fallback to the retriever's order. |
| **[`14-kubernetes-postgres-scaling`](https://github.com/agbossjs/agboss-examples/tree/main/14-kubernetes-postgres-scaling)** | Workers an autoscaler scales on queued work: OpenTelemetry metrics, KEDA and HPA configs. |
| **[`15-mongo-redis`](https://github.com/agbossjs/agboss-examples/tree/main/15-mongo-redis)** | Durable records on MongoDB (a replica set), coordination (leases, the child queue, rate limits) on Redis, and the wirings the assembly refuses. |
| **[`16-browser-playwright`](https://github.com/agbossjs/agboss-examples/tree/main/16-browser-playwright)** | A real browser an agent can use and cannot misuse, plugged in two ways. |
| **[`17-browser-bot-bypass`](https://github.com/agbossjs/agboss-examples/tree/main/17-browser-bot-bypass)** | A real Chrome with a stealth helper behind an allowlist, tested without Chrome. |

---

## job-scout

job-scout — the full example of a real agent (resume → search brief → Greenhouse jobs ranked by Jev
→ company notes → an approved shortlist write; profiles and eval suites) — is
[`08-job-scout`](https://github.com/agbossjs/agboss-examples/tree/main/08-job-scout) of agbossjs/agboss-examples since #489: a standalone project on the published
`@agboss/core`, its commit history kept, checked by that repository's CI offline (`smoke` on every
push, `nightly` against the pinned framework commit) and run with real models by the maintainer
before every release (`RELEASE_CHECKLIST.md` → Examples against the release candidate). Why:
[ADR-0025](ADR-0025-Examples-live-in-agbossjs-agboss-examples). Every check of `make check` it
served here runs on [flow-patterns](#flow-patterns-a-review-loop-and-a-code-router) now.

## flow-patterns: a review loop and a code router

`examples/flow-patterns/` (package `flow-patterns-example`, #295) — the zero-cost harness of the
public surface (#419): sixteen workflows and one child, one per `*.workflow.ts`, in one application (`src/flow-patterns.application.ts`: `app.execute` runs each by
its start, #261), on the public entries only, tested by script (no model key, no cassette). They are
what the manual checks of the flow point the CLI at; `make check` runs `agboss check` and `agboss gate check` on the
application and on the offline `src/desk.application.ts`, with `--against` (below; then
`agboss gate check --models`, which needs no key), the example's own lint (`eslint.config.js` with `@agboss/core/eslint`, as `agboss
create` writes it), the desk's eval suite offline (`npm run eval:check`, below) and its tests with
coverage (`isolate: false`: one module graph per worker, each test assembling its application anew). Besides the two below: `src/review/` (parallel launches in waves,
#273), `src/panel/` (a quorum, [Parallel](Parallel)), `src/vendor/` and `src/topic/` (a child workflow
per item and recursion, [Workflow as a step](Workflow-as-a-step)), `src/approvals/` (two approvals at
once, below).

Each domain holds kind folders only (#474, [Components](Components#project-layout-474)): the
workflow with its starts and finishes in `workflows/<w>/` (`src/credit/workflows/credit/credit.workflow.ts`,
`credit.workflow-start.ts`, `order-held.workflow-finish.ts`), each agent, router, judge, arbiter,
compaction and guardrail in its own folder (`src/credit/agents/approval/approval.agent.ts` +
`approval.prompt.md`), DTOs in `dto/`, errors in `errors/`. `tests/` mirrors `src/`: a workflow's
tests in `tests/<domain>/workflows/<w>/` (with its `support/` and `__snapshots__/`), a component's
unit test at its module's path (`tests/credit/repositories/payment-ledger.repository.test.ts`).

```bash
npm install && npm run build          # repo root
cd examples/flow-patterns
npx agboss describe                   # every workflow of its application: the offer's two paths, the
                                      # reviewer's inputs by producer, credit-limit-router  code — …
npm run check                         # agboss check on the application (writes .agboss/types.d.ts)
npm test
```

- **`src/offer/`** — the review loop of [Workflow](Workflow): draft-agent → reviewer-agent; the
  reviewer is reached from the draft and from the editor, so
  `onAgent(ReviewerAgent).toOneOf([…])` is a path
  of its own, and the change requests are about the draft:
  a branch that reads `ChangesRequestedDto`. The editor has `maxVisits: 2`; the refused third visit is taken by
  `.onError(LimitError.Visits, toAction(NotifyRecruiterAction).toFinish(OfferFailedWorkflowFinish))`.
  The reviewer reads `historyOf(OfferDraftDto, { maxPrevious: 1 })` — `{ current, previous }`, the draft and
  the one before it. Moving the `.toOneOf([…])` inline after `.toAgent(ReviewerAgent)` makes `agboss check` fail with
  `[flow.shared-node-inline]`.
- **`src/credit/`** — a code router beside a model router ([Routers](Routers)): desk-router (Jev)
  sends an order to order-intake-agent; credit-limit-router (`DecidedBy.Code`) decides in
  `route(input)` with `CreditService` and `ExecutionContext` through `deps` — a $50 order goes to
  charge-card-action, a $500 one to approval-agent. `CreditServiceUnavailableError` from the
  service (the `StepError.Router`'s cause) is taken by `.onError(…, toFinish(OrderHeldWorkflowFinish))`;
  any other error fails the run with `StepError.Router`.
- **`src/desk/`** — the four extension points around one agent (#382–#385): `desk-agent` runs on
  `harness/desk`, served by `HarnessModelProvider` (`src/model-providers/`), a transport
  `@ModelProvider` whose `complete(request)` looks the `#<id>` order up, then quotes the tool — no
  key, no network. There are no built-in providers: the application lists the ones it needs, and the agent reaches
  this one by `modelProvider` (#1313, [Model providers](Model-providers#the-model-cascade-1313)). The agent has two code guardrails (`decidedBy: DecidedBy.Code`:
  credentials in the question, a promised date in the answer), a `@ToolInterceptor` that blocks
  `close-account-tool`, answers for an archived order (`reply`) and cuts a status's internal
  note (`afterAnyTool`), and the workflow a `@Memory` with its own `compact(input)` past a two-turn
  window. `src/desk.application.ts` lists the same workflow with the transport alone, so
  `PII_PSEUDONYM_KEY=offline-only npx agboss run --application src/desk.application.ts
  --start desk-workflow-start --input '{"customerId":"c-1","question":"Where is order #7?"}'`
  answers offline (offline: only the PII key read — the desk's PII policy
  makes tokens with it outside tests).
  The same agent carries the operational contracts: a code `@Judge` that reads the visit's
  `toolCalls` (`maxRetries: 1`, then `StepError.QualityGate`), a `@Rag` it searches through a tool
  (`SearchShippingPolicyTool`), and the workflow a `PiiPolicyHandler` detector
  (`<customer-id:…>` in what the model reads); the application lists an observer, a `@HealthCheck`
  (`app.checkReadiness()`) and `maxConcurrentSteps: 16`. Each unit runner runs on the patterns' own components in the test that mirrors the
  component (`tests/credit/routers/credit-limit/credit-limit.router.test.ts`, …) — `testUnit` with `services`,
  `testUnit` on the tool calls of a scripted visit.
- **`src/helpline/`** — two applications over [A2A](A2A) (#398): `desk-application` serves
  `desk-workflow-start` (`@A2AEndpoint` in `@Application({ endpoints })`; its `@HttpAuthenticator` takes the
  tenant from an `x-tenant-id` header, for callers on the same host only), and the helpline's
  `ask-desk-tool` calls it through `DeskA2AAgent`, an `@A2AAgent` contract with its own
  `DeskCallDto`. `npm run check` compares twice, no network: `gates.yaml`'s `compatibility: { against: [snapshots/] }`
  holds the desk against its checked-in `snapshots/desk-application.json` (a changed export without a new
  `version` is `[federation.version-not-bumped]`, exit 7 under `warnings: error`), and `agboss check --against` holds the application against the desk's fresh
  `agboss describe --json` — renaming a field of `DeskCallDto` gives
  `[federation.incompatible-schema] … — affects flow-patterns-application › helpline-workflow
  (ask-desk-tool)`. `npm run snapshot` rewrites the desk's snapshot. `tests/desk/a2a/desk.a2a-endpoint.test.ts` serves
  the desk with the `a2aServer` fixture and calls it with the helpline's contract
  (`new A2AClient({ url, headers, contract })`); the consumer's own test replaces the remote with
  `mockService(DeskA2AAgent)`.
  The helpline also reads the customer policies (`data/policies/`) through the official filesystem
  [MCP](Mcp) server — `@McpServer` `policy-files` over stdio, its `read-policy-tool` a `@Tool` with the server in its `deps`;
  `tests/helpline/workflows/helpline/helpline-mcp.test.ts` never starts it, `mockMcp(PolicyFilesServer)` answers `read_text_file`.
- **`src/intake/`** — a quorum by groups ([Parallel](Parallel), #279): a full legal check and a quick
  screen side by side, `.joinQuorumGroups({ deadline: seconds(30) }).onGroup([LegalCheckAgent],
  { priority: 1 }, …).onGroup([FastScreenAgent], { priority: 2 }, …)`. `tests/intake/workflows/intake/intake.workflow.test.ts` fixes the order the branches
  finish in with `TestConcurrency.inOrder([step(…), step(…)])`: the full check first wins
  (`result.launches[0].group`, the screen cancelled); the full check's model failing
  (`failWith(ModelFailure.RateLimited)`) lets the quick screen's group go on.
  The desk's [eval suite](Eval-Suites) (`src/desk/eval-suites/desk.eval-suite.ts`:
  the cases' `tools`, then the code `desk-answer-judge` on the finish's text) runs on the same
  transport: `npm run eval:check` is `agboss eval run --runs 2 --mode stability --baseline
  eval/runs/desk-eval-suite.json` (a regression is exit 5; no key, fake prices only), `agboss eval show
  --html` of the checked-in baseline and `agboss eval calibrate` on `eval/labels/desk-eval-suite.jsonl`
  — two labelers, one of whom fails the archived-order answers (`asks-instead-of-answering`, from
  `eval/failure-taxonomy.yaml`): κ, the confusion per labeler and the judge's `length` / `quotesTool`
  metrics over the disagreements. `npm run eval` rewrites the baseline (relabel after). `agboss eval
  score` is not part of it: it scores with Jev, which needs OpenRouter.
  The desk keeps each execution 30 days (`retention.executionRecords`, [Execution history](Execution-history),
  #401) in `.agboss/desk-offline.sqlite`: `npm run records:check` runs it once,
  exports the kept records (`agboss executions export --tenant default --out .agboss/records/desk.jsonl`)
  and drafts an eval case from the newest (`agboss generate eval-case lookup-from-history --suite
  desk-eval-suite --from-execution <id> --dry-run`) — what `agboss eval ui`'s "Save as draft"
  (#870) writes beside the suite (a draft gates nothing).
  `tests/desk/workflows/desk/desk-cassette.test.ts` replays the desk from a [VCR](Testing#vcr--recorded-runs) cassette,
  `tests/desk/workflows/desk/__snapshots__/desk-lookup.cassette.json`, recorded offline through the same transport
  (`AGBOSS_VCR_MODE=record npx vitest run tests/desk/workflows/desk/desk-cassette.test.ts`, #439); `npm run check` runs
  `agboss gate run pull-request` on the desk (`gates.yaml` declares `cassettes: {}`), so a changed prompt or schema is `[vcr.stale-cassette]`
  until `AGBOSS_VCR_MODE=record-stale` records what changed.
- **`src/approvals/`** — two approvals at once ([Pauses](Pauses), #267): `offsite-booking-workflow`
  launches venue-buyer-agent and flight-buyer-agent side by side; each calls `place-purchase-tool`,
  whose `@Tool({ approval: PurchaseToolApproval })` names a target
  (`respondent: PauseRespondent.Owner`) carried by `TerminalPurchaseApprovalChannel`, listed
  in `@Application({ channels })`: it prints each question once, with its pause's id, and waits
  (`ChannelOutcome.awaitReply()`). The execution rests with two pauses in `result.pending`; every
  store of the application is SQLite, so they wait across processes. `npm run answer -- <pauseId…>
  [--decline]` answers waiting pauses from another process — two at once, or a second press that
  gets `PauseError.Closed`. In the tests, `testWith(FlowPatternsApplication, { instances: 2, storage: "listed" })`
  pauses on one instance and resumes both pauses on the other ([Several instances](Several-instances)):
  the test sets `SQLITE_PATH` to one fresh file for the instances' SQLite storage, since
  `:memory:` is one database per connection.

### Real runs of flow-patterns (#346)

The application calls real models: `secret("OPENROUTER_API_KEY")` and
`env("OPENROUTER_BASE_URL", { default })` are references of the OpenRouter providers' drivers,
while the rows and the keys are the application's `@DatabaseStorage` (`src/storage/`, read through
`defineEnv`): `SqliteDriver` on `.agboss/flow-patterns.sqlite` (`SQLITE_PATH`),
`IDEMPOTENCY_SECRET` for the business-key fingerprints of the credit desk's charge and
`PII_PSEUDONYM_KEY` for the PII key (`examples/flow-patterns/.env.example`); the tests have neither key — the tests script every model. A run is traced
only when its application is given a `tracerProvider` (`LangfuseTracer` from `@agboss/langfuse`;
`scripts/langfuse.sh up` writes the Langfuse keys to the repo's `.env`). The example's `README.md` walks through the manual checks it serves — #263 M1 (the
vendor screening's children in Langfuse), #264 M1 (the topic research, `maxDepth: 3`,
`maxConcurrency: 4`) and #267 M1 (two approvals at once):

```bash
cd examples/flow-patterns
set -a && . ../../.env && set +a      # OPENROUTER_API_KEY, IDEMPOTENCY_SECRET, PII_PSEUDONYM_KEY
npx agboss run --start vendor-screening-workflow-start \
  --input '{"text":"check these vendors: Acme, Globex, a vendor that does not exist"}'
npx agboss run --start topic-research-workflow-start \
  --input '{"title":"the history of computing","level":0}'
npx agboss run --start offsite-booking-workflow-start \
  --input '{"text":"Offsite: Lakeside Lodge for $1800, flights TLV to LIS for $2400"}'
npm run answer -- <first pause id> <second pause id>   # from a second terminal
```
