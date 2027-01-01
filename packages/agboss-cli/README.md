# @agboss/cli — the HarnessDSL command line

[![Docs](https://img.shields.io/badge/docs-agboss.dev%2Fcli-258ceb)](https://agboss.dev/cli/)
[![npm](https://img.shields.io/npm/v/@agboss/cli?color=258ceb)](https://www.npmjs.com/package/@agboss/cli)
[![License](https://img.shields.io/badge/License-Apache_2.0-258ceb.svg)](https://www.apache.org/licenses/LICENSE-2.0)

`@agboss/cli` is the command line of [**AGBoss**](https://agboss.dev) — HarnessDSL, a typed language for agent harnesses, embedded in TypeScript and compiled to [LangGraph](https://www.langchain.com/langgraph). It provides the `agboss` command (`agboss c` and `agboss g` are short for `create` and `generate`): the compiler check (`agboss check`) that rejects the harness that would break in production before any model is called, the project scaffolder (`agboss create`), the code generator (`agboss generate`), the evaluation runner (`agboss eval`), and the local Mesh Hub UI (`agboss hub`).

**Version 0.1.4 · Updated 2027-01-01 · Maintained by [Pavel Ravvich](https://github.com/PavelRavvich)** · [What changed in 0.1.4](https://github.com/agbossjs/agboss/blob/v0.1.4/CHANGELOG.md) · [Upgrading to 0.1.4](https://github.com/agbossjs/agboss/wiki/Upgrading-to-0.1.4)

> **Packages of `v0.1.4`:** [`@agboss/core@0.1.4`](https://www.npmjs.com/package/@agboss/core) (production runtime), [`@agboss/cli@0.1.4`](https://www.npmjs.com/package/@agboss/cli) (CLI & static workflow compiler) and [`@agboss/langfuse@0.1.4`](https://www.npmjs.com/package/@agboss/langfuse) (Langfuse tracing) are published on `registry.npmjs.org` under the `agboss` npm organization.

## How do I install @agboss/cli and start a project?

`@agboss/cli` 0.1.4 runs on Node.js 22.16 or newer (the `engines` field of its
[`package.json`](https://github.com/agbossjs/agboss/blob/v0.1.4/packages/agboss-cli/package.json)) and is
used in one of two ways: through `npm exec` to scaffold a new AGBoss project, or installed as a dev
dependency next to `@agboss/core` in a project you already have. The subsections show both.

### How do I create a new AGBoss project with @agboss/cli?

`agboss create` from `@agboss/cli` 0.1.4 writes a complete AGBoss project: [`@agboss/core`](https://www.npmjs.com/package/@agboss/core)
in `dependencies`, [`@agboss/cli`](https://www.npmjs.com/package/@agboss/cli) in `devDependencies`,
`AGENTS.md`, and `CLAUDE.md` (`@AGENTS.md`). Three commands create and install it:

```bash
npm exec --yes --package=@agboss/cli@0.1.4 -- agboss create my-app
cd my-app
npm install
```

- `npx --yes --package=@agboss/cli@0.1.4 agboss create my-app` is the same command through `npx`.
- `npm install` runs the project's `"postinstall": "agboss check --sync-only"`, which writes
  `.agboss/types.d.ts` and unpacks the version-matched skills into `.agents/skills/` for your AI coding
  agent: the `agboss` skill is `SKILL.md` plus 14 reference guides
  ([`references/00..13`](https://github.com/agbossjs/agboss/tree/v0.1.4/packages/agboss/skills/agboss/references)),
  linked as `.claude/skills/agboss`.

### How do I add @agboss/cli to an existing project?

An existing TypeScript project adds AGBoss 0.1.4 with two installs, `@agboss/core` as a dependency and
`@agboss/cli` as a dev dependency. `npx agboss check` then verifies the application whose path the
project's `package.json` names (`"agboss": { "application": "src/<name>.application.ts" }`), before any
model is called.

```bash
npm install @agboss/core
npm install -D @agboss/cli
npx agboss check
```

### Why are @agboss/core and @agboss/cli two packages?

AGBoss splits the runtime from the tooling so that production images carry only what runs:
`@agboss/core` ships into your Docker or Kubernetes image, while `@agboss/cli` stays on developer
machines and in CI.

- **`@agboss/core` (`dependencies`)** — production runtime (decorators, execution graph, DI container, repository contracts, subpaths `@agboss/core/dto`, `@agboss/core/testing`, `@agboss/core/eval`, `@agboss/core/eslint`, schemas, and bundled AI skills) shipped into Docker / Kubernetes.
- **`@agboss/cli` (`devDependencies`)** — static graph compiler (`agboss check`), code generator (`agboss generate`), dev watcher (`agboss dev`), Studio bridge (`agboss studio`), and local UI servers (`agboss eval ui`, `agboss hub ui`) that do not bloat production container images.

## Which commands does the agboss CLI provide?

The `agboss` command of `@agboss/cli` 0.1.4 groups its commands by task: scaffolding and code
generation, the compiler check and project gates, running and describing an application, evaluation,
operations, deployment and local UIs. The table lists the main ones; `agboss help` lists every command by group, `agboss help
<command>` prints its options and examples, and `agboss help --json` describes all of them for a machine.

| Command                                                       | Description                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agboss create <name>` (`agboss c`)                           | Scaffold a new AGBoss project with `@Application`, workflow, `src/config/app.env.ts` (`defineEnv`) with a test profile, `.agboss/types.d.ts`, the bundled AI skills (`agboss` with its 14 references, `agboss-pipeline`, `agboss-evolve`), and Vitest tests                                                                                                                                                         |
| `agboss generate <kind> <name>` (`agboss g`)                  | Generate and wire a `workflow`, `agent`, `router`, `arbiter`, `tool`, `action`, `service`, `channel`, `guardrail`, `pii-policy`, `judge`, `eval-suite`, `mcp`, `rag`, `openapi` client or `eval-case` (`--from-execution <id>`) by full name; `agboss generate test (<src-file>… \| --missing)` drafts tests for components that have none                                                                          |
| `agboss check`                                                | Generate `.agboss/types.d.ts`, sync `.agents/skills/agboss/` (and the `.claude/skills/agboss` link), and statically verify all Flow DSL paths, DTO slots, and assembly rules without calling models; `--sync-only` writes the skills and the types and checks nothing                                                                                                                                               |
| `agboss gate check <trigger>` / `gate run <trigger>`          | The project gate: the process's variables and stale VCR cassettes (`gate check`, plus `--models` to verify models against `@ModelProvider`), or every stage a trigger declares in `gates.yaml` (`gate run`, including the `model-switch` comparison of two profiles); a warning fails it only where the policy says `language: { warnings: error }`                                                                 |
| `agboss check --against <path>` (repeatable)                  | Verify cross-service `@A2AAgent` / `@McpServer` contracts against `agboss describe --json` snapshots before deployment                                                                                                                                                                                                                                                                                              |
| `agboss dev` / `agboss studio`                                | Watch `src/` to regenerate `.agboss/types.d.ts` on save (`dev`), or launch LangGraph Studio for all workflows and child subgraphs (`studio`)                                                                                                                                                                                                                                                                        |
| `agboss skills sync` / `agboss skills status`                 | Sync every skill of `@agboss/core` (`agboss`, `agboss-pipeline`, `agboss-evolve`) into `.agents/skills/<name>/`, keeping a newer compatible revision (`sync`), or read what a sync would do and the versions on disk (`status`)                                                                                                                                                                                     |
| `agboss --version` (`-v`, `--json`)                           | Print `{ cliVersion, coreVersion, skills }`: this CLI, the `@agboss/core` the project resolves, each skill folder with its revision; `[skills.cli-version-mismatch]` when the first two differ                                                                                                                                                                                                                      |
| `agboss help [<command>]` / `agboss explain <code>`           | List the commands by group or print one command's options, examples and exit codes (`--json` for a machine); explain any assembly rule or error code (`--list` for all of them)                                                                                                                                                                                                                                     |
| `agboss describe [--json]`                                    | Print workflow paths, node inputs by producer, `historyOf` links, model resolution, budgets, and limits (or export the JSON snapshot with `configHash`/`promptHash`/`schemaHash`)                                                                                                                                                                                                                                   |
| `agboss chat` / `agboss run`                                  | Run interactive multi-turn terminal chat or a single workflow execution                                                                                                                                                                                                                                                                                                                                             |
| `agboss eval run`                                             | Run an `@EvalSuite`: each case up to `--runs` times (`--mode fast-gate` stops at the first failure, `--mode stability` runs all), pass@k / pass^k, `--chaos <rate>`, `--metamorphic`, `--report <run.json>`, `--html <file>`, `--all` / `--concurrency <n>`, `--max-spend <usd>` / `--max-tokens <n>` (exit 8), and the suite's baseline (`--baseline`, `--no-baseline`, `--save-baseline`; a regression is exit 5) |
| `agboss eval matrix --profiles <base,candidate…>`             | Compare profiles across suites in one run under one spend cap: pass@k, pass^k, USD, tokens and latency per profile, and each candidate's Pareto standing against the base                                                                                                                                                                                                                                           |
| `agboss eval shadow-replay`                                   | Replay kept production executions through a candidate profile in a frozen world (tools, actions and knowledge bases answer from each execution's cassette) and report where they diverge; a spend or token cap is required                                                                                                                                                                                          |
| `agboss eval show <run.json> [--html <file>]`                 | Render a saved run artifact table or self-contained HTML report (timelines, baseline diff, divergence node for unstable cases) without calling models                                                                                                                                                                                                                                                               |
| `agboss eval ui`                                              | Serve a folder of run artifacts on `127.0.0.1` behind a printed token: runs, reports, human labels, Cohen's κ, and golden cases                                                                                                                                                                                                                                                                                     |
| `agboss eval calibrate --report <run.json>`                   | Calibrate a saved run's judges against human labels (`eval/labels/<suite>.jsonl`): Cohen's κ, confusion matrix, and disagreements                                                                                                                                                                                                                                                                                   |
| `agboss eval certify --out <dir>`                             | Certify a suite's judges for scoring production runs: the strict Judge Gate, one certificate file per reliable judge                                                                                                                                                                                                                                                                                                |
| `agboss executions export`                                    | Export stored `ExecutionRecord`s (`ExecutionHistoryRepository`) for `--tenant <id>` or `--all-tenants` to `--out <file.jsonl>` (`--since`, `--until`)                                                                                                                                                                                                                                                               |
| `agboss hub show <path...> [--html <file>]` / `agboss hub ui` | Stitch `describe --json` snapshots and `.jsonl` execution records into a global Agent Mesh graph, cross-service execution trees, Progressive Crystallization Radar, and Blast Radius                                                                                                                                                                                                                                |
| `agboss rag index`                                            | Build or update `@Rag` knowledge-base indexes (`--rag <name>`): a `Shared` base is built once; any other scope needs `--tenant <id>` (`rag.tenant-required`), and an `Owner` or `Custom` one also `--scope <id>` (`rag.scope-required`); without them it exits 2 and builds nothing                                                                                                                                 |
| `agboss migrate imports`                                      | Rewrite imports of removed entries and renamed names to the current `@agboss/core` entries                                                                                                                                                                                                                                                                                                                          |
| `agboss db status` / `db check` / `db migrate`                | Read the schema of the application's store and its pending steps (`status`, `check`), or move it to the current schema (`migrate`, once every old instance is stopped; `--dry-run` first)                                                                                                                                                                                                                           |
| `agboss inspect` / `rename` / `remove <target>`               | Print one component's place in the flow, inputs, prompt hash and tests (`inspect`), or rename or remove it together with its references; a change needs `--dry-run` or `--yes`                                                                                                                                                                                                                                      |
| `agboss test [<target…>]`                                     | Run the tests of the named components, or all of them; `--fuzz` and `--chaos` add generated paths and injected failures                                                                                                                                                                                                                                                                                             |
| `agboss mcp-cli`                                              | Serve the CLI to a coding agent as an MCP server (`--read-only` leaves out the commands that change something)                                                                                                                                                                                                                                                                                                      |
| `agboss holds` / `pauses` / `threads` / `schedules` / `steer` | Operate executions: lift or cancel a hold, answer or reassign a pause, cancel, stop or pause a thread, pause or trigger a schedule; `--remote <url>` does it on a running instance through its control plane                                                                                                                                                                                                        |
| `agboss executions settle-outbound <id>`                      | Record what really happened to a call whose outcome is unknown (`--outcome executed` or `not-executed`), after you looked it up in the other system                                                                                                                                                                                                                                                                 |
| `agboss erase tenant` / `owner` / `thread` / `actor`          | Erase the data of a tenant, an owner or a thread, or anonymise an actor, as a durable job; `--dry-run` shows what it reaches                                                                                                                                                                                                                                                                                        |
| `agboss deploy generate` / `helm` / `check`                   | Write Kubernetes, Cloud Run or ECS manifests or a Helm chart for the application, or check existing manifests against its shutdown, probes, replicas and connection budget                                                                                                                                                                                                                                          |
| `agboss observability generate` / `check`                     | Write the OpenTelemetry collector config, Prometheus rules and Grafana dashboard of the application, or check the committed ones for drift                                                                                                                                                                                                                                                                          |

## What do the agboss exit codes mean?

Every `agboss` command of `@agboss/cli` ends with one of eleven exit codes, defined in
[`src/cli/command-spec.ts`](https://github.com/agbossjs/agboss/blob/v0.1.4/packages/agboss-cli/src/cli/command-spec.ts),
so a script or a coding agent can act on the outcome without reading prose. `agboss explain --list --json`
lists every failure code with its exit code.

| Exit | Meaning                                                                                        |
| ---- | ---------------------------------------------------------------------------------------------- |
| 0    | Success                                                                                        |
| 1    | Internal error                                                                                 |
| 2    | Usage: the command line is wrong                                                               |
| 3    | Language: the harness breaks an assembly rule (`agboss check`)                                 |
| 4    | Conflict, such as a scaffold that would overwrite a file                                       |
| 5    | Quality: an eval case regressed against its baseline                                           |
| 6    | Compatibility: `agboss check --against` found a contract mismatch                              |
| 7    | Project gate: `agboss gate check` / `gate run` failed                                          |
| 8    | Eval blocked: a judge, a budget, a holdout or a simulator stopped the eval before it could say |
| 9    | Outcome unknown: the answer to a `--remote` change was lost, it may have run; read the state   |
| 10   | Unverified: no rule is broken, but the manifests leave one open (`deploy check`)               |

## Where is the agboss CLI documented?

The `agboss` CLI of `@agboss/cli` is documented in the CLI reference on agboss.dev and
in the AGBoss repository on GitHub. The verified examples repository shows the CLI on complete
projects whose `check` and `test` scripts run in CI.

- **CLI Reference:** [https://agboss.dev/cli/](https://agboss.dev/cli/)
- **Full Documentation:** [https://agboss.dev](https://agboss.dev)
- **Verified Examples Repository:** [https://github.com/agbossjs/agboss-examples](https://github.com/agbossjs/agboss-examples)
- **GitHub Repository:** [https://github.com/agbossjs/agboss](https://github.com/agbossjs/agboss)

## Which licence covers @agboss/cli?

`@agboss/cli` is licensed under the Apache License 2.0, like the rest of AGBoss. The full terms are in
[`LICENSE`](https://github.com/agbossjs/agboss/blob/v0.1.4/LICENSE) and the attribution notices in
[`NOTICE`](https://github.com/agbossjs/agboss/blob/v0.1.4/NOTICE), both shipped in the npm package.
