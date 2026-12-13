# Architecture

The framework lives in `packages/agboss/` (paths below are relative to it); the one in-repo example
in `examples/flow-patterns/`, the standalone ones — job-scout among them, as [`08-job-scout`](https://github.com/agbossjs/agboss-examples/tree/main/08-job-scout) —
in agbossjs/agboss-examples ([Example](Example)). ADRs: [0011](ADR-0011-graphInject-framework-package-and-examples-apart),
[0025](ADR-0025-Examples-live-in-agbossjs-agboss-examples).

The workflow file **is** the graph ([Workflow](Workflow), [ADR-0019](ADR-0019-Flow-as-paths-with-path-scope)):
paths through `@WorkflowStart`, `@Router`, `@Agent`, `@Action` and `@WorkflowFinish` classes, checked at assembly
(and typed by the generated `.agboss/types.d.ts`) and run as one LangGraph `StateGraph` per workflow, its
node ids the components' names, the path's scope a channel of its own. job-scout (`08-job-scout`) is one path per turn:

```mermaid
flowchart LR
  S([START]) --> CE[chat · workflow start]
  CE --> R{main router<br/>input guardrails}
  R -- blocked --> E([END])
  R -- profiler / scout / shortlist --> A[agent loop<br/>input guardrails · agent ⇄ approval<br/>output guardrails]
  A --> C[chat · workflow finish<br/>the agent's answer] --> E
```

- **workflow start** — where a run starts (`@WorkflowStart`); its validated input is its value.
- **guardrails** — at the model boundary of each agent and model router (#120): input guardrails on
  what its model reads (masked), before the call; output guardrails on an agent's answer. A block
  fails the run with `GuardrailError.Blocked` and its refusal. See [Guards](Guards#guardrails).
- **router** — a `@Router` node: asks its own model (Jev or a chat model, see [Routers](Routers)) to
  pick one of its routes from its input; a failed call or an unknown option **fails** the run
  (unless an `.onError` takes it).
- **agent** — the agent's own loop as a compiled subgraph (#150): model turns, the move boundary
  (approval — one call per pause; judges on the reply), tool calls as parallel tasks stored by `callId`;
  usage recorded per call, the run budget checked before each call, `modelCalls` / `toolCalls`
  limits fail the run. See [Agents](Agents), [Tools](Tools), [Pause seam](Pause-seam).
- **action** — an `@Action`: code without a model, its fields from the path's scope.
- **workflow finish** — where a run finishes (`@WorkflowFinish`): its output — the latest value of its output type
  on the path, or what its `finish(input)` builds.
- **limits** — steps (`maxSteps`), visits (`maxVisits`), spend per run and per day, checked before each working node;
  hitting one **fails** the run (`LimitError`) unless an `.onError` takes it. See [Workflow](Workflow), [FinOps](FinOps).
- **application** (`@Application`, `createApp(App)` → `execute` / `resume` / `cancel` / `close` over every workflow of it, [App](App)) over the run layer
  (`src/run`: `executeAgent` / `resumeAgent`) — check the
  daily cap before the graph starts, record spend as it happens, write a Turn for every outcome
  (answered, paused, failed).

## LangGraph and LangChain behind one adapter (#1553)

Every `@langchain/*` import of `@agboss/core` is in `packages/agboss/src/langchain-adapter/`: `graph.ts` (the graph,
`Send`, `Command`, the interrupt), `checkpoints.ts` (the checkpoint saver contract), `messages.ts`, `models.ts` (the
chat model, its outputs and prompts), `runnables.ts` (runnables, callbacks, the run tree's storage), `openai.ts` (the
OpenAI client, loaded on a model's first call — only `src/llm` and `src/models` import it), `testing.ts` (the fakes the
tests use) and `index.ts` (the barrel the tests import). `no-restricted-imports` (`scripts/eslint-isolation.mjs`)
refuses an `@langchain/*` import anywhere else in `packages/agboss/{src,tests}`, and in the CLI anywhere but
`src/cli/studio*.ts` (`@langchain/langgraph-api`, pinned). A framework module imports the part it needs, so it loads
only the LangChain entries it names; a test's `vi.mock` replaces the part `src/` imports
(`src/langchain-adapter/graph.js`). A difference between supported versions is absorbed in the adapter, never in a
caller; the root API (`api/agboss.api.md`) names no LangChain type. `@agboss/core/stores` re-exports the checkpoint
saver contract (`BaseCheckpointSaver`, `copyCheckpoint`, `emptyCheckpoint`, `Checkpoint`, `CheckpointTuple`,
`CheckpointMetadata`, `CheckpointListOptions`, `ChannelVersions`, `PendingWrite`, `RunnableConfig`), and
`@langchain/langgraph-checkpoint` is a direct dependency of `@agboss/core`, so a store package builds its saver on the
classes the runtime compiles with (Your-own-store).

The supported versions are `langchain-matrix.json` at the root: `@agboss/core` declares `^<floor>`, the lockfile
resolves `<ceiling>`, pull requests run the ceiling, the nightly `langchain-matrix.yml` runs the unit and faults
projects on both (`node scripts/install-langchain-band.mjs --band floor|ceiling`), and the weekly
`langchain-bump.yml` opens a pull request that moves the ceiling (`scripts/bump-langchain-ceiling.mjs`), never the
floor, and never merges it. `node scripts/rewrite-langchain-imports.mjs --write` rewrites `@langchain/*` imports to
the adapter (idempotent).

<!-- langchain-matrix:start -->

| Package                           | Floor (oldest supported) | Ceiling (newest tested) |
| --------------------------------- | ------------------------ | ----------------------- |
| `@langchain/core`                 | 1.2.12                   | 1.5.4                   |
| `@langchain/langgraph`            | 1.4.17                   | 1.8.0                   |
| `@langchain/langgraph-checkpoint` | 1.2.0                    | 1.2.3                   |
| `@langchain/openai`               | 1.5.13                   | 1.8.8                   |

<!-- langchain-matrix:end -->

## Modules and dependency rules

| Module               | Responsibility                                             | May depend on                                    |
| -------------------- | ---------------------------------------------------------- | ------------------------------------------------ |
| `src/config`         | config schema, types, defaults resolution                  | —                                                |
| `src/finops`         | usage records, cost report, daily ledger                   | config, llm (types)                              |
| `src/llm`            | OpenRouter chat factory, Jev client, cache, registry       | config                                           |
| `src/routers`        | routing strategies (Jev, LLM)                              | config, finops, llm — **only**                   |
| `src/tools`          | typed tools, registry, MCP facades, LangChain adapter      | config, finops, llm — **only**                   |
| `src/turns`          | run records, threads (SQLite)                             | nothing in `src` — **isolated**                  |
| `src/guardrails`     | `@InputGuardrail` / `@OutputGuardrail`: levels, rules, run | components, flow, llm, finops                    |
| `src/pause`          | pause seam types and policy                                | tools (types)                                    |
| `src/prompts`        | agent, agent-loop, routing, guardrail texts                | config                                           |
| `src/tracing`        | optional run tracing (Langfuse)                            | —                                                |
| `src/graph`          | flow DSL, rules, decorators, engine, nodes, limits         | everything above; routers via `routers/index.ts` |
| `src/run`            | executeAgent / resumeAgent: threads, Turns                     | graph, finops, turns, prompts, routers, tracing  |
| `src/eval`           | Jev judge, eval, replay                                    | run, routers, turns, finops                      |
| `src/workflow.ts`    | workflow (flow + limits + config + prompts + tools + MCP)  | config, graph, prompts, tools, routers (types)   |
| `src/application`, `src/app` | `@Application`, `createApp`, one workflow's wiring (`createAppDeps`, `@agboss/core/internal`) | all of the above              |
| `src/testing`        | `@agboss/core/testing`: testWith, scripted models, matchers | app, graph, llm (gateway), tools — tests only   |
| `src/internal.ts`    | `@agboss/core/internal`: what the CLI is built on (not public) | app, loader, describe, eval                  |
| `packages/agboss-cli` | the `agboss` command — a separate package            | `agboss` (+ `/internal`)                   |
| `examples/flow-patterns` | the in-repo example — a separate package using only the public entries | `@agboss/core` (+ `/dto`, `/units`, `/models`, `/testing`, `/mcp`, `/rag`, `/a2a`, `/eval`, `/eslint`) |

Router, tool and Turn isolation rules are enforced by ESLint (`no-restricted-imports`); the rest of
`src` imports them only via their `index.ts`.
