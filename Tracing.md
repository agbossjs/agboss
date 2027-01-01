# Tracing

Every run can be traced as OpenTelemetry spans — the graph steps, every model call with its prompt,
answer and tokens, every tool call — into the provider you give `createApp({ tracerProvider })`.
The Langfuse end is the package `@agboss/langfuse` (`LangfuseTracer`), a **self-hosted Langfuse**
keeps everything on your machine. Decision: [ADR-0005](ADR-0005-Tracing-with-self-hosted-Langfuse).

## Start a local Langfuse

```bash
scripts/langfuse.sh up       # Docker; first run downloads images (~2 GB)
scripts/langfuse.sh status
scripts/langfuse.sh down     # data stays in Docker volumes
```

`up` keeps Langfuse private and reproducible:

- downloads the official `docker-compose.yml` into `~/langfuse` (`LANGFUSE_DIR` to change);
- binds the UI (3000) and MinIO (9090) to `127.0.0.1` — upstream exposes them to the network;
- generates every secret (upstream defaults are `CHANGEME`) into `~/langfuse/.env` (mode 600);
- turns **telemetry off** (upstream sends anonymous usage stats by default);
- creates the organisation, a project named after the repo, API keys and a user;
- writes `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY`, `LANGFUSE_BASE_URL` into the project `.env` (`LangfuseTracer.fromEnv()` reads them).

Open <http://localhost:3000>; login and password are in `~/langfuse/.env`
(`LANGFUSE_INIT_USER_EMAIL`, `LANGFUSE_INIT_USER_PASSWORD`).

## What gets traced

| Where                                                     | Trace                                                        | Session                 |
| --------------------------------------------------------- | ------------------------------------------------------------ | ----------------------- |
| `agboss run`, `agboss chat`, `app.execute` / `app.resume` | one trace per turn, named after the workflow, tagged with it | the conversation thread |
| LangGraph Studio (`agboss studio`)                        | one trace per Studio run                                     | `studio`                |

Inside a trace: one span per flow node, named `<kind>.<name>` — `workflow-start.chat` (input guards),
`router.main`, `agent.scout` (its loop: model requests, tool calls, the approval),
`workflow-finish.chat` (the answer and output guards). Decision-model calls (Jev: routing, guards, quality scores) use an HTTP client of their own,
not LangChain: they are not among the model runs; a step's decision has a span of its own (below), and the cost is in the turn financials under every
answer ([FinOps](FinOps)).

## One trace across processes, queues, pauses and takeovers

A trace context is the W3C `traceparent` (and `tracestate`) of a span. AGBoss carries it where an execution
leaves its process, and links to it where a trace would otherwise stretch over days:

| Hop                                                                       | What the next span is                                                                                                                                                   |
| ------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A2A or MCP call to a verified `@Mesh` peer                                | a child of the calling step's span, `tracestate` kept                                                                                                                   |
| A2A or MCP request from anyone else                                       | a trace of its own, linked to the caller's span (`external-caller`), `tracestate` dropped                                                                               |
| A child with `AnyWorker`, `OtherWorker` or `IsolatedWorker`               | a child of the launching step's span on the worker, with a `queued-child` link (`agboss.queue.placement`, `agboss.queue.wait_ms`)                                       |
| `app.resume` after a pause                                                | a trace of its own (or `traceContext`, the trace of the webhook that answered), linked to the pausing step (`pause-resume`, `agboss.pause.key`, `agboss.pause.wait_ms`) |
| A pass that takes an execution over after a crash, a stop or a lost lease | a trace of its own, linked to the last span of the lost pass (`lease-takeover`)                                                                                         |

A public endpoint does not let a caller pick the trace of its executions: set
`trustIncomingTraceContext: true` on `a2aHttpListener` or `mcpHttpListener` only behind a proxy or a
gateway that sanitizes the headers. A `traceparent` that is malformed (wrong version, all-zero id, upper-case
hex, an extra part) is ignored: the execution starts a trace of its own, and nothing fails.

What a store keeps is only the hex `traceparent` — on the pause (`PauseRecord.traceparent`), in the execution's
checkpoint (`lastPassTraceparent`) and in a queued child's run — never personal data. Without a
`tracerProvider` the ids are derived from the execution and the step, and a `traceContext` given to
`app.execute`, `app.resume` or `app.unpause` still travels on over the mesh.

### What else is a span

