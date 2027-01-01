# AGBoss — HarnessDSL, a Typed Language for Agent Harnesses

[![Docs](https://img.shields.io/badge/docs-agboss.dev-258ceb)](https://agboss.dev)
[![npm @agboss/core](https://img.shields.io/npm/v/@agboss/core?label=%40agboss%2Fcore&color=258ceb)](https://www.npmjs.com/package/@agboss/core)
[![npm @agboss/cli](https://img.shields.io/npm/v/@agboss/cli?label=%40agboss%2Fcli&color=258ceb)](https://www.npmjs.com/package/@agboss/cli)
[![License](https://img.shields.io/badge/License-Apache_2.0-258ceb.svg)](https://www.apache.org/licenses/LICENSE-2.0)
[![CI](https://github.com/agbossjs/agboss/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/agbossjs/agboss/actions/workflows/ci.yml)
[![coverage](https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/agbossjs/agboss/badges/coverage.json)](https://github.com/agbossjs/agboss/actions/workflows/ci.yml)

**AGBoss** ([agboss.dev](https://agboss.dev)) is **HarnessDSL**: a typed language for agent harnesses, embedded in TypeScript and compiled to [LangGraph](https://www.langchain.com/langgraph). You write a harness as strictly typed decorator classes (agents, routers, tools, actions) assembled in an `@Application`; the compiler, `agboss check`, rejects a harness that would break in production before any model is called, and the runtime keeps its guarantees when things fail, proven by tests that break it on purpose. **Verified before they run. Correct when things go wrong. Built to evolve for years.**

**Version 0.1.4 · Updated 2027-01-01 · Maintained by [Pavel Ravvich](https://github.com/PavelRavvich)** · [What changed in 0.1.4](https://github.com/agbossjs/agboss/blob/v0.1.4/CHANGELOG.md) · [Upgrading to 0.1.4](https://github.com/agbossjs/agboss/wiki/Upgrading-to-0.1.4)

> **Packages of `v0.1.4`:** [`@agboss/core@0.1.4`](https://www.npmjs.com/package/@agboss/core) (production runtime), [`@agboss/cli@0.1.4`](https://www.npmjs.com/package/@agboss/cli) (CLI & static workflow compiler) and [`@agboss/langfuse@0.1.4`](https://www.npmjs.com/package/@agboss/langfuse) (Langfuse tracing) are published on `registry.npmjs.org` under the `agboss` npm organization.

**Documentation:** [https://agboss.dev](https://agboss.dev) · **Quick Start:** [https://agboss.dev/getting-started/quick-start/](https://agboss.dev/getting-started/quick-start/) · **CLI Reference:** [https://agboss.dev/cli/](https://agboss.dev/cli/) · **Examples:** [https://github.com/agbossjs/agboss-examples](https://github.com/agbossjs/agboss-examples)

## What is AGBoss and what does it give you?

AGBoss 0.1.4 is a TypeScript framework for AI agent harnesses that are checked before they run and keep
their guarantees when a step or a process fails. `@agboss/core` is the runtime and `@agboss/cli` the
compiler and tooling. The table maps each need of a production agent to what AGBoss provides for it and
to the npm package where that feature lives.

| You need                                         | AGBoss gives you                                                                                                                                        | Where it lives                                                          |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| A harness that cannot be wired wrong             | `agboss check` verifies the flow, the data each step reads (Path Scope), names, limits and budgets at compile time, before any model call               | `@agboss/cli`                                                           |
| Correct behaviour when a step or a process fails | Fenced execution leases, child work-stealing across instances, declared compensation (`compensateWith` / `committedBy`) with automatic LIFO rollback    | `@agboss/core`                                                          |
| A hard cap on what a run may spend               | `@Budget` per execution, tenant and application, in dollars and tokens, checked before each call                                                        | `@agboss/core`                                                          |
| A person in the loop                             | Pauses: `@ToolApproval`, `@ExternalTask`, `@Channel` with free-text reply interpreters                                                                  | `@agboss/core`                                                          |
| Sensitive data kept from models                  | `@PiiPolicy` masks and reveals values only at the model boundary                                                                                        | `@agboss/core`                                                          |
| Many instances on one database                   | In-memory and SQLite (WAL) stores built in; PostgreSQL, MySQL, MongoDB and Redis stores for production                                                  | `@agboss/postgres`, `@agboss/mysql`, `@agboss/mongodb`, `@agboss/redis` |
| Agents that talk to other agents and tools       | MCP servers, A2A v1.0 endpoints and clients, signed Agent Mesh envelopes, knowledge bases (`@Rag`)                                                      | `@agboss/core`                                                          |
| Proof that it works                              | `testWith` for whole applications, `testUnit` for single components, `@EvalSuite` with pass@k and pass^k, a fault suite that kills processes on purpose | `@agboss/core`, the store packages                                      |

## What is new in AGBoss 0.1.4?

AGBoss 0.1.4 adds a durable queue with worker roles, schedules, operator commands against a running
instance, dry runs and forks, two model drivers and deployment manifests. It has no rolling update from
0.1.3: stop every old instance, back up, migrate, then start
([Upgrading to 0.1.4](https://github.com/agbossjs/agboss/wiki/Upgrading-to-0.1.4)).

- **Queue and roles:** `app.enqueue` accepts work that worker instances run (`createApp(App, { role })`), and
  `@Schedule` starts workflows on time ([Schedules](https://github.com/agbossjs/agboss/wiki/Schedules)).
- **Operations:** `agboss holds`, `pauses`, `threads`, `executions` and `schedules` work on the application's
  store, or on a running instance with `--remote <url>` ([CLI](https://github.com/agbossjs/agboss/wiki/CLI)).
- **Unknown outcomes:** a call to another system whose outcome is unknown holds the run instead of failing its
  step; `app.settleOutboundCall` records what really happened ([Held executions](https://github.com/agbossjs/agboss/wiki/Held-executions)).
- **Try before you act:** `app.simulate` runs a workflow dry, and `app.fork` starts a new execution from a
  step of a kept one ([App](https://github.com/agbossjs/agboss/wiki/App)).
- **Models and cloud:** `AzureOpenAIDriver` and `BedrockDriver`, cloud logins and rotating secrets
  ([Model providers](https://github.com/agbossjs/agboss/wiki/Model-providers)).
- **Deployment:** `agboss deploy generate`, `helm` and `check`, and `serveAppHttp` of `@agboss/core/http`
  ([Deploying on Kubernetes](https://github.com/agbossjs/agboss/wiki/Deploying-on-Kubernetes)).

**Before the first start on data of 0.1.3**, read the upgrade page: `runTtl`, `keptHistory` and `historyTtl`
now delete data older than their limits, and that cannot be undone.

## Which AGBoss packages are there, and which are released with the core?

AGBoss is split into packages that share one version line. `@agboss/core`, `@agboss/cli` and
`@agboss/langfuse` are built from this repository. The PostgreSQL, MySQL, MongoDB and Redis stores and the
GitHub, Telegram and Slack channels live in repositories of their own and are released together with the
core, at the same version.

| Package                                                                  | Release relative to the core 0.1.4 | Role                                                                                                                               |
| ------------------------------------------------------------------------ | ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| [`@agboss/core`](https://www.npmjs.com/package/@agboss/core)             | 0.1.4, this repository             | The production runtime: decorators, execution graph, DI container, store contracts, testing, evaluation                            |
| [`@agboss/cli`](https://www.npmjs.com/package/@agboss/cli)               | 0.1.4, this repository             | The compiler and tools: `agboss check`, `create`, `generate`, `describe`, `chat`, `eval`, `studio`                                 |
| [`@agboss/langfuse`](https://www.npmjs.com/package/@agboss/langfuse)     | 0.1.4, this repository             | Langfuse tracing: `LangfuseTracer`, an adapter for `createApp({ tracerProvider })` that exports the PII-masked OpenTelemetry spans |
| [`@agboss/postgres`](https://www.npmjs.com/package/@agboss/postgres)     | 0.1.4, its own repository          | PostgreSQL stores: leases, checkpoints, records, queue, A2A tasks ([repository](https://github.com/agbossjs/postgres))             |
| [`@agboss/mongodb`](https://www.npmjs.com/package/@agboss/mongodb)       | 0.1.4, its own repository          | MongoDB stores on a replica set ([repository](https://github.com/agbossjs/mongodb))                                                |
| [`@agboss/redis`](https://www.npmjs.com/package/@agboss/redis)           | 0.1.4, its own repository          | Redis coordination: leases, child queue, rate limits on a durable primary ([repository](https://github.com/agbossjs/redis))        |
| [`@agboss/mysql`](https://www.npmjs.com/package/@agboss/mysql)           | 0.1.4, its own repository          | MySQL stores: leases, checkpoints, records, queue, A2A tasks ([repository](https://github.com/agbossjs/mysql))                     |
| [`@agboss/github`](https://www.npmjs.com/package/@agboss/github)         | 0.1.4, its own repository          | GitHub channel: Issue and PR approvals by a comment (`/approve`, `/reject`), signed webhooks and NAT-free polling, no vendor SDK   |
| [`@agboss/telegram`](https://www.npmjs.com/package/@agboss/telegram)     | 0.1.4, its own repository          | Telegram channel: inline approval buttons, threaded replies, signed webhooks and NAT-free polling, no vendor SDK                   |
| [`@agboss/slack`](https://www.npmjs.com/package/@agboss/slack)           | 0.1.4, its own repository          | Slack channel: Block Kit approval cards, signed webhooks and Socket Mode behind NAT, no vendor SDK                                 |
| [`@agboss/opensearch`](https://www.npmjs.com/package/@agboss/opensearch) | 0.1.4, its own repository          | OpenSearch knowledge-base index for retrieval ([repository](https://github.com/agbossjs/opensearch))                               |

## Which LangGraph and LangChain versions does @agboss/core 0.1.4 support?

`@agboss/core` 0.1.4 depends on `^<floor>` of each LangChain package in the table and is tested at both
ends of that range: the **floor**, the oldest release it supports, and the **ceiling**, the newest
release its lockfile resolves. The versions live in [`langchain-matrix.json`](https://github.com/agbossjs/agboss/blob/v0.1.4/langchain-matrix.json),
and a test keeps this table equal to that file.

- Pull requests run the ceiling; every night both bands run the unit, checkpoint-conformance and fault
  suites ([`langchain-matrix.yml`](https://github.com/agbossjs/agboss/blob/v0.1.4/.github/workflows/langchain-matrix.yml)).
- A weekly job ([`langchain-bump.yml`](https://github.com/agbossjs/agboss/blob/v0.1.4/.github/workflows/langchain-bump.yml)) opens a pull request
  that moves the ceiling to the newest stable release. The floor moves only by a maintainer's decision,
  noted in the changelog.
- Every LangChain import of the framework goes through one adapter (`src/langchain-adapter/`), so a
  difference between versions is handled in one place, and no LangChain type is part of the root API.

<!-- langchain-matrix:start -->

| Package                           | Floor (oldest supported) | Ceiling (newest tested) |
| --------------------------------- | ------------------------ | ----------------------- |
| `@langchain/core`                 | 1.2.12                   | 1.5.4                   |
| `@langchain/langgraph`            | 1.4.17                   | 1.8.0                   |
| `@langchain/langgraph-checkpoint` | 1.2.0                    | 1.2.3                   |
| `@langchain/openai`               | 1.5.13                   | 1.8.8                   |

<!-- langchain-matrix:end -->

## Which questions about AGBoss come up most often?

The short answers below say what AGBoss 0.1.4 is, how it relates to LangGraph, what it needs to run,
how to start a project and which licence applies. Each answer stands on its own; the sections further
down and the documentation at [agboss.dev](https://agboss.dev) give the details.

### What is HarnessDSL?

HarnessDSL is the typed language AGBoss provides for the harness around an agent: its flow, tools,
limits, budgets, pauses and recovery. It is embedded in TypeScript, so a harness is ordinary classes
with decorators from `@agboss/core`; the compiler, `agboss check` from `@agboss/cli`, checks them and
compiles the flow to a LangGraph graph.

### How is AGBoss different from LangGraph?

AGBoss compiles to LangGraph and uses it as the execution engine. It adds what LangGraph leaves to you:
compile-time verification of the whole harness, declared compensation, cost budgets, PII masking at the
model boundary, fenced leases for several instances, and tests that inject failures.

### What do I need to run AGBoss?

`@agboss/core` 0.1.4 needs Node.js 22.16 or newer (the `engines` field of its
[`package.json`](https://github.com/agbossjs/agboss/blob/v0.1.4/packages/agboss/package.json)) and TypeScript. Models come through a model
provider you list in the `@Application`: a driver for OpenRouter, any OpenAI-compatible API, Anthropic's
API, Gemini on Google AI Studio or Vertex AI, AWS Bedrock, Azure OpenAI, the Decisions API for decision
models, or your own transport.

### How do I start an AGBoss project?

Run `npm exec --yes --package=@agboss/cli@0.1.4 -- agboss create my-app`, then `cd my-app && npm install`.
The generated AGBoss project comes with a working agent, a test that runs offline, and reference guides
for AI coding agents; the [Quick Start](https://agboss.dev/getting-started/quick-start/) walks through
the next steps.

### Which licence does AGBoss use?

AGBoss is open source under the Apache License 2.0. `@agboss/core`, `@agboss/cli` and `@agboss/langfuse`
each ship the [`LICENSE`](https://github.com/agbossjs/agboss/blob/v0.1.4/LICENSE) and [`NOTICE`](https://github.com/agbossjs/agboss/blob/v0.1.4/NOTICE) files in their npm package, so
the terms travel with every installed copy.

## How do I install and start using AGBoss?

AGBoss 0.1.4 installs from npm in one of two ways: scaffold a new project with `agboss create`, or add
`@agboss/core` and `@agboss/cli` to a project you already have. Either way `@agboss/core` goes into
`dependencies` and `@agboss/cli` into `devDependencies`. The subsections below show both paths, then the
classes a harness is made of: an agent, a workflow, model providers and the application.

### How do I create a new AGBoss project?

`agboss create` from `@agboss/cli` 0.1.4 scaffolds a complete AGBoss project whose `package.json` lists
`@agboss/core` in `dependencies` and `@agboss/cli` in `devDependencies`, next to `AGENTS.md` and
`CLAUDE.md` (`@AGENTS.md`). Three commands create and install it:

```bash
npm exec --yes --package=@agboss/cli@0.1.4 -- agboss create my-app
cd my-app
npm install
```

- `npx --yes --package=@agboss/cli@0.1.4 agboss create my-app` is the same command through `npx`.
- `npm install` runs the project's `"postinstall": "agboss check --sync-only"`, which writes
  `.agboss/types.d.ts` for TypeScript and unpacks the version-matched skills into `.agents/skills/` for
  your AI coding agent: the `agboss` skill is `SKILL.md` plus 14 reference guides
  ([`references/00..13`](https://github.com/agbossjs/agboss/tree/v0.1.4/packages/agboss/skills/agboss/references)), linked as `.claude/skills/agboss`.

Then, in the new project:

```bash
# put your OPENROUTER_API_KEY in .env: agboss create wrote the file, with a random PII_SECRET
npx agboss chat
# every name is the full one, as in `name` (#268): the CLI never adds a suffix for you
npx agboss g tool refund-tool --workflow my-app-workflow --agent my-app-assistant-agent
# one tool per OpenAPI 3 operation (DTOs, a client in services/, tests), wired into the agent
npx agboss g openapi pets --url ./pets.yaml --workflow my-app-workflow --agent my-app-assistant-agent
npx agboss g workflow onboarding-workflow   # a second workflow, listed in the @Application
# any layout: targets come from the workflow module, tests go where vitest looks, files are
# prettier-formatted; a rerun refuses — --force regenerates the files and keeps the wiring in them
# (tools, rag, MCP, judges, routes, …); --force --reset starts them over without it
```

### How do I add AGBoss to an existing project?

An existing TypeScript project adds AGBoss 0.1.4 with two installs: the runtime `@agboss/core` as a
dependency and the compiler `@agboss/cli` as a dev dependency. `npx agboss check` then verifies the
application whose path the project's `package.json` names (`"agboss": { "application": "src/<name>.application.ts" }`),
before any model is called.

```bash
npm install @agboss/core
npm install -D @agboss/cli
npx agboss check
```

### Why are @agboss/core and @agboss/cli two packages?

AGBoss splits the runtime from the tooling so that production images carry only what runs:
`@agboss/core` ships into your Docker or Kubernetes image, while `@agboss/cli` stays on developer
machines and in CI.

- **`@agboss/core` (`dependencies`)** — the production runtime (decorators, execution graph, DI container, storage repository contracts, subpath entries `@agboss/core/dto`, `@agboss/core/testing`, `@agboss/core/eval`, `@agboss/core/eslint`, schemas, and bundled AI coding skills) that ships into your Docker / Kubernetes image.
- **`@agboss/cli` (`devDependencies`)** — the static graph compiler (`agboss check`), code generator (`agboss generate`), dev watcher (`agboss dev`), LangGraph Studio bridge (`agboss studio`), and local visual UI servers (`agboss eval ui`, `agboss hub ui`) that stay out of production container images.

### How do I declare an agent and a workflow in AGBoss?

An AGBoss harness is decorator classes, one per file. The agent below names its prompt file, its model
and its tools; the workflow lists its paths (`flow`) from a start through a router to agents and
finishes, with defaults and the services it provides. Both come from the job scout,
[`08-job-scout`](https://github.com/agbossjs/agboss-examples/tree/main/08-job-scout) of the examples repository.

<!-- snippet-context
import { Tool } from "@agboss/core";
import { Text } from "@agboss/core/dto";
export class JobQuery {
  @Text({ prompt: "what to look for" })
  query!: string;
}
@Tool({ name: "greenhouse-jobs-tool", description: "Finds jobs", effect: "read-only", input: JobQuery, output: JobQuery })
export class GreenhouseJobs {
  execute(input: JobQuery): Promise<JobQuery> {
    return Promise.resolve(input);
  }
}
-->

```ts file=src/agents/scout.agent.ts
// src/agents/scout.agent.ts — the prompt is a file next to the agent
import { Agent } from "@agboss/core";

@Agent({
  name: "scout-agent",
  description: "Finds jobs",
  prompt: "./scout.prompt.md",
  model: "moonshotai/kimi-k2.6",
  tools: [GreenhouseJobs],
})
export class ScoutAgent {}
```

<!-- snippet-context
import { Agent, DecidedBy, Injectable, Router, WorkflowFinish, WorkflowStart, inline } from "@agboss/core";
import { WorkflowFinishTextDto } from "@agboss/core/dto";
import { ScoutAgent } from "./agents/scout.agent.js";
@WorkflowStart({ name: "chat-workflow-start", description: "A message", input: WorkflowStartTextDto })
export class ChatWorkflowStart {}
@WorkflowFinish({ name: "chat-workflow-finish", description: "The answer", output: WorkflowFinishTextDto })
export class ChatWorkflowFinish {}
@Agent({ name: "profiler-agent", description: "Reads the resume", prompt: inline("Read the resume."), model: "moonshotai/kimi-k2.6" })
export class ProfilerAgent {}
@Router({
  name: "main-router",
  description: "Sends the message to the agent that answers it",
  decidedBy: DecidedBy.Model,
  prompt: inline("Pick the agent that answers the message."),
  input: { message: WorkflowStartTextDto },
  routes: [
    { prompt: "Reading the resume", target: ProfilerAgent },
    { prompt: "Finding jobs", target: ScoutAgent },
  ],
})
export class MainRouter {}
@Injectable()
export class JobFitJudge {}
-->

```ts file=src/job-scout.workflow.ts
// src/job-scout.workflow.ts — the paths, defaults and providers; money is the application's budgets
import { Workflow, onStart, toRouter, toFinish, toAgent, Ttl } from "@agboss/core";
import { days } from "@agboss/core/units";
import { WorkflowStartTextDto } from "@agboss/core/dto";

@Workflow({
  name: "job-scout-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(ChatWorkflowStart)
      .toRouter(MainRouter) // picks one of its @Router({ routes })
      .onRoute(
        toAgent(ProfilerAgent)
          .toFinish(ChatWorkflowFinish),
      )
      .onRoute(
        toAgent(ScoutAgent)
          .toFinish(ChatWorkflowFinish),
      ),
  ],
  defaults: {
    models: { temperature: 0 },
    router: { model: "typesafe/jev-1.13" },
    tools: { maxToolCalls: 8 },
  },
  providers: [JobFitJudge],
})
export class JobScout {}
```

### How does the AGBoss application tie workflows, storage and model providers together?

In AGBoss the `@Application` class is the one entry ([#261](https://github.com/agbossjs/agboss/issues/261)): it lists the workflows, its **storage**
(`storage:` — a `@DatabaseStorage` class, [#1321](https://github.com/agbossjs/agboss/issues/1321), optionally with a `@ClusterStorage` and an
`@ObjectStorage`; none listed → the built-in in-memory storage, nothing written to the home folder),
the infrastructure classes (`providers`: `Clock`, `IdGenerator`, your own services), its **model
provider** (`modelProvider`), every budget and its health checks (`healthChecks`). `createApp` and
`testWith` take it, never a workflow.

Model providers are infrastructure too ([#266](https://github.com/agbossjs/agboss/issues/266), [#1313](https://github.com/agbossjs/agboss/issues/1313)):

- A `@ModelProvider({ driver, timeout, … })` class is an empty class whose **driver** speaks one protocol
  and holds the connection (`OpenRouterDriver`, `OpenAiCompatibleDriver`, `AnthropicDriver`,
  `GeminiDriver`, `VertexGeminiDriver`, `BedrockDriver`, `AzureOpenAIDriver`, `DecisionsDriver`). Base URL and key are settings of the driver
  (`secret("OPENROUTER_API_KEY")`, `env(…)`), not keys of the application's `defineEnv`.
- There is no built-in provider and no provider is picked by a model's name: `@Application({ modelProvider })`
  names the default one, and a workflow or a component overrides it with its own `modelProvider`
  (component → workflow → application). A component that names none in an application that names none
  fails assembly with `[model.missing-provider]`.
- A provider's own `model` / `models` (role names such as `default` and `fast` to the vendor's names) say
  which model a component with no `model` of its own gets.
- What a provider serves is its driver's kind: a chat driver answers agents and chat routers,
  `DecisionsDriver` the decision models (Jev and the others). A component of that kind names it
  (`modelProvider: DecisionsModelProvider`), and `[model.incompatible-provider]` says when a kind does
  not fit.
- `agboss describe` prints `model: … → <provider>` for each component, and `agboss gate check <trigger> --models`
  (for example `agboss gate check release --models`) checks every model of every workflow of the application against its provider.

### How do I set retries, rate limits and a circuit breaker for an AGBoss model provider?

An AGBoss model provider carries three optional policies, and each applies to the whole application —
every execution, tenant, parallel branch and instance at once. Without `rateLimitPolicy` there is no
limit, so set it to your provider plan. A provider's `name` is optional (kebab-case; the class name by
default), and its key is a `secret(…)` of its driver (`apiKey: secret("OPENROUTER_API_KEY")`).

- `retryPolicy` retries one call: attempts, exponential backoff with jitter, `Retry-After` honoured — the
  only place backoff is set.
- `rateLimitPolicy` (`RateLimitPolicy.of({ maxConcurrentCalls, perMinute: { calls, tokens }, balancing })`)
  is one limit shared through `RateLimitRepository`. A call without room waits (its signal ends the wait,
  its timeout starts only with the room), and waiting tenants share free slots by `QueueBalancingStrategy`
  (`TenantRoundRobin` by default, `TenantLeastInFlight`, `TenantWeighted` by `tenant.weight`, `Fifo`).
- A 429 pauses the provider's whole queue for `Retry-After` on every instance, then halves this
  instance's concurrency and grows it back by one a minute.
- `circuitBreakerPolicy` stops calling a provider that is down; its state is in `RateLimitRepository` as well.

```ts file=src/model-providers/openrouter.model-provider.ts
// src/model-providers/openrouter.model-provider.ts — job-scout's chat models, with its own routing
import { env, secret } from "@agboss/core";
import {
  CircuitBreakerPolicy,
  DecisionsDriver,
  ModelCost,
  ModelProvider,
  OpenRouterDriver,
  PromptCaching,
  QueueBalancingStrategy,
  RateLimitPolicy,
  Reasoning,
  RetryPolicy,
  TRANSIENT_FAILURES,
} from "@agboss/core/models";
import { minutes, seconds } from "@agboss/core/units";

@ModelProvider({
  name: "openrouter-model-provider",
  description: "OpenRouter — every chat model job-scout uses",
  driver: OpenRouterDriver({
    apiKey: secret("OPENROUTER_API_KEY"),
    baseUrl: env("OPENROUTER_BASE_URL", { default: "https://openrouter.ai/api/v1" }), // a proxy, a stub
    routing: { ignore: ["Inceptron"] }, // the request fields OpenRouter reads
  }),
  model: "moonshotai/kimi-k2.6", // a component with no model of its own
  timeout: minutes(2),
  maxStreamDuration: minutes(5), // per attempt, from the moment it has room
  cost: ModelCost.fromResponse(),
  reasoning: Reasoning.off(),
  promptCaching: PromptCaching.off(),
  retryPolicy: RetryPolicy.exponential({
    maxAttempts: 3,
    initialDelay: seconds(1),
    maxDelay: seconds(20),
    jitter: true,
    retryOn: TRANSIENT_FAILURES,
  }),
  rateLimitPolicy: RateLimitPolicy.of({
    maxConcurrentCalls: 8, // the plan's limits, for every instance at once
    perMinute: { calls: 120 },
    balancing: QueueBalancingStrategy.TenantRoundRobin,
  }),
  circuitBreakerPolicy: CircuitBreakerPolicy.fixed({ failureThreshold: 5, failureWindow: minutes(1), openDuration: seconds(30) }),
})
export class OpenRouterModelProvider {}

// Jev and the other decision models: a router or a channel interpreter of that kind names it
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

### How do I declare the AGBoss application and its budgets?

The `@Application` class of an AGBoss project lists its workflows, its default model provider and its
budgets; `createApp(JobScoutApplication, { profile })` and `testWith` run it. The example below caps the
whole application per day, each tenant per day and each execution, in US dollars, and every budget is
checked before each step.

```ts file=src/job-scout.application.ts
// src/job-scout.application.ts — what createApp(JobScoutApplication, { profile }) and testWith run
import { Application, Budget, type BudgetHandler, BudgetPeriod, BudgetScope } from "@agboss/core";
import { usd, type Usd } from "@agboss/core/units";
import { JobScout } from "./job-scout.workflow.js";
import { OpenRouterModelProvider } from "./model-providers/openrouter.model-provider.js";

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
  name: "job-scout-application",
  version: "1.0.0",
  workflows: [JobScout], // app.execute(ChatWorkflowStart, …) runs the workflow of that start
  modelProvider: OpenRouterModelProvider, // the default of every component; a router of decision models names its own
  budgets: [ApplicationDailyBudget, TenantDailyBudget, ExecutionBudget], // checked before each step
})
export class JobScoutApplication {}
```

More about the application, in the repository wiki:

- [Storage, the Clock and ids](https://github.com/agbossjs/agboss/wiki/Core-Storage-Clock-And-Ids) — Where the durable rows go (`@DatabaseStorage`, `SqliteDriver`), several machines on PostgreSQL, and the application's `Clock` and `IdGenerator`.
- [Routing, parallel and sub-workflows](https://github.com/agbossjs/agboss/wiki/Core-Routing-Parallel-And-Sub-workflows) — Routers decided by code, `.inParallel` launches, `.joinQuorum`, `.toWorkflow` and a workflow that launches itself, with the shared concurrency cap.
- [CLI on an application](https://github.com/agbossjs/agboss/wiki/Core-CLI-On-An-Application) — How `agboss check`, `chat` and the other commands find the application, and what they need to run.

## How do AI coding agents learn AGBoss in my project?

`@agboss/core` 0.1.4 ships its own guide for coding agents ([#305](https://github.com/agbossjs/agboss/issues/305)), written for the installed version:
`skills/agboss/` in the package holds `SKILL.md` and 14 references
([folder](https://github.com/agbossjs/agboss/tree/v0.1.4/packages/agboss/skills/agboss/references)), from composition and the flow DSL to tests,
the error catalog and migrating a LangGraph graph ([#424](https://github.com/agbossjs/agboss/issues/424)), every snippet compiled by the gate.
`agboss create` writes four things for agents:

- `AGENTS.md` (the [AGENTS.md](https://agents.md) convention) — the project's instructions and a table routing each task to one
  reference; put the project's own rules under its `## Project rules`;
- `CLAUDE.md` — one line, `@AGENTS.md`, which imports `AGENTS.md` for Claude Code ([memory files](https://docs.claude.com/en/docs/claude-code/memory));
- `.agents/skills/<name>/` for every skill the package ships (`agboss`, `agboss-pipeline`, `agboss-evolve`) — each with its manifest (`.agboss-skills.json`: the version, its API line, the skills revision and a
  sha256 per file): one copy, committed with the project. `.claude/skills/<name>` is a local link to each (a
  symlink, on Windows a junction) for Claude Code, made on each machine by `agboss skills sync` and git-ignored.
- `.gitattributes` — `.agents/skills/agboss*/** text eol=lf`, so the committed copy is the same bytes on every
  machine (a Windows checkout with `core.autocrlf` stays `current`).

### How does agboss skills sync keep the skills current?

`AGENTS.md` and `CLAUDE.md` are written once and never rewritten, but the skills folder belongs to
AGBoss: `npx agboss skills sync` makes it match the `@agboss/core` the project resolves. The project's
`postinstall`, `npx agboss check`, `npx agboss dev` and `npx agboss generate …` run the same sync.

- After an upgrade it prints, for example, `skills: .agents/skills/agboss updated 0.1.0 → 0.2.0 (14 files)`;
  on a fresh clone `linked .claude/skills/agboss` (the committed copy is current, only the link is made),
  and `installed` when the folder is missing.
- A file edited by hand is `repaired` with `[skills.local-edit]`. A newer compatible revision of the same
  version on disk (`0.1.2+r3`, hash-verified) is kept, not rewritten (`[skills.corrupt-revision]` when a
  file no longer matches, `[skills.newer-than-core]` for a newer core).
- `npx agboss skills status` reads it all without writing, and `npx agboss --version` prints
  `{ cliVersion, coreVersion, skills }`.
- A manifest with no `revision` or `files` is `needs-sync` and rewritten. The link `.claude/skills/agboss`
  is checked on every run (`[skills.link-blocked]`, `[skills.link-failed]` say what to do), and a personal
  `~/.claude/skills/agboss` of another version, which Claude Code prefers, is `[skills.shadowed]`.
- A problem is a warning (`[skills.sync-failed]`, `[skills.no-framework]`) and never changes the exit
  code; `--json` carries `result.skills`. `"agboss": { "skills": false }` in `package.json` turns the
  sync off. More: [Wiki → CLI](https://github.com/agbossjs/agboss/wiki/CLI).

### How do I give a coding agent a code graph of an AGBoss project?

An AGBoss project generated by `agboss create` comes ready for [graphify](https://github.com/safishamsi/graphify)
([#480](https://github.com/agbossjs/agboss/issues/480)), a queryable graph of the code built locally with tree-sitter. Nothing depends on it: `agboss create`
only says in one line how to enable it (`graphify install --project && graphify update .`, offline, no
key), and never runs graphify.

- `.graphifyignore` leaves out what is generated, installed, recorded or secret (`.agboss/`,
  `node_modules/`, the skills folder, cassettes, `.env`); `.graphifyrc` holds graphify's settings (none
  needed: its defaults); `graphify-out/` is git-ignored.
- `AGENTS.md` and `SKILL.md` tell the agent to ask the graph (`graphify affected "BillingAgent"`,
  `graphify query "…"`) before reading many files — when there is one.

## Where can I find working AGBoss examples?

AGBoss has two sets of examples: the standalone, CI-verified showcase in
[agbossjs/agboss-examples](https://github.com/agbossjs/agboss-examples), each folder a project on the
published `@agboss/core`, and the in-repository `examples/flow-patterns`, whose scripted tests need no
model key. The wiki page [The examples](https://github.com/agbossjs/agboss/wiki/Core-Examples) lists
every example with what it proves.

## Which entry points does @agboss/core 0.1.4 export?

`@agboss/core` 0.1.4 has one root entry, the authoring API, and subpath entries that keep integrations
focused; `@agboss/cli` is its dev and CI companion. The list follows the `exports` map of the package's
[`package.json`](https://github.com/agbossjs/agboss/blob/v0.1.4/packages/agboss/package.json), and every entry's public surface is recorded in
[`packages/agboss/api/`](https://github.com/agbossjs/agboss/tree/v0.1.4/packages/agboss/api) (`npm run api:update` after an intended API change).

- `@agboss/core`, the authoring API — `@Workflow`, `@Agent`, `@Router`, `@Arbiter`, `@Tool`, `@ToolInterceptor`,
  `@Injectable`, `@Action`, `@WorkflowStart` / `@WorkflowFinish`, `@Judge`, `@InputGuardrail` / `@OutputGuardrail`,
  `@PiiPolicy`, `@ToolApproval`, `@ExternalTask`, `@Memory`, `@HttpAuthenticator`, `@Application`, `createApp`,
  `@Budget`, `InjectionToken`, `provide`, `env`, `secret`, `Secret`, the context levels (`ApplicationContext`,
  `TenantContext`, `ExecutionContext`, `ContextValues`), the path builder (`onStart`, `onAgent`, `onRouter`,
  `onAction`, `toAgent`, `toAction`, `toWorkflow`, `forEachItem`, `inParallel`, `toFinish`, `ChildPlacement`, …),
  the DTO wrappers (`listOf`, `oneOf`, `optional`, `historyOf`) and `WorkflowSettings`
- `@agboss/core`, the infrastructure — the contracts and the SQLite / in-memory repositories (`Clock`,
  `IdGenerator`, `ChildExecutionQueueRepository`, `ExecutionHistoryRepository`, `MeshRequestRepository`, …),
  `Decision`, observers, errors and types
- `@agboss/core/dto` — field decorators (`@Text`, `@List`, …) and the standard DTOs
- `@agboss/core/units` — `usd()`, `seconds()`, `minutes()`, `hours()`, `days()`, `kilobytes()`, …
- `@agboss/core/models` — model providers (`@ModelProvider`, `OpenRouterDriver`, `OpenAiCompatibleDriver`,
  `AnthropicDriver`, `GeminiDriver`, `VertexGeminiDriver`, `BedrockDriver`, `AzureOpenAIDriver`,
  `DecisionsDriver`, the embeddings drivers),
  named by `@Application({ modelProvider })`
- `@agboss/core/testing` — `testWith`, `testUnit` (one runner for a single component of any supported
  kind), `testAgent`, `testService`, `testDto`, the scripts (`replyWith`, `routeTo`, `waitFor`,
  `decideWith`, `callTool`, …; `.when(…)` on a script), `ToolFailure`, `VirtualClock`, `SequentialIdGenerator`, VCR (`+ @agboss/core/testing/setup`: the matchers;
  `+ @agboss/core/testing/vitest`: `agbossVitest()`, the vitest preset)
- `@agboss/core/testing/contracts` and `@agboss/core/testing/faults` — the published contract suites a
  store, a knowledge-base source or a channel transport proves itself with (`storeConformance`,
  `ragSourceContract`, `channelTransportContract`, …) and the fault suite (`faultSuite`)
- `@agboss/core/stores` — the entry for store implementers: the store contracts, the types they name and
  the core's store helpers
- `@agboss/core/describe` — the types of the `agboss describe --json` snapshot
- `@agboss/core/http` — `serveAppHttp`, `createAppHttpHandler`, `createAppFetchHandler`
- `@agboss/core/cloud` — secret store providers and cloud signing
- `@agboss/core/eval` — `@EvalSuite`, `EvalCascade`, `evalCase`, `turn`, `pastTurn`, `toolCall`, `toolInvariant`, `answerPause`, `replyToPause`
- `@agboss/core/mcp`, `/rag`, `/a2a` — integrations (`@McpServer`, `@McpEndpoint`, `@Rag`, `@A2AAgent`,
  `@A2AEndpoint`, `a2aHttpListener`)
- `@agboss/core/eslint` — ESLint plugin (`agboss/no-component-state`, `agboss/no-direct-time`,
  `agboss/no-internal-import`, `agboss/no-process-env`)
- `@agboss/core/channel-transport` — for channel transport packages only (`@agboss/slack`, …): the pause a message is
  about, its reference unmasked (`agboss/no-internal-import` refuses it in a project)
- `@agboss/core/internal` — the CLI's own entry, with no semver promise (`agboss/no-internal-import`
  refuses it in a project)

Importing `@agboss/core` has no side effects: tracing, the MCP SDK and SQLite load only when an app uses
them. The entries 0.1.0 kept as deprecated re-exports (`@agboss/core/core`, `/graph`, `/router`, `/tool`,
`/channels`) were removed in 0.1.1 ([#1324d](https://github.com/agbossjs/agboss/issues/1324)); `agboss migrate imports` rewrites imports of them and of
renamed names, such as `TestClock` → `VirtualClock` and `Duration` → `ClockDuration` of
`@agboss/core/testing` ([the moves](https://github.com/agbossjs/agboss/blob/v0.1.4/packages/agboss-cli/src/migrate/moves.ts)).

## How is the AGBoss repository organised?

The AGBoss monorepo, [agbossjs/agboss](https://github.com/agbossjs/agboss), holds the runtime, the CLI,
the Langfuse adapter and one in-repository example. The framework never imports the examples, and the
examples use only `@agboss/core` — both enforced by ESLint.

```
packages/agboss/          the framework runtime (published as `@agboss/core`)
packages/agboss-cli/      the CLI, static compiler & UI tools (published as `@agboss/cli`)
packages/agboss-langfuse/ Langfuse tracing (published as `@agboss/langfuse`)
examples/flow-patterns/   the flow's patterns: a review loop, a code router, parallel launches (scripted tests only)
```

- `make check` — the gate: build, API reports, compiled docs, format, lint, types, tests with coverage.
- `npm run dev` — rebuild the framework on change.

## Where are the longer AGBoss reference sections?

The npm README of `@agboss/core` keeps the essentials; the longer AGBoss reference sections live in the
repository wiki, one page per topic, each written for the current release. The pages below cover the
application's settings, quality gates, observers and pauses, PII, guardrails and memory.

- [Environments](https://github.com/agbossjs/agboss/wiki/Core-Environments) — `defineEnv`, `env(...)` and `secret(...)`: where an application reads its settings, and the profiles.
- [Quality gates (judges)](https://github.com/agbossjs/agboss/wiki/Core-Quality-Gates) — `@Judge` classes that check and retry an agent's reply, judge models and their cost.
- [Execution context and observers](https://github.com/agbossjs/agboss/wiki/Core-Execution-Context-And-Observers) — `ExecutionContext`, observers and their events, pauses (`@ToolApproval`, `@ExternalTask`, `@Channel`), `onStream` and the framework's log.
- [PII policies](https://github.com/agbossjs/agboss/wiki/Core-PII-Policies) — `@PiiPolicy`: which personal data models never see as is, and how values are masked and revealed.
- [Guardrails](https://github.com/agbossjs/agboss/wiki/Core-Guardrails) — `@InputGuardrail` and `@OutputGuardrail`: yes / no safety checks around an agent's model.
- [Memory and compaction](https://github.com/agbossjs/agboss/wiki/Core-Memory-And-Compaction) — `@Memory`: what a workflow, agent or router remembers of its thread, and compaction.

## How do I test an AGBoss application?

An AGBoss application is tested with Vitest through `@agboss/core/testing`: `testWith(Application)`
runs the whole application in each test with models by script, and `testUnit` runs one component on its
own. Nothing calls a real model or the network. The subsections show the Vitest setup, scripted
application tests, the call and error matchers, and parallel branches and single components.

### How do I configure Vitest for AGBoss?

An AGBoss project's `vitest.config.ts` wraps its `test` options in `agbossVitest()` from
`@agboss/core/testing/vitest` ([#497](https://github.com/agbossjs/agboss/issues/497)), so that tests load AGBoss in Vitest's own module graph and get
the workflow matchers. `agboss create` writes this config; an existing project adds it by hand.

```ts file=vitest.config.ts
import { defineConfig } from "vitest/config";
import { agbossVitest } from "@agboss/core/testing/vitest";

export default defineConfig({ test: agbossVitest({ include: ["tests/**/*.test.ts"] }) });
```

- It loads AGBoss through vite, in the test's own module graph (`server.deps.inline` gains
  `/@agboss\/core/`). Installed from npm, the core is external to vitest, and the files it loads by path —
  the application `testWith(W)` finds next to `W`, its profiles, eval suites — would bypass vite, without
  their decorators and as a second set of classes.
- It registers the matchers (`setupFiles` gains `@agboss/core/testing/setup`, once). Your own
  `setupFiles` and `server.deps.inline` are merged, never replaced; every other option passes through.
- Without it, `testWith(W)` fails with `TestSetupError`:
  `the application of <workflow> was loaded outside vitest's module graph; use agbossVitest() from @agboss/core/testing/vitest in vitest.config.ts`
  (the original error as its `cause`).

### How do I script models in an AGBoss application test?

`testWith(Application)` from `@agboss/core/testing` runs the whole AGBoss application in each test: its
real container and infrastructure, models by script, MCP servers stubbed, the network blocked, a
`VirtualClock` and deterministic ids (`thread-1`, `execution-1`, … per test, [#313](https://github.com/agbossjs/agboss/issues/313); an application that
lists its own `IdGenerator` keeps it). Scripts are typed by the generated `.agboss/types.d.ts`
(`agboss check`, [#262](https://github.com/agbossjs/agboss/issues/262)).

- `replyWith(XDto, fields)` must be a class of the agent's output (a class outside its `oneOf` does not
  compile); `routeTo(…)` a target of the router's routes — exactly one after `.onRoute(…)`, the
  `OnDemand` targets it launches before `.inParallel([…])` (`routeTo()` only with an `Always` route).
- `when(…)` binds turns to the node's input values, at any depth: a deep partial of each field's
  `value` (the producer is not compared), `undefined` for an absent field, a `listOf` field by length
  and position, the class of a polymorphic element as `expect.any(XDto)`. A call no script matches
  fails the test, naming its input.
- A script is an expectation: a `thenReturn` turn no call took, or a `when(…)` nothing matched, fails a
  test whose body passed (`thenReturnAlways` never does). `waitFor(seconds(31))` before a turn makes the
  call take that long on the test's clock.
- A model reply interpreter ([#267](https://github.com/agbossjs/agboss/issues/267)) is scripted the same way, its input the pause's `{ ask, reply }` —
  `mockModel(RefundReplyInterpreter).when({ reply: "ok, but only half" }).thenReturn(replyWith(ToolCallApprovalDecisionDto, { approved: true, … }))`,
  one on a decision model with `decideWith({ approved: 0.9 })` ([#267](https://github.com/agbossjs/agboss/issues/267) S124). A code one is created by the
  container and replaced with `mockService(Interpreter).interpret`
  (`mockReturnValue(ChannelInterpretation.understood({ approved: true }))`).

<!-- snippet-context
import { Text } from "@agboss/core/dto";
export class ChangesRequestedDto {
  @Text({ prompt: "what to change" })
  notes!: string;
}
export class DraftApprovedDto {}
declare class OfferApplication {}
declare class OfferWorkflowStart {}
declare class ReviewerAgent {}
declare class EditorAgent {}
declare class SendOfferAction {}
declare class SearchJobsTool {}
declare class MailerService {
  send(text: string): Promise<void>;
}
// the start's input, typed by the generated types of a real project
declare const shortlist: never;
-->

```ts
import { expect } from "vitest";
import { replyWith, testWith, ToolFailure, waitFor } from "@agboss/core/testing";
import { seconds, usd } from "@agboss/core/units";

const test = testWith(OfferApplication);

test("the reviewer asks for changes once, then approves", async ({ app, mockModel, mockAction }) => {
  mockModel(ReviewerAgent)
    .when({ draft: { text: "v1" } })
    .thenReturn(replyWith(ChangesRequestedDto, { notes: "shorter" }));
  mockModel(ReviewerAgent)
    .when({ draft: { text: "v2" } })
    .thenReturn(waitFor(seconds(1)), replyWith(DraftApprovedDto, {}, { cost: usd(0.01) }));
  mockModel(EditorAgent).thenReturn(replyWith("v2"));

  await app.execute(OfferWorkflowStart, shortlist);

  expect(mockModel(ReviewerAgent)).toHaveBeenCalledTimes(2);
  expect(mockModel(ReviewerAgent)).toHaveReturned(ChangesRequestedDto, { notes: "shorter" });
  expect(mockAction(SendOfferAction)).toHaveBeenCalledWith({ draft: { text: "v2" } });
});

test("a cancel from inside a mock cancels the execution", async ({ app, mockService, mockTool }) => {
  mockTool(SearchJobsTool).thenFail(ToolFailure.Timeout); // the next call fails as a timeout would
  mockService(MailerService).send.mockImplementation(() => app.cancel("thread-1").then(() => undefined));

  await expect(app.execute(OfferWorkflowStart, shortlist)).rejects.toMatchObject({
    code: "execution.cancelled",
  });
});
```

### How do I check calls and errors in an AGBoss test?

Calls in an AGBoss test are checked with Vitest's names on `mockModel(X)` and `mockAction(A)` (the action
still runs): `.inputs`, `toHaveBeenCalledWith(…)` (the matcher of `when`), `toHaveBeenCalledTimes(n)`
(model calls; an action's executions) and `toHaveReturned(XDto, fields?)`. On anything else — a
`vi.fn()`, a `mockService(…)` method — they are Vitest's own, and `toHaveBeenAskedWith` checks the
prompt itself.

Errors are caused the real way — `failWith(ModelFailure.…)`, a rejecting `mockService(…)`,
`mockTool(Tool).thenFail(ToolFailure.Timeout)`, scripts that reach a limit, `app.cancel` — and matched
with `rejects.toFailWith(ErrorClass, { …fields, cause: CauseClass })` through the cause chain; the
testing API has no way to create a framework error.

### How do I test parallel branches and single components in AGBoss?

Parallel branches of an AGBoss workflow run one at a time in a test, in listed / item order
(`TestConcurrency.Sequential`, the default); `TestConcurrency.Real` runs them as production does, and
`TestConcurrency.inOrder([step(A), step(B)])` makes them complete in that order, so a race, a failing
branch or a quorum gives the same result on every run.

One component is tested on its own with `testUnit`: its own container (`services` replace classes by
classes, `env` overrides the `defineEnv` variables), the frame of its step (`executionContext.signal`
with a `timeout`, `SpendRecorder`) and its model by script; each call gives `{ output, spend }`.

<!-- snippet-context
import { Injectable, type JudgeHandler, type JudgeInput, type JudgeVerdict } from "@agboss/core";
import { PlainTextDto } from "@agboss/core/dto";
declare class QuickPanelApplication {}
declare class PanelWorkflowStart {}
declare class SkillsAgent {}
declare class RisksAgent {}
@Injectable()
export class JobBoardService {
  search(query: string): Promise<readonly string[]> {
    return Promise.resolve([query]);
  }
}
@Injectable()
export class FakeJobBoardService extends JobBoardService {}
declare class SearchJobsTool {
  execute(input: { readonly query: string }): Promise<{ readonly jobs: string }>;
}
declare class GroundedJudge implements JudgeHandler<PlainTextDto> {
  judge(input: JudgeInput<PlainTextDto>): Promise<JudgeVerdict>;
}
// the start's input, typed by the generated types of a real project
declare const candidate: never;
-->

```ts
import { expect, it } from "vitest";
import { decideWith, step, TestConcurrency, testUnit, testWith } from "@agboss/core/testing";
import { seconds } from "@agboss/core/units";

// the risks agent answers first, then the skills agent: the quorum counts them in that order
const test = testWith(QuickPanelApplication, {
  concurrency: TestConcurrency.inOrder([step(RisksAgent), step(SkillsAgent)]),
});

test("the first two answers are counted", async ({ app }) => {
  const result = await app.execute(PanelWorkflowStart, candidate);
  expect(result.launches[0]?.isQuorumReached).toBe(true);
});

it("searches the board it is given", async () => {
  const runSearch = testUnit(SearchJobsTool, {
    services: [FakeJobBoardService],
  });

  const { output, spend } = await runSearch({ query: "TS" }, { timeout: seconds(1) });

  expect(output.jobs).toContain("TS");
  expect(spend.totalUsd).toBe(0);
});

it("a grounded reply passes", async () => {
  const runJudge = testUnit(GroundedJudge, { model: decideWith({ grounded: 0.9 }) });

  const reply = { text: "Acme hires TS engineers [acme.example]" }; // a PlainTextDto, as an object
  const { output } = await runJudge({ output: reply, task: "Find TS jobs", attempt: 0 });

  expect(output.passed).toBe(true);
});
```

## How does AGBoss count and cap model spend (FinOps)?

Every model call in an AGBoss execution is a usage record (caller, model, tokens, USD) in the run's
`spend` (`ExecutionOutput.spend`: total, per caller, per category) and in the counters of every budget
of the execution (the application's `CostLedgerRepository`, in memory unless one is listed). The
subsections cover how budgets are declared, how far one can be overrun, how to test one, and how to
record a paid service that is not a model.

### How do I declare budgets in AGBoss?

AGBoss spend limits are `@Budget` components ([#261](https://github.com/agbossjs/agboss/issues/261)), all of them in `@Application({ budgets })`
(written in `src/budgets/`). Each is one template — `@Budget({ name, scope, period?, workflow?, deps? })`
on a class with `maxSpend(): Usd | Promise<Usd>` or `limit()` returning `{ maxSpend?, maxTokens? }`, or
the caps given as `maxSpend` / `maxTokens` on the decorator ([#1318](https://github.com/agbossjs/agboss/issues/1318)):

- `BudgetScope.Execution` — one full pass of `app.execute`: a workflow's own (`workflow: X`, at
  most one) or the one default (no `workflow`) for every workflow without its own;
- `BudgetScope.Tenant` — one organization (`tenantId`) per `BudgetPeriod.Day | Week | Month` (UTC);
- `BudgetScope.Application` — the whole application per period.

Every workflow is covered (`[budget.execution-budget-required]`), there is at least one tenant and one
application budget (`[budget.tenant-budget-required]`, `[budget.application-budget-required]`), and no
workflow has two (`[budget.duplicate-execution-budget]`, `[budget.duplicate-default-execution-budget]`)
— checked at assembly.

<!-- snippet-context
import { ExecutionContext, TenantContext } from "@agboss/core";
import { Float } from "@agboss/core/dto";
export class ShopTenantContext extends TenantContext {
  @Float()
  dailyBudgetUsd!: number;
}
-->

```ts
// budgets/tenant-own.budget.ts — the tenant's own amount, from its server-side data
import { Budget, BudgetPeriod, BudgetScope, type BudgetHandler } from "@agboss/core";
import { usd, type Usd } from "@agboss/core/units";

@Budget({
  name: "tenant-daily-budget",
  scope: BudgetScope.Tenant,
  period: BudgetPeriod.Day,
  deps: [ShopTenantContext],
})
export class TenantDailyBudget implements BudgetHandler {
  constructor(private readonly shopTenantContext: ShopTenantContext) {}

  maxSpend(): Usd {
    return usd(this.shopTenantContext.dailyBudgetUsd);
  }
}

@Budget({ name: "execution-budget", scope: BudgetScope.Execution, deps: [ExecutionContext] })
export class ExecutionBudget implements BudgetHandler {
  constructor(private readonly executionContext: ExecutionContext) {}

  maxSpend(): Usd {
    return this.executionContext.tenant.weight > 1 ? usd(0.5) : usd(0.1); // a bigger tenant
  }
}
```

### When does an AGBoss budget stop an execution?

An AGBoss budget's `maxSpend()` is read once per execution, at its start, in its `ExecutionContext` (a
budget injects it, or the project's tenant context, or a service such as billing — a trusted source,
never the request body) and kept for the whole execution, a resume included; the ledger keeps the last
one read.

- Before the first step every budget is checked: one exhausted rejects the execution (`onExecutionRejected`).
- Every model call's real cost is then counted in all of them, and before the next step or model call
  the first exhausted stops the execution with `LimitError.Budget` — `budget` (`{ name }`), `scope`,
  `key` (the application's name, the `tenantId` or the execution's id), `maxSpend`, `spent`, and a
  sentence such as `tenant acme spent $40.05 today; tenant-daily-budget allows $40`.
- `.onError(LimitError.Budget, …)` takes it.

### How far can an AGBoss budget be overrun?

Model calls are not reserved (their cost is known only afterwards); an outbound call that declares
`costPerCall` (`Idempotency.sendOnce`, `@A2AAgent`) has that price reserved until it is booked or released.
An AGBoss budget protects from draining money, so parallel executions of one tenant
may overrun it a little. A budget is exceeded by at most ([#664](https://github.com/agbossjs/agboss/issues/664)) the following, and within one tree every
call counts the moment it is made:

- the calls in flight when it was exhausted (a cost is known after its call);
- the spend of the steps it never holds back — the undos, automatic or a side path's, and the actions of
  the side path that took a limit, step by step;
- across instances, what the steps spend — other trees' and the tree's own on another instance — that
  read the counters before that spend was in the ledger (one write after it was made, [#727](https://github.com/agbossjs/agboss/issues/727)).

The call that exhausts a budget aborts the in-flight calls of the parallel branches beside it ([#338](https://github.com/agbossjs/agboss/issues/338)). A
decision a tool's service makes through `DecisionModel` is the tool's spend (`tool:<name>`).

### How do I test an AGBoss budget and limit steps?

An AGBoss budget is unit-tested without the container —
`new TenantDailyBudget(testExecutionContext({ tenantContext: ShopTenantContext, tenant: { dailyBudgetUsd: 40 } }).tenant).maxSpend()`
is `usd(40)` — and an application test reaches an exhausted one the real way:
`mockService(TenantDailyBudget).maxSpend.mockReturnValue(usd(0.01))` plus a scripted cost
(`replyWith(…, { cost: usd(0.02) })`).

Steps are not money: `@Workflow({ executionLimits: { maxSteps } })` limits them (`LimitError.Steps`). Its
default is (agents + routers + actions + external tasks) × 3 ([`steps.ts`](https://github.com/agbossjs/agboss/blob/v0.1.4/packages/agboss/src/flow/analyse/steps.ts)),
checked at assembly too — `[limits.max-steps-too-low]` when no finish fits in a hand-set `maxSteps`, or
when the default cannot hold the worst case of a per-item launch (`maxItems` runs: set `maxSteps`),
`[limits.branch-exceeds-max-steps]`, `[limits.max-steps-unused]`.

### How do I record the cost of a paid service that is not a model?

A paid service that is **not** a model is recorded in AGBoss with `SpendRecorder` (`deps: [SpendRecorder]`,
in a `@Tool` or an `@Action`): the record joins the spend of the current tool call or step and counts in
the same budgets. Called outside a step or a tool call, `record` throws `SpendOutsideStepError`
(`[spend.outside-step]`).

<!-- snippet-context
import { Text } from "@agboss/core/dto";
export class SearchQueryDto {
  @Text({ prompt: "what to search the web for" })
  query!: string;
}
export class SearchResultsDto {
  @Text({ prompt: "what the search found" })
  text!: string;
}
-->

```ts
import { SpendRecorder, Tool } from "@agboss/core";
import { usd } from "@agboss/core/units";

@Tool({
  name: "web-search-tool",
  description: "Searches the web (a paid API)",
  effect: "read-only",
  input: SearchQueryDto,
  output: SearchResultsDto,
  deps: [SpendRecorder],
})
export class WebSearchTool {
  constructor(private readonly spendRecorder: SpendRecorder) {}

  execute({ query }: SearchQueryDto): Promise<SearchResultsDto> {
    this.spendRecorder.record({ service: "serp-api", cost: usd(0.002) }); // → tool:web-search-tool
    return Promise.resolve({ text: `results for ${query}` });
  }
}
```

## How do I trace AGBoss runs locally with Langfuse?

AGBoss emits vendor-neutral OpenTelemetry spans, and `@agboss/langfuse` sends them to Langfuse. For a
local, self-hosted Langfuse, the repository's [`scripts/langfuse.sh`](https://github.com/agbossjs/agboss/blob/v0.1.4/scripts/langfuse.sh) starts
it in Docker and writes its keys to `.env`; tracing is optional and off until an application is given a
tracer provider.

```bash
scripts/langfuse.sh up   # self-hosted Langfuse in Docker, keys written to .env
```

Then give the application `createApp(App, { tracerProvider: LangfuseTracer.fromEnv() })` (`@agboss/langfuse`):
every run is traced at http://localhost:3000, the address `scripts/langfuse.sh` serves. Details:
[Observability & Tracing Guide](https://agboss.dev/guides/observability-and-tracing/) · [Wiki → Tracing](https://github.com/agbossjs/agboss/wiki/Tracing).

## How are changes to AGBoss delivered (the conveyor)?

Changes to AGBoss move as tickets across the GitHub Project board of the repository, in four stages,
each run by a project skill or a person. The table names the stage, the skill that runs it and what it
produces.

| Stage              | Skill          | Result                                                                                                |
| ------------------ | -------------- | ----------------------------------------------------------------------------------------------------- |
| Triage             | `triage`       | business side clarified through quizzes; issue(s) created or updated, split into sub-issues if needed |
| Backlog            | `spec-session` | spec, implementation plan, automated + manual acceptance criteria — in the issue                      |
| In progress → Test | `implement`    | independent issues in parallel; branch + PR per issue, merged to `main`; manual-test handoff          |
| Done               | a human        | after manual acceptance                                                                               |

Rules and the delivery pipeline: [`WORKFLOW.md`](https://github.com/agbossjs/agboss/blob/v0.1.4/WORKFLOW.md) · [`QUALITY.md`](https://github.com/agbossjs/agboss/blob/v0.1.4/QUALITY.md) · [`CLAUDE.md`](https://github.com/agbossjs/agboss/blob/v0.1.4/CLAUDE.md). Full documentation lives at [https://agboss.dev](https://agboss.dev) and in the [GitHub Wiki](https://github.com/agbossjs/agboss/wiki).

## How do I contribute to AGBoss, report a vulnerability or see what changed?

AGBoss takes contributions through issues and pull requests on GitHub, takes vulnerability reports
privately by email, and records every release's changes in its changelog. The three files below say how
each works.

- [`CONTRIBUTING.md`](https://github.com/agbossjs/agboss/blob/v0.1.4/CONTRIBUTING.md) — how a change goes from an issue to a merged pull request.
- [`SECURITY.md`](https://github.com/agbossjs/agboss/blob/v0.1.4/SECURITY.md) — report a vulnerability privately to security@agboss.dev;
  supported versions and what to expect.
- [`CHANGELOG.md`](https://github.com/agbossjs/agboss/blob/v0.1.4/CHANGELOG.md) — what each release changes; the per-pull-request log with every
  breaking change is the [Wiki's Changelog](https://github.com/agbossjs/agboss/wiki/Changelog).

## Which licence covers AGBoss?

AGBoss — `@agboss/core`, `@agboss/cli` and `@agboss/langfuse` — is licensed under the Apache License 2.0.
The full terms are in [`LICENSE`](https://github.com/agbossjs/agboss/blob/v0.1.4/LICENSE) and the attribution notices in [`NOTICE`](https://github.com/agbossjs/agboss/blob/v0.1.4/NOTICE),
both shipped in each npm package.
