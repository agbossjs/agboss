# AGBoss

[![CI](https://github.com/agbossjs/agboss/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/agbossjs/agboss/actions/workflows/ci.yml)
[![coverage](https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/agbossjs/agboss/badges/coverage.json)](https://github.com/agbossjs/agboss)

Typed agent workflows on LangGraph, in TypeScript. Agents, tools, MCP servers and knowledge bases are
**Angular-style components** — annotated classes, wired by a `@Workflow` module, dependencies through
the constructor, every link checked by the compiler. Routing and judging by decision models (Jev, …),
FinOps on every call, Turns and evaluation, profiles and comparisons, tracing.

The repository holds two things:

1. **The framework** — the npm package `@agboss/core` (`packages/agboss`), its CLI package `@agboss/cli` (the command `agboss`)
   (`packages/agboss-cli`), the in-repo example `examples/flow-patterns`, and the eight standalone
   reference applications in [`agbossjs/agboss-examples`](https://github.com/agbossjs/agboss-examples)
   (`01-hello-agboss` through [`08-job-scout`](https://github.com/agbossjs/agboss-examples/tree/main/08-job-scout), #489).
2. **The delivery conveyor** — how the code is built with Claude Code: tickets move
   **Triage → Backlog → In progress → Test → Done** on the repo's board. See
   [Delivery Pipeline](Delivery-Pipeline).

Every ` ```ts ` block of this wiki compiles against the current package: CI clones the wiki and runs
`node scripts/check-docs.mjs --wiki wiki` (the same check as the repo's docs). The project skills
the package ships (`packages/agboss/skills/**`, #305) are checked the same way by `npm run check:docs`,
plus: `SKILL.md`'s version header is the package's version, every `[x.y]` code they mention exists,
the names of their matrix (`packages/agboss/tests/skills/coverage.ts`) are in their files and
exported by a public entry, and — once reference 11 declares its catalog complete — it lists every
`RuleCode`.

The defects of the released version, and what to do about each of them: [Known issues of 0.1.3](Known-issues-0.1.3).

How to go from 0.1.3 to 0.1.4, in which order, and what changes in your code: [Upgrading to 0.1.4](Upgrading-to-0.1.4).

---

## Quick start

```bash
npx --yes --package=@agboss/cli agboss create my-agents   # questionnaire → a working project (see [CLI](CLI))
cd my-agents                                # put your OPENROUTER_API_KEY in .env
npx agboss chat
```

Or add it to a project: `npm i @agboss/core` and `npm i -D @agboss/cli`, then write the
components ([Components](Components)).

The project is ready for coding agents (#305): `AGENTS.md` (Cursor, Codex, …) and a one-line
`CLAUDE.md` (`@AGENTS.md`, for Claude Code) route each task to the framework's skills in
`.agents/skills/agboss/` (committed; `.claude/skills/agboss` links to it for Claude Code), which `agboss check` keeps equal to the installed `agboss`. Put the
project's own rules under `## Project rules` in `AGENTS.md` — never in the skills folder, which is
replaced on every upgrade ([CLI → Project skills](CLI#project-skills-for-coding-agents-305)).

## Agent Core

```mermaid
flowchart LR
  T([message]) --> B{daily limit left?}
  B -- no --> X([LimitError, no calls])
  B -- yes --> E[workflow start]
  E --> R{router · Jev<br/>input guardrails}
  R -- profiler / scout / … --> A[agent · Kimi<br/>input + output guardrails]
  A --> C[workflow finish]
  C --> O([answer + path + cost report])
```

The workflow file is the graph: **paths** through a **workflow start**, **routers**, **agents**,
**actions** and **workflow finishes**, each step's result written on the edge ([Workflow](Workflow)).
A message enters at the workflow start; a **router** chooses one of its routes, an **agent** reads
its typed input from the path and answers, and the path goes on to a **workflow finish** — loops are
explicit and bounded by `maxVisits`. Limits (steps, visits, spend per run and per day) fail the run
instead of letting it loop, unless the path's `.onError(…)` takes the failure. The result
(`ExecutionOutput`) is the finish's output, the path taken and an itemised cost report.

### What makes it a framework, not an example

| Property                        | How                                                                                                                                                                                                                                     |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Components**                  | Agents, tools and MCP servers are annotated classes in folders; a `@Workflow` module wires them by class reference ([Components](Components))                                                                                           |
| **Routing by a decision model** | Routers default to **Jev** (TypeSafe) via the OpenRouter Decisions API: calibrated probabilities over the options and exact cost per call, instead of parsing free text. Any `@Router` can name a chat model instead → [Routers](Routers) |
| **Routers are isolated**        | A router engine sees only `{ input, options }` and returns `decided \| failed`; inside the framework it cannot import the graph or agents (ESLint-enforced) and has its own tests                                                       |
| **Model providers**             | Every model comes from a `@ModelProvider` (drivers for OpenRouter, OpenAI-compatible servers, Anthropic, Gemini, Vertex, Bedrock, Azure OpenAI and the Decisions API): timeouts, retries, circuit breakers, costs, reasoning and caching per provider → [Model providers](Model-providers)                              |
| **FinOps built in**             | Every call is recorded (tokens, cache hits, USD, source of the price). Money is capped by `@Budget` components — per execution, per tenant and for the whole application per day / week / month (UTC), counted call by call in the application's ledger → [FinOps](FinOps)       |
| **Typed end to end**            | Strict TypeScript, DTO classes at every boundary, deps checked against constructors, scripted test turns typed by the tool's input                                                                                                    |
| **Tested without spending**     | `@agboss/core/testing` runs a whole workflow with scripted models and the network blocked ([Testing](Testing)); real calls only in `make smoke`                                                                                         |

### Run the example

```bash
npm install && npm run build          # at the repo root
cd examples/flow-patterns && npm run describe   # every workflow, its paths and inputs — no API key
```

The job scout (resume → search brief → Greenhouse jobs ranked by Jev) is [`08-job-scout`](https://github.com/agbossjs/agboss-examples/tree/main/08-job-scout) of
agbossjs/agboss-examples: clone it and run its `check`, `test` and `demo` offline at $0.

More: [Example](Example) (covering [`agbossjs/agboss-examples`](https://github.com/agbossjs/agboss-examples) `01-hello-agboss` .. `08-job-scout`, and `examples/flow-patterns`). `npm run studio` (repo root) opens flow-patterns in LangGraph Studio —
`agboss studio` in any project, no `studio.ts` or `langgraph.json` of its own ([CLI](CLI#watch-mode-and-studio-268)).

### Public entries

`@agboss/core` (decorators, DI, flow DSL, settings, profiles, observers, judges and decisions,
`createApp`, errors, types), its `/dto`, `/units`, `/models`, `/testing` (+ `/testing/setup`,
`/testing/vitest`, `/testing/contracts`, `/testing/faults`), `/stores`, `/describe`, `/eval`,
`/eslint`, `/http`, `/cloud` and `/channel-transport`, and the integrations `/mcp`, `/rag` and `/a2a`. The older entries
were removed in 0.1.1; `agboss migrate imports` rewrites them.

### Code map (`packages/agboss/src/`)

| Path          | What lives there                                                                             |
| ------------- | ---------------------------------------------------------------------------------------------- |
| `application/`, `app/` | `@Application`, `createApp(App)` → `app.execute` / `resume` / `cancel` / `close`; wiring |
| `components/` | `@Tool` `@Agent` `@Injectable` `@Workflow` …, the DI container, assembly                     |
| `graph/`      | the flow DSL, assembly rules, LangGraph build, the agent loop, limits, settings             |
| `dto/`        | field decorators, DTO validation, the standard DTOs                                          |
| `routers/`    | isolated routing engines (Jev, LLM); public inside the framework only via `index.ts`         |
| `models/`     | model providers                                                                              |
| `finops/`     | usage records, cost, daily ledger                                                            |
| `testing/`    | `testWith(App)`, scripted gateway, matchers, VCR                                             |
| `index.ts`    | the root entry `agboss`                                                                |

Module dependency rules: [Architecture](Architecture).

---

## Reference sections of the `@agboss/core` README

Moved here from the npm README: [Storage, the Clock and ids](Core-Storage-Clock-And-Ids) ·
[Routing, parallel and sub-workflows](Core-Routing-Parallel-And-Sub-workflows) ·
[CLI on an application](Core-CLI-On-An-Application) · [The examples](Core-Examples) ·
[Environments](Core-Environments) · [Quality gates](Core-Quality-Gates) ·
[Execution context and observers](Core-Execution-Context-And-Observers) ·
[PII policies](Core-PII-Policies) · [Guardrails](Core-Guardrails) ·
[Memory and compaction](Core-Memory-And-Compaction)

## Working in this repo

| Kind of knowledge                                      | Place                                                  |
| ------------------------------------------------------ | ------------------------------------------------------ |
| Tickets, discussion, **specs, implementation plans**   | GitHub Issues                                          |
| How the system works **now**                           | this Wiki                                              |
| Why a significant decision was made                    | Wiki pages `ADR-NNNN-…` → [ADR](ADR)                   |
| The words of 0.1.2, exit codes, build identity         | [Glossary](Glossary)                                   |
| Rules for code, types, agents, FinOps, tests · process | `QUALITY.md` · `WORKFLOW.md` · `CLAUDE.md` in the repo |
| The truth                                              | the code                                               |

No specs, plans or docs are stored as files in the repository.

**Board**: [Project](https://github.com/users/PavelRavvich/projects/5) — stage of every ticket; Done is set by a human.

**Branches**: `main` is the default branch; work branches are `<type>-<issue>` (e.g. `feature-12`), start from
`main` and return to it through a PR; releases are tags on `main`. The local gate is `make check` (build, API reports, compiled docs, format,
lint, types, tests with coverage).

**Try it:** [Example](Example).
