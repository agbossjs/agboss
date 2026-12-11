# Running the CLI on an application

This page holds a reference section of the `@agboss/core` README, moved here so the npm page stays short. Back to the [overview](https://www.npmjs.com/package/@agboss/core) · [Home](Home).

The CLI works on the application whose path the project's `package.json` sets once —
`"agboss": { "application": "src/job-scout.application.ts" }` (or `--application <path>`). `npx agboss
check` writes `.agboss/types.d.ts` — what types the paths, each node's input and `app.execute`; a
generated project runs it on install (`npm run types`).

The snippets above are the job scout's, which lives in agbossjs/agboss-examples as
[`08-job-scout`](https://github.com/agbossjs/agboss-examples/tree/main/08-job-scout). The whole shape — DTOs, a service, a tool, an agent, a router, the workflow,
its application and its test — is the worked example in [`CLAUDE.md`](https://github.com/agbossjs/agboss/blob/main/CLAUDE.md) → Architecture
(compiled and run by `make check`).

```bash
npx agboss chat                                 # the application's one start; with several: --start <name>
npx agboss run --start chat-workflow-start "my resume src/data/sample-resume.md"
npx agboss run --start <name> --input '<json>'  # a start taking a DTO: checked field by field first
npx agboss describe [--json]                    # the application: workflows, starts, children, implementations — no API key
npx agboss check                                # types, assembly, the worst case per start, the process variables it needs
npx agboss dev                                  # watch mode: types regenerated, problems printed on change
npx agboss studio                               # LangGraph Studio on every workflow — no studio.ts, no langgraph.json
npx agboss --help                               # run, eval, replay, golden, compare, rag index
```

`agboss dev` reruns `agboss check` in a short-lived process on every change of the application's
`src/` (debounced): `.agboss/types.d.ts` stays current and assembly problems show as you type.
`agboss studio [--profile <list>] [--port N]` builds every workflow of the application — the children
too — writes the Studio config into the git-ignored `.agboss/` (`studio.ts`, `langgraph.json`) and
starts LangGraph's dev server on it; a child workflow is drawn inside its parent (a subgraph,
`forEachItem(toWorkflow(…))` included), and a problem — assembly, a missing variable — stops it before the
server starts.

A command that runs one workflow (`chat`, `run`, `eval`, `replay`, `golden add`, `compare`) takes
it by its start's full name, `--start chat-workflow-start` — optional when the application has one
start; with several and none given, or a name no start has, it stops with the list of starts (and a
`Did you mean "…"?`), running nothing.

Needs `OPENROUTER_API_KEY` in `.env` (dev's `openRouterApiKey: secret("OPENROUTER_API_KEY")`). Docs: [Wiki → Components](https://github.com/agbossjs/agboss/wiki/Components) ·
[Configuration](https://github.com/agbossjs/agboss/wiki/Configuration) · [Knowledge bases](https://github.com/agbossjs/agboss/wiki/Knowledge-bases) ·
[Profiles and comparisons](https://github.com/agbossjs/agboss/wiki/Profiles-and-comparisons).