Besides the LangChain runs, a step makes a span of its own for: a decision (`decide`, a router's `routeTo`), a batch of
embeddings, a channel's `send` and `poll`, a `@ChannelInterpreter`'s reading, the PII detection model, a file's transcription
or redaction, and each attempt of `Idempotency.sendOnce` (`outbound.<target>.<operation>`, a client span). Every text on them
goes through the workflow chain's PII policies first; the PII detector's span holds the policy, the kinds searched and the length
of its text, a file's its media type and size. Inside a step `trace.getActiveSpan()` is the step's span (register an OpenTelemetry
context manager, as an SDK does), and the `call` that `send` gets has `traceparent` and `traceHeaders` to put on the request.

## Find the trace of an answer

The first line under every answer (CLI and chat) names the conversation and links to it:

```
thread d26cee38-538e-4a3b-b6ea-0a5bdc464f82 · http://localhost:3000/project/agboss/sessions/d26cee38-…
researcher · stop: jev confidence 0.99
```

`threadId` is always in the result; `traceUrl` is there when the adapter builds a link (`LangfuseTracer`
with a `projectId`, `LANGFUSE_PROJECT_ID` for `fromEnv`; `scripts/langfuse.sh` writes it). The link opens the session — every
turn of the conversation.

## Turn it on: `tracerProvider`

The core knows no tracing vendor and reads no environment variable for it. It emits vendor-neutral
OpenTelemetry spans on the provider you give `createApp` (#1324f):

```ts no-check: needs your own tracer provider and @agboss/langfuse, which are not installed here
// your own OpenTelemetry provider (Datadog, Tempo, Honeycomb, ...): you own it, app.close() only flushes it
await createApp(SupportApplication, { tracerProvider: myTracerProvider });

// a TracingAdapter: the application owns it, app.close() flushes it and shuts it down
import { LangfuseTracer } from "@agboss/langfuse";
await createApp(SupportApplication, {
  tracerProvider: new LangfuseTracer({ publicKey, secretKey, baseUrl, projectId }),
});
```

`TracingAdapter` is `{ tracerProvider, traceUrl?(ctx: TraceLinkContext), forceFlush?(), shutdown?() }`;
`ctx` has the workflow, the thread, the run and the tenant. `ExecutionOutput.traceUrl` is the adapter's
link, on every status (finished, paused, stopped, cancelled); a plain `TracerProvider` has none.
`LangfuseTracer.fromEnv()` (in `@agboss/langfuse`) reads the `LANGFUSE_*` variables for you, if you
keep them.

Without a `tracerProvider` there is no tracing and nothing changes. Spend, Turns and answers never
depend on it. The framework does not register global OpenTelemetry.

### PII never reaches the provider

The framework's own emitter masks **before** it sets: every input, output, metadata value, session id,
tag and error text goes through the PII policies of the workflow it belongs to — a child workflow's
spans by the policies of every workflow of its chain, its ancestors' included (#1150) — and only
then through `setAttribute`, `addEvent` or `setStatus`. A processor or an exporter of your provider
sees no unmasked value, at a span's start or at its end; nothing relies on a processor that rewrites
finished spans. A span whose workflow is unknown is masked by all the application's policies. A mask
that throws leaves `<masked: the PII mask failed>` in place of the value.

Before the policies, the `sensitive` fields of the workflow and of the children it launches, at any depth, are hidden
(#1763): their DTOs', their tools', their contexts' and their A2A peers' contracts'. A workflow of the same application
that is not in the tree has no say.

- **By name.** Every field named like such a one shows its placeholder at any depth, also in a text that is JSON. Another
  text that has such a name in it, or is longer than 1 MiB, shows nothing (`<hidden: it may hold a sensitive field>`).
- **By value.** A value the run, or a run around it, was given in such a field shows its placeholder in every other text
  that quotes it: `refused <card-number>`.

**An error keeps its text**, masked as the history keeps it: the known values of its run, of the runs around it and of the
child it came from are hidden, then the policies applied. Its `name`, which a program may set, is masked the same way. Where
that cannot be done — a mask throws or runs out of time — or the text names a sensitive field, the span tells the error's
class and the code that class declares: `CardRefused (card.refused)`. A code set on the error itself is never told.

A value is found as it was given. The same value in another spelling — `4111 1111 1111 1111` for `4111-1111-1111-1111` —,
encoded or cut is not: that is what a [PII policy](Core-PII-Policies) is for.

Span names are the code's (`router.main`, `agent.scout`); the operation is `agboss.operation`
(`chain`, `llm`, `tool`, `retriever`), the workflow `agboss.workflow.name` and its chain
`agboss.workflow.chain`. The first span of a run carries `session.id` (the thread), `agboss.tenant.id`
and `agboss.run.id`, and in a shadow of an online experiment (#1665) `agboss.is_shadow` (`"true"`),
`agboss.experiment.id` and `agboss.experiment.variant`; a model call carries `gen_ai.request.model` and the token counts
(`gen_ai.usage.*`).

## Why not LangSmith

LangSmith tracing uploads prompts, inputs and outputs (e.g. a resume in `job-scout`) to a third-party
cloud. Studio itself works without it. Note that the model providers (OpenRouter, Kimi, Jev) still
see what is sent to them — tracing does not change that.
