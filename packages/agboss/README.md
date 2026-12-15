# AGBoss — HarnessDSL, a Typed Language for Agent Harnesses

[![Docs](https://img.shields.io/badge/docs-agboss.dev-258ceb)](https://agboss.dev)
[![npm @agboss/core](https://img.shields.io/npm/v/@agboss/core?label=%40agboss%2Fcore&color=258ceb)](https://www.npmjs.com/package/@agboss/core)
[![npm @agboss/cli](https://img.shields.io/npm/v/@agboss/cli?label=%40agboss%2Fcli&color=258ceb)](https://www.npmjs.com/package/@agboss/cli)
[![License](https://img.shields.io/badge/License-Apache_2.0-258ceb.svg)](https://www.apache.org/licenses/LICENSE-2.0)
[![CI](https://github.com/agbossjs/agboss/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/agbossjs/agboss/actions/workflows/ci.yml)
[![coverage](https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/agbossjs/agboss/badges/coverage.json)](https://github.com/agbossjs/agboss/actions/workflows/ci.yml)

**AGBoss** ([agboss.dev](https://agboss.dev)) is **HarnessDSL**: a typed language for agent harnesses, embedded in TypeScript and compiled to [LangGraph](https://www.langchain.com/langgraph). You write a harness as strictly typed decorator classes (agents, routers, tools, actions) assembled in an `@Application`; the compiler, `agboss check`, rejects a harness that would break in production before any model is called, and the runtime keeps its guarantees when things fail, proven by tests that break it on purpose. **Verified before they run. Correct when things go wrong. Built to evolve for years.**

> **Current release (`v0.1.3`):** [`@agboss/core@0.1.3`](https://www.npmjs.com/package/@agboss/core) (production runtime) and [`@agboss/cli@0.1.3`](https://www.npmjs.com/package/@agboss/cli) (CLI & static workflow compiler) are publicly published on `registry.npmjs.org` under the official `agboss` npm organization.

**Documentation:** [https://agboss.dev](https://agboss.dev) · **Quick Start:** [https://agboss.dev/getting-started/quick-start/](https://agboss.dev/getting-started/quick-start/) · **CLI Reference:** [https://agboss.dev/cli/](https://agboss.dev/cli/) · **Examples:** [https://github.com/agbossjs/agboss-examples](https://github.com/agbossjs/agboss-examples)

## What does AGBoss give you?

| You need                                         | AGBoss gives you                                                                                                                                        | Where it lives                                         |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| A harness that cannot be wired wrong             | `agboss check` verifies the flow, the data each step reads (Path Scope), names, limits and budgets at compile time, before any model call               | `@agboss/cli`                                          |
| Correct behaviour when a step or a process fails | Fenced execution leases, child work-stealing across instances, declared compensation (`compensateWith` / `committedBy`) with automatic LIFO rollback    | `@agboss/core`                                         |
| A hard cap on what a run may spend               | `@Budget` per execution, tenant and application, in dollars and tokens, checked before each call                                                        | `@agboss/core`                                         |
| A person in the loop                             | Two-phase pauses: `@ToolApproval`, `@ExternalTask`, `@Channel` with free-text reply interpreters                                                        | `@agboss/core`                                         |
| Sensitive data kept from models                  | `@PiiPolicy` masks and reveals values only at the model boundary                                                                                        | `@agboss/core`                                         |
| Many instances on one database                   | SQLite WAL by default; PostgreSQL, MongoDB and Redis stores for production                                                                              | `@agboss/postgres`, `@agboss/mongodb`, `@agboss/redis` |
| Agents that talk to other agents and tools       | MCP servers, A2A v1.0 endpoints and clients, signed Agent Mesh envelopes, knowledge bases (`@Rag`)                                                      | `@agboss/core`                                         |
| Proof that it works                              | `testWith` for whole applications, `testUnit` for single components, `@EvalSuite` with pass@k and pass^k, a fault suite that kills processes on purpose | `@agboss/core`, the store packages                     |

## Which packages are there?

| Package                                                              | Version | Role                                                                                                                                                                                |
| -------------------------------------------------------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`@agboss/core`](https://www.npmjs.com/package/@agboss/core)         | 0.1.3   | The production runtime: decorators, execution graph, DI container, store contracts, testing, evaluation                                                                             |
| [`@agboss/cli`](https://www.npmjs.com/package/@agboss/cli)           | 0.1.3   | The compiler and tools: `agboss check`, `create`, `generate`, `describe`, `chat`, `eval`, `studio`                                                                                  |
| [`@agboss/langfuse`](https://www.npmjs.com/package/@agboss/langfuse) | 0.1.3   | Langfuse tracing: `LangfuseTracer`, an adapter for `createApp({ tracerProvider })` that exports the PII-masked OpenTelemetry spans                                                  |
| [`@agboss/postgres`](https://www.npmjs.com/package/@agboss/postgres) | 0.1.3   | PostgreSQL stores: leases, checkpoints, records, queue, A2A tasks ([repository](https://github.com/agbossjs/postgres))                                                              |
| [`@agboss/mongodb`](https://www.npmjs.com/package/@agboss/mongodb)   | 0.1.3   | MongoDB stores on a replica set ([repository](https://github.com/agbossjs/mongodb))                                                                                                 |
| [`@agboss/redis`](https://www.npmjs.com/package/@agboss/redis)       | 0.1.3   | Redis coordination: leases, child queue, rate limits on a durable primary ([repository](https://github.com/agbossjs/redis))                                                         |
| [`@agboss/mysql`](https://www.npmjs.com/package/@agboss/mysql)       | 0.1.3   | MySQL stores: leases, checkpoints, records, queue, A2A tasks ([repository](https://github.com/agbossjs/mysql))                                                                      |
| [`@agboss/github`](https://www.npmjs.com/package/@agboss/github)     | 0.1.3   | GitHub channel: Issue and PR approvals by a comment (`/approve`, `/reject`), signed webhooks and NAT-free polling, no vendor SDK ([repository](https://github.com/agbossjs/github)) |
| [`@agboss/telegram`](https://www.npmjs.com/package/@agboss/telegram) | 0.1.3   | Telegram channel: inline approval buttons, threaded replies, signed webhooks and NAT-free polling, no vendor SDK ([repository](https://github.com/agbossjs/telegram))               |
| [`@agboss/slack`](https://www.npmjs.com/package/@agboss/slack)       | 0.1.3   | Slack channel: Block Kit approval cards, signed webhooks and Socket Mode behind NAT, no vendor SDK ([repository](https://github.com/agbossjs/slack))                                |

## Which LangGraph and LangChain versions are supported?

`@agboss/core` depends on `^<floor>` of each LangChain package and is tested on both ends of that range: the
**floor**, the oldest release it supports, and the **ceiling**, the newest release its lockfile resolves. Pull
requests run the ceiling; every night both bands run the unit, checkpoint-conformance and fault suites
([`langchain-matrix.yml`](https://github.com/agbossjs/agboss/blob/main/.github/workflows/langchain-matrix.yml)), and a weekly job opens a pull request that moves the ceiling to the newest
stable release. The floor moves only by a maintainer's decision, noted in the changelog. The versions live in
[`langchain-matrix.json`](https://github.com/agbossjs/agboss/blob/main/langchain-matrix.json); a test keeps this table equal to it. Every LangChain import of the framework goes
through one adapter (`src/langchain-adapter/`), so a difference between versions is handled in one place, and no
LangChain type is part of the root API.

<!-- langchain-matrix:start -->

| Package                           | Floor (oldest supported) | Ceiling (newest tested) |
| --------------------------------- | ------------------------ | ----------------------- |
| `@langchain/core`                 | 1.2.12                   | 1.5.4                   |
| `@langchain/langgraph`            | 1.4.17                   | 1.8.0                   |
| `@langchain/langgraph-checkpoint` | 1.2.0                    | 1.2.3                   |
| `@langchain/openai`               | 1.5.13                   | 1.8.8                   |

<!-- langchain-matrix:end -->

## Frequently asked questions

### What is HarnessDSL?

A typed language, embedded in TypeScript, for the harness around an agent: its flow, tools, limits, budgets, pauses and recovery. A harness is ordinary TypeScript classes with decorators; the compiler checks them and compiles the flow to a LangGraph graph.

### How is AGBoss different from LangGraph?

AGBoss compiles to LangGraph and uses it as the execution engine. It adds what LangGraph leaves to you: compile-time verification of the whole harness, declared compensation, cost budgets, PII masking at the model boundary, fenced leases for several instances, and tests that inject failures.

### What do I need to run it?

Node.js 22.16 or newer and TypeScript. Models come through a model provider you list in the `@Application`: OpenRouter, any OpenAI-compatible API, the Decisions API for decision models, or your own transport.

### How do I start?

Run `npm exec --yes --package=@agboss/cli@0.1.3 -- agboss create my-app`, then `cd my-app && npm install`. The project comes with a working agent, a test that runs offline, and reference guides for AI coding agents.

### What is the licence?

Apache-2.0.

## Use it

### Option 1 — Create a new project

```bash
npm exec --yes --package=@agboss/cli@0.1.3 -- agboss create my-app
cd my-app
npm install
```

`npm exec --yes --package=@agboss/cli@0.1.3 -- agboss create my-app` (also available via `npx --yes --package=@agboss/cli@0.1.3 agboss create my-app`) scaffolds a complete project where `package.json` already lists [`@agboss/core`](https://www.npmjs.com/package/@agboss/core) in `dependencies` and [`@agboss/cli`](https://www.npmjs.com/package/@agboss/cli) in `devDependencies`, alongside `AGENTS.md` and `CLAUDE.md` (`@AGENTS.md`). Running `npm install` triggers `"postinstall": "npm run types"`, which runs `agboss check`, generates `.agboss/types.d.ts` for TypeScript, and unpacks 13 version-matched reference guides into `.agents/skills/agboss/` (`SKILL.md` + `references/01..13`, linked as `.claude/skills/agboss`) for your AI coding agent.

```bash
cp .env.example .env && npx agboss chat
# every name is the full one, as in `name` (#268): the CLI never adds a suffix for you
npx agboss g tool refund-tool --workflow my-app-workflow --agent my-app-assistant-agent
# one tool per OpenAPI 3 operation (DTOs, a client in services/, tests), wired into the agent
npx agboss g openapi pets --url ./pets.yaml --workflow my-app-workflow --agent my-app-assistant-agent
npx agboss g workflow onboarding-workflow   # a second workflow, listed in the @Application
# any layout: targets come from the workflow module, tests go where vitest looks, files are
# prettier-formatted; a rerun refuses — --force regenerates the files and keeps the wiring in them
# (tools, rag, MCP, judges, routes, …); --force --reset starts them over without it
```

### Option 2 — Add to an existing project

```bash
npm install @agboss/core
npm install -D @agboss/cli
npx agboss check
```

Why two packages?

- **`@agboss/core` (`dependencies`)** — the lightweight production runtime (decorators, execution graph, DI container, storage repository contracts, subpath entries `@agboss/core/dto`, `@agboss/core/testing`, `@agboss/core/eval`, `@agboss/core/eslint`, schemas, and bundled AI coding skills) that ships into your Docker / Kubernetes image.
- **`@agboss/cli` (`devDependencies`)** — the static graph compiler (`agboss check`), code generator (`agboss generate`), dev watcher (`agboss dev`), LangGraph Studio bridge (`agboss studio`), and local visual UI servers (`agboss eval ui`, `agboss hub ui`) that stay out of production container images.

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
import { WorkflowStartTextDto } from "@agboss/core/dto";

@Workflow({
  name: "job-scout-workflow",
  version: "1.0.0",
  historyTtl: Ttl.Forever,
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

The application is the one entry (#261): it lists the workflows, its **storage** (`storage:` — a
`@DatabaseStorage` class, #1321, optionally with a `@ClusterStorage` and an `@ObjectStorage`; none
listed → the built-in in-memory storage, nothing written to the home folder), the infrastructure
classes (`providers`: `Clock`, `IdGenerator`, your own services), its **model provider**
(`modelProvider`), every budget and its health checks (`healthChecks`). `createApp` and `testWith`
take it, never a workflow.

Model providers are infrastructure too (#266, #1313): a `@ModelProvider({ driver, timeout, … })`
class is an empty class whose **driver** (`OpenRouterDriver`, `OpenAiCompatibleDriver`,
`DecisionsDriver`) speaks one protocol and holds the connection — base URL and key are settings of
the driver (`secret("OPENROUTER_API_KEY")`, `env(…)`), not keys of the application's `defineEnv`. There is no
built-in provider and no provider is picked by a model's name: `@Application({ modelProvider })` names
the default one, and a workflow or a component overrides it with its own `modelProvider`
(component → workflow → application). A component that names none and an application that names none
fail assembly with `[model.missing-provider]`. A provider's own `model` / `models` (role names such as
`default` and `fast` to the vendor's names) say which model a component with no `model` of its own
gets. What a provider serves is its driver's kind: a chat driver answers agents and chat routers,
`DecisionsDriver` the decision models (Jev and the others) — a component of that kind names it
(`modelProvider: DecisionsModelProvider`), and `[model.incompatible-provider]` says when a kind does
not fit. `agboss describe` prints `model: … → <provider>` for each, `agboss gate check --models` checks
every model of every workflow of the application against its provider:

A provider's **policies** are app-wide too: `retryPolicy` retries one call (attempts, exponential
backoff with jitter, `Retry-After` honoured — the only place backoff is set); `rateLimitPolicy`
(`RateLimitPolicy.of({ maxConcurrentCalls, perMinute: { calls, tokens }, balancing })`) is one limit
for the whole application — every execution, tenant, parallel branch and instance shares it through
`RateLimitRepository` — a call without room waits (its signal ends the wait, its timeout starts only
with the room), waiting tenants share free slots by `QueueBalancingStrategy` (`TenantRoundRobin` by
default, `TenantLeastInFlight`, `TenantWeighted` by `tenant.weight`, `Fifo`), and a 429 pauses the
provider's whole queue for `Retry-After` on every instance, then halves this instance's
concurrency and grows it back by one a minute; `circuitBreakerPolicy` stops calling a provider that
is down — its state in `RateLimitRepository` as well. Without `rateLimitPolicy` there is no limit:
set it per your provider plan. A provider's `name` is optional (kebab-case; the class name by default); its key is a
`secret(…)` of its driver (`apiKey: secret("OPENROUTER_API_KEY")`):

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

## AI coding agents

`@agboss/core` ships its own guide for coding agents (#305), written for the installed version:
`skills/agboss/` in the package — `SKILL.md` and 13 references, from composition and the flow DSL to
tests, the error catalog and migrating a LangGraph graph (#424), every snippet compiled by the gate. `agboss create` writes four things
for agents:

- `AGENTS.md` (Cursor, Codex, …) — the project's instructions and a table routing each task to one
  reference; put the project's own rules under its `## Project rules`;
- `CLAUDE.md` — one line, `@AGENTS.md` (Claude Code reads `CLAUDE.md`);
- `.agents/skills/<name>/` for every skill the package ships (`agboss`, `agboss-pipeline`, `agboss-evolve`) — each with its manifest (`.agboss-skills.json`: the version, its API line, the skills revision and a
  sha256 per file): one copy, committed with the project, which Codex, Cursor, GitHub Copilot, Gemini CLI,
  Antigravity and Windsurf read natively. `.claude/skills/<name>` is a local link to each (a symlink, on
  Windows a junction) for Claude Code and Cline, made on each machine by `agboss skills sync` and git-ignored.
- `.gitattributes` — `.agents/skills/agboss*/** text eol=lf`, so the committed copy is the same bytes on every
  machine (a Windows checkout with `core.autocrlf` stays `current`).

`AGENTS.md` and `CLAUDE.md` are written once and never rewritten. The skills folder is the
framework's: `npx agboss skills sync` (and the project's `postinstall`, `npx agboss check`, `npx agboss dev` and
`npx agboss generate …`) makes it match the `@agboss/core` the project resolves — `skills: .agents/skills/agboss updated 0.1.0 → 0.2.0 (14 files)` after an upgrade, `linked .claude/skills/agboss` on a fresh clone (the committed copy is current, only the link is made; `installed` when the folder is missing), `repaired` with
`[skills.local-edit]` when a file was edited by hand. A newer compatible revision of the same version on disk (`0.1.2+r3`, hash-verified) is kept, not rewritten (`[skills.corrupt-revision]` when a file no longer matches, `[skills.newer-than-core]` for a newer core); `npx agboss skills status` reads it all without writing and `npx agboss --version` prints `{ cliVersion, coreVersion, skills }`. A manifest with no `revision` or `files` is `needs-sync` and rewritten; the link `.claude/skills/agboss` is checked on every run
(`[skills.link-blocked]`, `[skills.link-failed]` say what to do), and a personal `~/.claude/skills/agboss`
of another version, which Claude Code prefers, is `[skills.shadowed]`. A problem is a warning
(`[skills.sync-failed]`, `[skills.no-framework]`) and never changes the exit code; `--json` carries
`result.skills`. `"agboss": { "skills": false }` in `package.json` turns the sync off. More:
[Wiki → CLI](https://github.com/agbossjs/agboss/wiki/CLI).

**A code graph, optional (#480).** The project also comes ready for
[graphify](https://github.com/safishamsi/graphify), a queryable graph of the code built locally
with tree-sitter: `.graphifyignore` leaves out what is generated, installed, recorded or secret
(`.agboss/`, `node_modules/`, the skills folder, cassettes, `.env`), `.graphifyrc` holds graphify's
settings (none needed: its defaults), `graphify-out/` is git-ignored, and `AGENTS.md` and `SKILL.md`
tell the agent to ask the graph (`graphify affected "BillingAgent"`, `graphify query "…"`) before
reading many files — when there is one. Nothing depends on it: `agboss create` only says in one line
how to enable it (`graphify install --project && graphify update .`, offline, no key), and never
runs graphify.

## The examples

The standalone verified showcase (`agbossjs/agboss-examples`) and the in-repository example. Full list with what each one proves: [The examples](https://github.com/agbossjs/agboss/wiki/Core-Examples); the repository is [agbossjs/agboss-examples](https://github.com/agbossjs/agboss-examples).

## Public entries

Runtime package `@agboss/core` + dev/CI companion `@agboss/cli`; the root `@agboss/core` is the authoring API, and subpath entries keep integrations focused:

- `@agboss/core` — `@Workflow`, `@Agent`, `@Router`, `@Arbiter`, `@Tool`, `@ToolInterceptor`, `@Injectable`, `@Action`,
  `@WorkflowStart` / `@WorkflowFinish`, `@Judge`, `@InputGuardrail` / `@OutputGuardrail`,
  `@PiiPolicy`, `@ToolApproval`, `@ExternalTask`, `@Memory`,
  `InjectionToken`, `provide`, `env`, `secret`, `Secret`, the context levels (`ApplicationContext`,
  `TenantContext`, `ExecutionContext`, `ContextValues`), the path builder (`onStart`,
  `onAgent`, `onRouter`, `onAction`, `toAgent`, `toAction`, `toWorkflow`, `forEachItem`, `inParallel`, `toFinish`, `ChildPlacement`, …),
  `WorkflowSettings`, `@Application`, `createApp`, `@Budget`, the infrastructure contracts and SQLite / in-memory repositories (`Clock`,
  `IdGenerator`, `ChildExecutionQueueRepository`, `ExecutionHistoryRepository`, `MeshRequestRepository`, …),
  `Decision`, observers, errors and types
- `@agboss/core/dto` — field decorators (`@Text`, `@List`, …), the DTO wrappers (`listOf`, `oneOf`,
  `optional`, `variant`) and the standard DTOs
- `@agboss/core/units` — `usd()`, `seconds()`, `minutes()`, `hours()`, `kilobytes()`
- `@agboss/core/models` — model providers (`@ModelProvider`, `OpenRouterDriver`, `OpenAiCompatibleDriver`, `DecisionsDriver`, named by `@Application({ modelProvider })`)
- `@agboss/core/testing` — `testWith`, the 10 unit runners (`testUnit`), the scripts (`replyWith`, `routeTo`, `when`, `waitFor`, …), `ToolFailure`,
  `mockMcp`, `VirtualClock`, `SequentialIdGenerator`, VCR (`+ @agboss/core/testing/setup`: the matchers;
  `+ @agboss/core/testing/vitest`: `agbossVitest()`, the vitest preset)
- `@agboss/core/eval` — `@EvalSuite`, `EvalCascade`, `evalCase`, `turn`, `pastTurn`, `toolCall`, `toolInvariant`, `answerPause`, `replyToPause`
- `@agboss/core/mcp`, `/rag`, `/a2a`, `/memory` — integrations (`@McpServer`,
  `@McpEndpoint`, `@Rag`, `@A2AAgent`, `@A2AEndpoint`, `a2aHttpListener`, `HttpAuthenticator`, memory)
- `@agboss/core/eslint` — ESLint plugin (`agboss/no-component-state`, `agboss/no-direct-time`)

Importing `@agboss/core` has no side effects: tracing, the MCP SDK and SQLite load only when an app
uses them. The old entries `@agboss/core/core`, `/graph`, `/router`, `/tool` and `/channels` are
deprecated re-exports for one minor release (`/concurrency` went with the old flow DSL, #272); `agboss migrate imports` rewrites them
(and the renamed `Router` engine type → `RouterEngine`, root `McpServer` → `McpEndpoint` from
`@agboss/core/mcp`, testing `Duration` → `ClockDuration`, `TestClock` → `VirtualClock`). Every entry's surface is in
`packages/agboss/api/*.api.md`; `npm run api:update` after an intended API change.

## Repository

```
packages/agboss/      the framework runtime (published as `@agboss/core`)
packages/agboss-cli/  the CLI, static compiler & UI tools (published as `@agboss/cli`)
examples/flow-patterns/ the flow's patterns: a review loop, a code router, parallel launches (scripted tests only)
```

`make check` — build, API reports, compiled docs, format, lint, types, tests with coverage for both packages. `npm run dev` —
rebuild the framework on change. The framework never imports the examples, and the examples use
only `@agboss/core` — both enforced by ESLint.

## Reference sections

Longer reference sections live in the repository wiki:

- [Environments](https://github.com/agbossjs/agboss/wiki/Core-Environments) — `defineEnv`, `env(...)` and `secret(...)`: where an application reads its settings, and the profiles.
- [Quality gates (judges)](https://github.com/agbossjs/agboss/wiki/Core-Quality-Gates) — `@Judge` classes that check and retry an agent's reply, judge models and their cost.
- [Execution context and observers](https://github.com/agbossjs/agboss/wiki/Core-Execution-Context-And-Observers) — `ExecutionContext`, observers and their events, pauses (`@ToolApproval`, `@ExternalTask`, `@Channel`), `onStream` and the framework's log.
- [PII policies](https://github.com/agbossjs/agboss/wiki/Core-PII-Policies) — `@PiiPolicy`: which personal data models never see as is, and how values are masked and revealed.
- [Guardrails](https://github.com/agbossjs/agboss/wiki/Core-Guardrails) — `@InputGuardrail` and `@OutputGuardrail`: yes / no safety checks around an agent's model.
- [Memory and compaction](https://github.com/agbossjs/agboss/wiki/Core-Memory-And-Compaction) — `@Memory`: what a workflow, agent or router remembers of its thread, and compaction.

## Testing

A project's `vitest.config.ts` wraps its `test` options in `agbossVitest()` (`@agboss/core/testing/vitest`, #497):

```ts file=vitest.config.ts
import { defineConfig } from "vitest/config";
import { agbossVitest } from "@agboss/core/testing/vitest";

export default defineConfig({ test: agbossVitest({ include: ["tests/**/*.test.ts"] }) });
```

It loads AGBoss through vite, in the test's own module graph (`server.deps.inline` gains
`/@agboss\/core/`): installed from npm, the core is external to vitest, and the files it loads by path —
the application `testWith(W)` finds next to `W`, its profiles, eval suites — would bypass vite,
without their decorators and as a second set of classes. It also registers the matchers (`setupFiles`
gains `@agboss/core/testing/setup`, once). Your own `setupFiles` and `server.deps.inline` are merged,
never replaced; every other option passes through. Without it, `testWith(W)` fails with
`TestSetupError`: `the application of <workflow> was loaded outside vitest's module graph; use agbossVitest() from @agboss/core/testing/vitest in vitest.config.ts`
(the original error as its `cause`). `agboss create` writes this config.

`testWith(Application)` (`@agboss/core/testing`) runs the whole application in each test — its real
container and infrastructure, models by script, MCP servers stubbed, the network blocked, a
`VirtualClock` and deterministic ids (`thread-1`, `execution-1`, … per test, #313; an application
that lists its own `IdGenerator` keeps it). Scripts are typed by the generated `.agboss/types.d.ts` (`agboss check`, #262):
`replyWith(XDto, fields)` must be a class of the agent's output (a class outside its `oneOf` does
not compile), `routeTo(…)` a target of the router's routes — exactly one after `.onRoute(…)`, the
`OnDemand` targets it launches before `.inParallel([…])` (`routeTo()` only with an `Always`
route). `when(…)` binds turns to the node's input values, at any depth: a deep partial of each
field's `value` (the producer is not compared), `undefined` for an absent field, a `listOf` field by
length and position, the class of a polymorphic element as `expect.any(XDto)`; a call no script matches fails the
test, naming its input. A script is an expectation: a `thenReturn` turn no call took, or a `when(…)`
nothing matched, fails a test whose body passed (`thenReturnAlways` never does).
`waitFor(seconds(31))` before a turn makes the call take that long on the test's clock. A model
reply interpreter (#267) is scripted the same way, its input the pause's `{ ask, reply }` —
`mockModel(RefundReplyInterpreter).when({ reply: "ok, but only half" }).thenReturn(replyWith(ToolCallApprovalDecisionDto, { approved: true, … }))`,
one on a decision model with `decideWith({ approved: 0.9 })` (#267 S124);
a code one is created by the container and replaced with `mockService(Interpreter).interpret`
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

Calls are checked with Vitest's names on `mockModel(X)` and `mockAction(A)` (the action still runs):
`.inputs`, `toHaveBeenCalledWith(…)` (the matcher of `when`), `toHaveBeenCalledTimes(n)` (model
calls; an action's executions), `toHaveReturned(XDto, fields?)`; on anything else — a `vi.fn()`, a
`mockService(…)` method — they are Vitest's own. `toHaveBeenAskedWith` checks the prompt itself. Errors
are caused the real way — `failWith(ModelFailure.…)`, a rejecting `mockService(…)`,
`mockTool(Tool).thenFail(ToolFailure.Timeout)`, scripts that reach a limit, `app.cancel` — and
matched with `rejects.toFailWith(ErrorClass, { …fields, cause: CauseClass })` through the cause
chain; the testing API has no way to create a framework error.

Parallel branches run one at a time in a test, in listed / item order (`TestConcurrency.Sequential`,
the default); `TestConcurrency.Real` runs them as production does, and
`TestConcurrency.inOrder([step(A), step(B)])` makes them complete in that order — a race, a
a failing branch or a quorum gives the same result on every run. One component is tested on its own with
a unit runner: `testUnit` — its own container (`services` replace classes by classes, `env` overrides
the `defineEnv` variables), the frame of its step (`executionContext.signal` with a `timeout`, `SpendRecorder`),
its model by script; each call gives `{ output, spend }`.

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
  const { output } = await runJudge({ variant: PlainTextDto, output: reply, task: "Find TS jobs", attempt: 0 });

  expect(output.passed).toBe(true);
});
```

## FinOps

Every model call is a usage record (caller, model, tokens, USD) in the run's `spend`
(`ExecutionOutput.spend`: total, per caller, per category) and in the counters of every budget of
the execution (the application's `CostLedgerRepository`, in memory unless one is listed).

**Money limits are `@Budget` components** (#261), all of them in `@Application({ budgets })`
(written in `src/budgets/`), one template — `@Budget({ name, scope, period?, workflow?,
deps? })` on a class that `implements BudgetHandler`, one method `maxSpend(): Usd | Promise<Usd>`:

- `BudgetScope.Execution` — one full pass of `app.execute`: a workflow's own (`workflow: X`, at
  most one) or the one default (no `workflow`) for every workflow without its own;
- `BudgetScope.Tenant` — one organization (`tenantId`) per `BudgetPeriod.Day | Week | Month` (UTC);
- `BudgetScope.Application` — the whole application per period.

Every workflow is covered (`[budget.execution-budget-required]`), there is at least one tenant and
one application budget (`[budget.tenant-budget-required]`, `[budget.application-budget-required]`),
and no workflow has two (`[budget.duplicate-execution-budget]`,
`[budget.duplicate-default-execution-budget]`) — checked at assembly. `maxSpend()` is read once per
execution, at its start, in its `ExecutionContext` (a budget injects it, or the project's tenant
context, or a service such as billing — a trusted source, never the request body) and kept for the
whole execution, a resume included; the ledger keeps the last one read. Before the first step every
budget is checked — one exhausted rejects the execution (`onExecutionRejected`); every model call's real
cost is then counted in all of them, and before the next step or model call the first exhausted
stops the execution with `LimitError.Budget` — `budget` (`{ name }`), `scope`, `key` (the
application's name, the `tenantId` or the execution's id), `maxSpend`, `spent`, and a sentence:
`tenant acme spent $40.05 today; tenant-daily-budget allows $40`. `.onError(LimitError.Budget, …)`
takes it. Nothing is reserved: a budget protects from draining money, so parallel executions of one
tenant may overrun it a little, and a budget is exceeded by at most (#664) the calls in flight when it
was exhausted (a cost is known after its call), plus the spend of the steps it never holds back — the
undos, automatic or a side path's, and the actions of the side path that took a limit, step by step
—, plus, across instances, what the steps spend — other trees' and the tree's own on another instance
— that read the counters before that spend was in the ledger (one write after it was made, #727): within one tree every call counts the moment it is made,
and the call that exhausts a budget aborts the in-flight calls of the parallel branches beside it
(#338). A decision a
tool's service makes through `DecisionModel` is the tool's spend (`tool:<name>`). A paid service
that is **not** a model is recorded with `SpendRecorder` (`deps: [SpendRecorder]`, in a `@Tool` or
an `@Action`): the record joins the spend of the current tool call or step and counts in the same
budgets. Called outside a step or a tool call, `record` throws `SpendOutsideStepError`
(`[spend.outside-step]`).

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

A budget is unit-tested without the container —
`new TenantDailyBudget(testExecutionContext({ tenantContext: ShopTenantContext, tenant: { dailyBudgetUsd: 40 } }).tenant).maxSpend()`
is `usd(40)` — and an application test reaches an exhausted one the real way:
`mockService(TenantDailyBudget).maxSpend.mockReturnValue(usd(0.01))` plus a scripted cost
(`replyWith(…, { cost: usd(0.02) })`). Steps are not money: `@Workflow({ executionLimits: { maxSteps } })` (default
(agents + routers) × 3; `LimitError.Steps`), checked at assembly too —
`[limits.max-steps-too-low]` when no finish fits in a hand-set `maxSteps`, or when the default
cannot hold the worst case of a per-item launch (`maxItems` runs: set `maxSteps`),
`[limits.branch-exceeds-max-steps]`, `[limits.max-steps-unused]`.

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

## Tracing (local, optional)

```bash
scripts/langfuse.sh up   # self-hosted Langfuse in Docker, keys written to .env
```

Then give the application `createApp(App, { tracerProvider: LangfuseTracer.fromEnv() })` (`@agboss/langfuse`): every run is traced at http://localhost:3000. Details: [Observability & Tracing Guide](https://agboss.dev/guides/observability-and-tracing/) · [Wiki → Tracing](https://github.com/agbossjs/agboss/wiki/Tracing).

## The conveyor

Tickets move across the GitHub Project board of the repo:

| Stage              | Skill          | Result                                                                                                |
| ------------------ | -------------- | ----------------------------------------------------------------------------------------------------- |
| Triage             | `triage`       | business side clarified through quizzes; issue(s) created or updated, split into sub-issues if needed |
| Backlog            | `spec-session` | spec, implementation plan, automated + manual acceptance criteria — in the issue                      |
| In progress → Test | `implement`    | independent issues in parallel; branch + PR per issue, merged to `main`; manual-test handoff          |
| Done               | a human        | after manual acceptance                                                                               |

Rules and the delivery pipeline: [`WORKFLOW.md`](https://github.com/agbossjs/agboss/blob/main/WORKFLOW.md) · [`QUALITY.md`](https://github.com/agbossjs/agboss/blob/main/QUALITY.md) · [`CLAUDE.md`](https://github.com/agbossjs/agboss/blob/main/CLAUDE.md). Full documentation lives at [https://agboss.dev](https://agboss.dev) and in the [GitHub Wiki](https://github.com/agbossjs/agboss/wiki).

## Contributing, security and changes

- [`CONTRIBUTING.md`](https://github.com/agbossjs/agboss/blob/main/CONTRIBUTING.md) — how a change
  goes from an issue to a merged pull request.
- [`SECURITY.md`](https://github.com/agbossjs/agboss/blob/main/SECURITY.md) — report a
  vulnerability privately to security@agboss.dev; supported versions and what to expect.
- [`CHANGELOG.md`](https://github.com/agbossjs/agboss/blob/main/CHANGELOG.md) — what each release
  changes; the per-pull-request log with every breaking change is the
  [Wiki's Changelog](https://github.com/agbossjs/agboss/wiki/Changelog).

## License
