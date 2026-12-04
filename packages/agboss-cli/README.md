# @agboss/cli — the HarnessDSL command line

[![Docs](https://img.shields.io/badge/docs-agboss.dev%2Fcli-258ceb)](https://agboss.dev/cli/)
[![npm](https://img.shields.io/npm/v/@agboss/cli?color=258ceb)](https://www.npmjs.com/package/@agboss/cli)
[![License](https://img.shields.io/badge/License-Apache_2.0-258ceb.svg)](https://www.apache.org/licenses/LICENSE-2.0)

`@agboss/cli` is the command line of [**AGBoss**](https://agboss.dev) — HarnessDSL, a typed language for agent harnesses, embedded in TypeScript and compiled to [LangGraph](https://www.langchain.com/langgraph). It provides the `agboss` (short alias `agb`) command: the compiler check (`agboss check`) that rejects the harness that would break in production before any model is called, the project scaffolder (`agboss create`), the code generator (`agboss generate`), the evaluation runner (`agboss eval`), and the local Mesh Hub UI (`agboss hub`).

> **Current release (`v0.1.1`):** [`@agboss/core@0.1.1`](https://www.npmjs.com/package/@agboss/core) (production runtime) and [`@agboss/cli@0.1.1`](https://www.npmjs.com/package/@agboss/cli) (CLI & static workflow compiler) are publicly published on `registry.npmjs.org` under the official `agboss` npm organization.

## How to install and start (Quick Start)

### Option 1 — Create a new project

```bash
npm exec --yes --package=@agboss/cli@0.1.1 -- agboss create my-app
cd my-app
npm install
```

`npm exec --yes --package=@agboss/cli@0.1.1 -- agboss create my-app` (also available via `npx --yes --package=@agboss/cli@0.1.1 agboss create my-app`) creates a project with [`@agboss/core`](https://www.npmjs.com/package/@agboss/core) in `dependencies`, [`@agboss/cli`](https://www.npmjs.com/package/@agboss/cli) in `devDependencies`, `AGENTS.md`, and `CLAUDE.md` (`@AGENTS.md`). Running `npm install` triggers `"postinstall": "npm run types"`, which runs `agboss check`, generates `.agboss/types.d.ts`, and unpacks 13 version-matched reference guides into `.claude/skills/agboss/` (`SKILL.md` + `references/01..13`) for your AI coding agent.

### Option 2 — Add to an existing project

```bash
npm install @agboss/core
npm install -D @agboss/cli
npx agboss check
```

Why two packages?

- **`@agboss/core` (`dependencies`)** — lightweight production runtime (decorators, execution graph, DI container, repository contracts, subpaths `@agboss/core/dto`, `@agboss/core/testing`, `@agboss/core/eval`, `@agboss/core/eslint`, schemas, and bundled AI skills) shipped into Docker / Kubernetes.
- **`@agboss/cli` (`devDependencies`)** — static graph compiler (`agboss check`), code generator (`agboss generate`), dev watcher (`agboss dev`), Studio bridge (`agboss studio`), and local UI servers (`agboss eval ui`, `agboss hub ui`) that do not bloat production container images.

## Core Commands

| Command                                                       | Description                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agboss create <name>` (`agb c`)                              | Scaffold a new AGBoss project with `@Application`, workflow, `src/config/app.env.ts` (`defineEnv`) with a test profile, `.agboss/types.d.ts`, 13 AI skill modules, and Vitest tests                                                                                                                                                                                                                                 |
| `agboss generate <kind> <name>` (`agb g`)                     | Generate and wire an `agent`, `router`, `arbiter`, `tool`, `mcp`, `rag`, `workflow`, `openapi` client, or `eval-case` (`--from-execution <id>`) by full name                                                                                                                                                                                                                                                        |
| `agboss check`                                                | Generate `.agboss/types.d.ts`, sync `.agents/skills/agboss/` (and the `.claude/skills/agboss` link), and statically verify all Flow DSL paths, DTO slots, and assembly rules without calling models                                                                                                                                                                                                                 |
| `agboss gate check <trigger>` / `gate run <trigger>`          | The project gate: the process's variables and stale VCR cassettes (`gate check`, plus `--models` to verify models against `@ModelProvider`), or every stage a trigger declares in `gates.yaml` (`gate run`); a warning fails it only where the policy says `language: { warnings: error }`                                                                                                                          |
| `agboss check --against <path...>`                            | Verify cross-service `@A2AAgent` / `@McpServer` contracts against `agboss describe --json` snapshots before deployment                                                                                                                                                                                                                                                                                              |
| `agboss dev` / `agboss studio`                                | Watch `src/` to regenerate `.agboss/types.d.ts` on save (`dev`), or launch LangGraph Studio for all workflows and child subgraphs (`studio`)                                                                                                                                                                                                                                                                        |
| `agboss skills sync` / `agboss skills status`                 | Sync every skill of `@agboss/core` (`agboss`, `agboss-pipeline`, `agboss-evolve`) into `.agents/skills/<name>/`, keeping a newer compatible revision (`sync`), or read what a sync would do and the versions on disk (`status`)                                                                                                                                                                                     |
| `agboss --version` (`-v`, `--json`)                           | Print `{ cliVersion, coreVersion, skills }`: this CLI, the `@agboss/core` the project resolves, each skill folder with its revision; `[skills.cli-version-mismatch]` when the first two differ                                                                                                                                                                                                                      |
| `agboss describe [--json]`                                    | Print workflow paths, node inputs by producer, `historyOf` links, model resolution, budgets, and limits (or export the JSON snapshot with `configHash`/`promptHash`/`schemaHash`)                                                                                                                                                                                                                                   |
| `agboss chat` / `agboss run`                                  | Run interactive multi-turn terminal chat or a single workflow execution                                                                                                                                                                                                                                                                                                                                             |
| `agboss eval run`                                             | Run an `@EvalSuite`: each case up to `--runs` times (`--mode fast-gate` stops at the first failure, `--mode stability` runs all), pass@k / pass^k, `--chaos <rate>`, `--metamorphic`, `--report <run.json>`, `--html <file>`, `--all` / `--concurrency <n>`, `--max-spend <usd>` / `--max-tokens <n>` (exit 8), and the suite's baseline (`--baseline`, `--no-baseline`, `--save-baseline`; a regression is exit 5) |
| `agboss eval show <run.json> [--html <file>]`                 | Render a saved run artifact table or self-contained HTML report (timelines, baseline diff, divergence node for unstable cases) without calling models                                                                                                                                                                                                                                                               |
| `agboss eval ui`                                              | Serve a folder of run artifacts on `127.0.0.1` behind a printed token: runs, reports, human labels, Cohen's κ, and golden cases                                                                                                                                                                                                                                                                                     |
| `agboss eval calibrate --report <run.json>`                   | Calibrate a saved run's judges against human labels (`eval/labels/<suite>.jsonl`): Cohen's κ, confusion matrix, and disagreements                                                                                                                                                                                                                                                                                   |
| `agboss eval score` / `agboss compare`                        | Score recorded runs with Jev and compare YAML configuration profiles side by side                                                                                                                                                                                                                                                                                                                                   |
| `agboss executions export`                                    | Export stored `ExecutionRecord`s (`ExecutionHistoryRepository`) for `--tenant <id>` or `--all-tenants` to `--out <file.jsonl>` (`--since`, `--until`)                                                                                                                                                                                                                                                               |
| `agboss hub show <path...> [--html <file>]` / `agboss hub ui` | Stitch `describe --json` snapshots and `.jsonl` execution records into a global Agent Mesh graph, cross-service execution trees, Progressive Crystallization Radar, and Blast Radius                                                                                                                                                                                                                                |
| `agboss rag index`                                            | Build or update `@Rag` knowledge-base indexes for one tenant: `--tenant <id>`, required when the application declares a tenant context (`rag.tenant-required`), else `default`                                                                                                                                                                                                                                      |
| `agboss migrate imports`                                      | Rewrite deprecated sub-entry imports to current `@agboss/core` entries                                                                                                                                                                                                                                                                                                                                              |

## Documentation & Links

- **CLI Reference:** [https://agboss.dev/cli/](https://agboss.dev/cli/)
- **Full Documentation:** [https://agboss.dev](https://agboss.dev)
- **Verified Examples Repository:** [https://github.com/agbossjs/agboss-examples](https://github.com/agbossjs/agboss-examples)
- **GitHub Repository:** [https://github.com/agbossjs/agboss](https://github.com/agbossjs/agboss)

## License

Apache License 2.0 — see [`LICENSE`](https://github.com/agbossjs/agboss/blob/main/LICENSE) and [`NOTICE`](https://github.com/agbossjs/agboss/blob/main/NOTICE).
