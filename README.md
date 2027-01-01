# AGBoss — HarnessDSL, a Typed Language for Agent Harnesses

[![Docs](https://img.shields.io/badge/docs-agboss.dev-258ceb)](https://agboss.dev)
[![npm @agboss/core](https://img.shields.io/npm/v/@agboss/core?label=%40agboss%2Fcore&color=258ceb)](https://www.npmjs.com/package/@agboss/core)
[![npm @agboss/cli](https://img.shields.io/npm/v/@agboss/cli?label=%40agboss%2Fcli&color=258ceb)](https://www.npmjs.com/package/@agboss/cli)
[![License](https://img.shields.io/badge/License-Apache_2.0-258ceb.svg)](https://www.apache.org/licenses/LICENSE-2.0)
[![CI](https://github.com/agbossjs/agboss/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/agbossjs/agboss/actions/workflows/ci.yml)
[![coverage](https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/agbossjs/agboss/badges/coverage.json)](https://github.com/agbossjs/agboss/actions/workflows/ci.yml)

**AGBoss** ([agboss.dev](https://agboss.dev)) is **HarnessDSL**: a typed language for agent harnesses, embedded in TypeScript and compiled to [LangGraph](https://www.langchain.com/langgraph). You write a harness as strictly typed decorator classes (agents, routers, tools, actions) assembled in an `@Application`; the compiler, `agboss check`, rejects a harness that would break in production before any model is called, and the runtime keeps its guarantees when things fail, proven by tests that break it on purpose. **Verified before they run. Correct when things go wrong. Built to evolve for years.**

**Version 0.1.4 · Updated 2027-01-03 · Maintained by [Pavel Ravvich](https://github.com/PavelRavvich)** · [What changed in 0.1.4](https://github.com/agbossjs/agboss/blob/v0.1.4/CHANGELOG.md) · [Upgrading to 0.1.4](https://github.com/agbossjs/agboss/wiki/Upgrading-to-0.1.4) · [Known issues of 0.1.3](https://github.com/agbossjs/agboss/wiki/Known-issues-0.1.3)

> **Packages of `v0.1.4`:** [`@agboss/core@0.1.4`](https://www.npmjs.com/package/@agboss/core) (production runtime), [`@agboss/cli@0.1.4`](https://www.npmjs.com/package/@agboss/cli) (CLI & static workflow compiler) and [`@agboss/langfuse@0.1.4`](https://www.npmjs.com/package/@agboss/langfuse) (Langfuse tracing) are published on `registry.npmjs.org` under the `agboss` npm organization.

**Documentation:** [https://agboss.dev](https://agboss.dev) · **Quick Start:** [https://agboss.dev/getting-started/quick-start/](https://agboss.dev/getting-started/quick-start/) · **CLI Reference:** [https://agboss.dev/cli/](https://agboss.dev/cli/) · **Examples:** [https://github.com/agbossjs/agboss-examples](https://github.com/agbossjs/agboss-examples)

**Comparison:** [How AGBoss compares with Promptfoo, DeepEval and Langfuse](docs/comparison.md), every cell with a source and a verification date.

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
release its lockfile resolves. The versions live in [`langchain-matrix.json`](langchain-matrix.json),
and a test keeps this table equal to that file.

- Pull requests run the ceiling; every night both bands run the unit, checkpoint-conformance and fault
  suites ([`langchain-matrix.yml`](.github/workflows/langchain-matrix.yml)).
- A weekly job ([`langchain-bump.yml`](.github/workflows/langchain-bump.yml)) opens a pull request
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
[`package.json`](packages/agboss/package.json)) and TypeScript. Models come through a model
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
each ship the [`LICENSE`](LICENSE) and [`NOTICE`](NOTICE) files in their npm package, so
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
  ([`references/00..13`](packages/agboss/skills/agboss/references)), linked as `.claude/skills/agboss`.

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

### Where does an AGBoss application keep its durable state?

An AGBoss application keeps its records, cost ledger, pauses, leases and checkpoints in one
storage component, a `@DatabaseStorage` class that names a driver. Without one it uses the built-in
in-memory storage. With `SqliteDriver` from `@agboss/core` a file holds them, so a pause survives a
restart and another instance on the same file recovers a run whose process died.

Where the durable rows go is one **storage component** ([#1321](https://github.com/agbossjs/agboss/issues/1321)): `@DatabaseStorage({ driver, auditLogTtl,
ledgerEntriesTtl, … })` names a driver and every store of the database — records, ledger, pauses,
leases, trees, rate limits, checkpoints, the child queue, the fenced effect, the outbound calls, the
audit log, mesh requests, A2A tasks — is created by it over one connection per storage, never listed one
by one. The core ships `SqliteDriver({ path })` (and `SqliteDriver.inMemory()` for tests): WAL,
`busy_timeout`, every atomic operation in `BEGIN IMMEDIATE`, time from the framework's clock.

The application takes it as `storage: StoreStorage` (or `{ database, cluster?, objects? }` with a
`@ClusterStorage` and an `@ObjectStorage` beside it); none → `InMemoryDatabaseStorage`, nothing written
to the home folder and an assembly warning. The two secrets of the application — the PII key and the
idempotency key — are fields of the storage (`piiSecret`, `idempotencySecret`, read as `secret(…)`;
rotation by `previous…`), and `auditLogTtl` / `ledgerEntriesTtl` are required, like a workflow's
`historyTtl`, and its `runTtl` when it has no `@Memory`.

With a file storage `--thread` sees what earlier processes wrote, a pause survives a restart, and
another instance on the file recovers a run whose process died; tests run on `SqliteDriver.inMemory()`.
One file serves one machine (Wiki → Several-instances):

<!-- snippet-context
import { DatabaseStorage, SqliteDriver, defineEnv, env, secret } from "@agboss/core";
import { hours } from "@agboss/core/units";
-->

```ts
// storages/job-scout.database-storage.ts — the file is read from the environment when the application starts
const databaseEnv = defineEnv({
  path: env("SQLITE_PATH", { default: ".agboss/job-scout.sqlite" }),
});

@DatabaseStorage({
  name: "job-scout-database-storage",
  driver: SqliteDriver({ path: databaseEnv.path }),
  auditLogTtl: hours(24 * 30),
  ledgerEntriesTtl: hours(24 * 30),
  piiSecret: secret("PII_PSEUDONYM_KEY"),
})
export class JobScoutDatabaseStorage {}

// @Application({ …, storage: JobScoutDatabaseStorage })
```

### How do I run AGBoss on several machines with PostgreSQL?

Pods on different machines share no SQLite file, so several AGBoss instances share one
PostgreSQL database through `@agboss/postgres`, a package of its own released with the core. It
ships `PostgresDriver` for the same `@DatabaseStorage` component, and its versioned migrations run
with `agboss db migrate` before a new version starts.

**Several machines: PostgreSQL** ([#482](https://github.com/agbossjs/agboss/issues/482), [#483](https://github.com/agbossjs/agboss/issues/483)). Pods on different machines share no file; they
share one PostgreSQL database through [`@agboss/postgres`](https://github.com/agbossjs/postgres), a
package of its own released with the core (its version is the core's, its peer dependency
`@agboss/core` of that version). It ships a `PostgresDriver`, the same `@DatabaseStorage` component with
another driver — one `pg` pool per instance, a store for every contract above:

```sh
npm install @agboss/postgres
```

```ts no-check: @agboss/postgres is a package of agbossjs/postgres, not installed in this repository
import { DatabaseStorage, secret } from "@agboss/core";
import { hours } from "@agboss/core/units";
import { PostgresDriver } from "@agboss/postgres";

@DatabaseStorage({
  name: "job-scout-database-storage",
  driver: PostgresDriver({ url: secret("DATABASE_URL") }),
  auditLogTtl: hours(24 * 30),
  ledgerEntriesTtl: hours(24 * 30),
  piiSecret: secret("PII_PSEUDONYM_KEY"),
})
export class JobScoutDatabaseStorage {}
```

The schema is created by the package's versioned migrations, run before the new version starts —
`agboss db migrate` (a Kubernetes Job) applies them; a second run changes nothing, and an instance never
starts on a database older or newer than its package (the PostgreSQL store's own
`PostgresSchemaMissingError` and `PostgresSchemaTooNewError`; SQLite's are `StoreError.SchemaMissing` / `SchemaTooNew`). Every pod's pool counts against the server's `max_connections`; a lease's
expiry is decided by the database's own `clock_timestamp()`, so the pods' clocks may disagree.
Wiki → Running-on-PostgreSQL has the whole setup, its limits and how the stores are proved
(`storeConformance` and `faultSuite` against a real PostgreSQL).

### How does AGBoss read time (the Clock)?

Every time AGBoss reads and every wait it makes goes through the application's `Clock`, an
infrastructure class like the stores. A test swaps it for a `VirtualClock`, so leases, deadlines,
retries and timeouts move only when the test advances time.

**Time is the application's `Clock`** ([#262](https://github.com/agbossjs/agboss/issues/262), infrastructure like the stores): every time the
framework reads (the ledger's day, records, leases) and every wait it makes (lease renewals,
recovery, the shutdown timeout, a tool's `timeout`, model call timeouts, retry backoff,
`Retry-After` pauses) goes through it — the system's clock unless `@Application({ providers })`
lists a class that `extends Clock`. A component that needs the time injects it; `testWith` runs
every test on a `VirtualClock` (`@agboss/core/testing`), moved by `await clock.advance(seconds(30))`
without real waiting. Direct time in the framework (`Date.now()`, `new Date()`, `setTimeout`, …)
fails lint (`agboss/no-direct-time`):

```ts
// services/reminder.service.ts — the time comes from the application's Clock, never Date.now()
import { Clock, Injectable } from "@agboss/core";
import { seconds } from "@agboss/core/units";

@Injectable({ deps: [Clock] })
export class ReminderService {
  constructor(private readonly clock: Clock) {}

  async remindLater(): Promise<Date> {
    await this.clock.sleep(seconds(30)); // in a test: await clock.advance(seconds(30))
    return this.clock.now();
  }
}
```

### How does AGBoss create thread and execution ids?

AGBoss mints every thread id and execution id through the application's `IdGenerator`,
infrastructure like the `Clock`. The built-in one uses random UUIDs; a test gets deterministic ids
(`thread-1`, `execution-1`, …), and a project may list its own generator.

**Ids are the application's `IdGenerator`** ([#313](https://github.com/agbossjs/agboss/issues/313), infrastructure like the `Clock`): every thread id the
framework mints (`app.execute` without a `threadId`) and every execution id — roots, children, recursion
levels — comes from it; a caller's own `threadId` is used as given, a recovered execution keeps its id.
The built-in `RandomIdGenerator` gives random UUIDs (the formats before [#313](https://github.com/agbossjs/agboss/issues/313)) unless `@Application({
providers })` lists a class that `extends IdGenerator`; it is created before the stores that inject it
(`deps: [IdGenerator]`), so it may not depend on the contexts.

`testWith` makes them deterministic — `thread-1`, `thread-2`, …, `execution-1`, … per test
(`SequentialIdGenerator`, `@agboss/core/testing`) — unless the application lists its own. A `pauseId`
never comes from it: it is an answer credential, a random 128-bit token.

```ts
// config/prefixed-id.generator.ts — listed in @Application({ providers: [PrefixedIdGenerator] })
import { randomUUID } from "node:crypto";
import { IdGenerator, Injectable } from "@agboss/core";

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

### How do I route by code instead of a model?

An AGBoss router can decide by code: `DecidedBy.Code` makes its class's `route(input)` method
pick one of its targets, with no model call and no cost, on the same flow a model router would use.

A rule needs no model: `@Router({ decidedBy: DecidedBy.Code, routes: [A, B] })`
on a class that `implements RouterHandler<Self>` decides in `route(input)`, returning one of its
targets (`Route<Self>`) — no model call, cost 0, the same flow. A router in a launch is a branch,
`toRouter(R).chooseMany([…])` ([#1279](https://github.com/agbossjs/agboss/issues/1279)), and `.onError(E, skip())` on a branch lets a failed one drop out
([Wiki → Routers](https://github.com/agbossjs/agboss/wiki/Routers)).

### How do I run AGBoss steps in parallel?

An AGBoss workflow runs several steps at once with a parallel launch, `.inParallel([…])` or
`.forEachItem(…)`, always followed by `.join()`. The join gives one value per class the branches
give, `maxConcurrency` bounds how many run at a time, and a failed branch cancels its siblings.

Several steps at once are a **parallel launch** ([#273](https://github.com/agbossjs/agboss/issues/273)): `.inParallel([toAgent(ResearcherAgent), toAgent(CriticAgent), toAgent(CriticAgent)], { maxConcurrency: 3 })` or `.inParallel([toAction(…)])`, always followed by
`.join()`, whose values — one per class the branches give — are derived from them; one agent right
after a step whose output is `listOf(CompanyDto)` runs once
per item (`{ maxItems }` required; a longer list is truncated, never an error — `result.launches`
says `{ items, taken }`). At most `maxConcurrency` branches run at once, a new one starting as
another ends; a failed branch cancels the others and the join takes `.onError(E, …)`
([Wiki → Workflow](https://github.com/agbossjs/agboss/wiki/Workflow)).

### How do I wait for a quorum of answers in AGBoss?

An AGBoss join can count answers instead of waiting for all of them: `.joinQuorum({ min, max,
deadline })` goes on with the counted answers, `.joinQuorumGroups(…)` with the first complete group,
and `@Arbiter` classes decide which answers count.

Not every answer is always needed: a **quorum** ([#279](https://github.com/agbossjs/agboss/issues/279)) counts them — `.joinQuorum({ min: 2, max: 3,
deadline: seconds(30) })` goes on with the counted answers, `.joinQuorumGroups({ deadline
}).onGroup([LegalAgent, CriticAgent], { priority: 1 }, toAgent(…)…)` with the first complete group (by
priority), each group on its own path. `@Arbiter` classes decide which answers count, attached with
`.arbitratedBy(X)` before the quorum (one arbiter per launch): by model, a criterion per target; by
code, `@Arbitrate(A, B)` methods (with `ArbiterChatModel` injected, code that asks its own model only
where it must).

A single answer a quorum may leave out is `optional(XDto)` — a step that requires it fails `agboss
check` with `[input.missing-on-path]`. At run time the quorum is decided as answers arrive: once `max`
answers are counted (or a group has won, or the quorum can no longer be reached) the other branches are
cancelled; the deadline runs on the application's `Clock`; not reached → `StepError.QuorumNotReached`
into `.onError(…)`; a failing arbiter is `StepError.Arbiter`, one past its `timeout`
`StepError.CodeTimeout`; both fail the launch.

`result.launches` and `onQuorumDecided` show each answer as counted, rejected (and by which arbiter),
surplus or cancelled, and the winning group; `agboss generate arbiter` writes a code arbiter for a
launch ([Wiki → Parallel](https://github.com/agbossjs/agboss/wiki/Parallel)).

### How do I run one AGBoss workflow as a step of another?

In AGBoss a whole workflow can be a step: `.toWorkflow(W)` runs an ordinary `@Workflow` of the
application as a child execution with its own id, steps and `maxSteps`, inside its parent's
checkpoint and budgets, and `.forEachItem(toWorkflow(W), …)` runs one child per item.

A whole **workflow is a step** too ([#263](https://github.com/agbossjs/agboss/issues/263)): `.toWorkflow(CompanyCheckWorkflow)` runs an ordinary
`@Workflow` of the application as a child — a component "start input → one of its finishes' outputs",
runnable and testable on its own. Its start is chosen by the class of what comes in (one start, else the
one taking the chain's current value; `[graph.no-matching-start]` / `[graph.ambiguous-start]`
otherwise), its scope starts with that input only, and its result is branched by class — `.toOneOf([…])`
over its `oneOf(CompanyScoreDto, CompanyRejectedDto)`, one case per finish output class.

`.forEachItem(toWorkflow(CompanyCheckWorkflow), { takeFirst: 50, maxConcurrency: 3 })` runs one child
per item, joined into `listOf(…)`; a child reached from two places has its own path
`onWorkflow(W).onError(…).toOneOf([…])`. At run time each child is an execution of its own — its id,
steps and `maxSteps`, no history — inside its parent's checkpoint and budgets; an uncaught failure of
its own fails the parent's step with `StepError.Child`, and `result.children` holds the nested records
([Wiki → Workflow-as-a-step](https://github.com/agbossjs/agboss/wiki/Workflow-as-a-step)).

### How does an AGBoss workflow launch itself (recursion)?

An AGBoss workflow may launch itself through a thunk of its own class, `() => Self`, and must
then set `executionLimits.maxDepth`. On the last level the framework, not the prompt, removes the
choices that would recurse again, so every recursive branch keeps a way out.

A workflow may **launch itself** ([#264](https://github.com/agbossjs/agboss/issues/264), [#1287](https://github.com/agbossjs/agboss/issues/1287)): a thunk of its own class stands for it in
`.toWorkflow(() => Self)`, `route(() => Self)` or `.forEachItem(toWorkflow(() => Self), { takeFirst:
maxItems })` — a topic too broad for one report researched subtopic by subtopic by the same workflow. A
recursive workflow sets `@Workflow({ executionLimits: { maxDepth: 3 } })`
(`[graph.recursion-without-depth]`); the root is at depth 1 (`executionContext.depth`, and each child
record's `depth`), so the last level is `depth === maxDepth`.

There the framework stops it, never the prompt: an agent's `oneOf` variant whose `.toOneOf([…])` branch
launches the workflow itself leaves its response schema, a model router does not see such a route, a
code router returning one fails with `StepError.RouterDecision` — so every such branch keeps a way out
(`[graph.recursion-without-exit]`); a launch decided by code past `maxDepth` does not start and fails
its step with `StepError.Child` caused by `LimitError.Depth` (`.onError(LimitError, …)` takes it). Only
direct recursion: a workflow launching one that launches it is `[graph.mutual-recursion]`.

The root's execution budget counts every level; each level has its own `maxSteps`; `agboss describe`
prints `recursive: maxDepth 3, on the last level: researcher-agent → TopicReportDto only`. A launch of
itself is typed like any child's: `typeof Self` carries the generated brand, so one project holds
recursive workflows with different finishes.

### How many executions of one AGBoss tree run at once?

All executions of one AGBoss tree, the root and its descendants, share one concurrency cap,
`@Workflow({ executionLimits: { maxConcurrency } })` of the root (default 10). A step
without a free slot waits in a queue; the cap is a throttle, never an error.

The whole tree shares one **concurrency cap** ([#264](https://github.com/agbossjs/agboss/issues/264)): `@Workflow({ executionLimits: { maxConcurrency: 6
} })` of the root (default 10) — how many executions of the tree, the root and all its descendants, work
on a step at once. A step without a free slot waits in a queue — a throttle, never an error; an
execution waiting at a join, for its child or paused holds no slot (an execution's parallel branches
share its one).

The queue serves a parent whose children have all finished first, then the deepest execution, every 10 s
of waiting counting as one level deeper (the application's `Clock`). A launch's `maxConcurrency` and the
cap both hold — the stricter wins; a child workflow's own smaller `maxConcurrency` limits its subtree (a
larger one is `[limits.child-concurrency-above-parent]`, a warning). Time in the queue does not count
toward a quorum's `deadline`.

The slots are in-process under the tree's lease: after a pause or a crash the next pass rebuilds the
queue from the unfinished tasks, and a failing branch (which aborts its siblings) empties it. A slot is
an execution, not model load — provider throughput is `rateLimitPolicy` ([Wiki → FinOps → Concurrency of
a tree](https://github.com/agbossjs/agboss/wiki/FinOps#concurrency-of-a-tree-264)).

### How do I run and inspect an AGBoss application from the CLI?

The `agboss` CLI from `@agboss/cli` works on the one application whose path the project's
`package.json` names. It writes the generated types (`agboss check`), runs a workflow (`chat`, `run`),
prints the application (`describe`), watches for changes (`dev`) and opens LangGraph Studio (`studio`).

The CLI works on the application whose path the project's `package.json` sets once —
`"agboss": { "application": "src/job-scout.application.ts" }` (or `--application <path>`). `npx agboss
check` writes `.agboss/types.d.ts` — what types the paths, each node's input and `app.execute`; a
generated project writes it on install too (`agboss check --sync-only`, its `postinstall`).

The snippets above are the job scout's, which lives in agbossjs/agboss-examples as
[`08-job-scout`](https://github.com/agbossjs/agboss-examples/tree/main/08-job-scout). The whole shape — DTOs, a service, a tool, an agent, a router, the workflow,
its application and its test — is the worked example in [`CLAUDE.md`](CLAUDE.md) → Architecture
(compiled and run by `make check`).

```bash
npx agboss chat                                 # the application's one start; with several: --start <name>
npx agboss run --start chat-workflow-start "my resume src/data/sample-resume.md"
npx agboss run --start <name> --input '<json>'  # a start taking a DTO: checked field by field first
npx agboss describe [--json]                    # the application: workflows, starts, children, implementations — no API key
npx agboss check                                # types, assembly, the worst case per start, the process variables it needs
npx agboss dev                                  # watch mode: types regenerated, problems printed on change
npx agboss studio                               # LangGraph Studio on every workflow — no studio.ts, no langgraph.json
npx agboss help                                 # every command, by group
```

`agboss dev` reruns `agboss check` in a short-lived process on every change of the application's
`src/` (debounced): `.agboss/types.d.ts` stays current and assembly problems show as you type.
`agboss studio [--profile <list>] [--port N]` builds every workflow of the application — the children
too — writes the Studio config into the git-ignored `.agboss/` (`studio.ts`, `langgraph.json`) and
starts LangGraph's dev server on it; a child workflow is drawn inside its parent (a subgraph,
`forEachItem(toWorkflow(…))` included), and a problem — assembly, a missing variable — stops it before the
server starts.

A command that runs one workflow (`chat`, `run`, `eval run`) takes
it by its start's full name, `--start chat-workflow-start` — optional when the application has one
start; with several and none given, or a name no start has, it stops with the list of starts (and a
`Did you mean "…"?`), running nothing.

Needs `OPENROUTER_API_KEY` in `.env` (the driver of the model provider reads it:
`OpenRouterDriver({ apiKey: secret("OPENROUTER_API_KEY") })`). Docs: [Wiki → Components](https://github.com/agbossjs/agboss/wiki/Components) ·
[Configuration](https://github.com/agbossjs/agboss/wiki/Configuration) · [Knowledge bases](https://github.com/agbossjs/agboss/wiki/Knowledge-bases) ·
[Profiles and comparisons](https://github.com/agbossjs/agboss/wiki/Profiles-and-comparisons).

## How do AI coding agents learn AGBoss in my project?

`@agboss/core` 0.1.4 ships its own guide for coding agents ([#305](https://github.com/agbossjs/agboss/issues/305)), written for the installed version:
`skills/agboss/` in the package holds `SKILL.md` and 14 references
([folder](packages/agboss/skills/agboss/references)), from composition and the flow DSL to tests,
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

### Which standalone examples does agbossjs/agboss-examples hold?

[agbossjs/agboss-examples](https://github.com/agbossjs/agboss-examples) holds self-contained,
CI-verified AGBoss applications that prove the compile-time and runtime guarantees: `npx agboss check`
and `npm test` run on every project, with `1 class = 1 file` component folders and `tests/` mirroring
`src/`. Each entry below links its folder, whose README states what it proves.

1. **[`01-hello-agboss`](https://github.com/agbossjs/agboss-examples/tree/main/01-hello-agboss)** — First-run starter, real async HTTP service DI (`PricingCatalogService` with `ExecutionContext.signal` + `step.idempotencyKey`), production HTTP server (`src/http/server.ts` with multi-tenant headers, `202 Accepted` on pauses, and `/health/live` + `/health/ready` probes), and `testWith` + `mockService`.
2. **[`02-path-scope-proof`](https://github.com/agbossjs/agboss-examples/tree/main/02-path-scope-proof)** — Side-by-side proof of 4 production graph bugs (`[input.missing-on-path]`, `[input.outdated-on-path]`, `[launch.branch-outdates-sibling]`, `[flow.uncompensated-action]`) that pass `tsc --noEmit` in raw LangGraph `Annotation.Root` (`langgraph-broken/`) and are caught before runtime by `agboss check` (`agboss-broken/` vs `agboss-fixed/`).
3. **[`03-support-refund-desk`](https://github.com/agbossjs/agboss-examples/tree/main/03-support-refund-desk)** — Support & refund desk proving reversible `@PiiPolicy` (`tokenize()`, `PiiError.Refused`), `@ToolInterceptor` (`reply`, `block`), `@InputGuardrail` (`DecidedBy.Code`), `@OutputGuardrail`, in-memory BM25/TF-IDF `@Rag` (`InMemoryKnowledgeIndexService` + `RefundPolicyRetriever`), `PolicyAwareCompaction`, and a 5-loop `@EvalSuite` with compact git-tracked `eval/baseline/main-baseline.json` and `agboss eval calibrate` (Cohen's $\kappa$).
4. **[`04-travel-booking-saga`](https://github.com/agbossjs/agboss-examples/tree/main/04-travel-booking-saga)** — Transactional multi-step saga (`compensateWith` / `committedBy`) across `payment-saga`, `budget-saga`, `quorum-saga` (`.inParallel([…]).arbitratedBy(…).joinQuorum({ min: 2, max: 2 })`), and `hitl-hold-saga` (`onPauseClosed()`, `PauseError.Closed`, SQLite WAL crash recovery, and HTTP `202 Accepted` pause adapter).
5. **[`05-cluster-work-stealing`](https://github.com/agbossjs/agboss-examples/tree/main/05-cluster-work-stealing)** — Multi-instance horizontal scaling with `ChildPlacement.AnyWorker`, `SqliteDriver`, a workflow that launches itself through a thunk (`() => Self`, `maxDepth: 2`), 30s SQLite leases & fencing (`ExecutionLeaseLostError`), `maxConcurrentSteps: 2` backpressure (`isBusy` / `isReady` of the `HealthReport`), `@HealthCheck`, and `ExecutionError.IncompatibleResume`.
6. **[`06-enterprise-agent-mesh`](https://github.com/agbossjs/agboss-examples/tree/main/06-enterprise-agent-mesh)** — 3-service mesh (`apps/1-order-gateway`, `apps/2-billing-a2a`, `apps/3-catalog-mcp`) over `@A2AAgent` / `@A2AEndpoint` and `@McpServer` / `@McpEndpoint`, Ed25519 mesh envelope (A2A message metadata / MCP `_meta`), the billing Agent Card tested and called by the official SDK client, `LimitError.MeshLoop` & `LimitError.Hops`, MCP `_meta.callId` deduplication via `SqliteMeshRequestRepository`, and `agboss check --against` Blast Radius.
7. **[`07-langgraph-migration`](https://github.com/agbossjs/agboss-examples/tree/main/07-langgraph-migration)** — Side-by-side comparison of raw `@langchain/langgraph` (`before-langgraph/support.graph.ts` with 15-field `Annotation.Root` God State, string-keyed `addConditionalEdges`, unbounded `Send()`, dynamic prompt interpolation) vs AGBoss (`after-agboss/src/` + `after-agboss/tests/` with 10 narrow DTO classes, `@Router`, bounded `.forEachItem(…, { maxConcurrency, takeFirst })`, `@Action`, `@Channel`, and `agboss check`).
8. **[`08-job-scout`](https://github.com/agbossjs/agboss-examples/tree/main/08-job-scout)** — the job scout the snippets above come from (in this repository until [#489](https://github.com/agbossjs/agboss/issues/489)): resume → proposed search brief → Greenhouse jobs ranked by Jev — typed child workflows, per-item launches, a quorum and a budget on a real multi-step agent; its `check`, `test` and `demo` scripts run offline at $0 against the published `@agboss/core`, `demo:live` with `OPENROUTER_API_KEY`.
9. **[`09-review-loop-and-routing`](https://github.com/agbossjs/agboss-examples/tree/main/09-review-loop-and-routing)** — one credit application routed by a `DecidedBy.Code` router (0 calls, $0) and a `DecidedBy.Model` router onto the same routes, `[router.routes-mismatch]` on a missing route, and a critique ↔ editor loop bounded by `maxVisits` and `historyOf(CreditMemoDto, { maxPrevious: 2 })`.
10. **[`10-quorum-groups-and-replies`](https://github.com/agbossjs/agboss-examples/tree/main/10-quorum-groups-and-replies)** — four parallel reviews in two `.joinQuorumGroups(…)` groups behind one hybrid `@Arbiter` per launch (`.arbitratedBy(…)`: code first, its own decision model only when code rejects) with recorded `BranchVerdict`s, `StepError.QuorumNotReached` on a deadline, and a free-text approval read by a `@ChannelInterpreter`.
11. **[`11-safe-payments`](https://github.com/agbossjs/agboss-examples/tree/main/11-safe-payments)** — every payment race of the Payments taxonomy done wrong and done right against a stub gateway: a lost answer, a crash, a zombie, two executions, a duplicated webhook, a refund retried — one charge and one refund.
12. **[`12-payment-gateways`](https://github.com/agbossjs/agboss-examples/tree/main/12-payment-gateways)** — the Payments contract on ten gateways, a verdict per gateway from its own docs, and the wiring of each supported one on its official SDK against a stub of its documented behaviour.
13. **[`13-rag-reranking`](https://github.com/agbossjs/agboss-examples/tree/main/13-rag-reranking)** — a knowledge base reranked before the agent reads it: Cohere Rerank on its official SDK behind a code `@RagReranker`, its cost in the budgets, a fallback to the retriever's order on a 503.
14. **[`14-kubernetes-postgres-scaling`](https://github.com/agbossjs/agboss-examples/tree/main/14-kubernetes-postgres-scaling)** — workers an autoscaler scales on queued work: the core's OpenTelemetry metrics through the Prometheus exporter, KEDA and HPA configs, `terminationGracePeriodSeconds` matched to `app.close({ timeout })`.
15. **[`15-mongo-redis`](https://github.com/agbossjs/agboss-examples/tree/main/15-mongo-redis)** — durable records on a MongoDB replica set (`MongoDriver` of `@agboss/mongodb`) and coordination on Redis (`RedisDriver` of `@agboss/redis`): leases, the child queue and the rate limits.
16. **[`16-browser-playwright`](https://github.com/agbossjs/agboss-examples/tree/main/16-browser-playwright)** — a browser an agent can use and cannot misuse, plugged in two ways.
17. **[`17-browser-bot-bypass`](https://github.com/agbossjs/agboss-examples/tree/main/17-browser-bot-bypass)** — a real Chrome behind an allowlist, tested without Chrome.

### What does the in-repository AGBoss example show?

The AGBoss repository keeps one example of its own, `examples/flow-patterns`: the flow's patterns
with scripted tests only, so it runs with no model key. Its folders show a review loop, a code router
beside a model router, parallel launches in waves and a workflow that researches its subtopics itself.

[`examples/flow-patterns`](examples/flow-patterns) — the flow's patterns with scripted tests only
(no model key): `src/offer/` a review loop (`onAgent(ReviewerAgent).toOneOf([…])`,
a branch that reads `ChangesRequestedDto`, `.onError(LimitError.Visits, …)`), `src/credit/` a code
router (`DecidedBy.Code`, `route(input)` through `deps`) beside a model router, `src/review/`
parallel launches in waves (a reviewer per section, then a critic beside two fact checker copies),
`src/topic/` a workflow that researches its subtopics itself (`() => TopicResearchWorkflow`, `maxDepth`, [#264](https://github.com/agbossjs/agboss/issues/264)).
Point the CLI at it:

```bash
cd examples/flow-patterns && npx agboss describe   # every workflow of its application
```

More: [`08-job-scout`](https://github.com/agbossjs/agboss-examples/tree/main/08-job-scout) · [Wiki → Example](https://github.com/agbossjs/agboss/wiki/Example).

## Which entry points does @agboss/core 0.1.4 export?

`@agboss/core` 0.1.4 has one root entry, the authoring API, and subpath entries that keep integrations
focused; `@agboss/cli` is its dev and CI companion. The list follows the `exports` map of the package's
[`package.json`](packages/agboss/package.json), and every entry's public surface is recorded in
[`packages/agboss/api/`](packages/agboss/api) (`npm run api:update` after an intended API change).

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
`@agboss/core/testing` ([the moves](packages/agboss-cli/src/migrate/moves.ts)).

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

## How does an AGBoss application read its settings (environments)?

An AGBoss application reads its own settings in one place, a `defineEnv` declaration next to
the application. It names each process variable once, as an `env(…)` or `secret(…)` reference read
when the application starts; components inject the resolved values, and a profile sets the values per
deployment.

### How do I declare the variables with defineEnv?

The application's own settings are read in one place: `defineEnv` ([#1324](https://github.com/agbossjs/agboss/issues/1324)), in a file next to the
application. It names the process variables the application reads, once — each an `env(…)` or a
`secret(…)` reference — and is itself the dependency token a component injects:

```ts file=src/audit/audit.env.ts
// audit.env.ts — the process variables the application reads: references, no values
import { defineEnv, env, secret } from "@agboss/core";

export const auditEnv = defineEnv({
  auditUrl: env("AUDIT_URL"), // a process variable, read when the app starts
  databaseUrl: secret("DATABASE_URL"), // a Secret: no default
  port: env.integer("PORT", { default: 8080 }),
  debug: env.boolean("DEBUG", { default: false }), // true / false / 1 / 0
});
```

<!-- snippet-context
import { Application, Workflow, WorkflowStart, onStart, WorkflowFinish, Ttl } from "@agboss/core";
import { days } from "@agboss/core/units";
import { WorkflowFinishTextDto, WorkflowStartTextDto } from "@agboss/core/dto";
import { Budget, BudgetScope, BudgetPeriod, type BudgetHandler } from "@agboss/core";
import { usd, type Usd } from "@agboss/core/units";
@WorkflowStart({ name: "audit-workflow-start", description: "A request", input: WorkflowStartTextDto })
export class AuditWorkflowStart {}
@WorkflowFinish({ name: "audit-workflow-finish", description: "The answer", output: WorkflowStartTextDto })
export class AuditWorkflowFinish {}
@Workflow({
  name: "audit-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(AuditWorkflowStart)
      .toFinish(AuditWorkflowFinish),
  ],
})
export class AuditWorkflow {}
@Budget({ name: "audit-execution-budget", scope: BudgetScope.Execution })
export class AuditExecutionBudget implements BudgetHandler {
  maxSpend(): Usd {
    return usd(0.1);
  }
}
@Budget({ name: "audit-tenant-daily-budget", scope: BudgetScope.Tenant, period: BudgetPeriod.Day })
export class AuditTenantDailyBudget implements BudgetHandler {
  maxSpend(): Usd {
    return usd(1);
  }
}
@Budget({ name: "audit-application-daily-budget", scope: BudgetScope.Application, period: BudgetPeriod.Day })
export class AuditApplicationDailyBudget implements BudgetHandler {
  maxSpend(): Usd {
    return usd(5);
  }
}
// @snippet
-->

```ts file=src/audit/audit.application.ts
@Application({
  name: "audit-application",
  version: "1.0.0",
  workflows: [AuditWorkflow],
  budgets: [AuditApplicationDailyBudget, AuditTenantDailyBudget, AuditExecutionBudget],
})
export class AuditApplication {}
```

- **Components read the resolved values** with `deps: [auditEnv]`, typed `InferEnv<typeof auditEnv>`:
  every missing or unparsable variable is reported at once when the application starts, never one
  by one in a request — never `process.env` (`agboss/no-process-env` is a lint rule). A secret is a
  `Secret`; in a test, `testApp.get(auditEnv)` gives what the components got:

```ts file=src/audit/services/audit-store.service.ts
import { Injectable, type InferEnv } from "@agboss/core";
import { auditEnv } from "../audit.env.js";

@Injectable({ deps: [auditEnv] })
export class AuditStoreService {
  constructor(private readonly settings: InferEnv<typeof auditEnv>) {}

  connectionString(): string {
    return this.settings.databaseUrl.reveal(); // the only way to the value
  }
}
```

- **Values per deployment are a profile**, not a file of their own kind: `src/config/<name>.config.ts`
  next to the application file sets them with `configureEnv`, and the selection is
  `createApp(Application, { profile: "prod" })` (`"prod,economy"` or a list layer left to right), the
  CLI's `--profile`, and `test` for `testWith(Application)` — a test never reaches dev's addresses
  by accident. A key a profile leaves out is read from the process. See Wiki → Configuration:

```ts file=src/audit/config/dev.config.ts
import { configureEnv, defineConfig } from "@agboss/core";
import { auditEnv } from "../audit.env.js";

export default defineConfig({
  env: configureEnv(auditEnv, { auditUrl: "http://localhost:4000", port: 8080, debug: true }),
});
```

- A test overrides a few: `testWith(Application, { env: configureEnv(auditEnv, { auditUrl:
"http://audit.test" }) })` — the option takes only `configureEnv` overrides (one or a list); the
  process-variable map is `processEnv`.
- **Errors** are `ConfigError.Environment` (`config.environment`), every problem at once, the
  message naming the rule, the variable and the key, never a value:
  `[environment.missing-variable] DATABASE_URL is not set (databaseUrl)`,
  `[environment.invalid-value] PORT is not an integer (port)`.
- A `Secret` prints as `***` everywhere it could be printed — logs, traces, JSON, `agboss describe`,
  error messages; only `.reveal()` gives the value. A secret comes from a process variable (in
  Cloud Run a Secret Manager secret is bound to the variable at deploy,
  `--set-secrets=DATABASE_URL=database-url:3`), or from a cloud secret store when a profile
  (`configureSecrets`) or `secret.from(…)` binds it to one; no vendor SDK is used.
- `agboss check` validates the application without running anything, creating every component the
  start creates on placeholders for the variables nothing sets (it needs no variable and no key), and
  lists the process variables the `defineEnv` references need — names only, each `value` or `secret`,
  `optional` or `has a default` when unset is fine, never a value and never whether the process
  sets it (the list for `--set-env-vars` / `--set-secrets` at deploy, [#268](https://github.com/agbossjs/agboss/issues/268)). `agboss gate check` fails on a
  required one that is unset (a secret's only together with `--models`).
- Dev / prod parity (12-factor): the same `providers` — the same implementations and code — in
  every profile; only values differ.
- Model provider keys are references of the driver ([#1313](https://github.com/agbossjs/agboss/issues/1313)): a driver reads its own settings —
  `OpenRouterDriver({ apiKey: secret("OPENROUTER_API_KEY"), baseUrl: env("OPENROUTER_BASE_URL",
{ default: "https://openrouter.ai/api/v1" }) })` — from the process when the application starts. A
  missing key fails the start of an app that calls the provider, naming the variable, never a value;
  `agboss check` reads the shape and writes the types without one (`agboss gate check <trigger> --models` demands it). The same holds
  for the storage's keys (`piiSecret`, `idempotencySecret`) and its driver's connection. A test app
  scripts or replays its models and needs none.
- `env.optional("X")` (`env.integer.optional`, `env.boolean.optional`) reads a variable that may be
  unset — `undefined` then; a set value is still checked, and `agboss check` marks it `optional`
  ([#266](https://github.com/agbossjs/agboss/issues/266) S90).

## How do AGBoss quality gates (judges) check an agent's reply?

AGBoss quality gates are `@Judge` classes listed in an agent's `judges`: each judge checks the
agent's validated answer, by code at no cost or through its own model, and a failed verdict sends the
agent back to retry, up to its `maxRetries`, then fails the step with `StepError.QualityGate`. A judge's model spend is in the run's cost report under
`judge:<name>`.

`@Agent({ judges: [AnswerGroundedJudge], executionLimits: { maxRetries: 1 } })` runs every judge on the
agent's reply. A judge is a `@Judge({ output, deps })` class with a `judge(input)` method (sync or
async); the container creates it with its `deps`. One that injects `JudgeChatModel` (`deps:
[JudgeChatModel]`) calls its **own** model through the model gateway, so its spend is in the run's cost
report (`judge:<name>`, category `review`); one that does not is decided by code, at `$0`.

A judge sees the agent's answer **as its DTO** ([#262](https://github.com/agbossjs/agboss/issues/262) S115): `output` names what it judges, in every
shape an agent's `output` has — a DTO class, `oneOf(A, B)` (the output is `A | B`), `listOf(XDto)` (a
`readonly XDto[]`) or `PlainTextDto` for a text agent (`{ text }`) — and `judge({ output, task,
attempt })` gets the validated answer object, never a serialized string: an instance of the class it
validated as, the class of the answer tool the agent used, never guessed from the answer's shape.

For a `oneOf(A, B)` judge `input.output instanceof A` narrows `output` to `A`; a `listOf(A, B)` judge reads `output: readonly (A | B)[]` — each item an
instance of its class (`item instanceof A`).

An agent whose `output` its judge does not judge fails assembly with `[judge.wrong-output]`: a text
agent with a DTO judge, a DTO agent with another class, a `oneOf` variant the judge does not cover, a
list agent with a judge of one value or the other way round. A verdict is built with
`JudgeVerdict.passed({ metrics? })` or `JudgeVerdict.failed(reason, { metrics? })` — the only way; a
failed verdict's `reason` goes back to the agent for its retry, and once `maxRetries` retries are spent
the run throws `StepError.QualityGate` (`code: "step.agent.quality-gate"`, `rejections: [{ judge, reason
}]`).

A judge model left out is its provider's default role; a model named as an empty string fails assembly
(`[judge.no-model]`).

A judge that only asks its model needs no code: an empty class with a `prompt` (a `.prompt.md` file next
to it, or `inline(…)`) and an optional `threshold` in `(0, 1]` is a **declarative judge**. Its model answers
one structured verdict — `{ passed, reason }`, or with a `threshold` `{ score, reason }` that passes at
`score >= threshold` — and an answer that is no verdict fails the agent closed. The budgets are checked before
each of its model calls, and in tests it passes unless scripted.

A judge's model comes through the constructor (`deps: [JudgeChatModel]`): a chat model
(`judgeModel.invoke(...)`) or a **decision model** (`judgeModel.decide({ state, questions })`) — every
model of OpenRouter's Decisions API: `typesafe/jev-1.13`, `openai/gpt-6-luna-decisions`,
`perplexity/pplx-decider-v1(.1)-27b`, `cloudflare/clef(-flash|-omni)`, `upstage/solar-decide`,
`inception/mercury-decide` (`DECISION_MODELS`; a provider with a `DecisionsDriver` serves them).
Questions come from `Decision.boolean` (yes/no → `probability` = P(yes)), `Decision.choice` (→ `choice`,
`probabilities`, `confidence`) and `Decision.score` (levels lowest first → `level` = the level's
index, `score` = the provider's fractional level);
the answers are typed by them. `state` is a text, a JSON object, or text and media parts: `Decision.image(dataUrl)`,
`Decision.audio(dataUrl)` (sent as `input_audio`, raw base64 and the media type's format),
`Decision.video(dataUrl)` (`video_url`) and `Decision.file(dataUrl, filename)` (`file`) — base64 data
URLs only, never an address. **The provider decides the limits.** The language limits no question count,
no image, audio or video count, size, duration or media type, and splits nothing into several calls: the
request goes as asked. What the provider refuses (a 400, 413 or 422: too many questions, a clip too
long, a format it does not take) is `DecisionError.InvalidRequest` (`model.decision.invalid-request`) with the
provider's status (`details.status`) and its own words; what it echoes of your state and the key are
left out of the message. Only the structure is checked before the call: at least one question, at
least 2 options or levels, a valid data URL. An answer that does not fit its question fails with
`model.decision.invalid-response`.

Under a `@PiiPolicy` PII reads text, never bytes: an audio, a video, a file and an image of a kind other
than png, jpeg or webp cannot be masked, so a decision's state holding one is refused before the call
(`DecisionError.InvalidRequest`), fail closed. They reach a decision model only through
`PiiFileAction.AllowOriginal` on the file view: the pieces of the agent's files that a view with
`FileView.Original` (every applying policy saying `AllowOriginal`) already let through; media your code
puts in the state is refused, and so is a media-typed part of any shape other than the framework's own wire
shape (an address, a `file_id`, an extra key). Each media part sent unmasked to a decision model under a
policy is recorded, at the send, on the judge's verdict (`judgeVerdicts[].media`) or the model guardrail's
decision (`guardrailDecisions[].media`) in the step's record: media type, provider, model and caller; never
bytes or file names. One record per provider and model the request is sent to (a fallback hop is its own),
a failure after the send keeps it (a judge's or guardrail's call that fails carries a record marked
`isCallFailure`, with the media: not a verdict, and a guardrail's has no probability), and the retries inside one provider are one send: one record covers them. A redacted copy is not
counted as unmasked, nor are the png, jpeg and webp images PII exempts. A file's name is masked like any
text the model reads. Known limits: a model router keeps no such record; a tool's `DecisionModel.decide`
refuses media only while the agent's reading is active. Without a policy nothing changes.

`decide` on a chat model or `invoke` on a decision model throws
`ConfigError.ModelKind` (`config.model-kind`).

<!-- snippet-context
import { InjectionToken } from "@agboss/core";
import { List, Text } from "@agboss/core/dto";
export class JobDto {
  @Text({ prompt: "the job's title" })
  title!: string;

  @Text({ prompt: "where the job is posted" })
  url!: string;
}
export class JobReportDto {
  @List(JobDto, { prompt: "the jobs found" })
  jobs!: JobDto[];
}
interface JobSearch {
  exists(url: string): Promise<boolean>;
  lastResults(): readonly string[];
}
const JOB_SEARCH = new InjectionToken<JobSearch>("JOB_SEARCH");
-->

```ts
import {
  Decision,
  Judge,
  JudgeDecisionModel,
  JudgeVerdict,
  type JudgeHandler,
  type JudgeInput,
} from "@agboss/core";

@Judge({
  maxModelCalls: 4,
  name: "answer-grounded-judge",
  model: "openai/gpt-6-luna-decisions",
  output: JobReportDto, // what it judges: the agent's output, as its DTO
  deps: [JudgeDecisionModel, JOB_SEARCH],
})
export class AnswerGroundedJudge implements JudgeHandler<JobReportDto> {
  constructor(
    private readonly judgeModel: JudgeDecisionModel,
    private readonly jobSearch: JobSearch,
  ) {}

  async judge({ output, task }: JudgeInput<JobReportDto>): Promise<JudgeVerdict> {
    const [first] = output.jobs;
    if (first === undefined || !(await this.jobSearch.exists(first.url))) {
      return JudgeVerdict.failed("the first job does not exist");
    }
    const a = await this.judgeModel.decide({
      state: { task, jobs: output.jobs.map((job) => job.title), results: this.jobSearch.lastResults() },
      questions: {
        grounded: Decision.boolean("Every job of the report appears in the results"),
        tone: Decision.choice("Tone of the report", {
          neutral: "Plain, factual",
          pushy: "Sells or pressures",
        }),
        quality: Decision.score("Overall usefulness", ["useless", "partial", "complete"]),
      },
    });
    // a.grounded.probability: number; a.tone.choice: "neutral" | "pushy"; a.quality.level: number (0, 1 or 2)
    return a.grounded.probability > 0.7 && a.tone.choice === "neutral"
      ? JudgeVerdict.passed({ metrics: { quality: a.quality.score } })
      : JudgeVerdict.failed("Only report jobs from the search results, neutrally.");
  }
}
```

In tests, script a chat judge like an agent — `mockModel(Judge).thenReturn(replyWith("PASS"))` — and a
decision judge with its answers by question id (an option, P(yes), a level's index or text):
`mockModel(AnswerGroundedJudge).thenReturn(decideWith({ grounded: 0.9, tone: "neutral", quality: 2 }, { cost: usd(0.0002) }))`;
on its own, `testUnit(AnswerGroundedJudge, …)({ output, task, attempt })` takes `output` as a
plain object of its DTO, typed by the judge — another shape does not compile.

<!-- snippet-context
import { Integer, Text } from "@agboss/core/dto";
export class OfferDto {
  @Integer({ prompt: "the salary offered" })
  salary!: number;
}
export class RefusalDto {
  @Text({ prompt: "why the candidate is refused" })
  why!: string;
}
-->

```ts
import { Judge, JudgeChatModel, JudgeVerdict, type JudgeHandler, type JudgeInput } from "@agboss/core";
import { oneOf } from "@agboss/core";

@Judge({ name: "fair-decision-judge", model: "typesafe/jev-1.13", output: oneOf(OfferDto, RefusalDto), deps: [JudgeChatModel], maxModelCalls: 4 })
export class FairDecisionJudge implements JudgeHandler<OfferDto | RefusalDto> {
  judge(input: JudgeInput<OfferDto | RefusalDto>): Promise<JudgeVerdict> {
    if (input.output instanceof OfferDto) {
      // the agent answered through OfferDto's answer tool: input.output is an OfferDto
      return Promise.resolve(
        input.output.salary > 0
          ? JudgeVerdict.passed()
          : JudgeVerdict.failed("an offer pays something"),
      );
    }
    // input.output is a RefusalDto
    return Promise.resolve(
      input.output.why.trim() === ""
        ? JudgeVerdict.failed("a refusal says why")
        : JudgeVerdict.passed(),
    );
  }
}
```

Routers and guardrails work on any decision model too (`@Router({ model: "openai/gpt-6-luna-decisions" })`):
one choice question over the routes, options sorted so declaration order never changes the request.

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
real container, fresh stores in memory whatever it lists (`storage: "listed"` runs on its own), models by script, MCP servers stubbed, the network blocked, a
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

## How do AGBoss components read the execution, pause and report what happens?

Every AGBoss component reads the execution it runs in through `ExecutionContext`, injected by
its constructor. This section covers that context, thread ownership, pauses for a person's answer
and their deadlines, streaming, fenced writes, recovery, health checks, observers and the
framework's log.

### What does ExecutionContext give a component?

An AGBoss component reads the execution it runs in through an injected `ExecutionContext`: read-only data for the current execution and step, safe in a shared component and in parallel branches. One execution keeps one id across its events, record, trace and result, also after a resume.

Every component reads the execution it runs in through its constructor ([#280](https://github.com/agbossjs/agboss/issues/280)): `deps:
[ExecutionContext]`, a parameter named `executionContext` — tools, actions, judges and services alike;
there is no `ctx` parameter. It is data only and read-only, and every read gives the current execution
and step (one frame per node visit and per tool call), so it is safe in a component (one instance for
the app) and in parallel branches. One execution has one id: its observer events (`event.executionId`),
`executionContext.executionId`, its record, its trace and its result (`ExecutionOutput.executionId`)
carry the same one, also after a resume.

What a node reads comes in its input — for a model, its input message (each `input` field as `### field
(from producer)`), never through `{{input.…}}` in its instructions (`[prompt.input-in-instructions]`);
the context carries no input and no metadata.

<!-- snippet-context
import { ExecutionContext, Tool } from "@agboss/core";
import { Text } from "@agboss/core/dto";
export class OrderQuery {
  @Text({ prompt: "the order id" })
  orderId!: string;
}
@Tool({
  name: "pay-order-tool",
  description: "Pays the order",
  effect: "at-least-once", reason: "the payment keys on the step's idempotency key, so a repeat is one payment",
  input: OrderQuery,
  output: OrderQuery,
  deps: [ExecutionContext],
})
export class PayOrder {
  constructor(private readonly executionContext: ExecutionContext) {}
// @snippet
}
-->

```ts
execute(query: OrderQuery): Promise<OrderQuery> {
  const { executionContext } = this;
  executionContext.executionId; // unique per execution, the same after a resume (= ExecutionOutput.executionId)
  executionContext.threadId; // the conversation (ExecutionOutput.threadId)
  executionContext.ownerId; // from execute(…, { ownerId }): who the thread belongs to
  executionContext.tenant.tenantId; // the organization, "default" when none is passed
  executionContext.tenant.application.name; // the application level, through the tenant
  executionContext.signal; // aborted by app.cancel(threadId) or the caller's signal
  executionContext.workflow; // { type, name, version, startedVersion, configHash }
  executionContext.step.idempotencyKey; // `${executionId}:${nodeId}:${visitNumber}[:${itemIndex}][:${callId}]`
  executionContext.step.callId; // the tool call's id (undefined outside a tool call)
  return Promise.resolve(query);
}
```

Read outside an execution (in a constructor at start) or after its step ended (a forgotten promise),
the context throws `ExecutionContextUnavailableError` (`context.unavailable`) — never `undefined`.

<!-- snippet-context
import type { App } from "@agboss/core";
import { ChatWorkflowStart } from "./src/job-scout.workflow.js";
declare const app: App;
declare const threadId: string;
declare const userId: string;
declare const signal: AbortSignal;
-->

```ts
await app.execute(
  ChatWorkflowStart,
  { text: "Find me a backend job" },
  { threadId, ownerId: userId, signal, tenant: { tenantId: "acme" } },
);
const { cancelled } = await app.cancel(threadId, { tenantId: "acme", ownerId: userId });
```

### Who owns an AGBoss thread?

An AGBoss thread belongs to its tenant and, when created with an `ownerId`, to that owner: a call from another owner or tenant is refused before anything runs or is read. A caller may bring its own thread id, such as an order number, and `execute` creates that thread.

A thread created with an `ownerId` belongs to it: `execute` on that thread, `resume` and `cancel` with
another owner (or none) throw `ExecutionError.ThreadOwnerMismatch` (`execution.thread-owner-mismatch`)
before anything runs or is read. A thread belongs to its tenant too ([#261](https://github.com/agbossjs/agboss/issues/261)): its key is `tenantId` +
`threadId`, so another tenant's thread does not exist for the caller. `execute` with a `threadId` the
tenant does not have yet creates that thread — the caller's own, idempotent id (an order number, a
ticket), bound to its `ownerId`; the same id in another tenant is another thread ([#262](https://github.com/agbossjs/agboss/issues/262) Q4).

An id that cannot be one (empty, over 200 characters, a control character) is
`ExecutionError.InvalidThreadId` (`execution.invalid-thread-id`); `cancel` of a thread the tenant does
not have is `ExecutionError.UnknownThread`. `resume` and `cancel` take the tenant by its id (omitted →
`"default"`), and a resumed execution runs on the context values it started with.

With nothing declared `tenant: { tenantId?, weight? }` is all there is (`weight`, a whole number from 1 to 1000,
default 1, is the tenant's share for [#266](https://github.com/agbossjs/agboss/issues/266)'s `TenantWeighted`); an application that declares
`@Application({ tenantContext: ShopTenantContext, executionContext: ShopExecutionContext })` — its own
subclasses with DTO field decorators, identity only, never secrets — gets their values typed per start
(`tenant: ContextValues<ShopTenantContext>`, `execution: …`), checked before the first step (invalid →
`validation.dto-invalid`, an `onExecutionRejected`, the field named, never the value) and frozen.

Tool arguments a channel shows (and `ExecutionOutput.pending[i].input`) have the input DTO's `sensitive`
fields through their action (`mask(part)` as written, a token or a kind as `<field>`, [#120](https://github.com/agbossjs/agboss/issues/120)); the tool
itself still gets them whole.

### How does an AGBoss execution pause for answers?

An AGBoss execution pauses when a channel waits for a person's answer, and it may wait for several answers at once, one per pause, in parallel branches too. Each pause is answered by its id with `app.resume({ pauseId, decision })`, and the execution goes on once nothing else is waiting.

**Pauses ([#267](https://github.com/agbossjs/agboss/issues/267)).** An execution may wait for several answers at once — one per tool call whose channel
replied `ChannelOutcome.awaitReply()`, in parallel branches too: a paused branch does not stop its
siblings, the execution pauses only when nothing else can move, and `result.pending` lists every waiting
pause (`PendingPause`: `kind`, `respondent`, `target`, `step`, `channel?`, `itemIndex`,
`childExecutionId`, the `input` asked with — and a `toolCall` — read after narrowing on `kind`).

A pause is answered by its id, never by its thread — `app.resume({ pauseId, decision }, options)` —
found by `(tenantId, pauseId)` anywhere in the tree (unknown, or another tenant's →
`PauseError.UnknownPause`, `pause.unknown-pause`); with other pauses left the execution pauses again with the
rest; the result carries `threadId` and `executionId`.

Who may answer is the pause target's `respondent`: a `PauseRespondent.Owner` pause lists its `pauseId`
in `result.pending` and is resumed with the thread's `ownerId` (another →
`ExecutionError.ThreadOwnerMismatch`); a `PauseRespondent.Delegate` pause's id is the right to answer it
— only its channel got it (`ask.pauseId`), `result.pending` leaves it out — and it is resumed with `{
actor: "manager-17" }`, recorded on the pause and in `onExecutionResume`; the other credential (or an
empty `actor`) is `PauseError.PermissionDenied` (`pause.permission-denied`). A pause that names assignees
is answered by one of them only ([Wiki → Pauses](https://github.com/agbossjs/agboss/wiki/Pauses)).

The decision is validated before it is recorded — a `ToolCallApprovalDecisionDto` (`approved`,
`reason?`, `overrideInput?` only with `approved: true`, checked by the tool's input), else
`ValidationError.DtoInvalid` and the pause keeps waiting:

<!-- snippet-context
import type { App } from "@agboss/core";
declare const app: App;
declare const replyKey: string;
-->

```ts
// a webhook: the finance manager pressed "Approve" on the message whose reply key is the pauseId
const result = await app.resume(
  { pauseId: replyKey, decision: { approved: true } },
  { tenantId: "acme", actor: { id: "manager-17" } },
);
```

### How does a free-text reply answer a pause?

An AGBoss pause can be answered with a person's own words: `app.resume({ pauseId, reply })` passes the text, and the target's `@ChannelInterpreter`, by model or by code, reads it into the answer the target expects. A reply it cannot read leaves the pause pending with `PauseError.UninterpretableReply`.

**Free-text replies ([#267](https://github.com/agbossjs/agboss/issues/267) PR 3).** A webhook that only has the person's words passes them as they are —
`app.resume({ pauseId, reply }, options)`, exactly one of `decision` or a non-empty `reply` — and the
pause's target reads them with its `@ChannelInterpreter` (`channelInterpreter` on the `@ToolApproval` /
`@ExternalTask`, one interpreter per target: `[channel.shared-interpreter]`). The interpreter gets the
pause's original question and the reply (`{ ask, reply }`); what it gives is validated like a decision.

An interpreter with a `prompt` (and a `model`) is a **model interpreter** — a chat model answers through
one answer tool, its `prompt` its instructions, the question and the reply in the input message. For a
tool approval the model may be a decision model (Jev, [#267](https://github.com/agbossjs/agboss/issues/267) S124): it reads approve / refuse only — one
`Decision.boolean("approved")`, approved when P(yes) > 0.5, the answer `{ approved }` with no `reason`
and no `overrideInput`; a question role ([#659](https://github.com/agbossjs/agboss/issues/659)), whose answer needs more than a yes / no, cannot name one
(`[channel-interpreter.decision-model]`).

Either model's call goes through the provider its `modelProvider` cascade names, is checked against the
tree's budgets first, counted in their ledger at once and in the execution's spend when the step takes
the answer, and traced (`channel-interpreter:<name>`). A **code interpreter** has no `prompt` and no
`model` — the class's `interpret(input)` (`implements ChannelInterpreterHandler<Self>`, `deps` like any
component), created by the container, returns its outcome ([#267](https://github.com/agbossjs/agboss/issues/267) S124):
`ChannelInterpretation.understood(decision)` — validated like any decision — or
`ChannelInterpretation.notUnderstood(reason)` for a reply it cannot read (a plain object does not
compile); a `throw` is for an unexpected crash only.

Either kind reads in the pause's execution frame — its `ExecutionContext` has the tenant, the owner and
the waiting step, and the rate limits see the tenant. A model interpreter reads the question and the
reply through the application's and the workflow's PII policies, like an agent: its answer is revealed
before it is validated, a token no map knows is a decline, a block rule throws `PiiError.Refused`.

A reply nobody can read — not understood, a model that gives no answer, an answer the role rejects, a
crash — throws `PauseError.UninterpretableReply` (`pause.uninterpretable-reply`; `reason` says why,
`cause` is the error behind it, if any) and the pause stays pending, so the webhook can ask again or
answer with a `decision`; a `reply` for a role without an interpreter is
`PauseError.ChannelInterpreterMissing` (`pause.channel-interpreter-missing`), the pause untouched.

<!-- snippet-context
import { PauseRespondent, ChannelInterpreter, type App, ToolApproval } from "@agboss/core";
import { Text } from "@agboss/core/dto";
declare const app: App;
declare const replyKey: string;
export class RefundCardInputDto {
  @Text() orderId!: string;
}
-->

```ts
import { inline } from "@agboss/core";
import { hours } from "@agboss/core/units";
@ChannelInterpreter({
  name: "refund-channel-interpreter",
  description: "Turns a manager's free-text reply into a refund decision",
  model: "moonshotai/kimi-k2.6", // a prompt and a model: a chat model reads the reply
  prompt: inline("The manager answered a refund approval in free text. Decide approve / reject."),
})
export class RefundReplyInterpreter {}

@ToolApproval({
  name: "refund-tool-approval",
  description: "Approves card refunds",
  respondent: PauseRespondent.Delegate,
  timeout: hours(24),
  channelInterpreter: RefundReplyInterpreter,
})
export class RefundToolApproval {}

// a webhook passes the text as it came
await app.resume(
  { pauseId: replyKey, reply: "ok, refund it" },
  { tenantId: "acme", actor: { id: "manager-17" } },
);
```

<!-- snippet-context
import { PauseRespondent, ChannelInterpreter, ToolApproval } from "@agboss/core";
import { Text } from "@agboss/core/dto";
import { DecisionsDriver, ModelProvider } from "@agboss/core/models";
import { secret } from "@agboss/core";
import { seconds } from "@agboss/core/units";
@ModelProvider({ driver: DecisionsDriver({ apiKey: secret("OPENROUTER_API_KEY"), baseUrl: "https://openrouter.ai/api/v1" }), timeout: seconds(30)})
export class DecisionsModelProvider {}
export class DepositReturnDto {
  @Text() leaseId!: string;
}
-->

```ts
import { inline } from "@agboss/core";
import { hours } from "@agboss/core/units";
// approve / refuse on a decision model: one Decision.boolean("approved") — no reason, no overrideInput
@ChannelInterpreter({
  name: "deposit-channel-interpreter",
  description: "Reads whether a clerk's reply approves a deposit return",
  model: "typesafe/jev-1.13",
  modelProvider: DecisionsModelProvider, // a decision model: its provider's driver is DecisionsDriver
  prompt: inline("The clerk answered a deposit return."),
})
export class DepositReplyInterpreter {}

@ToolApproval({
  name: "deposit-tool-approval",
  description: "A clerk approves deposit returns",
  respondent: PauseRespondent.Delegate,
  timeout: hours(24),
  channelInterpreter: DepositReplyInterpreter,
})
export class DepositToolApproval {}
```

A code interpreter returns its outcome: `ChannelInterpretation.understood({ approved: true })` for a
button value it knows, `ChannelInterpretation.notUnderstood("not a button value")` for
anything else (Wiki → Pauses has the whole class).

### How do I see who answered each pause?

An AGBoss execution run with `{ record: true }` returns `result.record.pauses`: every resolved pause of the tree in the order asked, with who answered, how it was resolved, when, and the decision masked by the PII policies. Each child execution's record lists its own pauses.

**Who answered each pause ([#267](https://github.com/agbossjs/agboss/issues/267) S107).** `app.resume(…, { record: true })` (or `execute`) returns
`result.record.pauses`: every resolved pause of the tree in the order asked — `PauseAnswerRecord {
pauseId (undefined for a PauseRespondent.Delegate pause), executionId (the execution it waited in: the
root's or a child's), step, target, respondent, channel?, actor (the person), resolution, askedAt,
resolvedAt, decision, asked }` (`asked`, [#688](https://github.com/agbossjs/agboss/issues/688): the call as asked, before a reply's correction),
`PauseResolution.Decided` (`ChannelOutcome.decided`, no pause), `Replied` (`awaitReply()` +
`app.resume`), `Withdrawn` (a sibling branch failed) or `Cancelled` (`app.cancel`, or the tree ended);
the decision masked by the PII policies like the rest of the record, none when withdrawn or cancelled.

Each child's record — `result.children` and `result.record.children` — lists the pauses its own steps
asked as `ChildExecutionRecord.pauses` ([#267](https://github.com/agbossjs/agboss/issues/267) S124), a grandchild's in its own record; the root's
`record.pauses` keeps the whole tree's. It is written when the pause is resolved into the execution
records — `ExecutionRecordRepository.savePauseAnswer`, read back with
`findPauseAnswersByTenantIdAndRootExecutionId` — the permanent history, so the retention below never
changes it; the pause records are operational state.

A resolved pause record (`Taken`, `Cancelled`) is kept `@Application({ retention: { pauseRecords } })` —
default `hours(24)` — after it was resolved, then removed by the recovery sweep
(`PausedExecutionRepository.deleteByResolvedAtBefore(cutoff)`, on the `Clock`): within it a late answer
is `PauseError.Closed` (its `reason` and `closedAt`), after it `PauseError.UnknownPause`; a pending
pause is never removed.

When a tree ends, its stored paused run is removed and every pause it still has is closed: a waiting one
`Cancelled` (a cancel) or `TreeEnded`; an answered (`Resolved`) one no step took — a cancel that won
over the answer — closed the same way with its answer kept, and the answer log says _not taken_; one a
step marks its answer `Taken` the moment it consumes it, before it acts — so an answer whose tool ran is
`Taken`, whatever fails after ([#910](https://github.com/agbossjs/agboss/issues/910)).

A pod that dies in the middle of that is finished by another instance's sweep; before a closed pause's
record is removed, its log entry is written if a crash lost it.

### How are the channel and listeners told that a pause closed?

When an AGBoss pause closes, answered, expired, cancelled or withdrawn, its channel hears it through `onPauseClosed`, and `@ChannelListener` classes hear every pause of the application open and close. The notices are written with the pause's change and delivered at least once, in order per pause.

**Telling the channel and the listeners** ([#940](https://github.com/agbossjs/agboss/issues/940)). A pause that its channel sent and that closes —
answered (by whom, with the masked answer), expired, cancelled, withdrawn, its tree ended — is told to
that channel through `onPauseClosed(event: ChannelPauseClosedEvent<Role>)` (and an answer never applied
through `onPauseAnswerNotTaken`): a channel that overrides either has a mailbox, the rest cost nothing.
An application lists `@ChannelListener({ name: "…-pause-listener" })` classes in `@Application({
providers })`; each `implements ChannelListenerHandler` and hears every pause of the application open
(`onPauseOpened`) and close (`onPauseClosed`).

Both are written with the pause's change, in the transaction that makes it, and delivered at least once
by any instance — after a crash too —, in order per pause and receiver, in the pause's execution frame
under a timeout (the tool's, or 30 s); a hook that throws or hangs is retried after 1 s, 2 s, 4 s … (at
most 5 min), logged (`pause.notice-failed`), and after `retention.pauseRecords` set aside
(`pause.notice-dead`, an error). Every event carries `deliveryId`: the same on every redelivery,
different for every notice — the receiver deduplicates by it.

A listener gets `pauseKey` (a correlation key), never the answering `pauseId` of a channel pause unless
it is declared `includePauseIds: true` — a trusted component that may answer every channel pause of the
application. A receiver's failure never fails a run, a resume or a cancel; there is no redelivery API.

### How do I set a deadline for an answer?

An AGBoss pause target sets a required deadline, `@ToolApproval({ timeout })` or `@ExternalTask({ timeout })`, fixed when the pause is made. The deadline is hard: a late answer is refused with `PauseError.Closed`, and the target's optional `onExpired` decides what the expiry means for the execution.

**A deadline for the answer** ([#941](https://github.com/agbossjs/agboss/issues/941)). `@ToolApproval({ timeout: hours(24) })` (and `@ExternalTask({
timeout })`) gives every pause of the target a deadline, fixed when the pause is made (a deploy that
changes it never moves an open pause); the timeout is required, at least `seconds(1)`
(`[limits.timeout-invalid]`), and there are no per-step or per-tool overrides. A run's deadline bounds
every pause too: the smaller wins, a tie goes to the run.

The deadline is hard: an answer at or after it is refused with `PauseError.Closed` (`reason: expired`,
`closedAt` the deadline) — atomically in the store, whoever raced — and within seconds the pause timers'
expiry look takes the tree, asks the target's optional `onExpired(ctx)` (`implements
PauseExpiryHandler<Target>`) what the expiry means and records one decision: `PauseExpiration.fail()` —
the step fails with `StepError.PauseExpired` (`step.pause-expired`, `.onError(StepError.PauseExpired,
…)` escalates; inside an agent the whole agent step fails, its spend kept) — or
`PauseExpiration.decide(answer)` — the step goes on with that answer, validated like a resume's and
recorded as answered by the expiry, no person (`PauseResolution.DecidedOnExpiry`; an approval decided
`approved: true` runs its tool with no person having looked).

The handler runs under the tree's lease in the pause's frame under the tool's timeout, once per expiry —
again only after a crash before its decision was recorded — so it must have no effects of its own; a
throw, a timeout, a value that is no expiration or an invalid answer fails the expiry
(`PauseError.ExpiryHandlerFailed` as the cause, `pause.expiry-handler-failed` warned, never its
message). A pause the run's deadline bound fails the run with `LimitError.Deadline` and asks nobody. A
cancel always beats an expiry; `result.pending[].expiresAt` and `agboss describe` show the deadlines.

Over A2A the task goes `WORKING`, then `FAILED` (`step.pause-expired`) or `COMPLETED`.

### How do I change a pause's deadline or remind before it?

An open AGBoss pause's deadline can be moved, later or earlier, or removed with `app.setPauseTimeout`, once the target's `permitTimeoutChange` allows it. A target's `remindBefore` makes the channel and the listeners hear `onPauseExpiring` once before each deadline.

**Change a pause's deadline, remind before it** ([#942](https://github.com/agbossjs/agboss/issues/942), [#1307](https://github.com/agbossjs/agboss/issues/1307)). `await app.setPauseTimeout({ pauseId,
timeout: hours(24), reason }, { actor })` (the `ownerId` for a thread owner's pause: who may answer may
change it) moves an open pause's deadline to `now + timeout` — later or earlier —, and `timeout:
Timeout.None` takes the deadline away; it returns `PauseTimeoutChangeResult` (`expiresAt?`,
`previousExpiresAt?`, each a `Date`, absent when there is none). The target's `permitTimeoutChange(ctx)`
(the actor, the `timeout`, `currentExpiresAt`, the `reason`) is asked first and only `true` permits:
`false`, a throw or a target that cannot be resolved is `PauseError.PermissionDenied`.

The channel's optional `onPauseTimeoutChanged(event)` and a `@ChannelListener`'s `onPauseTimeoutChanged`
hear it; the `reason` and the actor go to the pause's chain of custody.

Refused: a timeout that is no duration of at least `seconds(1)` (`PauseError.InvalidTimeout`), a closed
pause or one past its deadline (`PauseError.Closed`, `reason: expired`), a deadline past the one of the
run the pause was made under or the target's `escalationLimits` — `maxTotalTimeout` counted from the
first asking, `maxExtensions` — (`PauseError.EscalationLimitExceeded`; `Timeout.None` is past any of
them), and a pause whose first `send` is still in flight (`PauseError.UpdateContended`; retry once it
returned) — atomically in the store against the expiry look: one wins.

`@ToolApproval({ timeout: hours(24), remindBefore: hours(2) })` makes the channel's optional
`onPauseExpiring(event)` and a listener's `onPauseExpiring` hear "expiring at …" once per deadline,
whatever the number of instances, and again before a new deadline (none when it is not after now, or
when the deadline is taken away) (`[pause.remind-before-invalid]` when `remindBefore` is not shorter
than the `timeout`).

### How do I reassign a pause?

An open AGBoss pause can move to another addressee of the same channel with `app.reassignPause`, without running the agent or the step again. The channel sends a new message under a new pause id, the old id answers nothing, and the deadline stays as it was.

**Reassign a pause** ([#946](https://github.com/agbossjs/agboss/issues/946)). `await app.reassignPause({ pauseId, assignees: ["deputy-3"] }, { actor })`
(the `ownerId` for a thread owner's pause: who may answer may reassign; `PauseCallerOptions`) moves an
open pause to another addressee of the same channel without running the agent or the step again.

The channel is asked again — `send` gets a new `pauseId`, `ChannelAsk.assignees` and
`ChannelAsk.replaces` (`{ pauseId }` of the old message; both absent on a first send) — and its optional
`onPauseClosed(event)` hears `reason: reassigned` for the old message, in no fixed order: the channel
may edit the old message from `send` or from the notice.

The old id answers nothing (`PauseError.Closed`, `reason: reassigned`); the new pause keeps the deadline
(change it separately); the call returns `PauseReassignment` (`pauseKey` only: the new id is a
capability, it goes to the channel and to a `@ChannelListener({ includePauseIds })`, never to the caller
or a log). One implementation of the role routes on `assignee` (a Slack user, an address, a queue): no
other role or implementation.

Refused: a closed pause or one past its deadline (`PauseError.Closed`), an `assignee` that is no key's
text (`ValidationError.DtoInvalid`, `dto: "ReassignPauseRequest"`), another tenant's pause
(`PauseError.UnknownPause`); two reassignments, or a reassignment and an answer, at the same moment:
exactly one wins. `send` of the new pause is at-least-once: an instance that dies, or a channel that
fails, between the write and the send is made up by the pause timers of another instance within a
minute.

### How do I count a deadline in working time?

An AGBoss deadline can be counted in working time: `workingHours(n)` and `workingMinutes(n)` from `@agboss/core/units` with a `@WorkingCalendar` named by the target, which holds the time zone, working days and hours, breaks and holidays. A working duration without a calendar fails assembly.

**Deadlines in working time** ([#944](https://github.com/agbossjs/agboss/issues/944)). "Approve within 2 hours" means 2 working hours: `timeout`,
`remindBefore` and `setPauseTimeout`'s `timeout` take `workingHours(n)` / `workingMinutes(n)`
(`@agboss/core/units`) beside `hours(n)`.

A calendar turns "now + N working time" into a date: a target's `calendar` — a `@WorkingCalendar({ week:
{ timeZone, days, hours, breaks, holidays } })` class — a weekly grid, DST-safe (an instant is working
time when its local time lies in `hours` and in no `break` on a working, non-holiday local date; working
time is the real elapsed time of those instants) — or a `@WorkingCalendar` class (in `providers`) that
sees the tenant and the target and may read the application's own data; each target names its own
`calendar`.

A request at 17:30 on a Thursday in Tel Aviv (Sunday to Thursday, 09:00–18:00, lunch 13:00–14:00) is due
Sunday 10:30. The deadline is computed once, when the pause opens, before the channel is asked, into
`expiresAt` / `remindAt` — a calendar changed later does not move open pauses (change their timeouts); a
calendar that fails, times out or answers a bad date fails the step (`StepError.ExternalTask` /
`StepError.Agent`, cause `PauseError.WorkingCalendar`) and nobody is asked; the run's deadline stays
wall-clock. A working `remindBefore` needs a working `timeout`
(`[pause.remind-before-working-without-working-timeout]`); a working duration needs a calendar
(`[calendar.required-for-working-duration]`); `[working-calendar.invalid]`.

### What does an execution check at its start, and what can it stream?

Before its first step an execution reads each of its budgets (README → FinOps): one exhausted —
the tenant's day spent, say — refuses it with `LimitError.Budget` (`limit.budget`, an
`onExecutionRejected`), before anything is written: no thread (a new one is created once the budgets pass), no record, no model call.

`execute` and `resume` forward `signal`, `onStream` (the answer's text and tool-call events — see _What
`onStream` carries_ below) and `configurable` (extra LangGraph keys; the framework's own win).

There is no untyped `metadata` or `executionContext` option ([#261](https://github.com/agbossjs/agboss/issues/261)): what an execution carries is its
typed context values — a channel, a guardrail or any component reads them through its injected
`ExecutionContext` (`this.executionContext.tenant.tenantId`, the project's own fields), and an MCP
session (`connectMcp(app, { endpoint: Mcp, transport, session: { tenant, execution, ownerId } })`) or an
A2A call (`a2aHttpListener(app, { endpoint, authenticator, publicUrl })`, whose authenticator returns
them per request, [#387](https://github.com/agbossjs/agboss/issues/387), [#808](https://github.com/agbossjs/agboss/issues/808)) passes them from its authenticated caller.

`app.cancel(threadId)` aborts a running run — it stops before its next model or tool call and `execute`
resolves with `ExecutionStatus.Cancelled` — or drops a paused one, whose pauses are withdrawn: their
`resume` then throws `PauseError.Closed` (`reason: "cancelled"`); `cancelled` is `false` when the thread
had neither (a thread the tenant does not have is `ExecutionError.UnknownThread`). From `app.close()`
on, `execute` and `resume` are refused with `ApplicationStoppingError` (`app.stopping`, an
`onExecutionRejected`); running executions go on and `cancel` still works.

An execution tree is moved by one holder at a time ([#265](https://github.com/agbossjs/agboss/issues/265), Q58): `execute` and `resume` hold its lease
(`seconds(30)`, renewed every 7.5 s and before every checkpoint write, released when the pass ends).

A `resume` first records its decision on its pause (`Pending → Resolved`, atomic) — of two resumes of
one pause the second gets `PauseError.Closed` (`reason: "answered"`), as does an answer to a pause its
step already took (`Taken`) or one closed (`Cancelled`: the thread was cancelled, a sibling branch
failed, its tree ended) — with the reason and when it closed, never the pause's id — then waits while
another call or instance holds the lease; the holder continues with every recorded answer of the tree in
one pass and, before the tree rests, takes the answers recorded meanwhile, so the waiting call returns
the tree's current output with its decision taken.

An instance that lost the lease (frozen past it) stops and its call rejects with
`ExecutionLeaseLostError` (`execution.lease-lost`) — no `onExecutionError`, no failed record: the new
holder continues (Wiki → Several-instances).

#### What `onStream` carries

An AGBoss execution's `onStream` listener receives only the user-facing answer: the text of an agent's own answering model call and that call's tool calls, as they are produced. Internal model calls never stream, and streamed text stays provisional until the step's checks pass; the rules follow.

`onStream` carries the **user-facing answer** as it is produced, and nothing else: the text of an
`@Agent`'s own answering model call (`{ kind: StreamEventKind.TextDelta, delta, step }`) and its tool
calls (`{ kind: StreamEventKind.ToolCall, tool, step }`, the tool's name only, never its arguments;
`step` is the model call that asked for it, so a spinner lands on the right branch, [#1311](https://github.com/agbossjs/agboss/issues/1311)).

It **never carries** a model the framework calls for itself — routers, judges (`invoke` and `decide`),
guardrails, arbiters, PII detection models, compaction and memory, rerankers, reply interpreters, launch
deciders and eval judges are silent, and so is a model call any future component makes: the stream is no
callback of the run, so a model does not hear it by inheriting one; only the agent's answering call is
marked to stream ([#1004](https://github.com/agbossjs/agboss/issues/1004)). An agent with an `output` DTO answers with an answer tool, so it streams no
text. Tracing (OpenTelemetry) is separate and still sees every model call.

A listener that throws — or an `async` one whose promise rejects; it is not awaited — never fails the
run and the stream goes on: the first failure of a run is logged once through the `Logger`
(`stream.listener-failed`, Warn, with the run's ids and the error's class, never the event; later ones
of that run are not repeated).

What streams depends on the provider ([#1005](https://github.com/agbossjs/agboss/issues/1005)). An HTTP provider (OpenRouter, any OpenAI-compatible
server) streams the answer token by token: the call goes out as a server-sent stream only for that
answering call in a run that has `onStream`, with `stream_options.include_usage`, so usage, cost and
budgets are exactly a plain call's.

A stream that fails before its first text (an `{error}` inside the 200, a cut) is retried like any
failed call (a cut is a `ModelFailure.NetworkError`, which the default `TRANSIENT_FAILURES` does not
list: add it to `retryOn` to retry it); one that fails after text is not retried — the call fails and
counts once in the provider's breaker, never as a success.

A server that ignores `stream: true` and answers a plain JSON completion is read as that completion —
one delta, the plain call's output, usage, cost and finish reason ([#1049](https://github.com/agbossjs/agboss/issues/1049)); a body that is neither a
stream nor a completion (empty, another content type) fails that call like any other failed call, never
as a configuration error.

The provider's `timeout` bounds a plain call's whole attempt — its body too, so a body that stalls after
the headers times the attempt out and is retried as a timeout — and a streamed answer's silence: after
the first content the clock restarts at every chunk, so a stream that is quiet for the `timeout` fails
as `ModelFailure.Timeout` (the text so far is retracted, `StreamDiscardReason.StreamBroken`; no retry,
as for a cut; one breaker failure; the rate-limit room is given back) while a long answer that keeps
coming is never cut by it ([#1125](https://github.com/agbossjs/agboss/issues/1125)).

A transport provider streams the text as it comes when its class has `stream(request)` ([#1011](https://github.com/agbossjs/agboss/issues/1011)): it
returns `{ textStream: AsyncIterable<string>, result: Promise<ModelProviderStreamResult> }` — the shape
of the Vercel AI SDK's `streamText`, its `result` (`{ usage: TokenUsage, cost?, finishReason? }`, [#1311](https://github.com/agbossjs/agboss/issues/1311))
what `complete()`'s response holds beside its text — each chunk is a `StreamEventKind.TextDelta`, and
the call's usage, cost and budgets are a plain call's.

It goes through the same attempt runner as `complete()`: a failure before the first chunk is retried, a
failure after text (a thrown stream, a `result` that rejects) fails the call, is not retried and counts
once in the breaker, a caller's abort is neither. Every wait — for a chunk, for the `result` after the
last one — is bound by the provider's `timeout`; a stall or a `result` that never settles is a
`ModelProviderFailureError` (`ModelFailure.Timeout`), and the request's `signal` is aborted so the SDK
stops.

`result` must settle when the stream ends, fails or is aborted — after a failure, with what the call
used so far: the provider's rate-limit window counts those tokens. A call with tools bound (an agent
with an `output` DTO, a tool loop) goes through `complete()`: a text stream carries no tool call; so
does a run under `--chaos`. A transport provider without `stream` streams the whole answer as one delta
at the end.

A fallback model's answer streams like the primary's; when the primary dies mid-stream and its breaker
opens, the text so far is retracted (`StreamDiscardReason.StreamBroken`) and the fallback answers from
the start. `agboss run` prints the answer from the result when nothing streamed.

Streamed text is **provisional** ([#1006](https://github.com/agbossjs/agboss/issues/1006)). Every event carries `step: { agent, visit, branch, attempt }`
— the visit's node id (a launch copy: `critic-agent#2`), its visit number, the execution that makes it
(a child workflow has its own) and the agent's model call in the visit — so parallel branches, child
executions and agent chains never share a key.

When a judge rejects an attempt, a retry's first model call starts, or the visit fails, a `{ kind:
StreamEventKind.Discarded, step, reason }` event retracts everything streamed for that step (`reason`, a
`StreamDiscardReason`: `JudgeRejected`, `ToolTurn`, `InvalidAnswer`, `StreamBroken`, `Failed`); the next
attempt is `attempt + 1`. The text before an ordinary tool call in a turn is retracted too (`ToolTurn`):
the turn's text is not the reply. The deltas of the steps that were not discarded, joined, are the
agent's reply.

An agent with a **blocking output check** — an output guardrail, a PII policy with a block rule — has
its text held until its checks passed: a refused answer never reaches the stream, and this cannot be
switched off. The held agent's model call still goes out as a stream on an HTTP provider (its tokens go
to the holding buffer), and the answer reaches `onStream` — and an A2A artifact — in one go once its
checks passed, so the deltas of a held agent joined are its reply like any other's ([#1122](https://github.com/agbossjs/agboss/issues/1122)).

On A2A the output artifact shows one step at a time: a retry or another step starts it anew (`append:
false`), and a task that ends FAILED, CANCELED or REJECTED after streamed text replaces it with an empty
last chunk before its final status. `agboss run` prints `[Retracted: <reason>]` to stderr.

The stream is **revealed and trimmed as the reply is** ([#1007](https://github.com/agbossjs/agboss/issues/1007)): when the agent has PII policies, a
token the model wrote (`<email:9cf08e2b7a4d1c35>`) is shown as the value the run's map holds, also when the
model writes it in pieces — a `<` is held back only while what follows can still be a token, so a
`<` in code text costs one character of delay; a token the run never minted is shown as its kind
(`<email>`) and the attempt is refused as an invalid answer. Leading whitespace of a reply is not
streamed and trailing whitespace is held until text follows it, so the deltas of the steps that
were not discarded, joined, are exactly `output`.

### How do I fence an external write?

An AGBoss step runs at least once, so a holder frozen past its lease may wake and write after the new holder did. Domain code fences its writes through the `Idempotency` service: `runOnce` for rows of the application's own database, `sendOnce` for a call that leaves the system.

**Fencing an external write** ([#471](https://github.com/agbossjs/agboss/issues/471), [#1317c](https://github.com/agbossjs/agboss/issues/1317)). A step runs at least once: a holder frozen past its lease
may wake and write after the new holder did. Domain code gets no raw fence and no raw transaction: the
lease's `scopeKey` and fencing `token`, the step's `idempotencyKey` and the checks are made by
`Idempotency` — `runOnce` for rows of the application's own database, `sendOnce` for a call that leaves
the system (the key it sends is a 43-character HMAC of them).

A write refused because the lease moved is `ExecutionError.Fenced` (`execution.lease-lost.fenced`, a
variant of its own: a hand-over like `ExecutionLeaseLostError`), found in any cause chain: a hand-over —
no `.onError`, no undo, the record stays `running` and the call rejects with it — and it is kept ([#501](https://github.com/agbossjs/agboss/issues/501)):
a `HandedOver` row of the audit log (`app.auditLogOf`) and an `onStepHandedOver` (`reason`, `site`, the
step, `token`, `observedToken`); an idempotent write's call is an `IdempotencyRun` row and an
`onIdempotencyRun` too (`Ran`, `Replayed`, `Joined`, `Refused`). The low-level `ExecutionFence`
(`scopeKey`, `token`, `assertHeld()`, `renewNow()`, `fencedError()`) is a type of `@agboss/core/stores`,
for a store author.

A test freezes a writer with `testWith(App, { instances: 2 })` and `leases.freeze(apps[0])` on the
`VirtualClock`; a unit runner's step has a held lease (`fence: { token, isLost, renewNowFails }`).

### How do I make an idempotent write in the store's database?

AGBoss `Idempotency.runOnce({ name, ttl, execute })` makes one idempotent write in the store's own database: in one transaction it checks the step's lease and fencing token, returns a stored result when the step's key was written before, and otherwise runs `execute` and stores its result with its rows.

**The idempotent write** ([#500](https://github.com/agbossjs/agboss/issues/500)) does all of that in one call, for rows in the store's own database — no
fencing or idempotency table of the application's: the application's `Idempotency` ([#890](https://github.com/agbossjs/agboss/issues/890), [#1317](https://github.com/agbossjs/agboss/issues/1317), a core
service a component injects, over the listed `FencedEffectRepository`) `runOnce({ name, ttl, execute })`
checks, in one transaction, the step's lease (not its epoch, released or expired →
`ExecutionError.Fenced`), the scope's high-water mark (a lower token refused before any key is read, so
a zombie never gets the new holder's result), then the step's key — written before, the stored result
comes back (`IdempotencyRunStatus.Replayed`) and `execute` does not run; else `execute` writes its rows
and its result is stored with them (`Ran`).

A concurrent call on one key of one instance gets the first's result (`Joined`); a throwing `execute`
rolls everything back. The built-in store is in memory; the SQLite one of `SqliteDriver` (every store of
a `@DatabaseStorage` shares one backend, [#526](https://github.com/agbossjs/agboss/issues/526), [#1321](https://github.com/agbossjs/agboss/issues/1321)) runs `execute` — asynchronous, as on PostgreSQL
and MongoDB — in the file's one `BEGIN IMMEDIATE` transaction, held behind the connection's mutex (every
other statement of the file waits for it, lease renewals excepted; the hold is capped at 15 s).

`execute` is handed no transaction: a repository writes through `connection.requireTransaction()`, a
guarded handle that dies with the attempt and poisons itself on the first failed statement
(`IdempotencyError.TransactionPoisoned`; a `connection.transaction()` inside is
`IdempotencyError.NestedTransaction`). A call that leaves the process, counts a spend, or starts or moves
an execution is refused inside `execute` with `IdempotencyError.ExternalCallInTransaction`; make it before
or after `runOnce`:

<!-- snippet-context
import { Action, Idempotency } from "@agboss/core";
import { SqliteConnection } from "@agboss/core/stores";
import { hours, seconds } from "@agboss/core/units";
import { Text } from "@agboss/core/dto";
export class OrderDto {
  @Text() orderId!: string;
}
export class ChargeReceiptDto {
  @Text() chargeId!: string;
}
-->

```ts
@Action({
  timeout: seconds(30),
  name: "charge-order-action",
  description: "Charges the order once per step",
  effect: "at-least-once", reason: "the payment gateway deduplicates on the step's idempotency key, so a repeat is one charge",
  input: { order: OrderDto },
  output: ChargeReceiptDto,
  deps: [Idempotency, SqliteConnection], // the store is the application's: SQLite's here
})
export class ChargeOrderAction {
  constructor(
    private readonly idempotency: Idempotency,
    private readonly connection: SqliteConnection,
  ) {}

  async execute(input: { order: OrderDto }): Promise<ChargeReceiptDto> {
    const { orderId } = input.order;
    const { result } = await this.idempotency.runOnce({
      name: "charge",
      ttl: hours(24),
      execute: () => {
        // the row and the receipt commit together, with the fencing checks
        const { lastInsertRowid } = this.connection
          .requireTransaction()
          .prepare("INSERT INTO charges (order_id) VALUES (?)")
          .run(orderId);
        return { chargeId: `charge-${String(lastInsertRowid)}` };
      },
    });
    return result;
  }
}
```

The call's `maxResultSize` bounds a stored result (default
`kilobytes(64)`, else `IdempotencyError.ResultTooLarge`) and its required `ttl` keeps the result and
its mark (the recovery sweep removes them on the `Clock`; above the lease's 30 s, or `Ttl.Forever`). A store outside the core runs `fencedEffectContract` of
`@agboss/core/testing/contracts`; flow-patterns' credit desk charges this way (its README).

### How does AGBoss recover an execution whose process died?

Every AGBoss instance looks for running executions at its start and every 30 s, takes over the lease of each whose holder died or stopped, and continues it from its last checkpoint, so only the interrupted step runs again. Observers hear the recovery, and the takeover is kept in the audit log.

An execution's record is `ExecutionRecordStatus.Running` while its tree moves. **Recovery** ([#265](https://github.com/agbossjs/agboss/issues/265)):
every instance looks for `running` roots at its start and every 30 s, takes the lease of each whose
holder died (its lease expired) or stopped (released it), and continues it from its last checkpoint — a
decision recorded meanwhile first — so only the interrupted step runs again; a root started under
another config is left to a compatible instance (logged once), unless `onIncompatibleResume` says
`"resume"`.

Observers get `onExecutionResume` with `reason: ResumeReason.Recovered` (`ResumeReason.Answered` for
`app.resume`), and the takeover of the lease is told and kept ([#501](https://github.com/agbossjs/agboss/issues/501)): `onExecutionLeaseTakeover` names
the new holder and token, the expired holder when the lease store says (`ExecutionLease.takenOverFrom`)
and why (`LeaseTakeoverReason`); the same facts are a row of the audit log,
`ExecutionAuditLogRepository` (a store of the `@DatabaseStorage`), read through the public API with
`app.auditLogOf({ tenantId, rootExecutionId })` while the tree runs and removed after the storage's
required `auditLogTtl`. With the in-memory defaults nothing survives a restart, so recovery needs a
persistent storage — the SQLite one on one machine.

**`app.close()`** stops the sweep, runs `onStop`, waits for the running executions up to the shutdown
timeout — `@Application({ executionLimits: { shutdownTimeout } })`, `app.close({ timeout })`, default
`seconds(25)` — then interrupts them: each call rejects with `ApplicationStoppingError`, without
`onExecutionError`, releases its lease at once and stays `running`, so another instance continues it
without waiting for the lease to expire. With `handleSignals: true` (default `false`)
`createApp` calls `app.close()` on SIGTERM / SIGINT (a second signal interrupts at once) until the close finishes; `testWith` never listens.

<!-- snippet-context
import type { App } from "@agboss/core";
import { seconds } from "@agboss/core/units";
declare const app: App;
-->

```ts
// one instance of a rolling deploy stops: what still runs after 10 s moves to another instance
await app.close({ timeout: seconds(10) });
```

### How do I add health checks?

An AGBoss instance exposes two probes for an orchestrator such as Kubernetes: `app.checkLiveness()`, which does no I/O, and `app.checkReadiness()`, which pings each storage component, reads each model provider's circuit breaker and runs the project's `@HealthCheck` classes. The project's own server serves them.

**Health checks** ([#300](https://github.com/agbossjs/agboss/issues/300)): `app.checkLiveness()` and `app.checkReadiness()` are the instance's probes for
an orchestrator (Kubernetes, Cloud Run). By default nothing is opened: expose the two methods from your
own server, or use `serveAppHttp(app)` from `@agboss/core/http`. Liveness does no I/O: the instance (`Unhealthy`, `stopping`, from `app.close()` on) and its
recovery loop and pause timers (`Unhealthy` when the last sweep or tick ended more than three intervals
ago on the `Clock`).

Readiness adds one `ping()` per storage component (each [#265](https://github.com/agbossjs/agboss/issues/265) contract has one — a project's own
implementation adds it; the SQLite ones run `SELECT 1`), every model provider's circuit breaker as
`RateLimitRepository` keeps it (open or half-open → `Degraded`; never a model
call) and the project's
`@HealthCheck`s, listed in `@Application({ healthChecks })` — all at once, each under its timeout
(stores and providers `seconds(2)`). A check that throws or passes its timeout is that component's
`Unhealthy` with its `reason`; neither call ever rejects.

The report's `status` is its worst component's (`HealthStatus.Healthy | Degraded | Unhealthy`), each
component has its `name`, `kind` (`HealthComponentKind`), `status`, `reason` and `duration` ([Wiki →
Health-checks](https://github.com/agbossjs/agboss/wiki/Health-checks)).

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
const liveness: HealthReport = await app.checkLiveness(); // GET /livez → 503 unless Healthy
const readiness: HealthReport = await app.checkReadiness(); // GET /readyz → 503 when Unhealthy
```

In unit tests, `testExecutionContext({ … })` from
`@agboss/core/testing` is a frozen `ExecutionContext`: `new PayOrder(testExecutionContext())`; its
`tenant` and `tenant.application` are set with `{ tenantContext, tenant, application: {
profiles } }`.

### How do I observe executions with observers?

AGBoss observers are `@Observer` classes listed in `@Application({ observers })`, one instance each, called for every execution of the application within the workflows and agents they name. Each hook gets one plain event object with the execution's ids, its workflow record and, for a node event, its step.

Observers are `@Observer` classes registered only in `@Application({ observers: [...] })` ([#261](https://github.com/agbossjs/agboss/issues/261)) — one
instance each, created by the container at start with their `deps`, called for every execution of the
application, within the `workflows` / `agents` their decorator names (`@Observer({ workflows:
[SupportWorkflow] })`; `nameOf(C)` gives the `name` of any AGBoss-decorated class); none listed → none
is called. Each hook gets one event object, plain data, never the framework's internal state.

Every execution event (`ExecutionEvent`) carries `executionId`, `parentExecutionId`, `rootExecutionId`,
`threadId`, `tenantId` and `workflow` — a `WorkflowRecord` `{ name, version, startedVersion, configHash
}`, no class; a node event (agent, router, tool, model, knowledge base, guardrail, action, channel,
judge, `onValuesOutdated`, `onLaunchItemsTruncated`) adds `step`, a `StepRecord` (`component` — `{ name,
kind, promptHash, schemaHash }`, the join keys of `agboss describe --json` —, `nodeId`, `visitNumber`,
`copyNumber`, `itemIndex`, `idempotencyKey`, `callId`, `toolLoopIteration`, `validationAttempts`) — the
serialized `executionContext.step`.

`onExecutionStart` fires at `execute`, or when a worker begins a root of `app.enqueue` — at least once (a worker that dies before the first checkpoint
leaves the root to another, which tells the start again, #1609): count by `executionId`. An execution that pauses because nothing else can
move emits `onExecutionPause` (`event.pending`: every pause it waits for — again after a partial
resume), `app.resume` and recovery emit `onExecutionResume` (`event.reason`, `event.decision`,
`event.actor?.id`), `onExecutionEnd` fires once when it ends at a finish (`event.finish`: a
`ComponentRecord`, `event.output`, `event.spend`) and `onExecutionError` when it fails (`event.error`) —
also after a resume; a cancelled execution is `onExecutionCancel` (`event.compensations`,
`event.spend`), never an error, and a stopped one `onExecutionStop`.

A request refused before an execution starts or is located — another owner's thread, a `resume` of an
unknown pause or one no longer waiting, an `execute` on an unknown thread or with an invalid input, an
exhausted budget, a request after `app.close()` — emits `onExecutionRejected` (`operation`:
`ExecutionOperation.Execute | Resume | Cancel`, `threadId` when given, `tenantId`, the error's stable
`code`, a `message` without the input values; never an `executionId`) and still throws. A resume refused
as incompatible after a deploy (`ExecutionError.IncompatibleResume`) is an `onExecutionError` on the
paused execution; it stays paused.

A write that renews a value of the path scope outdates what was built from the older one:
`onValuesOutdated` fires once per such cascade (the new value, each outdated value with its
`OutdatedReason`; never DTO values), and `result.record.outdatedValues` keeps the values themselves.

Assembly rejects a listed class without `@Observer`, an observer with no hook or with a misspelled one
(`did you mean onToolEnd?`), and two with one name; `onAgentRetry` tells each time an agent corrects
itself (an invalid answer or tool input, a judge's rejection); an observer that throws is a warning in
the application's log (`observer.failed`) and never fails the execution.

```ts
import {
  Application,
  Observer,
  type AgentStartEvent,
  type ExecutionEndEvent,
  type ExecutionRejectedEvent,
} from "@agboss/core";

@Observer()
export class MetricsObserver {
  onExecutionEnd(event: ExecutionEndEvent): void {
    console.log(`${event.workflow.name} ${event.executionId} (tenant ${event.tenantId}) cost $${event.spend.totalUsd}`);
  }
  onAgentStart(event: AgentStartEvent): void {
    console.log(`${event.step.component.name} visit ${event.step.visitNumber} of ${event.executionId}`);
  }
  onExecutionRejected(event: ExecutionRejectedEvent): void {
    console.log(`${event.operation} refused for ${event.tenantId}: ${event.code}`);
  }
}

@Application({
  name: "metrics-application",
  version: "1.0.0",
  workflows: [],
  observers: [MetricsObserver], // the only place observers are registered
})
export class MetricsApplication {}
```

### What does the AGBoss framework log?

The framework logs through the application's `Logger` ([#261](https://github.com/agbossjs/agboss/issues/261)) — infrastructure like the `Clock`:
the built-in `ConsoleLogger` writes one line per entry to standard error; your own `extends Logger`
(`write(entry: LogEntry)`) goes in `@Application({ providers })`. At start, once, it logs only what
the decorators say — what started, and the worst case of one call of each start in counts — then
the startup warnings; no project code is called (no `maxSpend()`), nothing per tenant:

```text
15:02:11 INFO  Started job-scout-application 1.0.0 — profiles prod, host scout-7f3a, process 41237
15:02:11 INFO  Worst case of one chat-workflow-start call: 1 workflow execution, 1 at the same time, 12 agent and router steps
```

`agboss check` prints the same worst case, from the same decorators, with how each number is made
up ([#268](https://github.com/agbossjs/agboss/issues/268)) — `maxItems`, `maxConcurrency`, `maxSteps` or the longest path, `maxDepth`; `agboss
describe` prints it under each workflow's limits:

```text
Worst case of one vendor-screening-workflow-start call
  workflow executions     21  1 vendor-screening-workflow + 20 vendor-check-workflow (maxItems 20)
  at the same time        4   1 vendor-screening-workflow + 3 vendor-check-workflow (maxConcurrency 3)
  agent and router steps  22  2 in vendor-screening-workflow (longest path) + 20 × 1 in vendor-check-workflow (longest path)
  nesting depth           2   vendor-screening-workflow → vendor-check-workflow
```

While it runs it logs only problems of the system — `LogLevel.Warn` at risk (a recovery left to a
compatible instance, an observer that threw), `LogLevel.Error` broken (a failed recovery, a failed
close) — each with its stable `code` and the `executionId` / `tenantId` it is about. One execution's
details are its trace, a tenant's spend is the cost ledger, a rejected execution is an observer event.

The startup warnings (`app.warnings`) include the **assembly warnings**: tenant or application budgets
on the built-in in-memory cost ledger (`[application.in-memory-cost-ledger]`: each instance counts on
its own, the counters reset on restart) and pauses possible with the built-in in-memory paused
executions or checkpoints (`[application.in-memory-pauses]`) — errors under `language: { warnings: error
}` in `gates.yaml`, silent in tests (`testWith` logs no start and no warning; an unlisted logger is
silent there).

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
default is (agents + routers + actions + external tasks) × 3 ([`steps.ts`](packages/agboss/src/flow/analyse/steps.ts)),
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

## How do AGBoss PII policies keep personal data from models?

An AGBoss `@PiiPolicy` names the personal data models never see as is. Masking happens only at
the model boundary: what a model reads is masked, what it gives back is revealed before validation, so
tools, actions and finishes see real values, while logs, traces and observer events stay masked.

A `@PiiPolicy` says which personal data the models never see as is ([#120](https://github.com/agbossjs/agboss/issues/120)). Policies are listed in
`piiPolicies` of `@Application`, `@Workflow`, `@Agent` and `@Router`: the lists add up, and an agent or
a router removes an inherited one with `excludePiiPolicies` — for its own model and tools only; logs,
traces, observer events and `result.record` stay masked by the application's and the workflow's lists.
Masking happens only at the model boundary: what a model reads is masked, what it gives back is revealed
before any DTO is validated, so the scope, the checkpoint, every tool, action and finish see real
values.

`tokenize()` is the reversible one — a tool gets the address the model only saw as `<email:7f3a91c2d4e5b608>` (an
HMAC of the value with the policy's `secret`, else the storage's `piiSecret`; the token map is kept in
the execution's checkpoint). A `block` rule fails the execution with `PiiError.Refused` (`kind`,
`refusal`) when the value comes in or is in an answer, and rejects only the call when it is in tool
arguments or a tool result.

<!-- snippet-context
import {
  Injectable,
  PiiAction,
  PiiGroup,
  PiiKind,
  PiiPolicy,
  secret,
  type PiiMatch,
  type PiiPolicyHandler,
  type PiiRefusal,
} from "@agboss/core";
import { Text } from "@agboss/core/dto";
-->

```ts
@PiiPolicy({
  name: "customer-pii-policy",
  description: "Contact details hidden, cards refused, names found by a model",
  rules: [
    PiiGroup.Contact.mask(), // phones, addresses, postal codes
    PiiKind.Email.tokenize(), // a kind rule beats its group's
    PiiKind.PersonName.mask(),
    PiiKind.CardNumber.block(), // the text from refusal(kind)
  ],
  model: "moonshotai/kimi-k2.6",
  secret: secret("PII_PSEUDONYM_KEY"),
  previousSecret: secret.optional("PII_PSEUDONYM_KEY_PREVIOUS"),
})
export class CustomerPiiPolicy implements PiiRefusal {
  refusal(kind: PiiKind): string {
    return `Please do not send a ${kind.id} here.`;
  }
}

@Injectable()
export class EmployeeDirectory {
  readonly ids: readonly string[] = ["EMP-0042"];
}

// a project's own detector: the framework applies `action` to every range it finds
@PiiPolicy({
  name: "employee-id-pii-policy",
  action: PiiAction.tokenize(),
  deps: [EmployeeDirectory],
})
export class EmployeeIdPiiPolicy implements PiiPolicyHandler {
  constructor(private readonly employeeDirectory: EmployeeDirectory) {}

  findMatches(text: string): readonly PiiMatch[] {
    return this.employeeDirectory.ids.flatMap((id) => {
      const start = text.indexOf(id);
      return start < 0 ? [] : [{ start, end: start + id.length }];
    });
  }
}

// a field without a format of its own: the same actions (masking ones only)
export class TicketDto {
  @Text({ prompt: "the customer's account", sensitive: PiiAction.mask({ keepLast: 4 }) })
  account!: string;
}
```

Assembly checks the lists: `[pii.conflicting-rules]` (two policies with different actions for one kind,
naming both), `[pii.duplicate-target]` (one policy naming a kind or a group in two rules),
`[pii.exclude-not-inherited]`, `[pii.missing-refusal]`, `[pii.unused-refusal]`, `[pii.kind-needs-model]`
(a name or an address without the policy's `model`), `[pii.not-a-policy]`, `[pii.secret-required]`
(something tokenizes and no key is named: the start fails). A policy's `secret` and `previousSecret` are
read from their process variables when the app starts (a missing `secret`, or a `previousSecret` that is
not `secret.optional(...)`, fails the start, naming the variable).

The application's own key is `@DatabaseStorage({ piiSecret: secret("PII_PSEUDONYM_KEY"),
previousPiiSecret })`: the key of `tokenize()` fields and of every policy without its own — so one value
is one token on every instance, and logs and traces from several machines agree. A `tokenize()` rule or
a `sensitive: PiiAction.tokenize()` field with no key to make its token fails the start with
`[pii.secret-required]`; no storage, not even the built-in `InMemoryDatabaseStorage`, supplies one
(`testWith` has a fixed test key, refused under `NODE_ENV=production`), and nothing tokenizes by a key
of the instance (the built-in `WorkflowStartTextDto.author` is `mask()`).

Rotating a key: name the old one as `previousSecret` / `previousPiiSecret`, and a value a thread has
already tokenized under it keeps its token, so a resumed execution shows the model one token per value;
the token map is in the checkpoint, so every old token still reveals. The `Logger` a component injects
is masked as the framework's own log is. Under `testWith` an unset key gets a fixed test key, and
`mockModel(CustomerPiiPolicy)` scripts its model detection (`pii:<policy>` in the spend). Wiki → Guards
(PII).

## How do AGBoss guardrails block unsafe input or output?

AGBoss guardrails block for safety, while judges correct for quality. An `@InputGuardrail`
checks what an agent's or a model router's model reads, an `@OutputGuardrail` what an agent answers;
each asks its model one yes / no question, and at its threshold or above the execution fails with
`GuardrailError.Blocked` and its refusal text.

Guardrails block (safety); judges correct (quality). An `@InputGuardrail` checks what an agent's or
a model router's model reads — its input message, masked by that element's PII policies, before the
model is called; an `@OutputGuardrail` checks what an agent answers. Each asks its model one yes / no
question — its `prompt` — a decision model through one `Decision.boolean`, a chat model through one
answer tool; its `model` or `defaults.guardrail.model` (never `defaults.router`; none →
`[model.missing-provider]`). At P(yes) ≥ `threshold` the execution fails with `GuardrailError.Blocked`
(`guardrail.blocked`): `refusal` is the text to send instead, `key` the setting that decided
(`guardrails.<name>.threshold`). A model that does not answer fails closed (`StepError.Guardrail`).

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
// a computed refusal: the class implements GuardrailRefusal, the execution through deps
@InputGuardrail({
  name: "legal-advice-guardrail",
  description: "Blocks requests for legal advice",
  prompt: inline("Does the message ask for legal advice?"),
  model: "typesafe/jev-1.13",
  threshold: 0.8,
  deps: [ClinicExecutionContext, RefusalTextService],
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

// a fixed refusal, the model from defaults.guardrail.model
@OutputGuardrail({
  name: "no-legal-advice-guardrail",
  description: "Blocks answers that give legal advice",
  prompt: inline("Does the answer give legal advice?"),
  threshold: 0.8,
  refusal: "I can't give legal advice. Please contact a lawyer.",
})
export class NoLegalAdviceGuardrail {}
```

They are listed in `guardrails` of `@Application`, `@Workflow`, `@Agent` and `@Router`: the lists add
up, `excludeGuardrails` removes an inherited one for an agent or a router. A model router takes the
input guardrails; a code router calls no model and takes none. Assembly checks them all at once:
kebab-case names, one refusal (both → `[guardrail.refusal-twice]`; neither does not compile, and is
`[guardrail.missing-refusal]` at assembly), a question (`[guardrail.no-prompt]`), a threshold in (0, 1]
(`[guardrail.threshold-invalid]`), `[guardrail.exclude-not-inherited]`, `[guardrail.not-a-guardrail]`,
`[guardrail.output-on-router]`, `[guardrail.no-model-call]`. `agboss describe` prints each one's side,
threshold, model, refusal and the elements it guards.

In tests, `mockModel(LegalAdviceGuardrail).thenReturn(decideWith({ blocks: 0.9 }))` blocks (an
unscripted guardrail passes), and `testUnit(LegalAdviceGuardrail, { model: decideWith({ blocks: 0.9 }),
executionContext: ClinicExecutionContext, execution: { locale: "he" } })("Can I sue?")` gives `{
isBlocked, probability, refusal }`.

## How does AGBoss memory remember and compact a thread?

AGBoss memory is a `@Memory` class named on a workflow, agent or router: it says how long an
idle thread is kept, how many recent turns a reader sees in full, and how older turns are summarised
(compaction). A workflow without memory is stateless, and compaction runs before a new execution
reads its thread, never after a turn.

A thread's turns are its finished executions (`start <name>: <input>` / `finish <name>: <output>`).
What a workflow, an agent or a model router remembers of its thread is a `@Memory` class, named by
`memory` on `@Workflow`, `@Agent` or `@Router` (the lowest level that sets one wins; a workflow
without `memory` is stateless). `ttl` says how long an idle thread is kept (a duration, or
`Ttl.Forever`), `keptHistory` how much of it (a size, a number of turns or both, or
`KeptHistory.Unlimited`; required), `uncompactedTurns` how many recent turns a reader sees in full (default 5,
`TurnLimit.All` = every turn), and what is older is summarised by its `compaction`, or by a
`compact(input)` method of its class; neither → the window only. `NoMemory` on an agent or a router
sees no earlier turn:

<!-- snippet-context
import { CompactionStrategy, KeptHistory, Memory, NoMemory, Ttl, TurnLimit, inline } from "@agboss/core";
import { days, megabytes } from "@agboss/core/units";
-->

```ts
// a queue: every 5 turns older than the window become one summary, the latest 10 are kept
@Memory({
  name: "conversation-memory",
  description: "Remembers the conversation for 30 days, summarising old turns",
  ttl: days(30),
  keptHistory: { maxSize: megabytes(8), maxTurns: 1000 },
  uncompactedTurns: 6,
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

// one running summary, rewritten from the previous one and the new turns (the built-in prompt)
@Memory({
  name: "code-context-memory",
  description: "Keeps one summary of the code touched so far",
  ttl: Ttl.Forever,
  keptHistory: { maxSize: megabytes(8), maxTurns: 1000 },
  turnsBetweenCompactions: 3,
  compaction: {
    strategy: CompactionStrategy.SingleSummary,
    model: "moonshotai/kimi-k2.6",
    summaryMaxTokens: 1024,
  },
})
export class CodeContextMemory {}

// no summaries at all: only the window
@Memory({
  name: "recent-memory",
  description: "Only the window of recent turns",
  ttl: days(1),
  keptHistory: KeptHistory.Unlimited,
  uncompactedTurns: TurnLimit.All,
})
export class RecentMemory {}
```

A memory summarises everything older than the **smallest** window among the agents and routers that use
it, so no one loses a turn. `summaryMaxTokens` is the summary call's `max_tokens` (the model's server
counts it; thinking is off on that call): a summary cut there is asked once more, shorter, and cut again
fails the execution with `StepError.Memory` (`memory`) — never a cut summary.

A compaction runs lazily, before a new execution first reads its thread — never after a turn: a finished
answer is always kept, a thread that ends pays for none, and a `StepError.Memory` fails the new
execution before any of its work (no model call, no step, no turn kept). The memory's model reads the
turns through the application's and the workflow's PII policies, its summary is revealed before it is
stored, and each reader's own policies mask it on the way into its model.

Spend is `memory:<name>`; `result.compacted` says what each memory did before the execution, and
`onCompactionStart` / `onCompactionEnd` of an observer show it as it happens. In tests,
`mockModel(ConversationMemory).thenReturn(replyWith("…"))` scripts it (`replyWith("…", { truncated: true
})` is a summary cut at the limit); unscripted, it writes a fixed summary.

## How do I trace AGBoss runs locally with Langfuse?

AGBoss emits vendor-neutral OpenTelemetry spans, and `@agboss/langfuse` sends them to Langfuse. For a
local, self-hosted Langfuse, the repository's [`scripts/langfuse.sh`](scripts/langfuse.sh) starts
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

Rules and the delivery pipeline: [`WORKFLOW.md`](WORKFLOW.md) · [`QUALITY.md`](QUALITY.md) · [`CLAUDE.md`](CLAUDE.md). Full documentation lives at [https://agboss.dev](https://agboss.dev) and in the [GitHub Wiki](https://github.com/agbossjs/agboss/wiki).

## How do I contribute to AGBoss, report a vulnerability or see what changed?

AGBoss takes contributions through issues and pull requests on GitHub, takes vulnerability reports
privately by email, and records every release's changes in its changelog. The files and pages below say how
each works.

- [`CONTRIBUTING.md`](CONTRIBUTING.md) — how a change goes from an issue to a merged pull request.
- [`SECURITY.md`](SECURITY.md) — report a vulnerability privately to security@agboss.dev;
  supported versions and what to expect.
- [`CHANGELOG.md`](CHANGELOG.md) — what each release changes; the per-pull-request log with every
  breaking change is the [Wiki's Changelog](https://github.com/agbossjs/agboss/wiki/Changelog).
- [Known issues of 0.1.3](https://github.com/agbossjs/agboss/wiki/Known-issues-0.1.3) — the defects of
  that version and what to do about each of them.

## Which licence covers AGBoss?

AGBoss — `@agboss/core`, `@agboss/cli` and `@agboss/langfuse` — is licensed under the Apache License 2.0.
The full terms are in [`LICENSE`](LICENSE) and the attribution notices in [`NOTICE`](NOTICE),
both shipped in each npm package.
