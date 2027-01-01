# CLI — `agboss`

`agboss help` lists every command; `agboss help <command>` shows its options.

## Create and generate (Angular-like)

```bash
npx --yes --package=@agboss/cli agboss create support-desk   # alias: agboss c — asks for the structure, writes the project, runs npm install
cd support-desk                         # put your OPENROUTER_API_KEY in .env
npx agboss chat
```

`agboss create <project>` writes **an application and its first workflow** (#268 AC8): the
application `src/support-desk.application.ts` (`support-desk-application`; its path is
`"agboss": { "application" }` in the project's `package.json`), beside it what every workflow shares —
`config/app.env.ts` (its `defineEnv`), `config/test.config.ts` (the `test` profile),
`storages/support-desk.database-storage.ts` (SQLite in the file `SQLITE_PATH` names, `:memory:` in the tests: the
spend the budgets count and the pauses outlive a restart), `budgets/` (`application-daily.budget.ts`, …),
`model-providers/openrouter.model-provider.ts`, `guardrails/prompt-injection.guardrail.ts` (listed in
`@Application({ guardrails })`, its model `defaults.guardrail.model`) and `services/api.service.ts` —
and the first workflow `support-desk-workflow` in `src/support-desk/`.
It writes `.env` too (git-ignored, readable by you alone: `0600`), with a random `PII_SECRET` of the project's own; `.env.example` holds the names
with no value. A fresh clone has no `.env`: copy the example and fill it in — never over a `.env` that exists, since a
new secret no longer matches the tokens already stored. `npm run build` compiles `src/` into `dist/` with its prompt
files, and `npx agboss gate run pull-request` passes as written.
For coding agents (#305) it also writes `AGENTS.md`, a one-line `CLAUDE.md` (`@AGENTS.md`) and the
framework's skills in `.agents/skills/agboss/`, `agboss-pipeline/` and `agboss-evolve/` (one copy each, committed; `.claude/skills/<name>` is a local link to it) — [Project skills](#project-skills-for-coding-agents-305).

The questionnaire asks only for the structure: the agents (full name + role), each agent's tools (full
names), an MCP server (none / filesystem / own command), a knowledge base (none / notes in a folder).
Models (Kimi), the Jev main router, limits and the guardrail get defaults written into the code. Every
answer has a flag, for scripts and CI — **full names only**:

```bash
agboss c support-desk --yes --agents "triage-agent:Sorts requests,answerer-agent:Answers questions" \
  --tools "answerer-agent:search-orders-tool" --mcp filesystem:/path/to/docs --rag notes --skip-install
```

The skeleton runs at once: tools return a marked placeholder (`TODO`), prompts are drafted from the roles,
every tool has a test (`testUnit(XTool)`) and the workflow has one on `testWith`
(`src/<project>/<project>.workflow.test.ts`: the main router and the first agent by script, in the
application — it runs offline, [Testing](Testing)). Files follow the
[conventions](Components#file-conventions): `*.agent.ts` + `*.prompt.md`, `*.tool.ts` +
`*.tool.test.ts`, `*.server.ts` + `*.mcp.ts`, `*.rag.ts`, and the flow's
`workflow-starts/text.workflow-start.ts` (`TextWorkflowStart`, named
`<workflow>-text-workflow-start`), `routers/main.router.ts` (`<workflow>-main-router`),
`workflow-finishes/text.workflow-finish.ts` (`TextWorkflowFinish`, `<workflow>-text-workflow-finish`)
— names carry the workflow, so a second workflow never clashes; a text-only MCP server tool replies
with `PlainTextDto`. The workflow is one path ([Workflow](Workflow)):
`onStart(TextWorkflowStart).toRouter(MainRouter).onRoute(toAgent(TriageAgent).toFinish(TextWorkflowFinish))…`
— the main router chooses the agent that answers, each agent's text finishes the run. The scripts run
a workflow by its start's full name (`"chat": "agboss chat --start support-desk-text-workflow-start"`,
`run` the same), so they keep working when the application gets more workflows; `npm run types`
(`agboss check`) writes `.agboss/types.d.ts` — `postinstall` writes it too, with the skills (`agboss check --sync-only`), and `npm run check` runs it
(= types + tsc + `npm run lint` + `npm test`). `agboss check` imports every module of `src/` to type it, so a module that runs on import (a
launcher, a server, a listener on stdin) belongs in `scripts/` or `bin/`, which it leaves out; the CLI
stops listening to stdin after any command but `run` and `chat`, so a stray listener never hangs it. `vitest.config.ts` has three projects by file name — `unit`
(`*.test.ts`), `integration` (`*.integration.test.ts`), `suites` (`*.suite.test.ts`, real models); empty
ones pass. `npm test` runs unit + integration, the `test:suites` script the suites.

**Lint (#388).** `eslint.config.js` (flat config) and `npm run lint` (`eslint .`), with the dev
dependencies `eslint`, `@eslint/js`, `typescript-eslint` and `@stylistic/eslint-plugin`; the new
project passes it as written. It runs `typescript-eslint`'s `strictTypeChecked` on the project's
types (`.agboss/types.d.ts` included — `npm run types` first, as `npm install` does) and the rules
AGBoss code follows, the same ones the framework's own gate runs:

| Rule                                   | Files                              | Fails                                                                                 |
| -------------------------------------- | ---------------------------------- | ------------------------------------------------------------------------------------- |
| `agboss/no-component-state`            | `src/**/*.ts` but `*.test.ts`      | `this.x = …` outside the constructor of a component ([Components](Components))        |
| `agboss/no-direct-time`                | `src/**/*.ts` but `*.test.ts`      | `Date.now()`, `new Date()`, `process.hrtime`, `setTimeout`, … — inject `Clock` (`clock.now()`)          |
| `agboss/no-process-env`                | `src/**/*.ts` but tests            | a raw `process.env` — read it with `defineEnv`; `processEnv: process.env` in an entry point is allowed (#1324) |
| `agboss/no-internal-import`            | every `.ts` / `.js` file           | an import of `@agboss/core/internal` — the CLI's, no semver promise; `studioOf` is in `@agboss/core/testing` (#818); or of `@agboss/core/channel-transport`, the channel packages' (#1520) |
| `@stylistic/newline-per-chained-call`  | `**/*.workflow.ts`                 | two calls of a chain on one line: `onStart(A)` / `.toAgent(B)` / `.toFinish(C)`         |

The `agboss/…` rules come from the public entry `@agboss/core/eslint` of the framework (#388 S2):
`agbossPlugin` (its types `AGBossPlugin`, `AGBossRules`; `configs.recommended` holds the blocks above) and `FLOW_CHAIN_RULE` — the one-call-per-line rule with the framework's options
(`ignoreChainWithDepth: 1`); the entry needs `@typescript-eslint/utils` (an optional peer of
`@agboss/core`, installed with `typescript-eslint`), and the root import never loads it. The generated
config, in short:

```js
import { FLOW_CHAIN_RULE, agbossPlugin } from "@agboss/core/eslint";
// …
...agbossPlugin.configs.recommended, // the state, time, env and internal-import rules above
{ files: ["**/*.workflow.ts"], plugins: { "@stylistic": stylistic }, rules: FLOW_CHAIN_RULE },
```

A planted violation names its rule:

```text
$ npm run lint
src/support-desk/support-desk.workflow.ts
  19:37  error  Expected line break before `.toFinish`  @stylistic/newline-per-chained-call
src/services/api.service.ts
  15:5   error  `this.calls = …` outside the constructor of a @Injectable: a component is one instance … agboss/no-component-state
  15:18  error  `Date.now` reads the time directly: inject the application's Clock … agboss/no-direct-time
```

Generated code follows the [conventions](Components#conventions): explicit return types,
`implements …Handler` (`BudgetHandler`; a tool needs none), `@Injectable`s named by their role
(`ApiService`, the OpenAPI client `PetsApiService`) and fields named after their type
(`private readonly apiService: ApiService`), the execution through the constructor
(`deps: [ExecutionContext]`, `private readonly executionContext: ExecutionContext`) and code outside
an execution through `deps: [ApplicationContext]` (`private readonly applicationContext:
ApplicationContext`).

```bash
agboss g agent billing-agent --workflow support-desk-workflow --description "Handles invoices"
agboss g router escalation-router --workflow support-desk-workflow           # routers/escalation.router.ts
agboss g tool refund-tool --workflow support-desk-workflow --agent billing-agent
agboss g mcp tickets --workflow support-desk-workflow --command tickets-mcp --tool search --agent billing-agent   # or --dir <folder>
agboss g rag policies-rag --workflow support-desk-workflow --folder policies --agent billing-agent
agboss g arbiter valid-score-arbiter --workflow support-desk-workflow --agent billing-agent
agboss g workflow onboarding-workflow      # a second workflow of the application + chat:onboarding, run:onboarding
agboss g eval-case refund-from-prod --suite refunds-eval-suite --from-execution 0f3c…   # a case from a kept execution
```

**Names are full names** (#268 AC8) — the same string as in `name`, traces, records and
`agboss describe`, so `grep "billing-agent"` finds every use: the positional name ends with its kind
(`-agent`, `-router`, `-arbiter`, `-tool`, `-rag`, `-workflow`; an MCP server is named as its
server, `tickets`), `--workflow` is a workflow's full name and `--agent` an agent's. The CLI never
adds a suffix: `agboss g agent ranker` is exit 2 — `"ranker" is not a full agent name: kebab-case,
ending with -agent. Did you mean "ranker-agent"?` — and an unknown workflow or agent is exit 2 with
`Workflow "desk" not found in src/desk.application.ts. Did you mean "desk-workflow"? Workflows: …`;
nothing is written. The workflow is found in the application — `"agboss": { "application" }` of
`package.json`, or `--application <path>` —, its children included, read from the source (nothing is
run).

Each part is **wired** (the TypeScript Compiler API edits the `@Agent` / `@Workflow` / `@Router` /
`@Application` arrays, the flow and imports): a new agent joins the main router's choice — a route
`{ prompt: "Handles invoices", target: BillingAgent }` in `routers/main.router.ts`'s `routes`, and
`route(BillingAgent).toFinish(TextWorkflowFinish)` after the last `route(…)` of
`.toRouter(MainRouter).onRoute(…)`. A new router gets the answer route only and is **not** put into
the flow — where it sits is your choice. `generate workflow` writes the workflow in a folder beside
the application file (`src/onboarding/`, its test there too) and lists its class in
`@Application({ workflows })` — a name the application already has is a conflict (exit 4). At its
end `agboss generate` regenerates `.agboss/types.d.ts`. Nothing existing is overwritten — a clash or
an unexpected file shape is an error, and nothing is written; `--force` regenerates the files and
keeps the existing wiring. `agboss g openapi <name> --url <spec>` writes one tool per OpenAPI 3
operation (DTOs, a client `services/<name>-api.service.ts`, tests; each tool `<operation>-tool`), wired
into `--agent`, and written to pass `agboss check` as it is (#1526): the client is one
`@AllowAmbientEffects` `@Injectable({ effect: "writes-external" })` class served by up to three `@Port`s
(`<Name>ApiReadPort`, `<Name>ApiIdempotentWritePort`, `<Name>ApiExternalWritePort`), and each tool takes
the port its HTTP method needs with `timeout: seconds(30)` — `GET` / `HEAD` / `OPTIONS` are
`effect: "read-only"`, `PUT` / `DELETE` `effect: "idempotent"` inside `Idempotency.fenced`, a `POST` /
`PATCH` that declares an `Idempotency-Key` / `X-Idempotency-Key` header (or the one named by
`--idempotency-header <Name>`) `effect: "idempotent"` inside `Idempotency.sendOnce` with
`OutboundRecovery.replayWithin(hours(24))`, and any other write `effect: "at-least-once"` with a
`reason` (never called idempotent). The document's global `security` (`http` bearer or basic, `apiKey`
in a header or the query, OAuth 2 client credentials, OpenID Connect) becomes a `secret("<NAME>_API_KEY")` key of `src/config/app.env.ts`; a test per
tool and one for the client (`tests/services/<name>-api.service.test.ts`) come with it ([Tools → Effect](Tools#effect)).
Since #1625 the client's base URL is `<NAME>_BASE_URL` of `app.env.ts` (the document's server URL is its default), a call ends after
`--timeout <ms>` (default 30000), an operation's own `security` is honoured (`security: []` sends no credential), `--auth
<auto|none|bearer|basic|api-key|oauth2-client-credentials|oidc-port|aws-sigv4>` overrides what the document says, an operation's own scheme too (a public one stays public) (an `apiKey` scheme with `x-amazon-apigateway-authtype: awsSigv4` is AWS Signature Version 4 by itself: the client signs each call with `signAwsRequest` of `@agboss/core/cloud` as the role the process runs as — the chain of `AwsAuth.iam()`: EKS, ECS, EC2, Lambda; `<NAME>_AWS_ROLE_ARN` assumes a role over it — or, when they are set, with the static keys `<NAME>_AWS_ACCESS_KEY_ID` and `<NAME>_AWS_SECRET_ACCESS_KEY` (one without the other is an error) and the optional `<NAME>_AWS_SESSION_TOKEN`, read on every call; the date is the application's `Clock`, and a signed call follows no redirect; `<NAME>_AWS_REGION` and `<NAME>_AWS_SERVICE` (default `execute-api`) say where; a path with `//` in it is signed with one slash, as AWS services read it, except for `s3`, which keeps it; a key is never printed), and
`agboss generate openapi <name> --sync [--url <spec>] [--dry-run]` brings the client up to date with its document: the line
`// @agboss-openapi {…}` at the top of the service says what it was made from, the operations the document added get their files and
are wired into the agent that has the others, the changed ones are written again with the options a person put on a `@Tool`
(`approval`, `maxResultSize`, `preferInstead`, `parameterPrompts`, `timeout`, `toolInterceptors`, `excludeToolInterceptors`) kept —
as are the `--timeout`, `--auth` and `--idempotency-header` the client was made with — and the dropped ones are unwired and deleted
(`result: { synced, addedOperations, updatedOperations, removedOperations }`). `agboss g eval-case <name> --from-execution <executionId>` adds a case drafted from a
kept execution to an eval suite ([Eval suites](Eval-Suites#a-case-from-a-kept-execution-agboss-generate-eval-case)).

## Project skills for coding agents (#305)

The `agboss` package ships a guide for coding agents written for its own version: `skills/agboss/`
— `SKILL.md` (YAML frontmatter first, then the version header, an HTML comment
`agboss-skills-version: <version>` that says `agboss check` manages the file) and `references/01-…` to `references/13-…`, from
composition and the flow DSL to tests, the error catalog and migrating from LangGraph. `agboss create` writes:

```text
support-desk/
  AGENTS.md                         the project's: created once, never rewritten
  CLAUDE.md                         one line "@AGENTS.md", created once (Claude Code reads CLAUDE.md)
  .agents/skills/agboss/            the one copy, committed: every coding agent reads it
    SKILL.md
    .agboss-skills.json             manifest: the version and a sha256 per file
    references/00-quiz-protocol.md
    references/01-composition-and-architecture.md
    …
    references/12-end-to-end-recipes.md
    references/13-migrating-from-langgraph.md
```

`references/00-quiz-protocol.md` (#1662) is the quiz-first protocol the three skills share: before a
coding agent scaffolds a project or writes a retention, compression, personal-data, budget or cloud-role
policy the person has not stated, it asks a context-first multiple-choice question in the person's
language (one at a time, a recommended option first, a gain and a cost per option) and never re-asks what
the person or the code already says. It never blocks `agboss check` or `agboss gate run`.

`references/13-migrating-from-langgraph.md` (#424) is the guide for moving an existing LangGraph
graph — `Annotation.Root` state, `addConditionalEdges`, `Command({ goto })`, `Send`, `interrupt()` —
to AGBoss in four steps: a read / write matrix that slices the state into one narrow DTO per
producer, a one-to-one translation table, a worked "before → after" example (the LangGraph graph and
its AGBoss application, both compiled by the gate) and the move from live-model tests to
`testWith` scripts and unit runners.

`AGENTS.md` routes each task to one reference and ends with `## Project rules` — the place for the
project's own rules. `.agents/skills/agboss/` is committed (it is part of the project); only the links
(`.claude/skills/agboss`, `agboss-pipeline`, `agboss-evolve`) — made on each machine by `agboss check --sync-only`, which `npm install` runs — is in the
generated `.gitignore`, without a trailing slash (git does not take a link for a folder), beside
`.agents/.agboss-skills-*` (what an interrupted sync leaves). `.gitattributes` keeps the folder LF.

**Ready for a code graph (#480).** `agboss create` also writes what
[graphify](https://github.com/safishamsi/graphify) (PyPI `graphifyy`) reads — a queryable graph of
the project's code, built locally with tree-sitter, no embeddings, no key — and nothing that needs
it:

```text
support-desk/
  .graphifyignore                   what the graph leaves out (gitignore syntax, read after .gitignore)
  .graphifyrc                       graphify's settings: comments only, its defaults apply
  .gitignore                        … and graphify-out/
  AGENTS.md                         … and "## Code graph (graphify, optional)" before "## Project rules"
```

- `.graphifyignore` groups what is generated (`.agboss/`, `dist/`, `coverage/`, `graphify-out/`,
  `*.tsbuildinfo`), installed (`node_modules/`, `package-lock.json`, `.agents/skills/agboss/` and `.claude/skills/agboss/`, with the `agboss-*` ones — the
  framework's guide, read through `SKILL.md`, not the graph), recorded (`*.cassette.json`,
  `__snapshots__/`, `eval/labels/`) and secret (`.env`, `.env.*` but `.env.example`).
- `AGENTS.md` and the shipped `SKILL.md` say: when `graphify-out/graph.json` exists, ask the graph
  first — `graphify affected "BillingAgent"` lists the workflows, routers and tests that import it,
  `graphify query "<question>"`, `graphify path "<A>" "<B>"`, `graphify explain "<Class>"` — then read
  only the files it names, and run `graphify update .` after changing code. Without it, nothing
  changes.
- `create` ends with one line, chosen by whether an executable `graphify` is on the `PATH` (looked
  up, never run): `Code graph for agents (optional): install graphify (pipx install graphifyy), then
  graphify install --project && graphify update .`, or `Code graph for agents: graphify install
  --project && graphify update .` when it is there. `graphify install --project` is graphify's own
  (its skill in `.claude/skills/graphify/`, a `## graphify` section in `CLAUDE.md`, its hooks in
  `.claude/settings.json`; other assistants: `graphify <platform> install`); `graphify update .`
  builds the code graph offline. Its semantic pass over docs (`/graphify .` in the assistant) uses a
  model and is never required.
- An existing project opts in by copying the two files and the `AGENTS.md` section; there is no
  migration command.

**The sync.** `agboss check` (before the assembly — so also every `agboss dev` pass) and
`agboss generate …` (before writing; `--dry-run` writes nothing) make the folder match the skills of
the `agboss` the project resolves — the nearest `node_modules/agboss` from the project up, else the
CLI's own:

```text
$ npx agboss check                # skills current: nothing extra
$ npx agboss check                # after an agboss upgrade
skills: .agents/skills/agboss updated 0.1.0 → 0.2.0 (15 files)
$ npx agboss check                # a fresh clone (the committed folder is current, the link is made)
skills: linked .claude/skills/agboss
$ npx agboss check                # the folder missing
skills: .agents/skills/agboss installed for agboss 0.2.0 (15 files) · linked .claude/skills/agboss
$ npx agboss check                # a managed file edited by hand
warning: [skills.local-edit] .agents/skills/agboss/references/02-flow-dsl-all-combinations.md was edited — replaced by agboss 0.2.0's; put project rules in AGENTS.md
skills: .agents/skills/agboss repaired (1 file)
$ npx agboss skills status        # an old or broken .agboss-skills.json (no revision or files)
skills: .agents/skills/agboss: needs-sync — its manifest is old or unreadable; a sync rewrites it as 0.2.0
```

- **Every skill of the bundle (#999).** `skills/` of `@agboss/core` holds one folder per skill
  (`agboss`, `agboss-pipeline`, `agboss-evolve`, each with a `SKILL.md`); each is synced on its own to
  `.agents/skills/<name>/` with its own manifest, swap and `.claude/skills/<name>` link, under one
  lock. A folder of `.agents/skills/` that is not one of the bundle's — a third-party skill — is never
  read, changed or linked.
- **Versions and revisions.** The manifest holds the `agboss` version, its API line (`0.1`), the skills
  revision (`0` for what the package ships; an out-of-band update raises it, `0.1.2+r3`) and a sha256
  per file. Versions are compared as versions, not strings: a folder for an older `agboss`, another
  API line or an older revision is replaced from the bundle; a manifest with no `revision` or `files`
  (an older or a broken one, not read at all) is `needs-sync` in `agboss skills status` and rewritten by
  `agboss skills sync` or `agboss check --sync-only` (files of the old manifest the new version lacks are removed; files no manifest ever listed are the
  project's, kept with `[skills.unmanaged-file]`); at the same version and revision a missing file or a
  sha256 mismatch repairs that file (`[skills.local-edit]`). A newer revision of the same version is
  kept as it is: quietly when every file matches its hash, with
  `[skills.corrupt-revision]` — the files named, and what to run (remove the folder, then
  `agboss skills sync`) — when a file no longer matches its hash; it is never overwritten on a guess. A
  folder for a newer `agboss` than the project's `@agboss/core` is kept with `[skills.newer-than-core]`,
  never an error; upgrading `@agboss/core` upgrades the skills to the new version's.
- **Read-only and versions.** `agboss skills status` reads the same and writes nothing (per skill:
  current, missing, out of date, damaged, kept at a revision), and `agboss --version` (`-v`, `--json`)
  prints `{ cliVersion, coreVersion, skills }`: the CLI, the `@agboss/core` the project resolves, and
  each managed skill with its revision. `agboss help --json` and `agboss skills status --json` carry the
  same `versions`. `[skills.cli-version-mismatch]` says that `@agboss/cli` and `@agboss/core` are not
  one release (a globally cached CLI lagging behind the project). `agboss skills sync` is the sync
  alone.
- The folder is written to `.agents/.agboss-skills-<random>/` — beside `skills/`, never in it, since
  agents scan every child of `skills/` — and renamed into place (a rename held by an antivirus or
  indexer, `EPERM` / `EBUSY`, is retried a few times). A crash can leave `.agents/.agboss-skills-<random>`
  (and `-old`), named by the skill: `.agents/.agboss-skills-<skill>-<random>`. When `.agents/skills/<skill>` is then missing, the next run first puts back the newest
  complete leftover of that skill (one with a valid manifest), so the project's own files come back with it. A
  leftover idle for 5 minutes — or dated more than a minute ahead of the clock (a check killed while
  its clock ran ahead; the sync holds the lock, so none is mid-write) — is removed only when every file of the project's own in it is
  byte-identical in the live folder; otherwise it is kept, with `[skills.unmanaged-file] .agents/.agboss-skills-… holds your own files (…) — kept; copy them back or remove the folder`.
- **The lock.** The sync of one project runs one at a time (`npm install`'s postinstall beside a `dev`
  pass): `.agents/.agboss-skills-lock/` holds the owner's pid, host and start time. A lock whose
  owner is dead on this host is taken over at once; a live owner is waited for up to about 12 s,
  and then the check only reads: `current` prints nothing, anything else prints one
  `[skills.sync-failed] … another agboss sync holds …` — run `npx agboss skills sync` again. A lock of
  another host, or with an unreadable owner, is taken over after 10 minutes; one dated more than a
  minute in the future (a clock set back, a folder from a host that runs ahead) is taken over 10 minutes
  after a check first saw it, not when its date comes. A live owner on this host whose recorded start
  fits is never taken because of a date. One whose start does not fit — the clock was stepped under the
  holder, or its pid was reused — is not known to be gone: it is taken after 10 minutes of watching it
  with no renewal (a holder that renews restarts the watch; the one that lost its lock ends with
  `[skills.sync-failed]` and the end state is correct). A dead owner's lock is cleared whole, stray
  files in it included. A `.agboss-skills-lock-new-…` folder left by a holder killed before its lock
  rename and dated more than a minute ahead is dated now when first seen and removed 10 minutes later.
  Ctrl-C releases it.
- **The project's links.** A symlink of the project's inside `.agents/skills/agboss/` is never
  followed: one that stays inside the project is kept as it is, one that leaves it is dropped, and
  `[skills.unmanaged-file]` names each. An interrupted move that finds the same own file with other
  bytes in both folders keeps the `.agents` one and saves the old one as `<name>.legacy`.
- **The link.** `.claude/skills/agboss` → `.agents/skills/agboss` (a relative symlink; on Windows a
  junction, which needs no rights) is checked on every run, the copy current or not, so a fresh clone
  gets it from `npm install`. Claude Code and Cline read only `.claude/skills/`; Codex, Cursor, GitHub
  Copilot, Gemini CLI, Antigravity and Windsurf read `.agents/skills/` natively. A link that already
  resolves to the copy is left; a dangling one, or one to an agboss-managed folder, is replaced; a
  `.claude/skills/agboss` that is the project's (a folder without a manifest, a link elsewhere) is
  kept with `[skills.link-blocked]`; a link that cannot be made is `[skills.link-failed]` with the
  `ln -s` / `mklink /J` to run — never a second copy.
- **Containment.** Before anything is written, moved, removed or linked, `.claude`, `.claude/skills`,
  `.agents`, `.agents/skills` and each `.agents/skills/<name>` must really be inside the project
  (`realpath`): one that is a link leaving it — a cloned repository may ship `.claude -> ~` — is
  `[skills.outside-project]`, nothing is touched, exit code unchanged. A link that stays inside is fine,
  with one exception: a skills link is never replaced when `.claude/skills/<name>` is the project's own
  (`[skills.link-blocked]`). An own
  link in the skills folder is judged by where it really leads, each link followed before the next `..`.
- **Shadow.** A personal `~/.claude/skills/agboss` of another version, which Claude Code prefers over
  the project's, is `[skills.shadowed]` with `rm -rf ~/.claude/skills/agboss`; the home folder is
  `os.homedir()`, none or unreadable is silent.
- **CRLF.** Hashes are compared with CRLF read as LF, so a Windows checkout with `core.autocrlf` is no
  local edit.
- Never an error: `[skills.sync-failed]` (the folder could not be written), `[skills.no-framework]`
  (no `agboss` in `node_modules`, or one that ships no skills),
  `[skills.link-blocked]`, `[skills.link-failed]`, `[skills.outside-project]`, `[skills.shadowed]`,
  `[skills.corrupt-revision]`, `[skills.newer-than-core]` and
  `[skills.cli-version-mismatch]` are warnings, the exit code is the
  check's.
- `--json`: `result.skills` = `{ status, folder, skills }` — `status` `synced`, `off` or `failed`,
  `folder` `.agents/skills`, `skills` one entry per skill of the bundle: `{ name, status, version,
  revision, previous, folder, written, removed, link? }` (`folder` `.agents/skills/<name>`,
  `link` `{ path, status }` with `status` `linked`, `current`, `blocked` or `failed`), `status` one of `current`, `installed`, `updated`,
  `repaired`, `preserved` (a newer revision kept), and in `skills status` `needs-sync`; the warnings in the envelope's `warnings`.
- `"agboss": { "application": "src/support-desk.application.ts", "skills": false }` turns the sync
  off: nothing read, written or printed. The sync runs only in an AGBoss project — the nearest
  `package.json` has the `"agboss"` field.
- `AGENTS.md` and `CLAUDE.md` are never created, read or changed by `check`, `dev` or `generate`.

Why: [ADR-0021 — Project skills shipped with the framework](ADR-0021-Project-skills-shipped-with-the-framework), [ADR-0029 — Skills in .agents/skills with a Claude link](ADR-0029-Skills-in-agents-skills-with-claude-link).

| Agent | `.agents/skills/` | `.claude/skills/` |
| --- | --- | --- |
| Claude Code | no | yes (through the link) |
| Codex CLI | yes | no |
| Cursor, GitHub Copilot | yes | yes |
| Gemini CLI, Antigravity, Windsurf / Devin | yes | no |
| Cline | no | yes (through the link) |

## Day 2: inspect, rename, remove, test and the MCP server (#1625)

The commands a coding agent reaches for once the project exists. Each prints one envelope under `--json`.

**`agboss inspect <target> [--workflow <name>] [--profile <list>] [--application <path>] [--json]`** reads one
workflow or component of the application (a kebab-case name, a class name or a source file) and prints its slice, 1 to 3 KB
instead of `describe --json`'s 50 to 300: for a component its placements (the incoming and outgoing flow edges, the
`.onError` handler, the Path scope slots it reads with their status `current | maybe | outdated`, their producers and what they
were `builtFrom`, the slots it writes), the prompt and schema hashes, the input and output shapes, the effect, the bounds, the tests
that cover it, the eval suites and intent files that name it and the VCR cassettes that hold it, stale or not; for a tool the agents
that list it; for a workflow its flow, starts, finishes, nodes and limits. An unknown target is exit 2 (`inspect.not-found`)
with the closest name.

**`agboss rename <target> <newName> (--dry-run | --yes) [--workflow <name>]`** and **`agboss remove <target> [--workflow <name>] [--keep-files] (--dry-run | --yes)`**
change the project in memory first. Neither flag is exit 2 (`usage.confirmation-required`): a command that edits source never
guesses. `rename` moves the class and every reference to it (the TypeScript language service), the decorator `name`, the
sibling prompt and test files with the imports that name them, the wiring, the scripts of `package.json` that name it or a moved file, the `component` of every VCR cassette interaction
in canonical sorted JSON (a recorded reply is never edited: a cassette that holds the old name in a reply is listed in
`staleCassettes`) and the `scope.nodes` of the **unsigned** draft intent files (with `--workflow` or a duplicate component name,
cassettes and intents that cannot be told apart by component name alone are left untouched and listed in `checkByHand`, along with
files using aliased or default imports of the target). Corrupt ledgers (`refactor.ledger-invalid`), corrupt cassettes
(`refactor.cassette-invalid`) and symlinks at any path segment, including symlinked cassettes (`refactor.path-outside`), stop both
commands before any write. `remove --workflow` refuses (exit 3) when the component is also used outside that workflow; otherwise
`remove` unwires the resolved symbol from the arrays
of `@Application`, `@Workflow`, `@Agent` and the other component decorators and from `.onRoute(toAgent(X)…)` side branches,
drops the import and deletes the component's files and its tests: a test that references no other component (the application it runs
on is none), and the component's own test even when it also uses services or what the component imports. A test kept because it uses
an unrelated component is listed in `checkByHand`. A file that holds another component too is not deleted: exit 4 (`refactor.shared-file`), nothing written; move the other
one out, or pass `--keep-files`. Then the project as it would be is written to a throw-away copy
and `agboss check` runs there: a project that fails is exit 3 (`refactor.breaks-graph`) with the problems and **nothing** is
written. Only then the files are written, all or nothing: every new text lands under a temporary name first and a failure at any
step puts every file back. `eval/approvals.jsonl` and a signed `.intent.yaml` are never edited (ADR-0038): for both `rename`
and `remove`, the signed items the change leaves stale are in `result.staleApprovals` with `nextCommand: agboss eval review --list --json`.

**`agboss test [<target…>] [--vcr <mode>] [--vcr-node <name>] [--fuzz] [--chaos] [--seed <n>] [--timeout <ms>]`** runs the project's vitest and reports one
envelope (`schema: 1`, nothing of the runner on stdout): per-file counts and, per failure, the file, the test, the message and,
for a cassette that no longer matches, the `cassetteDiff` lines of #1622. A target is a file or glob, or a component or workflow
name resolved to the tests that cover it; a component with none is exit 7 (`test.missing`, with `agboss generate test <file>`),
a name that is nothing is exit 2 (`test.target-not-found`). `--vcr` is the `AGBOSS_VCR_MODE` of the run (replay, record, auto,
record-stale, update-missing) and `--vcr-node` the `AGBOSS_VCR_TARGETS`. Everything but replay can call live models and writes
cassettes, so the command is labelled `writes-repo` and `llm`. `--fuzz` (`AGBOSS_FUZZ=1`), `--chaos` (`AGBOSS_CHAOS=1`) and
`--seed <n>` (`AGBOSS_FUZZ_SEED`) run the fuzz and crash-recovery suites: their summaries are `result.fuzz` and `result.chaos`, a
violation is exit 7. With either flag a **workflow no test covers**, or that no suite that ran proved, is proved itself, with no test
file, in a sealed process with in-memory stores and no network; a flag nothing answered is exit 7 (`test.unproven`) ([Testing](Testing#a-workflow-with-no-test---fuzz-and---chaos)). `--profile <list>` names the profiles of those
proofs and, as `AGBOSS_TEST_PROFILE`, of every test that names none (default `test`): their settings apply, a storage they name is not opened. A test with `storage: "listed"` that names no profile is refused then (`test.setup`): the option never says which database a test opens. Exit 0 when all pass, 7 (`tests.failed`) otherwise.

**`agboss mcp-cli [--cwd <dir>] [--read-only] [--remote <url>] [--call-timeout <ms>] [--stop-grace <ms>] [--drain <ms>] [--input-grace <ms>]`** serves the commands as MCP tools on stdio (JSON-RPC 2.0, one message per line,
protocol 2025-06-18 and older). `tools/list` is built from `COMMANDS`: one `agboss_<command>` tool per command and
`agboss_<group>_<subcommand>` per subcommand, the input schema read 1:1 from the options, `readOnlyHint`, `destructiveHint` and
`openWorldHint` from the command's labels; `chat`, `dev`, `studio`, `eval ui`, `hub ui`, `executions watch`, `mcp-cli` and the commands that need a
hardware-key touch are not tools. `tools/call` runs the command without a shell (nothing to escape), on the code as it is on
disk, and returns the envelope as `structuredContent`; stdout carries only protocol (a dependency's `console.log` goes to stderr).
Each call runs in a fresh process, so an edit is seen by the next call and a file saved halfway is that call's error; only
`explain` and `help`, which read nothing of the project, answer from the server itself. The process and its process group end
with the call: when it is done, when the client cancels it (`notifications/cancelled`), after `--call-timeout` (default 30
minutes, `mcp-cli.timeout`) and when the server stops or is killed, even while the project's code never yields. A call that is told to stop has
`--stop-grace` (default 2 seconds) to end by itself, so a file being written is whole; then it is killed. A process that left the group on purpose (a daemon) is not
ended, and the call does not wait for it: what holds the call's output open is let go after `--drain` (default 1 second). On Windows there are no process
groups: the call's own process alone is ended, at once. When the client closes stdin, a call that waits its turn never runs and a running one has
`--input-grace` (default 5 seconds) to end; both are answered `mcp-cli.input-ended`. The arguments of a call are on no command line, where other users of
the machine could read them. Calls that change nothing run up to four at once, one that writes runs
alone, and the rest wait their turn; an envelope over 16 MiB is `mcp-cli.output-too-large`. The server has no
shell and no file tool of its own: a call's `cwd`, every path option and every positional are confined to the folder the
server started in (`..`, absolute paths, `~` and symlinks out are `-32602`); a call gets a fresh copy of the environment taken at
startup, so one call's `.env` is in no other call, and of that only what the command needs: the system's own variables, those of
agboss and its CI, for a command that calls out the proxy and cloud identity an SDK reads by itself, and those a file of the
project names (code, configuration or `.env.example`), read in the call's own folder and never above the server's; which CI run this is reaches every
command, so the rules that are stricter there hold. The server names what it holds back once on its stderr, and a failed call that names such a
variable says so in `warnings`: name it in `.env.example`. With `--read-only` only the commands that change nothing and spend nothing are tools (not `gate run`, which runs the
policy's own commands, not `eval matrix`, which runs the application's actions, not `eval shadow-replay`; `eval calibrate` has no `live`) and
`agboss_test` runs replay only, without `fuzz` and `chaos` (they run the application's own code, unmocked), whatever `AGBOSS_VCR_*`,
`AGBOSS_FUZZ` or `AGBOSS_CHAOS` the server was started with, and no tool has an option that writes a file (`output` of `describe` and `executions get`); the project's tests run as in CI, so a missing snapshot is not written.
No call of such a server creates, migrates or stamps a database (#1849): the storage is opened for reading, and one that is missing, or at a schema this build does not read, is
refused with `db.schema-missing` or `db.schema-too-new` (exit 6); `agboss_db_status` says what it is at. A store package with `SchemaSetup.MigrateOnStart` only checks its schema there, and
`.agboss/cli.sqlite` is not made: without one an application in memory has empty stores. A component that would make or change a table when it starts is refused with `db.schema-missing` too.
The index of a `SqliteFtsRagSource` is not made or rebuilt either (#1906): a missing or older one counts as a knowledge base without a fingerprint. The tests that
`agboss_test` runs are a process of their own, which opens what the project's tests open: one that retrieves from a real index builds it.
SQLite reads a database in WAL mode with two files beside it, `-shm` and `-wal`: when no one else has the database open, a call leaves them there, owned by the server's user, until
the next writer closes it. Run the server as the application's user, so that both may open them; one that may not write to the folder gets
`db.deployment-unsupported`.
With `--remote <url>` (and `--token-env` or `--token-file`; never stdin, which is the protocol's) the tools are
the operator commands alone, all against that instance's [control plane](Context-And-Authorization) and as the token's principal; the token is
read once, when the server starts, so restart it when the token changes. Give an agent a token of the role it needs.
Each call's process is sent the instance and the token over its channel, never on its command line or in its environment, and the variable
`--token-env` names is in no call's environment; a process that did not receive them refuses (`mcp-cli.remote-missing`) and never acts on the
local application. A server started without `--remote` while `AGBOSS_REMOTE_URL` is set says on stderr that it ignores it. A project's `.mcp.json`:

```json
{ "mcpServers": { "agboss": { "command": "npx", "args": ["agboss", "mcp-cli", "--read-only"] } } }
```

## The application and its starts (#268)

Every command but the generators works on **one application**, whose path the project sets once in
its `package.json`:

```json
{ "agboss": { "application": "src/flow-patterns.application.ts" } }
```

The path is relative to the folder of that `package.json` (the nearest one from the working
directory up); `--application <path>` (relative to the working directory) wins over it. Neither set →
exit 3, `No application: set "agboss": { "application": "src/<name>.application.ts" } in package.json,
or pass --application <path>`; the module must export exactly one `@Application` class
(`application.load`, exit 3); a missing `--application` file is a usage error (exit 2). There is no
`--workflow <path>` on any command; `agboss generate` takes `--workflow <full name>`
([above](#create-and-generate-angular-like)).

The commands that **run one workflow** — `chat` and `run` —
choose it by its start, **by the start's full name**, the same string as in `name`, traces, records
and `agboss describe` (a start belongs to exactly one workflow; a child workflow's starts count too):

```bash
agboss chat                                                    # the application has one start
agboss run --start inbox-workflow-start "Where is order 7?"    # a start taking WorkflowStartTextDto
agboss run --start screening-workflow-start --input '{"name":"Acme"}'
agboss run --start batch-screening-workflow-start --input-file companies.json
```

- With **one start** in the application `--start` may be omitted.
- With **several** and none given → exit 2, the starts listed with their description and workflow:
  `The application has 4 starts: choose one with --start <name> — inbox-workflow-start (A message to the
  inbox; inbox-workflow), batch-screening-workflow-start (Companies to screen at once;
  screening-workflow), …` (workflow by workflow as the application lists them, each one's starts by name).
- A name no start has → exit 2: `Start "screening" not found. Did you mean "screening-workflow-start"?
  The starts: …`. The hint is only a message — the lookup is exact, the CLI never adds a suffix, and
  nothing runs under a guessed name.

`agboss run` takes its input once: a text (`"<task>"`, only for a start whose input is
`WorkflowStartTextDto`), `--input '<json>'` or `--input-file <file>`. The value is checked against the
start's `InputOf` — one DTO, a `listOf(…)` or a map of fields — **before the app starts**, every
problem at once by field, exit 2:

```
stderr: agboss run: --input does not fit the input of criteria-screening-workflow-start: company.name: Invalid input: expected string, received undefined; request.criteria: Invalid input: expected string, received number — see agboss help run
```

(Errors stay one line on stderr, #198: the list of starts and the field problems are joined with `, `
and `; `.) `agboss chat` sends what is typed as a text, so its start takes `WorkflowStartTextDto`.

## Run, inspect, evaluate

| Command | What it does |
| --- | --- |
| `agboss chat [--start <name>] [--thread <id>] [--tenant <id\|json>] [--execution <json>] [--owner <ownerId>] [--ephemeral]` | interactive terminal chat (`--profile`), on [`app`](App); persists default in-memory stores to `.agboss/cli.sqlite` unless `--ephemeral`; exits 0 cleanly on stdin EOF, and refuses non-TTY shells or `--json` with exit 2 (`usage.tty-required`) |
| `agboss run [--start <name>] "task"` · `agboss run --pause <pauseId> (--decision <json> \| --reply <text>)` | one execution (`--input <json>` / `--input-file <file>`, `--thread`, `--tenant <id\|json>`, `--execution <json>`, `--owner <ownerId>`, `--non-interactive`, `--ephemeral`, `--enqueue` (queue the run for a worker and exit 0 at once with `{ executionId, threadId, status: "queued" }`, #1614), `--dry-run` (it spends: the models are real and metered against the budgets; the run prints `dry-run spend: …` at its end) with `--strict-dry-run`, `--auto-approve` and `--mock-tool \| --mock-action \| --mock-a2a \| --mock-mcp <name=json\|@file>` (#1620: a simulated run, nothing written, `result.simulation` lists what was intercepted; a flag of it without `--dry-run` or `--dry-run` with `--pause` exits 2)), or a direct pause resume (`--pause <pauseId>` with `--decision` or `--reply`, plus `--answered-by <actor>` for channel pauses or `--owner` for owned threads, without `--start`), on [`app`](App) |
| `agboss check [--profile <list>]` | **the language** (layer 1, [#1464](https://github.com/agbossjs/agboss/issues/1464), [ADR-0039](ADR-0039-Three-layers-the-language-compatibility-and-the-project-gate)): a pure function of the source — the same verdict on every machine, no git, no network, no `process.env`, no `.env`, no skills written. It writes `.agboss/types.d.ts`, then assembles the whole application (every flow rule of every workflow at once), prints [the report](#the-check-report-268) — the worst case of one call of each start, the process variables the application's `defineEnv` references name (by name and use, never whether the process sets them) — all of `src/config/`'s profiles schema-only, the inactive ones too (`[profile.invalid]`) — the components every workflow's start creates, on placeholders — and the prompts. Exit 3 on an **error** — a types file not written is always one (`[types.unexported-class]`, `[dto.duplicate-name]` across workflows, `[types.not-written]`, #371; `[types.no-flow]` — no workflow found to type: an application module outside `src/` that does not export its workflows, fixed by `export { MyWorkflow }` from it or by keeping it in `src/` beside its `*.workflow.ts` files, #376), never `ok`; a DTO clash inside one workflow names both files (#376); `--application` naming an application other than the one `package.json` sets, outside its `src/`, writes its types to `.agboss/types.<module path>.d.ts` and leaves the project's `.agboss/types.d.ts` — the IDE's types for the project's own application — untouched (#468); no key ([Workflow](Workflow#generated-types)); a warning (`[flow.path-too-deep]`, `[graph.child-without-failure-finish]`, `[judge.same-model-family]`, `[limits.child-concurrency-above-parent]`, `[log.raw-console]` — a component that writes to the global `console`, itself or through a helper it imports, past its `@PiiPolicy` masking and off its trace: inject `StepLogger` instead (`agboss explain log.raw-console`; a class that `extends Logger` and one marked `@AllowAmbientEffects({ reason })` are exempt, #1610) —, the application's assembly warnings `[application.in-memory-cost-ledger]` and `[application.in-memory-pauses]`, #261, #769: all of them, never a list of some) is printed as a `warning: …` line and listed in `--json`'s `result.warnings`, and never fails it. `[flow.committer-unreachable]`, `[limits.max-steps-below-worst-case]` and `[a2a.unpriced-foreign-peer]` are errors, not warnings (#1455). There is no `--strict`: whether a warning fails the project is `language: { warnings: error }` in the protected `gates.yaml`. `agboss check --sync-only` writes the project skills and the types and checks nothing |
| `agboss build [--out <dir>] [--profile <list>] [--no-command]` | the build manifest (#1461, [ADR-0042](ADR-0042-A-build-is-a-manifest-that-start-verifies)): runs `build.command` of `gates.yaml` unless `--no-command`, then writes `agboss.manifest.json` into the output directory (`build.outputDirectory` or `--out`; without `--profile` it seals every profile a gate attests) — `policyAttestedProfiles` is the sorted union of the `attest:` lists of every trigger of `gates.yaml`, so a build of `staging` is refused at start as a build of `production` — per-component source digests, the lockfile and runtime compiler-option digests, the executable files with their sha256, and per profile each workflow's `configHash`, the `runtimeConfigHash`, each model slot and each prompt's digest — and copies `signers.jsonl` beside it. It signs nothing: the gate's attester does; start verifies, offline, where `AGBOSS_SIGNERS_ROOT` is set (`AGBOSS_UNATTESTED_START_REASON=<reason>` starts an unattested build on purpose, recorded). `AGBOSS_MANIFEST_PATH` names the manifest file. Without it start looks beside the program's entry, then in the working directory. A live judge whose certificate is not the judge's as this build runs it ends the build (`build.judge-certificate`, exit 3, #1664) |
| `agboss describe [--output <file>]` | [the whole application](#describe-268): its tree of workflows, starts and children, each contract's implementation and why, the model providers, the channels, the budgets, the profiles; then every workflow (the listed ones, then their child workflows) — no key. `--json`: `{ application: { name, version, tree, implementations, modelProviders, channels, budgets, executionBudgets, maxConcurrentSteps, … }, workflows: [ … ] }`, each workflow with its [declarative snapshot](#the-declarative-snapshot-268). `--output <file>` writes that JSON to the file and prints only where and how big (a snapshot for `check --against`, never a flood in an agent's context) |
| `agboss gate check <trigger> [--models] [--cassettes] [--pr <dir>]` | **the project gate**, static (layer 3): what the repository, git and the process say, `$0`, offline, no test and no eval; `<trigger>` is `pull-request`, `protected`, `release` or `schedule`, as `gates.yaml` declares them. It creates every component the start creates on the process's variables (placeholders where none is set) and fails (exit 7) on a required `defineEnv` variable nothing sets (`[environment.missing-variable]`, naming it, never a value; a secret's only with `--models`) and on one set to a value its reference cannot read (`[environment.invalid-value]`); and, where `gates.yaml` declares `cassettes: {}` (or once, with the explicit opt-in `--cassettes`), it compares every VCR cassette under the working directory with the application's components (#395): a component whose prompt or schema hash changed since it was recorded, or one the application no longer has, is `[vcr.stale-cassette]` — fixed by `AGBOSS_VCR_MODE=record-stale npm test`, never by a hand edit; a version 1 cassette is a `hint:` line ([Testing](Testing#stale-cassettes-395)). On `protected`, `release` and every trigger with `attest:`, with a `gates.yaml`, a model named by an alias — no date, version or digest in its name and no `modelSnapshot` — is `[model.unpinned-alias]` (exit 7, `failedStage: "models"`, #1461): the models of agents, judges, compactions, routers, arbiters, rerankers and embeddings of each profile the trigger attests (of the active one when it attests none) and each hop of their fallback chains; an attested profile that does not assemble fails the same stage, with the cause; the models of guardrails, PII policies, channel interpreters, file transcribers and redactors and `defaults.router` are not checked ([#1898](https://github.com/agbossjs/agboss/issues/1898)); `models: { allowUnpinnedAliases: [{ model, reason }] }` in `gates.yaml` allows a named model, with the reason. On a trigger that is neither of these and attests nothing, or without a `gates.yaml`, it is a `warning:`, of the active profile. `--models` (opt-in, over the network) checks every model setting against what its resolved provider says the model supports, and OpenRouter's pinned hosts and quantizations against each served model's endpoints (`[model.no-matching-endpoint]`, #395) — it connects, so the secrets must be set ([Model providers](Model-providers#fail-fast-settings-must-fit-their-models)). Where `gates.yaml` says `tests: { required: true }` (or a trigger `tests: required`), it also reads the source for the test contract (#997): every component the application reaches that has code of its own — a tool, an action, a router, an arbiter, a judge, a channel, a service, a budget, a code guardrail or policy (a class with a method of its own), … by `ComponentKind` — needs a test file that references its class and holds a test with an assertion (`[test.missing]`; `[test.incomplete]` when the tests that reference it are `todo`, skipped, assertion-free or `.only`), every workflow one that references it or one of its starts, and an agent with tools, knowledge, judges, guardrails, memory, files or a structured output one that calls `testAgent` (`[test.agent-needs-test-agent]`); a declaration (an application, a storage, a start, an endpoint, an eval suite, a zero-method guardrail or provider) needs none. It tells that a test exists and is not empty, not that it is good; `agboss generate test --missing` writes the drafts. A project with no `gates.yaml` is ungated: only the environment check runs (a check a project declares no policy for tells it nothing). Where `@Application({ retention: { fullPayloadGraceWindow } })` is shorter than `gates.schedule.eval.every` in `gates.yaml`, it warns `[retention.compaction-shorter-than-schedule]` (#865). With `--pr <dir>` (the pull request's checkout, read as data, nothing of it loaded) the approvals check also holds every case, suite policy and judge to the **source digest** its approval signed (#1467, [ADR-0038](ADR-0038-Approval-is-a-signed-ledger-bound-to-the-protected-surface)): `[eval.approval-stale]` for one that changed, `[eval.approval-orphaned]` for one that is gone, `[eval.approval-forked]` for any item with two heads, and `[eval.source-digest-incomplete]` (exit 7) where the analyzer cannot read the items at all (a name that is no literal, a syntax error, a suite file of the wrong shape, a tsconfig that remaps imports). The guarantee holds only for an item whose whole closure is in the **declarative subset** (literals, object and array literals, own pure functions and classes, the framework's builders; no loop, assignment, global, Node module or package, [ADR-0038](ADR-0038-Approval-is-a-signed-ledger-bound-to-the-protected-surface) rule 7): any other item is **deferred** — listed in `result.deferredItems` and as `[eval.item-deferred]` (an approval whose source changed and left the subset first, as `[eval.approved-source-left-subset]`), exit 0 if that is all — and the protected gate verifies it after human review; an unsigned, orphaned or forked item still fails; every suite of the scanned `eval-suites/` folders (the application's and the project's root) needs its approvals, whatever its `start` |
| `agboss generate test (<src-file>… \| --missing) [--dry-run] [--json]` | draft tests (#998) for the components the application reaches that have none: a file of `it.todo`s that names the runner of the component's kind (`testUnit`, `testService`, `testAgent`) and asserts nothing, beside where the project's vitest config looks for tests. Never over a file that exists (it says `left out: <path> exists`); `<src-file>…` names the sources, `--missing` takes every component with no test at all. The project gate calls a draft `[test.incomplete]` until a test asserts something. `agboss generate action \| service \| channel \| guardrail \| pii-policy \| judge \| eval-suite <name>` write the component beside the workflow, with such a draft (an eval suite is a declaration: none) |
| `agboss gate run <trigger> [--pr <dir>]` | the single CI entry point: the stages the trigger declares, fail-fast in one process, each keeping its layer's exit code — `check` (3; a warning promoted by `language: { warnings: error }` is 7) → compatibility, where `compatibility: { against: [<path>…] }` names snapshots (`check --against`'s own function: 6; a warning promoted by `compatibility: { warnings: error }` is 7) → `gate check` (7: the environment, the signers' registry and the approvals — a registry or ledger that does not verify, a stale, orphaned, forked or, once a baseline exists, unsigned item, and with `--base <ref>` a ledger that lost a line the base branch has) → `supply-chain` (#1485, protected and release only, [ADR-0042](ADR-0042-A-build-is-a-manifest-that-start-verifies): every `@agboss/*` package of the lockfile verified against npm's Sigstore provenance — signature, Fulcio certificate, Rekor inclusion, the lockfile's integrity, the canonical repository and release workflow — before any test or eval runs, pure JavaScript, the one stage that asks the network; a missing or failed one is `[supply-chain.provenance-missing]`, `[supply-chain.provenance-mismatch]` or, for a workspace or `file:` package, `[supply-chain.unverified-local-package]`, exit 7 at `supply-chain`, unless `supplyChain.allowUnverifiedPackages` of `gates.yaml` names the package with a reason (and an optional `expiresAt`); what it verified is sealed as `packageProvenance`) → `tests` (#997: `tests.command` of the policy, run in the project's root after `gate check` passed, its output on stderr; a non-zero exit is `tests.command-failed` (7), and a policy that asks for tests — `tests: { required: true }` or `tests: required` on the trigger — with no command is `gate.tests-command-missing` (7): fail-closed, never skipped) → `eval` (#864, #1464 decision 127: where `gates.<trigger>.eval` is declared, the suites it names run on the application after the tests, through `eval run --all`'s own machinery — the Judge Gate asked as the gate's own trigger, each suite against its committed baseline, cohort and Pareto gates, one meter for the limits of the whole stage. `mode` is the policy's, else `fast-gate` on a pull request and `stability` elsewhere; `suites` is a list of names (every name must be a suite of the application, an empty or unknown one is `gates.invalid`, exit 7, never a stage that runs less than it names), `affected` (needs `--base <ref>` on a pull request: the base branch's baselines say what changed, never the tree under review; a protected ref, a release and a schedule always run whole) or, by default, every suite; every eval stage must have a limit in tokens, `gates.<trigger>.eval.maxTokens` or the project's `eval.maxTokens` (`gates.invalid`, exit 7 otherwise: no default is assumed and no stage runs unbudgeted), and `maxSpend` must have that `maxTokens` beside it (an unpriced provider never reaches a spend limit); the limits are one meter for the stage (a regression is 5, `eval.budget-exceeded` and the judge's, holdout's and simulator's blocks are 8). The run is built from the policy alone: no `--no-baseline`, `--skip-judge-gate`, `--save-baseline`, `--trigger local` or cache a person's terminal may trust exists on `gate run`. `replayCacheTtl` (default `0`: none) is the ttl the stage replays unchanged runs and judge verdicts from `.agboss/eval-cache/` for — on `protected` only when the policy opts in, on a pull request only from an attested cache (not available yet: off) — and a schedule, a release or a holdout run that asks for the replay cache is `gates.invalid` ([the replay cache](Eval-Suites#the-replay-cache---replay-unchanged-863)). `holdout: true` (on `release` and `schedule` only; on `pull-request` and `protected` it is `gates.invalid`) and `holdoutMaxAge` (on `protected`, `release` and `schedule`; on `pull-request` it is `gates.invalid`) are asked of the hidden set's store before any model is called and are `eval.holdout-unavailable` (8) until a store is wired in (#1468)) → `build` (where a protected trigger or an `attest:` list asks for it: `agboss build` of the profiles the trigger attests, sealing the union of every trigger's `attest:` as `policyAttestedProfiles`) → `attest` (where `gates.<trigger>.attest` names profiles: the manifest signed with CI's own attester key, `--attest-key <file>` or `AGBOSS_ATTESTER_KEY_PATH`, in the `agboss.build-attestation.v1` namespace, no hardware key; the key must be an active `attester` of the registry). A stage this version does not run yet (`attest` where the policy declares no `build:`) is named in `result.pending` and as a `[gate.stage-pending]` warning, never silently passed. **`--pr <dir>`** (#1467, [ADR-0038](ADR-0038-Approval-is-a-signed-ledger-bound-to-the-protected-surface#the-gate-runs-from-a-trusted-checkout-decision-of-2026-12-04-1467)) runs the gate from a trusted checkout of the base branch (its own `npm ci --ignore-scripts`, the CLI and `node_modules` from there) and reads the pull request's checkout as data: nothing in it is imported, required or run, `git` is the absolute one of a `PATH` with no folder of that tree, and a request to load its code (`--application`, a CLI inside it, `NODE_OPTIONS` or `NODE_PATH` reaching it) is `gate.pr-code-refused` (7). Only what reads files and git runs — the registry, the ledger and the project policy against their approvals, the test-presence check; the stages that load or run the pull request's code or ask the network (`language`, `compatibility`, `tests`, `supply-chain`, `eval` — the pull request's code with the models' keys —, `build`, `attest`, the environment and cassette checks, the surfaces of cases, suites and judges) are named in `result.deferred` and as `[gate.stage-deferred]`, to run in its own checkout after this step passed. **`model-switch`** (#726, [Eval-Discipline](Eval-Discipline)) takes `--base-profile <A> --candidate-profile <B>` (exit 2 without both, or with them on another trigger) and `--shadow-report <file>`: the candidate's shadow replay against `gates.model-switch.shadow` at $0 (missing or unusable: 7), then the suites under both profiles through `eval matrix`'s machinery — a regression or `maxCostIncreasePct` passed is 5 (`eval.model-switch-regressed`). Where `maxSpendPerPeriod` limits a gate's evals (with a `spendStore`) the stage's limits are clamped to what the window has left and nothing left is 8 at $0 (`eval.period-budget-exceeded`); `notify:` tells a failed gate's channel (`result.notified`). **`--summary <file>`** (#1629) appends the gate's Markdown verdict — the stages, the failed cases by suite, case and failed check names with their `FailureAttribution` and the exact `agboss eval …` command that settles each, and the gate's findings by file, code and item — to `<file>` (relative to where `agboss` was run, never to the tree under `--pr`; a write that fails is exit 2); without it, where `GITHUB_STEP_SUMMARY` is set in the process's own environment (never the project's `.env`) the summary is appended there, and `--no-summary` turns that off (a write that fails is a warning, the gate's exit code stands; `--summary` with `--no-summary` is exit 2). It holds names, codes and counts only: no case input or expectation, judge reason, error message, evidence text or hidden case id. `--json` is unchanged and carries `result.problems`, `result.evalVerdicts` and `result.holdout` with the same allowlist. Needs `gates.yaml` (exit 2 without it) |
| `agboss check --against <path>` (repeatable) | **compatibility** (layer 2): also the application's declared contracts against the `agboss describe --json` snapshots of other builds — a neighbour's, or the live ones exported from the application's store; each `--against` names a file or a folder of them (repeat the option for more), read from disk, no store, no network (#398 PR 4): `[federation.missing-target]`, `[federation.incompatible-schema]` (structural, with the consumer's workflows and tools it affects), `[federation.snapshot-schema]`, `[federation.duplicate-application]`, and with the project's own earlier snapshot `[federation.version-not-bumped]` (a warning, an error under `compatibility: { warnings: error }`); exit 6 on a problem, 3 when the language found one first ([A2A](A2A#8-the-federation-check-398-pr-4)) |
| `agboss eval run [--suite <name> | --all | --affected [<base-ref>]] [--concurrency <n>] [--tier <core|full>] [--runs <k>] [--mode <fast-gate|stability>] [--report <run.json>] [--html <file>] [--baseline <file.json> | --no-baseline] [--baseline-dir <dir>] [--save-baseline [<file.json>]] [--max-spend <usd>] [--max-tokens <n>] [--chaos <rate> --chaos-seed <n> [--chaos-failures <list>]] [--metamorphic | --no-metamorphic] [--skip-judge-gate] [--judge-gate-runs <k>] [--judge-gate-ttl <duration>] [--replay-unchanged] [--no-replay-cache] [--trigger local] [--profile <list>]` | run an `@EvalSuite` on the application: each case up to k times (the fast gate stops a case at its first failure, `--mode stability` runs them all, #864), its checks under the cascade, pass@k / pass^k per case, the run artifact ([Eval suites](Eval-Suites#running-a-suite-agboss-eval-run), #396), its HTML report (#397); `--all` runs every suite of the application on one build of it, `--concurrency` cases at once; `--affected [<base-ref>]` only the suites a change can have touched ([Eval suites](Eval-Suites#only-what-a-change-touched---affected-and-agboss-eval-plan), #863); `--replay-unchanged` takes a run of a suite of one node, the agent and model-router steps of a workflow suite and a model judge's verdict from `.agboss/eval-cache/` when everything each rests on is unchanged, never in silence ([Eval suites](Eval-Suites#the-replay-cache---replay-unchanged-863)); each suite against its own baseline when it has one (exit 5 on a regression), `--max-spend` / `--max-tokens` end the run when reached (exit 8); failures injected into its model calls ([Eval suites](Eval-Suites#under-failures---chaos)) |
| `agboss eval plan [--suite <name> | --all | --affected [<base-ref>]] [--tier <core|full>] [--mode <fast-gate|stability>] [--runs <k>] [--metamorphic | --no-metamorphic] [--replay-unchanged] [--baseline-dir <dir>] [--json]` | what `eval run` would do, at $0 — nothing runs, no key: the suites it would run and why each affected one is, the runs (with the variants of a stability measurement), the model judge calls and what the baselines say they cost (with `--replay-unchanged`, what a run would replay from `.agboss/eval-cache/` and why each other run of a suite of one node is live); `--json` is `agboss.eval-plan` ([Eval suites](Eval-Suites#only-what-a-change-touched---affected-and-agboss-eval-plan), #863) |
| `agboss eval status [--profile <name>] [--baseline-dir <dir>] [--json]` | where the project's evaluation stands, at $0 — nothing runs, no key: the CLI, `@agboss/core` and skills versions, whether the application checks, each suite (its kind, cases and whether its baseline is there and still measured against what the project is now — `fresh`, `stale` with the reasons, `missing`, `unreadable`), what waits for a signature, the drafts, the size of the derived cache (and whether git tracks it) and the exact next command; `--json` is `agboss.eval-status` (#863) |
| `agboss eval coverage [--suite <name> \| --workflow <name> \| --all] [--baseline-dir <dir> \| --reports <glob>] [--no-blind-nodes] [--html <file>] [--json]`                                                                                                                                                                                                                                                                          | which nodes of the workflow graph an approved case ran live and checked, by the union of the workflow suites and the suites of one node — declared, live, asserted and replayed apart; spend, tokens, latency, retries and cohort pass rates per node; the branches of a router nothing resolves; nothing runs, no key. `--no-blind-nodes` exits 7 (`eval.blind-nodes`) while a node is not verified; `--json` is `agboss.eval-coverage` ([Eval suites](Eval-Suites#which-nodes-a-case-checked-agboss-eval-coverage), #867)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `agboss eval prune-cache [--max-age <duration>] [--max-size <mb>] [--replay-cache <dir>] [--json]` | the flat, one-level cleanup of the derived caches at $0 — no application, no key: the judge gate's verdicts in `.agboss/eval-cache/` and a named replay-cache folder lose the files older than `--max-age` (default 7d), then the oldest until the folder fits `--max-size`; regular files directly in the folder only, never a link, never a folder below, and never the cache's `cache-attestation.json` (#863) |
| `agboss eval show <run.json> [--html <file>]` | a saved run artifact: its table, and with `--html` its self-contained HTML report — nothing runs, no key ([Eval suites](Eval-Suites#the-html-report---html-and-agboss-eval-show-397), #397) |
| `agboss eval ui [--dir <folder>] [--port N] [--labels-dir <folder>] [--taxonomy <file>] [--labeler <name>] [--headless] [--application <path>]` | a folder of run artifacts served on 127.0.0.1 behind the token it prints — the runs, their attempts, each run's report, labels of judge verdicts into `eval/labels/<suite>.jsonl` and κ, a run saved as a draft of its suite (`<suite>.eval-drafts.json`; a draft gates nothing) — until Ctrl+C (`--headless` without a TTY); nothing runs ([Eval suites](Eval-Suites#browsing-runs-agboss-eval-ui-397), #397) |
| `agboss eval review --list [--suite <name>] [--limit <n>] [--cursor <id>] --json` \| `agboss eval review [--suite <name>]` | with `--list`, the read-only structured view for a script or an agent (#870): the waiting items one page at a time, each with its state (draft, stale, forked, orphaned), since when, the parts that changed and the command that signs it, the count of each state, and the `<suite>.eval-drafts.json` files beside the suites (drafts gate nothing); without it the review is for a terminal and a shell with none exits 2 `usage.tty-required`. What waits for a signature — items with no approval, items edited since, forks, removed items with no retirement — each distinct change once with its count, and since when; signs nothing (#1467) |
| `agboss eval approve --baseline <suite> --until <ISO date> --reason <text> [--tier core\|full] [--baseline-dir <dir>] --key <path>` | a time-boxed **waiver** of a suite's baseline: the metrics of its anchor as they stand are recorded (`preLooseningMetric`) and signed with an expiry; the next waiver replaces it (#864, #1466) |
| `agboss eval approve --key <path> [--suite <name>] [--item <id,…>] [--case <name,…>] [--kind structural\|calibration] [--intent <workflow>/<id>] [--reason <text>] [--rename <old=new>…] [--rename-map <file.json>]` | one batch, one touch of the key, appended to `eval/approvals.jsonl` after each distinct change is shown once with its count; the batch is verified against the registry before anything is written; `usage.human-touch-required` (exit 2) where a hardware key is required and nobody can touch it (#1467). A change of what is right (`expected`, `tools`, `pauses`, `retrieval`, `judges`, `variants`, cohorts, a suite's `runs` and thresholds) is read from the parts that moved, never from `--kind`, and is signed only with `--intent`: an approved intent change whose scope covers the case's cohorts, nodes (`scope.nodes`) and cases (`scope.cases`, #1589) and which names no invariant — its blast radius (cohorts, nodes, cases, the matching cases of the project) is printed before the key is touched and returned as `intentBlastRadius` (`eval.intent-required`, `eval.intent-not-approved`, `eval.intent-scope`, `eval.intent-after-record` (the intent change must be signed in an earlier batch, and this machine's clock must not be behind its signed time, #1590), `eval.intent-covers-invariant`; [Eval suites](Eval-Suites#an-intended-change-is-told-from-a-regression-intent-changes-1449), #1449). `--rename <old=new>` (repeatable) or `--rename-map <file.json>` with `--reason` moves a renamed suite's or judge's signed items to the new ids in the same batch, as `rename` records beside the new items' own (#1031; a part that says what is right that moved with the name is refused) |
| `agboss eval deprecate (<item-id…> \| --case <name,…> \| --judge <name,…>) --reason <text> [--intent <workflow>/<id> \| --invariant] [--superseded-by <text>] --key <path>` | a signed retirement record, so a removed case, suite or judge is not `orphaned`; a case or a suite's policy is retired under an approved intent change whose `scope.nodes` and `scope.cases` cover it (a suite's policy needs every node and every active case of the suite named; `eval.intent-scope`, #1589), a case that guards an invariant only with `--invariant` (an `invariant-retire` record, no intent change; #1467, #1449) |
| `agboss signers init --key <path> [--id <name>]` | the first approver of `signers.jsonl`; pins the registry's first record locally, prints `AGBOSS_SIGNERS_ROOT` to pin in CI, and signs an existing `gates.yaml` at once (#1467) |
| `agboss signers reset --key <path> [--id <name>] [--yes]` | replace `signers.jsonl` with a fresh genesis record, clear `eval/approvals.jsonl`, re-sign an existing `gates.yaml`, overwrite the local pin and print the new `AGBOSS_SIGNERS_ROOT` and `AGBOSS_SIGNERS_CHECKPOINT` for CI; needs `--yes` when `signers.jsonl` or `eval/approvals.jsonl` already exists (`usage.confirmation-required`, exit 2) (#1467) |
| `agboss signers add --key <approver> --new-key <path> --id <name> [--role approver\|custodian\|attester]` | a registry record signed by an approver the registry already holds (#1467) |
| `agboss signers retire --key <approver> --id <name>` | a rotation: what the key signed stays valid, a line it signs later is refused (`ledgerCutoffDigest`) (#1467) |
| `agboss signers revoke --key <approver> --id <name> [--co-revoke <ids>] [--reaffirm <ids>]` | for a compromised key: what it signed that is still in force turns stale, and what it signs after the record is refused — the record pins a `ledgerCutoffDigest` for it and one per co-revoked key (`coRevokedCutoffs`), so a batch dated before the revocation but appended after it counts for nothing; every signer the key added is co-revoked or reaffirmed (#1467) |
| `agboss signers require-hardware --key <hardware approver>` | the hardware ratchet: from this record on every record of the registry and every approval needs a hardware key with the touch, and `gates.yaml` cannot lower it; signed by a hardware approver once no software approver is left, and pins the ledger cutoff (a registry that starts with a hardware key has it from record 0) (#1467) |
| `agboss holdout status [--suite <name>] [--holdout-store <dir>]` | per suite that pins a `holdoutReference` or has records: the pinned reference and whether it is in force, the age of the set, burned cases, replacements owed, the queries left this UTC month — figures only, no case name or content; read-only, runs without a terminal, exit 8 (`eval.holdout-unavailable`) with no store or a state that does not verify (#1468, [Eval Suites](Eval-Suites#the-hidden-set-the-holdout-in-custody-1468)) |
| `agboss holdout verify [--suite <name>] [--holdout-store <dir>]` | the signed chain (`agboss.holdout.v1`) against the signers' registry and `AGBOSS_HOLDOUT_CHECKPOINT`, each pinned reference a set in force, each stored set the one the custodian signed; prints no case, prints the checkpoint to pin; runs in CI, exit 8 when anything does not verify (#1468) |
| `agboss holdout burn --suite <name> --case <id> --visible-out <file> --key <custodian key>` | human-only: a case that had to be opened leaves the hidden set — appended to the visible dataset, a new reference without it signed, every set that held it retired, one replacement owed (`usage.human-touch-required`, exit 2, with no terminal) (#1468) |
| `agboss holdout rotate --suite <name> --cases <file> --key <custodian key> [--replace] [--retire-previous]` | human-only: a fresh immutable `holdoutReference` signed by the custodian (the first one publishes the set); added cases settle the replacements owed; the old reference stays in force until a pull request pins the new one (#1468) |
| `agboss signers list` · `signers pin [--save-local]` | who may sign and what the registry says of itself · the root and sequence to pin outside the repository (#1467) |
| `agboss eval surfaces [--suite <name> \| --judge <name> \| --policy \| --all] [--json]` | every protected surface of the project — what a signature would cover: each case, suite policy and judge, and the project's own policy (`gates.yaml`, the signature level and the sha256 of every file outside `src/`, `tests/`, the suites and the ephemeral — the exact paths are the parts), with the parts of its surface and its hash; a case's hash is of meaning, the project policy's of the files' bytes; nothing runs, no key; a judge whose source cannot be digested is `eval.surface-uncanonical` (exit 3) (#1466, [ADR-0038](ADR-0038-Approval-is-a-signed-ledger-bound-to-the-protected-surface)) |
| `agboss eval seed [--suite <name>] [--from-cassette <path>] [--count <n>] [--out <file>]` | draft cases of a suite of one node at $0, written beside the suite as `<suite>.eval-drafts.json`: what a VCR cassette observed (no expectation, no input) and inputs a DTO accepts at its bounds; a route no run reaches is listed as unresolved; nothing runs, no key ([Eval suites](Eval-Suites#a-suite-of-one-node), #870) |
| `agboss eval variants [--suite <name>] [--case <name>] [--count <n>] [--model <id>] [--provider <name>] [--max-spend <usd>] [--max-tokens <n>] [--out <file>]` | draft DTO-validated paraphrase and counterfactual variants for the cases of a workflow or node suite, with only the `VariantRelation`s applicable to the suite kind (`same-decision`, `same-route`, `expected-route`, `expected-finish`, `must-clarify` — never `custom`), merged into `<suite>.eval-drafts.json` without editing `.eval-suite.ts`; stops when `--max-spend` or `--max-tokens` is reached ([Eval suites](Eval-Suites#drafting-metamorphic-variants-agboss-eval-variants), #870) |
| `agboss eval mine-traces (--tenant <id> \| --all-tenants \| --records <export.jsonl>) [--workflow <name>] [--since <ISO\|duration>] [--until <ISO>] [--limit <N>] [--include-running] [--show-text] [--promote-drafts [--suite <name>] [--out <file>]] [--propose-intents] [--export-judge-labels <labels.jsonl>]` | the kept executions mined at $0 — live or from an `executions export` file — into five buckets (judge-human disagreements, negative feedback, tool-approval declines and edits, incidents, abandoned threads); structure only, free text of production only with `--show-text`, each piece in an envelope marked untrusted and as from production; a cohort that agrees in direction proposes a draft intent change, written with `--propose-intents` to `eval-suites/intent-changes/<workflow>/<id>.intent.yaml` (no cohort, no statement, evidence by id: a person completes it and an approver signs it, #1449); `--promote-drafts` writes drafts (`source: "trace"`, with provenance) that are never approved cases ([Execution history](Execution-history#mining-it-agboss-eval-mine-traces), #1030) |
| `agboss eval score-traces [--suite <name> \| --workflow <name> \| --all] (--tenant <id> \| --all-tenants \| --records <export.jsonl>) [--since <ISO\|duration>] [--until <ISO>] [--sample <0..1>] [--concurrency <N>] [--max-spend <usd>] [--max-tokens <n>] [--include-running] [--mark-anomalies] [--show-text] [--out <score-traces.jsonl>] [--limit <N>] [--judge-gate-runs <k>] [--judge-gate-ttl <duration>] [--trigger local]` | the kept executions scored against the checks of `@EvalSuite`s with no model re-run — live or from an `executions export` file: the suite's `tools` expectations and code judges at $0 on every execution, a model judge only on the `--sample`, only under `--max-spend` / `--max-tokens` and only through the Judge Gate (an unreliable judge: exit 8); structure only, the reason a check failed only with `--show-text` in an untrusted envelope; `--mark-anomalies` marks a failing execution so a payload compaction never strips it ([Execution history](Execution-history#scoring-it-agboss-eval-score-traces), #865) |
| `agboss eval calibrate (--report <run.json> \| --traces <jsonl> \| --fixtures <path>) [--labels <file-or-dir>] [--judge <name>] [--live] [--max-spend <usd>] [--max-tokens <n>]` | calibrate judges against people's labels across three modes: saved run artifacts (`--report`, `$0`), production `score-traces` JSONL joined with `mine-traces --export-judge-labels` (`--traces`, `$0`), or live judge-only recalibration (`--judge <name> --live` on `--report`, `--fixtures`, or exported `--traces` at `$0` agent cost, honoring `--profile` and `--max-spend` / `--max-tokens`): TPR, TNR, pairwise Cohen's κ, confusion matrices and disagreements ([Eval suites](Eval-Suites#calibrating-a-judge-agboss-eval-calibrate), #396, #871) |
| `agboss eval certify --out <dir> [--suite <name>] [--max-spend <usd>] [--max-tokens <n>]` | the certificates the judges need to score kept runs in production (#1664): the strict Judge Gate over the suite's model judges on their fixtures (the signed ones, in a project that signs), as `scoreSample` runs them, and `<dir>/<judge>.<workflow>.json` for each reliable one ([Observability](Observability#judges-on-kept-runs)). Always calls the models. A judge that is not reliable, or a limit reached first, is exit 8 (`eval.judge-unreliable`, `eval.judge-inconclusive`, `eval.budget-exceeded`), fixtures nobody approved exit 7; the judge's older file is gone either way |
| `agboss dev [--role <all\|ingress\|api\|worker>] [--inspect [--port N]] [--ephemeral] [--headless] [--profile <list>]` | watch mode: `agboss check` rerun in a short-lived process on every change of the application's `src/` — the types regenerated, the problems printed (`--role` also runs an instance of the application with that execution role, #1614; `--headless` without a TTY; [below](#watch-mode-and-studio-268)). Opens no port; with `--inspect` it also serves the live timeline inspector of the application's execution streams on 127.0.0.1 (port 4318 by default, `0` for a free one) behind a random 256-bit token printed once (#1613, [Observability](Observability#the-execution-stream-1613)) |
| `agboss studio [--port N] [--headless]` | LangGraph Studio on every workflow of the application, a child drawn inside its parent — no `studio.ts` / `langgraph.json` in the project (`--headless` without a TTY; [below](#watch-mode-and-studio-268)) |
| `agboss executions list [--workflow <name>] [--status <s>] [--started-after <date>] [--started-before <date>] [--tenant <id> \| --all-tenants] [--limit N] [--cursor <c>] [--full]` | the kept executions a page at a time (#1624): compact headers — ids, workflow and version, status, times, spend, feedback count, anomaly codes; never a step or a message — unless `--full` |
| `agboss executions get <executionId> [--output <file>] [--tenant <id>]` | one kept execution whole; `--output` writes it to the file and prints only `{ output, bytes }`; `records.not-found` (exit 3) |
| `agboss executions audit <executionId>` · `outbound <executionId>` · `pending-outbound [--limit N] [--after <cursor>]` | `app.auditLogOf`, `app.outboundCallsOf` and `app.pendingOutboundCallsOf` as they answer ([Execution history](Execution-history)) |
| `agboss executions settle-outbound <id> --outcome <executed\|not-executed> --reason <text> --actor <id> [--org <orgId>] [--result <json>] --yes [--tenant <id>]` | `app.settleOutboundCall` (#1843): an operator's word on a call of unknown outcome, after they looked it up in the other system; `<id>` is the `idempotencyKey` that `pending-outbound` shows. Asks and sends nothing; `outbound-call.not-pending` when it ended first and `outbound-call.in-flight` while its attempt may still be answered (exit 4) ([Several instances](Several-instances#calls-that-leave-the-system-505)) |
| `agboss executions feedback <executionId> --score <-1..1> --kind <label> [--comment <text>] [--tag <t>…] [--outcome <label>] [--tenant <id>]` | `app.recordFeedback`, append-only; `records.not-found` (exit 3), `records.not-kept` (exit 3) when the application keeps no history |
| `agboss executions fork <executionId> --from-step <nodeId[:visit]> [--records <export.jsonl>] [--prompt <agent=text>…] [--prompt-file <agent=file>…] [--model <component=[provider:]model>…] [--mock-tool\|--mock-action\|--mock-a2a\|--mock-mcp <name=json\|@file>…] [--replay-reads \| --freeze-boundaries] [--auto-approve] [--strict-dry-run] [--live-effects [--confirm-surrogate-live] --ack-effects <id,…\|none>] [--surrogate-pii] [--max-spend <usd>] [--max-tokens <n>] [--report <file.json>] [--tenant <id\|json>] [--execution <json>] [--owner <id> \| --actor <id> [--org <id>] --any-owner]` | a new execution from a step of a kept, paused or exported one, with another prompt or model (#1621): a dry run on an instance that registers no build, unless `--live-effects`, which is refused with the list of what the fork can write (`fork.unacknowledged-effects`) until `--ack-effects` names exactly that, on masked/surrogated values without `--confirm-surrogate-live` (`fork.surrogate-live-refused`), and wherever the source does not prove that going on is safe ([what a live fork may start from](Execution-history#what-a-live-fork-may-start-from-1621)); `--surrogate-pii` makes surrogate substitution explicit; prompts, models, mocks and kept answers are a dry run's. The source is never changed. Exit 2 for a step or a name it does not have, 3 for a source with nothing to start from, 4 for one still running, 8 for `--max-spend` / `--max-tokens` ([Execution history](Execution-history#time-travel-debugging-agboss-executions-fork-and-appfork-1621)) |
| `agboss executions export (--tenant <id> \| --all-tenants) --out <file.jsonl> [--since <date>] [--until <date>] [--include-running]` | the application's kept execution records (`@Application({ retention: { executionRecords } })`) as masked JSON Lines, `kind: "agboss.execution-record"`, each with a `seal` when the application's `piiSecret` is set — its stores opened, nothing run; `records.tenant-required` (exit 2), `records.not-kept` (exit 3) ([Execution history](Execution-history#exporting-it-agboss-executions-export)) |
| `agboss features diff <ref> [--json]` | the decision features (`defineFeatures` sets, [Decision feature sets](Decision-feature-sets), #1703) of the working tree against a git ref, read from the source as data: added, removed and changed, each with its file (`+` / `-` / `~`); a feature's version is a hash of its id, kind, instructions and criteria, so a moved group or tag is no change and a renamed id is one removed and one added. A set that is not literal data is `[feature-set.not-literal]` (exit 3), a ref git does not know `features.unknown-ref` (exit 2). Writes nothing, calls no model |
| `agboss executions watch <executionId> [--tenant <id>] [--after <seq>] [--no-follow] [--json]` | tails an execution's stream (#1613) from the application's `ExecutionStreamRepository`, its stores opened, nothing run: running, paused or ended, whatever instance runs it. Text mode shows the timeline and the streamed text (a retraction is marked); `--json` writes one event per line (NDJSON) and the command's envelope as the last line. Ends with the execution, or with what is buffered under `--no-follow`; `--after` resumes after a sequence. `execution.unknown-execution`, `execution.erased` (exit 3); needs `@Application({ retention: { executionStream } })` to have anything to watch ([Observability](Observability#the-execution-stream-1613)) |
| `agboss experiments create --file <experiment.json> --yes` · `list [--workflow <name>] [--status <s>] [--tenant <id> \| --all-tenants] [--limit N]` · `status --id <id>` · `gate --id <id> --variant <id>` · `reweight\|add-variant\|step\|promote\|abort\|close --id <id> [--variant <id>] --yes` | the online experiments of the application (#1665, [ADR-0048](ADR-0048-Online-experiments-auto-rollback-and-build-pinned-canaries)): its stores opened as an operator's read, no build registered, nothing run — or over `/control/v1/experiments/*` with `--remote <url>`. A change needs `--yes` (`usage.confirmation-required`, exit 2); a refused one is exit 4 with the experiment's own code, nothing written; `build-split` and `tenantScope: "*"` changes require `admin` remotely. `gate` answers by exit code: 0 the variant is ready to promote or promoted, 5 rolled back, 8 not decided yet |
| `agboss health [--probe <readiness\|liveness>] [--fail-on-degraded]` | the application booted as an operator's read — **no build registered** in the store — and its `checkReadiness()` (default) or `checkLiveness()`: the report of every component; exit 0 for healthy and degraded, 4 (`health.unhealthy`) for unhealthy, and for degraded with `--fail-on-degraded` ([Health checks](Health-checks)) |
| `agboss doctor` | the preflight in one report (#1624): every `env()` and `secret()` the application reads is set and valid (`[environment.missing-variable]`, never a value), which PII policies have no secret (`info`: the surrogates of object keys then last one execution, [PII policies](Core-PII-Policies)), `.agboss/cli.sqlite` is a private regular file, the database schema is this build's, the stores and model providers answer, and no variant of an experiment has roots waiting two minutes or more for a worker (`experiment.variant-waiting`, a warning naming the variant and its build or profile, #1665); exit 0, or 4 (`doctor.unhealthy`) when a check fails |
| `agboss db status` · `db check [--online-only]` · `db migrate [--online-only] [--allow-live-leases] [--dry-run]` | the application's database schema (#1624, #1617): read it (versions, steps with `online-safe` or `stop-required`, live leases and instances, the rollout), gate a rollout on it (exit 6: `db.migration-pending`, `db.stop-required`, `db.schema-too-new`, `db.schema-incompatible`, `db.migration-incomplete`; on a current schema it also lists the open pauses that name persons, `assignedPauses`, and what to do about one for a chat or a team) and apply it (exit 4: `store.live-leases`, `store.live-instances`); on SQLite, `db migrate` does what the first open of the file does (ADR-0044); `agboss migrate db` forwards here with a deprecation warning, `migrate imports` is the source upgrade ([Running on PostgreSQL](Running-on-PostgreSQL#migrations)) |
| `agboss hub show <path…> [--html <file>]` | many applications' describe snapshots, eval runs and exported executions read from files and folders (each by its marker) into one mesh — the applications, the calls between them, each one's health from its files, the trees across applications, the radar, the declared contracts with `check --against`'s problems and their blast radius — and with `--html` one self-contained page; no project, nothing runs; `hub.input-schema`, `hub.duplicate-application`, `hub.input-not-found` (exit 3) ([Mesh Hub](Mesh-Hub)) |
| `agboss snapshots export [--json]` | the resume snapshots the application's store holds (#1465, [ADR-0043](ADR-0043-Resume-across-a-deployment-is-a-proof-between-two-snapshots)) — each with its builds (`buildId`, rank, whether one is alive) and the number of executions resting at each `workflow › node`; with `--json` the result is the file `agboss check --against` reads before a deployment; registers no build, changes nothing |
| `agboss snapshots activate --build <buildId> (--dry-run \| --yes)` | a rollback: gives a registered build the highest rank, so what a newer build took last and the framework held (`no-compatible-build`) can be lifted (`agboss holds lift`) and continued by it; `--dry-run` shows the rank it would take; neither flag is `usage.confirmation-required` (exit 2), a build never registered is `snapshots.unknown-build` (exit 3) |
| `agboss pauses list [--status <s>] [--target <name>] [--channel <name>] [--assignee <id>] [--external-ref <ref>] [--expiring-before <date>] [--include-pause-ids] [--tenant <id> \| --all-tenants] [--limit N] [--cursor <c>]` | the open pauses of the application a page at a time (#1624, [Pauses](Pauses#list-and-watch-pauses)): each by its `pauseKey` (a correlation that answers nothing), kind, respondent, target, channel, assignees, deadline and thread; the `pauseId` — the right to answer — only with `--include-pause-ids`; reads the stores `agboss run` wrote (`.agboss/cli.sqlite` unless `--ephemeral`), so a pause `agboss run` left is listed at once |
| `agboss pauses answer <pauseId> (--decision <json> \| --reply <text>) [--answered-by <actor> [--org <orgId>] [--any-assignee] \| --owner <ownerId>] [--tenant <id>]` | answers a pause and continues its execution — `agboss run --pause`'s answer with its checks, outputs and exit codes (`run.pause-closed` exit 4 for a pause already answered, cancelled or expired), no `--yes`; `--any-assignee` answers as an operator one assigned to someone else; the result is the finished run, or the new pending pauses with their resume commands |
| `agboss pauses reassign <pauseId> [--assignee <id>…] [--assignee-group <id>…] [--release] [--any-org] [--target <name>] [--channel <name>] [--timeout <duration>] [--reason <text>] (--dry-run \| --yes) [--answered-by <actor> [--any-assignee] \| --owner <ownerId>]` | `app.reassignPause` with the target and the channel **by their component names**; `--assignee-group` names a group its channel verifies, `--any-org` drops the organisation the pause is for, `--any-assignee` moves one assigned to someone else; the duration is `30s 15m 4h 2d` or, counted by the pause's calendar, `30wm 8wh 2wd`; `--dry-run` shows the open pause and the change and writes nothing, neither flag is `usage.confirmation-required` (exit 2), a name the workflow has none of is `pause.target-incompatible` (exit 2), a pause no longer open `pause.closed` (exit 4) |
| `agboss pauses timeout <pauseId> (--timeout <duration> \| --clear) [--reason <text>] (--dry-run \| --yes) [--answered-by <actor> [--any-assignee] \| --owner <ownerId>]` | `app.setPauseTimeout`: the deadline is now plus the duration, or none with `--clear` (`Timeout.None`); the result carries the deadline before and after; `pause.escalation-limit-exceeded` and `pause.update-contended` (exit 4, nothing changed) |
| `agboss threads cancel <threadId> (--dry-run \| --yes) [--owner <ownerId> \| --actor <id> [--org <orgId>] --any-owner] [--reason <text>] [--tenant <id>]` | an operator's `app.cancel` (#1624, [App](App#appcancelthreadid--tenantid-ownerid-)): the run is aborted and its undo runs, so it needs `--dry-run` (what it would reach — `wouldAffect: running \| paused \| none` — and nothing written) or `--yes`; `thread.cancel-failed` (exit 4) when an undo failed |
| `agboss threads stop <threadId> (--dry-run \| --yes) [--mode <after-step\|immediate>] [--owner <ownerId> \| --actor <id> [--org <orgId>] --any-owner] [--reason <text>]` | `app.stop`: the thread halts where it stands, nothing is undone; `--dry-run` or `--yes`; `thread.refused` (exit 4) for a thread that ended, is held or erased |
| `agboss threads pause <threadId> [--mode <after-step\|immediate>] [--owner <ownerId> \| --actor <id> [--org <orgId>] --any-owner] [--reason <text>]` · `threads unpause <threadId> [--owner <ownerId> \| --actor <id> [--org <orgId>] --any-owner]` | `app.pause` and `app.unpause`, reversible, so no `--yes`; `pause.not-paused` (exit 4) for an unpause of a thread nobody froze; an unpause of a root that never began answers `queued` at once |
| `agboss schedules list [--tenant <id> \| --all-tenants]` · `schedules pause <name> [--reason <text>]` · `schedules resume <name> [--catch-up]` · `schedules trigger <name> [--idempotency-key <key>]`, the last three with `(--dry-run \| --yes) [--tenant <id>] [--actor <id> [--org <orgId>]]` | the application's `@Schedule`s (#1615, [Schedules](Schedules#what-an-operator-can-do)): what the store has of them, one stopped until it is resumed, or a run started now beside the slots; the run is queued for a worker, this command runs nothing. A schedule of another tenant is `schedule.unknown` (exit 2); `schedule.disabled`, `schedule.not-declared`, `schedule.tenant-erased`, `schedule.reason-not-maskable` and `schedule.key-taken` are exit 4, and the call changed nothing |
| `agboss threads history <threadId> [--tenant <id>]` | the thread's status history, oldest first: status, trigger, reason and the actor — the operator `--actor` named, under #1471's actor guard (`agboss erase actor` reads it as its pseudonym); `--any-owner` needs `--actor` and excludes `--owner` (`usage.option-value`, exit 2), an `--actor` alone is no key to another owner's thread (`thread.permission-denied`, exit 2) |
| `agboss reflect summary \| hotspots [--since <ISO\|duration>] [--workflow <name>] [--build <buildId>] [--experiment <experimentId>] [--tenant <id>] [--remote <url>]` · `reflect anomalies [--bucket <kind>] [--workflow <name>] [--since <ISO\|duration>] [--limit N]` · `reflect sample <executionId>` | what the application's runs add up to (#1664, [Observability](Observability#reflection-what-the-runs-add-up-to-1664)): the totals, the places worth a look with what to discuss about each, the runs kept as samples, one of them with the structure of its path. Read-only, no model call, also of a running instance with `--remote <url>` and any role, names and numbers only; `--since` is 7 days unless given, and `summary` and `hotspots` count the hour (or day) it falls into whole; without `--experiment` they count the ordinary traffic, an experiment's control included, but no variant's and no shadow run; what the judges of the runs cost is a line of its own under the workflow, an estimate named as one; `records.not-found` (exit 3) for an execution no sample is kept of |
| `agboss reflect score --workflow <name> --max-spend <usd> [--max-tokens <n>] [--idempotency-key <key>] [--sample <0..1>] [--since <ISO\|duration>] [--tenant <id>] [--remote <url>]` | has the certified judges of `Reflection.periodic({ judges })` score a share of the workflow's kept runs ([Observability](Observability#judges-on-kept-runs)): calls models and is refused without `--max-spend` (exit 2; with `--remote` the host may have a default, else it refuses); sent again under its `--idempotency-key` it gives the first report and spends nothing more, a key in use is `reflection.score-key-in-use` (exit 4); a judge without a certificate that fits it as it runs is `reflection.judge-refused` (exit 8), nothing spent; a run is scored once per judge, so it can be run again; three calls in a row of one judge, or of all, that fail without saying their cost stop it (`stopped by: unknown-cost`). With `--remote <url>` it needs the role `operator`; the host stops when the command ends its call, after 2 minutes at the latest: that is `remote.outcome-unknown` (exit 9), and `nextCommand` is the same request under its key, which goes on within the same limits. Without `--idempotency-key` the command makes the key |
| `agboss steer <threadId> "<instruction>" --actor <id> [--org <orgId>] [--agent <name>] [--tenant <id>] [--owner <id>] [--unpause]` | an operator's directive (#1529, [Pauses](Pauses#steering-an-execution-appsteer-1529)): `app.steer` on the thread's live execution, paused or running — its next `@Agent` (or the one `--agent` names) reads it once as a trusted reminder; who steered is kept in the status and execution history, never shown to a model; `--unpause` lifts `agboss pause` once it is recorded. `--json`: `{ executionId, steerId, unpaused }`. A missing `--actor` or instruction, or an agent the application does not run, is exit 2; a thread that takes no directive — ended, being cancelled or stopped, held, erased, blocked by an erasure, another owner's — is `steer.refused` (exit 4, `details.cause` the core's code), nothing written |
| `agboss hub ui <path…> [--port N] [--live] [--headless]` | the same files served on 127.0.0.1 behind a printed token, on `eval ui`'s server and rules, read-only (`--headless` without a TTY): the mesh page, a search of the kept executions and a JSON API; a bad `--port` exit 2, a bad file exit 3 ([Mesh Hub](Mesh-Hub#served-agboss-hub-ui)); with `--live` (#1613) it also starts the live timeline inspector of the application's execution streams, on a free port of its own and behind a token of its own |
| `agboss holds list [--execution <id> \| --thread <id>] [--reason <r>] [--build <id>] [--tenant <id> \| --all-tenants] [--limit N] [--cursor <c>]` · `holds lift \| cancel` with the same selection and `(--dry-run \| --yes) [--note <text>] [--actor <id> [--org <orgId>]]` | the executions the framework holds because it cannot continue them safely ([Held executions](Held-executions)): `list` reads them a page at a time, with the recommended action per reason and build; `lift` continues them after the cause is fixed; `cancel` runs their undo now. A change needs `--dry-run` or `--yes` (`usage.confirmation-required`, exit 2); `--limit` is 100 unless given; exit 4 when some executions could not be changed, their holds stand |
| `agboss erase tenant \| owner \| thread \| actor` · `erase status <jobId>` · `erase cancel <jobId>` | erasure of a tenant's, an owner's or a thread's data, or anonymising an actor, as a durable job; a request needs `--dry-run` (shows what it reaches), `--confirm <selector>` or `--yes` ([Erasure](Erasure#what-an-operator-runs)) |
| `agboss executions stats (--tenant <id> \| --all-tenants) [--window <7d>] [--max-samples <1000>] [--build current\|<id>\|all] [--output <file>]` | the expected p50, p95 and p99 of each start from the finished root executions, for `check --stats` and `describe --stats` ([FinOps](FinOps)) |
| `agboss eval find-provenance (--execution <ids> \| --thread <ids> \| --tenant <id> \| --from-file <manifest.jsonl>) [--project <dir>]` | the files of the project that name an execution, a thread or a tenant an erasure reached (cases and drafts promoted from production): file, line and id, never a line's text |
| `agboss rag index [--rag <name>] [--tenant <id>] [--scope <id>]` | build / update every knowledge base of the application for one scope — `--tenant` is required when a target `@Rag` declares a scope other than `Shared` (`rag.tenant-required`), and an `Owner` / `Custom` one needs `--scope` too (`rag.scope-required`), nothing built; a shared one is built with no scope, so a multi-tenant application never names a tenant for it; each once; Ctrl+C (SIGINT / SIGTERM) aborts the source's signal — exit 1, `rag.interrupted`, the knowledge base it was building left as it was (#891) (one bound by two agents too); `--rag` one by its full name — an unknown one is exit 2 with a `Did you mean "…"?` and the list ([Knowledge bases](Knowledge-bases)) |

Every command that loads the application takes `--application <path>` (and `--profile <list>` where it builds the application); exit codes
are one table (#1464, [ADR-0039](ADR-0039-Three-layers-the-language-compatibility-and-the-project-gate)),
so CI tells from the code alone which layer failed: 0 ok · 1 internal · 2 usage (an unknown option, start,
trigger or knowledge base, an input that does not fit) · 3 language (no application path, a module
without one `@Application`, an assembly problem: `agboss check`) · 4 conflict (a scaffold would overwrite a
file) · 5 quality (`agboss eval run`: a case regressed against its baseline, `eval.regressed`, #396) ·
6 compatibility (`agboss check --against`) · 7 project gate (`agboss gate check` and `gate run`, a warning
the policy promoted, an invalid `gates.yaml`; `eval run --save-baseline` when the baseline would not match
the protected surfaces, #864) · 10 unverified (`agboss deploy check`, `agboss check --deployment`: no rule is broken, but the
manifests leave open something a rule needs — not a pass, #1617) · 8 eval blocked (a judge, a budget, a holdout or a simulator stopped the
eval: `eval run` with `--max-spend` / `--max-tokens` reached, `eval.budget-exceeded`, #864; a model judge
that is not reliable: `eval.judge-unreliable`, `eval.judge-inconclusive`, #871; a judge that changed since the baseline was measured: `eval.judge-changed`, #871, at $0 before the Judge Gate and any agent call; fixtures nobody approved are
`judge.unapproved-fixtures`, exit 7 — the state of the approvals, the project gate's layer) · 9 outcome unknown (`remote.outcome-unknown`: a change sent with `--remote`
whose answer was lost, or that failed at a point where it may have run, #1626). `agboss explain <code>` names the layer of any code and the exit
code of a command that fails on it.

`agboss chat` and `agboss run` build the application with `createApp` (the profile applied), send the
input to the chosen start, print the finish's output, and close the app (components' `onStop`, MCP servers) at the end. When the application uses default in-memory stores (no `@DatabaseStorage`, or `InMemoryDatabaseStorage`, and no custom database store listed in `providers`), both commands automatically persist threads, checkpoints, cost ledger entries and pending pauses to `.agboss/cli.sqlite` (#998; disableable with `--ephemeral`, never colliding with an application's own `@DatabaseStorage`, and refusing symbolic links under `.agboss/` with `run.state-link`). Both accept `--tenant <id|json>` (a tenant id or a JSON object of `TenantContext` fields), `--execution <json>` (declared `ExecutionContext` fields) and `--owner <ownerId>`. On an interactive terminal (without `--json` or `--non-interactive`), `agboss run` and `agboss chat` ask about each pause the thread's owner answers and continue it with `app.resume({ pauseId, decision })` ([Pauses](Pauses)). Without a terminal, under `--json`, or with `--non-interactive`, `agboss run` never blocks on stdin when a workflow pauses: it exits `0` immediately with a structured `paused` result listing `pending` pauses and their `pauseId`s (including `PauseRespondent.Delegate` channel pauses in local CLI mode, while library `createApp` keeps channel pause IDs private), and resumes across CLI invocations via `agboss run --pause <pauseId> (--decision <json> | --reply <text>) [--tenant <id|json>] [--execution <json>] [--answered-by <actor> | --owner <ownerId>] [--json]` without requiring `--start`. A `--profile` is a
profile of the application (`src/config/<name>.config.ts|yaml`, layered `a,b` left to right over
`base.config.*`). The project's `.env` is read from
the folder of the `package.json` that holds the application, not the working directory — never by `agboss gate …`
nor by any command run with a CI variable set in the process's own environment (a `.env` is written by the change
under review), and never for the variables that say which CI runs, where the trust model reads from, where traffic
goes or what time it is (`GITHUB_*`, `AGBOSS_*`, `HOME`, `PATH`, `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`,
`NO_PROXY`, `SSL_CERT_FILE`, `SSL_CERT_DIR`, `TZ`, …): the process's own environment alone speaks for those (#863).

### `--remote`: the operator commands against a running instance (#1626)

`agboss health`, `pauses`, `threads`, `executions`, `holds`, `schedules`, `steer`, `erase`, `snapshots`, `reflect`,
`experiments` and `mcp-cli` take `--remote <url>` (or `AGBOSS_REMOTE_URL`): they call the instance's [control plane](Context-And-Authorization) instead of booting
the project's application, so they need no project files and no database credentials — a URL and a token — and run from any
directory. The answers are the same envelope and the same exit codes as a local call.

- **The token** is never an argument: it is read from `AGBOSS_REMOTE_TOKEN`, the variable `--token-env <VAR>` names, a file only
  its owner can read (`--token-file <path>`, mode `0600`: else `remote.token-file-unsafe`, exit 2) or stdin (`--token-stdin`).
- **The URL** must be `https`; plain `http` is accepted for this machine (`localhost`, `127.0.0.1`, `[::1]`: a `kubectl
  port-forward`) and for another host only with `--allow-insecure-http` (else `remote.insecure-url`, exit 2, before anything is
  sent). It carries no credentials, query or fragment, and redirects are not followed.
- **No local application**: `--profile`, `--application` and `--ephemeral` are refused (`remote.local-option-unsupported`).
- **Who acts** is the token's: `--actor` is optional (`--any-owner` needs none), and when given it is only what the user expects to
  be — a token of someone else is refused with `control.actor-mismatch` (exit 2) before anything runs. A role or a tenant the token
  lacks is `control.capability-forbidden` or `remote.forbidden` (exit 2); a token the instance does not accept, `remote.unauthenticated`.

- **Where a remote comes from**: `--remote`, or `AGBOSS_REMOTE_URL` / the token's variable *of the environment the CLI was started with* — never
  of a project's `.env`, which a change under review can write. `agboss mcp-cli` offers none of these options as a tool argument and refuses
  them in a call, and its calls never see `AGBOSS_REMOTE_URL` or `AGBOSS_REMOTE_TOKEN`: where a command goes is not an agent's to choose.
  `agboss mcp-cli --remote <url>` says it once, at the start.
- **A pause is changed as the operator**: `--owner` is refused remotely (`remote.owner-unsupported`), and so is `--any-org`
  (`remote.option-unsupported`). `--any-assignee` needs a token that was granted `override-assignee`; no role, `admin` neither, has it. An answer is read up to 8 MB and for at
  most two minutes; a code the server sends is shown only if it is of the vocabulary's alphabet.

- **A change whose answer was lost may have run.** When the connection breaks, the call times out or a gateway answers in the instance's
  place, a changing command ends with `remote.outcome-unknown` (exit 9). So does one the instance answers with `mayHaveRun` or any server
  error (`500`): an answer to a pause was recorded and a later step failed, an undo of a cancel failed. A code of its own (`execution.held`,
  `pause.closed`, `remote.refused`) means the change was refused and nothing was changed. An erasure that stopped at some executions is
  `erase.trees-failed` (exit 4), as it is locally: its request is open, and `nextCommand` asks for it by its id. The CLI sent it once and never sends it again by itself; its
  `nextCommand` is the read-only command that shows the state (`agboss threads history --remote … <id>`, `agboss executions get --remote …
  <id>`, `agboss pauses list --remote …`); of `agboss reflect score` it is the same request under its key, which is safe to run again. `remote.unreachable` (exit 1) means nothing was changed: no connection was made, or it was a
  read or a `--dry-run`; a connection that broke while in use is of unknown outcome. What asking again would do ([ADR-0047](ADR-0047-Remote-control-plane-derives-actor-from-authenticated-identity)):
  - the same state: `threads stop | pause | cancel | unpause`, `executions settle-outbound`, lifting a hold, an erasure. The second call may be refused, and one sent late
    acts on whatever the thread runs by then;
  - recorded a second time: `steer`, `executions feedback`. Read the state first;
  - `schedules pause` and `resume` leave the same state (a second `resume --catch-up` finds no pause and fires nothing); `schedules trigger` is
    the same run under the same `--idempotency-key`, and a second run without one.
- **A change that cannot be audited does not run**: `remote.audit-unavailable` (exit 1), nothing was changed. `threads stop`, `pause` and
  `cancel` run all the same: then the command warns on stderr and its envelope has `auditDegraded: true`, whatever became of the change.
  See to the instance's `Logger`, and record yourself who did it and why.
- **What differs from a local call**: `steer` needs no `--actor`; `holds lift | cancel` with no selector says `all` to the control plane;
  `executions stats` has the figures of the one instance that answered, from the executions that ended on it (its latest 1,000 per start,
  since it started), not the cluster's: the text says so, and the result and the `--output` file have `scope: "instance"` and
  `instance` (`instanceId`, `startedAt`, `window`); it names the host instead of the application, and
  `check --stats` and `describe --stats` refuse that file (`stats.one-instance`) without `--accept-instance-stats`. An application that keeps no execution
  records is `records.not-kept` (exit 3) for `executions list`, `get` and `export` (locally too), and for `executions stats` when the instance has no figures either; `executions export` leaves no file when its stream breaks, and `executions watch` ends with `remote.stream-broken` and the
  command that goes on after the last event; `executions watch --no-follow` is refused (`remote.option-unsupported`; `executions get` shows the execution as it is), and so is an override of a pause's assignees or organisation.

`doctor` and `db` never go to a control plane: they look at this machine and at the project's own database. With `AGBOSS_REMOTE_URL` set both
refuse (`remote.command-unsupported`, exit 2). `agboss run` runs locally whatever the variable says: it says on stderr that it is ignored (not under `--quiet`), and the
output does not change. `agboss executions fork --remote <url>` fetches the source execution and its thread's earlier records from the control plane (`GET /control/v1/executions/:id` and `GET /control/v1/executions?threadId=…&compact=false`) and runs the fork **locally** as a dry run (`--records` and `--live-effects` are refused with `usage.option-conflict`, exit 2).

### The CLI an agent operates (#1494)

Most calls to `agboss` are made by coding agents in a shell with no terminal. The CLI describes itself, so
an agent needs no skill and no guess:

- **`agboss help`** lists the commands under five groups (Scaffolding, Language & Verification, Testing &
  Eval, Trust & Governance, Runtime & Operations); **`agboss help eval`** (any command made of subcommands)
  lists its verbs by group (`eval`: Inspect & Plan, Run & Compare, Bootstrap & Review, Judges & Calibration,
  Production Flywheel, Maintenance); **`agboss help <command> [<subcommand>]`** prints the layer, cost
  (`free` or `llm`), network, what it mutates, whether it is headless, a terminal's or a person's (a
  hardware-key touch), the description, every option (its choices, its default, whether it repeats),
  copyable examples, the exit codes it can end with, its environment variables and related commands.
  **`agboss help --json`** is all of it in one offline call: `result` is `{ versions, commands }`, each
  command with every field; `agboss help <command> --json` one of them.
- **Every option is checked.** A mistyped flag, command or subcommand is exit 2 naming the closest
  (`did you mean --profile?`, `hint`, `details.closest`); an option with a closed list of values
  (`--mode`, `--tier`, `--kind`, `--role`, `--reason`, `--trigger`) refuses another with the list;
  `--against` and any option marked repeatable collect every occurrence.
- **`--quiet`** (every command) drops the progress and diagnostic lines on stderr: under `--json`
  stdout is the envelope and stderr is silent unless the command fails; a failure is still said.
- **A failure is data.** Under `--json` the envelope's `error` is `{ code, exitCode, message, hint?,
  nextCommand?, humanActionRequired?, explainCommand?, details? }` (`schema` stays 1): the code and the exit
  code the process ends with, one sentence on what to do, the exact command that fixes or continues it,
  whether a person must act, and `agboss explain <code>` where `explain` knows the code. No agent parses
  prose. `agboss explain --list --json` lists every code a command can end with — language rules, runtime
  errors and the failures of the commands themselves (`usage.*`, `eval.*`, `gate.*`, …) — each with its
  `kind`, `layer` (`language`, `compatibility`, `project-gate`, `usage`, `conflict`, `quality`,
  `eval-blocked`, `internal`, `runtime`) and `exitCode`.
- **A stored text is text.** Every value in a `nextCommand`, a `recommendedCommand` or a command of a hint is one
  quoted shell word, so a build, a thread or a suite named with a space, a quote or `$(…)` names the same thing when the
  line is run. What a user, a store or a server named is printed with its control and format characters shown as
  `\u{1b}`, and in the operators' commands its line feeds too; `--json` writes them as `\uXXXX`, the same JSON value.
  `chat` and `run` print the model's text without its control characters, escape sequences and bidi overrides — also
  a sequence that arrives in two pieces of the stream — and leave joiners and variation selectors, so an emoji stays
  whole; the call you are asked to approve shows such characters as `\uXXXX`. The result of `--json` is the text as
  the model wrote it.
- **Nothing hangs on a person.** A command that signs with a hardware key (`eval approve`, `eval
  deprecate`, `signers init|reset|add|retire|revoke`) in a project that requires one stops at once where nobody
  can touch it: exit 2, `usage.human-touch-required`, `humanActionRequired: true` and the command to hand
  to a person in `nextCommand`. A bulk change (`holds lift`, `holds cancel`) needs `--dry-run` (shows which,
  changes nothing) or `--yes`: without either, exit 2, `usage.confirmation-required` with the dry run as
  `nextCommand`. Interactive commands refuse non-TTY shells at once with exit 2 (`usage.tty-required`) instead
  of hanging or looping on EOF (#998): `create` without `--yes` (also under `--json`), `chat` without a TTY or
  with `--json` (pointing to `agboss run --json`; interactive `chat` exits 0 cleanly on stdin EOF), `eval review`
  without `--list`, and long-lived servers (`dev`, `studio`, `eval ui`, `hub ui`) without `--headless`.
- **Big outputs are bounded.** A list takes `--limit <n>` and `--cursor <token>` and its result says
  `truncated` and `nextCursor` (`eval review --list` also `totalCount`; `holds list`); a large document
  goes to a file: `agboss describe --output <file>`, `executions export --out`, `eval run --report`.
- **CI holds it.** `tests/cli/command-completeness.test.ts` walks every command and subcommand: a
  description, examples, exit codes and the agent fields are required by the type of `CommandSpec`, no
  help prose names a flag the command does not take, and every example line goes through `parseCommand`.

### `agboss eval`: subcommands (#396)

`eval` is one command of subcommands, each with its own options and help (`agboss help eval run`,
`agboss eval run --help`; `agboss help eval --json` lists them under `subcommands`):

- `agboss eval run [--suite <name> | --all | --affected [<base-ref>]] [--concurrency <n>] [--tier <core|full>] [--runs <k>] [--mode <fast-gate|stability>]
  [--report <run.json>] [--html <file>] [--baseline <file.json> | --no-baseline] [--baseline-dir <dir>] [--save-baseline [<file.json>]] [--max-spend <usd>] [--max-tokens <n>] [--chaos <rate> --chaos-seed <n> [--chaos-failures <list>]] [--metamorphic | --no-metamorphic] [--profile <list>]` — an eval suite (`--all`: every suite) on the
  application ([Eval suites](Eval-Suites#running-a-suite-agboss-eval-run)). Exit 0 when the suite
  ran, whatever its pass rates; 2 for `--runs` below 1, a `--mode` that is neither `fast-gate` nor `stability`, or `--metamorphic` with `--no-metamorphic` (`usage.option-value`), `eval.unknown-suite`,
  `eval.report-too-large` (the HTML page above 16 MB even without timelines; the artifact is written first), a `--baseline`
  that does not exist (`eval.run-not-found`) or is no run artifact of the suite (`eval.run-invalid`)
  or `--baseline` with `--no-baseline`, a `--max-spend` that is no amount from 0, a `--max-tokens` or
  `--concurrency` that is no whole number, `--all` with `--suite`, `--baseline <file>` or `--save-baseline <file>`,
  `--chaos` with `--concurrency` above 1, `--chaos` without `--chaos-seed` or the other way
  round (`usage.missing-option`), a chaos rate outside (0, 1], a seed that is not a whole number or
  an unknown `--chaos-failures` name (`usage.option-value`); 3 when the suite does not assemble (`graph.rules`)
  or its cases' values do not fit (`eval.case-invalid`); 5 when a case regressed against the suite's
  baseline (`eval.regressed`; there is no flag for it: a suite that has a baseline is gated) or when
  `--save-baseline` is refused for a case that did not pass every run (`eval.baseline-broken`); 8 when
  `--max-spend` / `--max-tokens` ended the run (`eval.budget-exceeded`) — a case flaky on the baseline is quarantined
  ([Eval suites](Eval-Suites#against-a-baseline-baselines---all-and-the-limits)).
- `agboss eval show <run.json> [--html <file>]` (#397) — a saved run artifact read back: the table
  `eval run` prints and, with `--html`, the same self-contained HTML report
  ([Eval suites](Eval-Suites#the-html-report---html-and-agboss-eval-show-397)); it loads no
  application and runs nothing. Exit 2 without the file (`usage.missing-argument`), for a file that
  does not exist (`eval.run-not-found`) or is not a run artifact this version reads
  (`eval.run-invalid`: not JSON, another `kind`, an unknown `schemaVersion`, a field missing), and
  for `eval.report-too-large`; `--json`: `result` is the artifact, the HTML file in `created`.
- `agboss eval ui [--dir <folder>] [--port N]` (#397) — a folder of run artifacts (default
  `.agboss/eval`) served read-only on 127.0.0.1 behind the token it prints, the `Host` checked
  ([Eval suites](Eval-Suites#browsing-runs-agboss-eval-ui-397)); runs nothing, Ctrl+C stops it. Exit
  2 for a folder that does not exist (`eval.no-runs`), a `--port` outside 0–65535
  (`usage.option-value`) or a `--taxonomy` file that is not one (`eval.taxonomy-invalid`), before it
  serves. `--labels-dir` (default `eval/labels`), `--taxonomy` (default `eval/failure-taxonomy.yaml`)
  and `--labeler` (default the system user) are for labelling
  ([Eval suites](Eval-Suites#labelling-runs-397-pr-4)); `--application <path>`
  names the application whose suites *Save as draft* finds — a run written as a draft beside its suite's
  file ([Eval suites](Eval-Suites#saving-a-run-as-a-draft-870-397-pr-5)).
- `agboss eval rescore-baseline --from-run <run.json> [--from-cache <dir>] [--fill-missing] [--save-baseline [<file.json>]] [--max-spend <usd>] [--max-tokens <n>] [--json]`
  (#871) — scores a baseline again after a judge changed, with no agent run: the judges whose surface moved judge again what
  they were shown in the saved run (`judged` of each run result), taking each new verdict from the replay cache (the
  project's `.agboss/eval-cache/`, or `--from-cache`) and, only with `--fill-missing`, from the judge's own model within
  `--max-spend` / `--max-tokens`. It refuses a baseline that is missing, a run of another configuration or case, one where
  more than the judges changed (`eval.rescore-stale`), runs that kept no `judged` (`eval.rescore-no-judged`) and verdicts nobody
  may give (`eval.rescore-incomplete`, exit 8); a rescore in which a case no longer passes every run is exit 5. A pull request
  reads only an attested cache. Nothing is written without `--save-baseline`.
- `agboss eval seed-judge <Judge> [--model <id>] [--provider <name>] [--bootstrap] [--max-spend <usd>] [--json]`
  (#871) — draft fixtures for a model judge of an eval suite: 10 `mustPass`, 10 `mustFail` (contrast pairs) and
  10 `adversarial` (answers that address the judge), or 3 + 3 + 3 with `--bootstrap`, one generator call per kind,
  written to `eval-suites/judges/<judge>.fixture-drafts.jsonl` beside the suite — outside the judge's protected
  surface, so a draft changes nothing that is signed. The generator is `--model` / `--provider`, else the judge's
  own model with the warning `[judge.same-model-family]`, so a project with one API key is not blocked. A reply
  that is no array, an output the finish does not accept or a task that is no `start …` line is listed as
  not taken, never invented; no call is made past `--max-spend`. Read the drafts with `eval review --judge <J>
  --list` and sign the right ones with `eval approve --judge <J> --fixture <ids>`.
- `agboss eval extract-cases [--suite <name>] [--out <file>] [--json]` (#888) — the cases written in a suite's source
  as a JSONL dataset, one case a line, in `cases/<suite>.jsonl` beside the suite's file (never overwritten), to graduate a
  suite that has grown past what belongs in TypeScript ([Eval suites](Eval-Suites#cases-from-a-dataset-casesfrom-888)). It
  does not edit the `.ts`: you name the file with `casesFrom` and drop the cases from `cases`. A case that holds a class,
  a function or a hook (`toolCall(Tool)`, `agent: Refunds`, `beforeAttempt`) cannot be a line of data: it is listed
  (`left`, with where) and stays in the source. Moving a case between the source and a dataset changes no signature.
- `agboss eval migrate-cases (--suite <name> | --workflow <name> | --all) [--holdout-only [--out <file>] [--holdout-store <dir>]] [--transform <script.ts>] [--rename <old=new>…] [--rename-map <file.json>] [--dry-run] [--json]` (#1031, #1468) — a
  script of yours (`export default (record, { suite, dataset, index }) => record | null`) run over every record of the
  `casesFrom` datasets (#888: JSONL or plain YAML, read by the reader the gate uses) of the chosen suites, and the datasets
  rewritten: a JSONL line the script did not change stays byte for byte, YAML is written whole (comments are not kept).
  **It never signs and never keeps an approval over changed content** ([ADR-0038](ADR-0038-Approval-is-a-signed-ledger-bound-to-the-protected-surface)):
  only the datasets are written; the ledger, the signers' registry and `gates.yaml` are sealed for the run — a script that
  touches one is undone and the run refused (`eval.migration-touched-approvals`). Every case whose surface changed is
  `stale` until a person signs the batch (`eval review`, `eval approve`); a renamed case is a new draft and the old one
  orphaned, a dropped one (`null`) is orphaned until a retirement is signed (`eval deprecate`); a change of a semantic part
  (`expected`, `pauses`, `tools`, `judges`, cohorts, … — the list of #1449) is reported as `semantic` and is signed under an
  approved intent change. The report names cases and top-level fields, never a value. A transform that throws, returns
  something that is not data or a case with no name, or leaves a name twice, refuses the whole run and writes nothing
  (`eval.migration-invalid`; on a visible dataset the report names the file, the case, the error's class and its message). Cases
  written in a suite's source are listed (`inlineSuites`, with the `nextCommand`) and never rewritten: the CLI does not edit a
  `.eval-suite.ts`, `eval extract-cases --suite <name>` makes them a dataset first. `--rename <old=new>` (repeatable) and
  `--rename-map <file.json>` move a graph node's name in the suites' baselines (`nodes`, `branches`) and model cassettes, and a
  suite's baseline file to its new name (a suite's or a judge's signed items move only by `eval approve --rename`, whose command is the
  rename's `nextCommand`);
  the map is checked fail-closed (no empty name, no `a=a`, no name twice, no chain) and `--transform` is then optional. `--dry-run` writes nothing. With `--holdout-only` (on the custodian's workstation, [#1468](https://github.com/agbossjs/agboss/issues/1468)), it reads each chosen suite's verified hidden set pinned by `holdoutReference` from `--holdout-store` (default `AGBOSS_HOLDOUT_STORE`, exit 8 `eval.holdout-unavailable` if missing or unverified), reports moved or dropped cases strictly by opaque `h-…` id and any throw strictly by the error's class name alone (zero case name, index, message or value leakage), and writes the unsigned migrated set at mode `0600` to `--out <file>` (required unless `--dry-run`, or a directory when migrating several suites) for the custodian to publish and sign with `agboss holdout rotate --suite <name> --cases <file> --replace --key <path>`.
- `agboss eval matrix --profiles <base,cand1[,cand2…]> [--suite <name> | --workflow <name> | --all | --affected [<ref>]] [--tier <core|full>] [--runs <k>] [--mode <fast-gate|stability>] [--concurrency <n>] [--max-spend <usd>] [--max-tokens <n>] [--report <file.json>] [--json]` (#1476) —
  the same suites under a base profile (the first) and one or more candidates in one run, on one `SpendMeter` shared by every
  profile, suite, model judge and variant; prints (and `--json` returns) pass@k, pass^k, USD, tokens and latency p50 / p95 per
  profile, each candidate's Pareto standing against the base and each cohort's pass rate ([Eval suites](Eval-Suites#profiles-side-by-side-agboss-eval-matrix-1476)).
  At least two distinct profiles (`usage.option-value`, exit 2; an unknown one is exit 2 before any model is called). Exit 0 with
  the regressions in `result.comparisons` — a diagnostic; the cap reached is exit 8 (`eval.budget-exceeded`) and a profile it
  cut short or never started is not compared. It reads and writes no baseline and no profile file; `--report` writes the matrix
  and every run's artifact. `cost: llm`, `mutates: writes-external`: the application's own actions run.
- `agboss eval triage --report <run.json> [--answers <answers.json>] [--write-intents [--cohort-wide]] [--per-case] [--show-text] [--application <path>] [--project <dir>] [--json]` (#1558) —
  the failed (and stale) approved cases of a saved run sorted at `$0`, offline, into `regression` (a code or prompt fix),
  `intent-change-candidate` (the business rule intentionally moved for a cohort), `structural` and `undecided`
  ([Eval suites](Eval-Suites#guided-triage-of-failed-cases-agboss-eval-triage-1558)). Without `--answers` it prints a plan:
  judge-unreliable, simulator-invalid, suspected-provider-drift and inconclusive failures go to their remediation with no question,
  every invariant case is locked into `regression`, a signature with no semantic change is `structural`, and the rest are clustered
  by (workflow, node, cohorts, failed checks, agreeing drafts) into three closed questions per cluster. With `--answers` (bound to
  the plan's `planHash`) it sorts every case — "not sure" is always `undecided` — and with `--write-intents` drafts one unsigned
  `eval-suites/intent-changes/<workflow>/<id>.intent.yaml` per (workflow, cohorts, statement), the person's statement and their
  answers as `eval-triage` evidence — with `scope.cases` locked to the answered clusters' cases (and `scope.nodes` to the node of a
  suite of one node) unless `--cohort-wide` leaves `scope.cases` out (#1589) — then prints the `agboss eval approve` commands a person types. It never signs and never writes
  `eval/approvals.jsonl`; an answer that reaches an invariant is `eval.triage-invariant-forbidden`, answers for another plan
  `eval.triage-stale-plan` (both exit 2); run text only with `--show-text`, marked untrusted. `cost: free`, `network: offline`,
  `mutates: writes-repo`.
- `agboss eval shadow-replay [--profile <candidate>] (--records <export.jsonl> | --tenant <id> | --all-tenants) [--workflow <name>] [--since <ISO|duration>] [--until <ISO>] [--limit <N>] [--sample <0..1>] [--concurrency <N>] (--max-spend <usd> | --max-tokens <n>) [--report <file.json>] [--judges] [--json]` (#1477, #726) —
  kept production executions (an `agboss executions export`, or read-only from the live history) replayed through a candidate
  build in a frozen world: every tool, MCP tool, knowledge base and action answers from a cassette of what that execution did,
  A2A and channel delivery never leave the process, each pause takes its kept answer, only a `@ModelProvider`'s own requests
  reach the network, the stores are in memory and masked PII becomes deterministic surrogates under the project's salt
  ([Eval suites](Eval-Suites#production-traffic-through-a-candidate-agboss-eval-shadow-replay-1477)). Each replay is `matched`,
  `route-changed`, `diverged-boundary`, `new-pause`, `missing-pause`, `new-error` or `resolved-error`; `--json` returns the
  breakdown, the shifts by route and by start, both sides' USD, tokens and latency, and every replay as structure (no input,
  output or argument). `--judges` also runs the eval suites' judges of each replayed start on production's output and the
  candidate's where both finished, and `judges` gives each judge's pass rate on both sides and the delta (verdicts only;
  their model calls count against the cap). A cap is required (`usage.missing-option`, exit 2); the cap cutting selected executions is exit 8
  (`eval.budget-exceeded`); a candidate that reaches the network while it is built is exit 8 (`eval.network-blocked`).
  Compacted, running and operator-stopped executions and starts the candidate lacks are skipped and counted. `cost: llm`,
  `mutates: read-only`.
- `agboss eval diff <base.json> <candidate.json> [--base-snapshot <file> --candidate-snapshot <file>] [--json]` (#1031, #1465) —
  two saved runs or compact baselines of one suite compared at the workflow's boundary, so a refactoring that split or merged
  graph nodes still compares: each case by name, each cohort's pass rate (an invariant's may not fall), the cost, tokens,
  latency (p50, p95) and retry rate of the whole; exit 5 on a regression (`eval.regressed`, `eval.slice-regressed`,
  `eval.pareto-regressed`). With the base build's snapshots (`agboss describe --json`, or `agboss snapshots export`, which
  counts the executions resting at each point) and the candidate's it also lists, for each point where an execution of the
  base build rests, whether the candidate can continue it and why not, by node and field (the relation of
  [ADR-0043](ADR-0043-Resume-across-a-deployment-is-a-proof-between-two-snapshots)); that part is `compatibility` in `--json` and a report only: it never changes the exit code (a
  compatibility gate is `agboss check --against`, exit 6); the two flags come together (`usage.option-value`). Reads files only: no application, no model.
- `agboss eval calibrate (--report <run.json> | --traces <jsonl> | --fixtures <path>) [--labels <file-or-dir>] [--judge <name>] [--live] [--max-spend <usd>] [--max-tokens <n>] [--application <path>] [--profile <list>] [--json]` (#396, #871) —
  calibrates judges against people's labels (TPR, TNR, Cohen's κ, confusion matrices, disagreements and metric breakdowns;
  [Eval suites](Eval-Suites#calibrating-a-judge-agboss-eval-calibrate)) across three modes:
  - **Offline saved run (`--report <run.json>`)** — `$0`, loads no application; reads `eval/labels/<suite>.jsonl`
    by default or `--labels <file-or-dir>` (a single JSONL file or a directory of `.jsonl` files, refusing symbolic links).
  - **Offline production traces (`--traces <score-traces.jsonl> --labels <file-or-dir>`)** — `$0`, loads no application;
    matches `eval score-traces` judge verdicts against both standard `EvalLabel` lines (by `executionId`) and
    `eval mine-traces --export-judge-labels` lines (by `pseudonymOf(tenantId, executionId)`) with zero unmatched drops.
  - **Live judge-only (`--judge <name> --live`)** — runs only the targeted `@Judge` (honoring `--profile` overrides)
    against saved masked `judged` snapshots (`--report`), `JudgeFixture` JSONL (`--fixtures`), or `executions export`
    records (`--traces`) at `$0` workflow/agent cost, metered by `--max-spend` / `--max-tokens` (`eval.budget-exceeded`, exit 8).
    Fails closed (`eval.calibrate-no-judged`, exit 8) when `judged` snapshots are missing or compacted, or when a verdict-only
    `score-traces` file is passed with `--live`.
  Exit 2 on missing/conflicting sources (`usage.option-missing` / `usage.option-value`), `--live` without `--judge`,
  `--fixtures` offline or with `--labels`, missing/invalid labels (`eval.labels-not-found`, `eval.labels-invalid`),
  traces (`eval.traces-not-found`, `eval.traces-invalid`), or fixtures (`eval.fixtures-not-found`, `eval.fixtures-invalid`).
  `--json`: `result` is `EvalCalibration` (with `tpr`/`tnr` per judge) plus source file paths and, for `--live`, `live: true`, `judge`, `evaluated`, and `spent`.
- The retired `agboss eval score`, `agboss replay`, `agboss golden` and `agboss compare` are unknown
  commands (#863): quality is an eval suite against its baseline, and profiles are compared by running the
  suite under each (`eval run --profile`, `compareEvalSuite`).
- The bare `agboss eval` prints its help (the subcommands listed) and exits 2
  (`usage.missing-argument`; under `--json` only the envelope); an unknown subcommand is
  `usage.unknown-command`, the known ones named.

`agboss check` assembles the application's eval suites too — Loop 0 of the eval pipeline: their rules
and their cases' values, each problem on the suite's file (`eval-suites/broken.eval-suite.ts
eval.duplicate-case …`), `eval-suites` in its list of checks when the application has any.

A project made by `agboss create` gets `"agboss": { "application" }` in its `package.json` and
scripts without a path — `"chat": "agboss chat --start <project>-text-workflow-start"`,
`"describe": "agboss describe"`, `"rag:index": "agboss rag index"`, `"types": "agboss check"`; a
workflow added by `generate workflow` joins the same application and gets `chat:<name>` /
`run:<name>` by its own start.

## observability (#1612)

`agboss observability generate --out-dir <dir> [--force] [--prometheus-datasource <uid>] [--profile <list>] [--application <path>]`
assembles the application (no key, no store) and writes `otel-collector.yaml`, `prometheus-rules.yaml` and
`grafana-dashboard.json`, made of what it declares — workflows with their starts and soft limits, providers with their
breakers and rate limits, models, knowledge bases with their rerankers, channels — and of the metric catalog of
`@agboss/core`. The files are deterministic (no timestamp), so a rerun changes nothing; one that exists and differs is
kept unless `--force` (exit 4, `[observability.output-exists]`). Every `agboss.cluster.*` gauge is aggregated with
`max` and every `agboss.instance.*` metric with `sum`; a gauge a later release adds to the catalog is rendered by the
next `generate`.

`agboss observability check --dir <dir>` compares the committed files with what is generated now — their data, not
their bytes — offline. Exit 3: `[observability.artifact-missing]`, `[observability.invalid-cluster-aggregation]` (a rule
or a panel that wraps an `agboss_cluster_*` gauge in `sum`) or `[observability.artifact-drift]` (names what drifted and
the `generate … --force` that fixes it). Put it in CI beside `agboss check`.

The builders are pure: `buildOtelCollectorConfig`, `buildPrometheusRules` and `buildGrafanaDashboard` take an
`ObservabilityArtifactInputs` and return the text (`@agboss/cli`'s `observability/` modules), so `agboss deploy helm`
(#1627) reuses them for a `PrometheusRule` and a Grafana `ConfigMap`.

## deploy (#1617)

`agboss deploy generate --target <kubernetes|cloud-run|ecs> [--topology <unified|split>] [--with-api] [--min-replicas <n>] [--max-replicas <n>] [--max-db-connections <n>] [--image <ref>] [--drain-timeout <seconds>] [--keda] [--output <dir>] [--force] [--profile <list>] [--application <path>]`
writes the manifests of the application (no key, no store): one per workload and, unless the database is SQLite, the migration Job
(`agboss db migrate --online-only`) and `ROLLOUT.md`, the commands that run it to its end before the workloads are applied, and what to do when it fails. Without `--output` they are printed. A manifest that would break a rule is not written (exit 3) — SQLite on
Cloud Run or ECS among them, which keep no file; on Kubernetes SQLite gets a `PersistentVolumeClaim`. A file that exists and differs is kept unless
`--force` (exit 4, `[deploy.output-exists]`). On Cloud Run a drain and a `shutdownTimeout` over 8 s together are a warning. `--drain-timeout` is the
`drainTimeout` the host gives `serveAppHttp`, when it is not the default (10 s): the source is assembled, not run, so the command cannot see it; without it `generate` and `check` say which drain they counted with (`drainTimeout` in `--json`).

`agboss deploy check <path> [--workload <list>] [--max-db-connections <n>] [--drain-timeout <seconds>] [--profile <list>] [--application <path>]` — and `agboss check --deployment <path>` —
proves the manifests of a file or folder against the application, offline. Exit 3: `[deploy.grace-period-too-short]`,
`[deploy.fargate-grace-above-platform-cap]`, `[deploy.cloud-run-grace-exceeded]`, `[deploy.liveness-shorter-than-takeover]`,
`[deploy.probe-path-mismatch]`, `[deploy.probe-missing]`, `[deploy.sqlite-shared-across-pods]`, `[deploy.sqlite-without-volume]`, `[deploy.sqlite-path-relative]`,
`[deploy.sqlite-rolling-update]`, `[deploy.request-billing-on-worker]`, `[deploy.scale-to-zero-without-app-flag]`, `[deploy.scale-to-zero-missing-store-trigger]`,
`[deploy.connection-budget-exceeded]`, `[deploy.manifest-unreadable]`, `[deploy.field-unreadable]`, `[deploy.no-workload]`. Exit 0 is only for
manifests it understood: when no rule is broken and something a rule needs is left open the verdict is `unverified`, **exit 10** — `[deploy.role-not-verified]`,
`[deploy.replicas-not-verified]`, `[deploy.grace-not-verified]`, `[deploy.pre-stop-not-timed]`, `[deploy.sqlite-path-unknown]`, `[deploy.probe-not-checked]`,
`[deploy.wake-query-not-verified]`, `[deploy.overrides-not-applied]`, `[deploy.workload-not-checked]`, `[deploy.workload-not-recognised]`, `[deploy.workload-left-out]`, `[deploy.workload-repeated]`, `[deploy.scale-target-not-verified]` — so CI tells it from a pass and from a broken rule (`result.verdict` in `--json`:
`agrees`, `unverified`, `broken`). A warning (`[deploy.container-not-checked]`, `[deploy.keda-threshold-mismatch]`, `[deploy.workload-left-out]` of a `CronJob` or of what is said to be another's, `[deploy.kind-not-known]`, `[deploy.resource-not-given]`, a worker's missing probe) keeps exit 0;
a path that is not there is exit 2 (`[deploy.path-not-found]`). The rules are held to the application's workloads (an `agboss.dev/` label, a role of ours in `--role`, `--workload`, their image), not to others in the folder;
they and what they protect are in
[Deploying on Kubernetes](Deploying-on-Kubernetes#generated-manifests-and-their-check-1617).

`agboss deploy helm [--topology <unified|split>] [--with-api] [--min-replicas <n>] [--max-replicas <n>] [--max-db-connections <n>] [--image <ref>] [--drain-timeout <seconds>] [--keda] [--output <dir>] [--force] [--profile <list>] [--application <path>]`
writes a deterministic Helm v2 chart (`Chart.yaml`, `values.yaml`, `templates/_helpers.tpl`, `templates/*.yaml`, and `ROLLOUT.md` for non-SQLite stores) validated against the same rules as `agboss deploy generate --target kubernetes` (including `--max-db-connections`), with `pre-install,pre-upgrade` Helm hook annotations on the migration Job. Render custom values with `helm template` and verify with `agboss deploy check`.

## Watch mode and Studio (#268)

```bash
agboss dev                 # Ctrl+C to stop
agboss studio              # http://localhost:2024, Studio opens in the browser
agboss studio --profile prod --port 2077
```

**`agboss dev [--profile <list>]`** watches the application's `src/` (the nearest folder of
that name above the application module, else the module's folder) and, on every change of a source,
prompt, profile or JSON file — `node_modules/`, `dist/` and `.agboss/` aside — runs `agboss check` on
the application in a **short-lived child process**: the ESM / tsx module cache cannot reload a graph
in a long-lived one. So `.agboss/types.d.ts` follows the code and the assembly problems are printed as
they appear. The changes of 200 ms are one pass; a change during a pass makes one more after it; two
passes never run at once. It runs one pass at start, prints `dev: watching src — Ctrl+C to stop`, then
`dev: changed <files>` before each pass; Ctrl+C (or SIGTERM) waits for the pass that runs and exits 0.

**`agboss dev --role <role>`** (#1614) also runs an instance of the application with that [execution role](Several-instances#roles-and-the-root-queue-1614)
on the project's stores (`.agboss/cli.sqlite` for a default in-memory application, unless `--ephemeral`) until Ctrl+C: `agboss dev --role worker`
claims and runs what `agboss run --enqueue` queued — `agboss run --enqueue --input '{"query":"hello"}' --json` answers at once with
`status: "queued"` and the ids, runs no step and asks no model. `--enqueue` cannot be given with `--pause`.

**`agboss studio [--port N] [--profile <list>]`** needs no `studio.ts` and no `langgraph.json` in the
project. It builds every workflow of the application — the listed ones and the child workflows they
launch, on the chosen profiles — as the server will, so an assembly problem or a missing variable
stops it with exit 3 before any server starts; then it writes the git-ignored `.agboss/studio.ts` (one
export per workflow, built by `studioOf` — public in `@agboss/core/testing`, #818, for a test that renders the graphs) and `.agboss/langgraph.json` (one graph
per workflow, named by the workflow's full name; the project's `.env` when it has one) and runs
LangGraph's dev server on them: a child process of `agboss studio` that does what `langgraphjs dev
--config .agboss/langgraph.json --port N` did, on `@langchain/langgraph-api` (a pinned dependency of
`agboss-cli`) — the config's `env` file read into the server's environment, the server restarted when
the config or that file changes, the sources reloaded by tsx, LangGraph Studio opened in the browser
once the server is up (not with `BROWSER=none`), and no usage analytics sent. Both files are rewritten
on every run. Since #791 the CLI does not install `@langchain/langgraph-cli`: its template download
(`langgraphjs new`) brought `extract-zip`, which has advisories with no fixed release; Studio never
needed it.

What Studio shows (S37): a child workflow is a **subgraph inside its parent** — entered by an edge
(`.toWorkflow(W)`, `route(W)`) or one per item (`.forEachItem(toWorkflow(W), …)`), its steps drawn as
`vendor-check-workflow:vendor-checker-agent` in the parent's graph — and also a graph of its own
(it runs alone through its own starts). A workflow launching itself (`() => Self`) is the node of its own name, never its own
subgraph; `getGraphAsync({ xray: true })` marks it `recursive: maxDepth N` in the node's metadata,
which Studio's graph endpoint does not pass on (its JSON keeps a node's id, type and name only) — so
Studio shows a plain node there (an open question of #268 PR 3). Studio's own runs are limited by
steps and visits; budgets are opened per execution by the app ([FinOps](FinOps)).

## describe (#268)

Code reads the same facts from `@agboss/core/describe` (#1324): `describeApplication(AppClass, options?)`
and `describeWorkflow(AppClass, WorkflowClass, options?)` return the text lines, and
`describeApplicationData(AppClass, options?)` the typed `--json` projection
`{ application: DescribedApplication, workflows: DescribedWorkflow[] }`. They take the `@Application`
class and assemble it as `createApp` does — `options` is `{ profile?, processEnv?, source? }` — so no
assembled structure is public.

`agboss describe` prints the application first, then each workflow — from the decorators, with no
key, no network and no project code run (no `maxSpend()`):

- **The tree** — the workflows `@Application({ workflows })` lists, each with its starts (and their
  input) and, below it, the child workflows it launches, by which step, one or one per item, down to
  their own children; a workflow launching itself is the workflow again, marked with its `maxDepth`.
- **Implementations** — each infrastructure contract's class and why (listed in `@Application
  providers` / built-in default); **model providers** — the listed ones, else the built-ins, each
  with its models ([Model providers](Model-providers)).
- **Channels** — each one a tool names: a role's question → answer (an approval role's question is
  the tool input it approves; the answer `ToolCallApprovalDecisionDto`), who answers, its reply
  interpreter and its one implementation with why; a concrete `@Channel` named by the tool is used
  as is ([Pauses](Pauses)).
- **Budgets** by scope with their periods, and the execution budget of each workflow — its own or
  the default — which applies when it is the root of `app.execute`; nested, it spends from its
  root's. Then the observers, the instance's cap on steps (`maxConcurrentSteps 32 (set)`, or
  `none (not set)`, #332), the assembly warnings and the profiles it runs with.
- **Each workflow** — its guardrails and PII policies with their refusals (the text, or
  `ClassName.refusal()` when the class computes it), the paths as written, each node's inputs with
  their producers (`prepare-offer-action ← draft: editor-agent | draft-agent (latest), …`), each
  the start each edge into a child enters through, its limits —
  `maxSteps` (set or default), each node's `maxVisits`, `maxDepth`, `maxConcurrency` and
  the worst case of each start ([below](#the-check-report-268)) — `model → provider`, its agents,
  tools, dependencies, knowledge bases and settings; each agent's compaction and `uncompactedTurns`
  with where they came from (`(own)`, the workflow's or the application's name, `(built-in)`,
  [Memory Management](Memory-Management)); each action that declares its undo
  (`register-offer-action  compensateWith withdraw-offer-action · committedBy confirm-offer-action`,
  #339, [Rollback](Rollback)).

```
vendor-screening-workflow 1.0.0
  start vendor-screening-workflow-start (WorkflowStartTextDto)
  child vendor-check-workflow 1.0.0 per item from vendor-finder-agent (maxItems 20, maxConcurrency 3)
    start vendor-check-workflow-start (VendorDto)
topic-research-workflow 1.0.0
  start topic-research-workflow-start (TopicDto)
  child topic-research-workflow (recursive, maxDepth 3) per item from subtopics-action (maxItems 5, maxConcurrency 3)
```

### The declarative snapshot (#268)

`agboss describe --json` gives, per workflow, the whole declarative spec its records and traces
join on (S92 / S93) — no code is generated back into TypeScript. Next to the facts the text prints,
each entry of `workflows[]` has:

| Field      | What                                                                                                                         |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `configHash` | the workflow's fingerprint — the one join key: the same in `WorkflowRecord`, every execution event, `executionContext.workflow` and the records ([Observability → Join keys](Observability#join-keys)) |
| `starts`, `finishes` | its starts' and finishes' names                                                                                     |
| `nodes`    | every node: `name`, `kind` (`ComponentKind`), `description`, `promptHash`, `schemaHash`, `input` / `output` (each DTO as `{ dto, schemaHash }`, wrappers as `listOf` / `oneOf` / `optional` / `historyOf` / `fields`), `maxVisits`; an agent's `agent` — `model`, `provider`, `reasoning`, `maxTokens`, `maxModelCalls`, `maxToolCalls`, `uncompactedTurns`, `compaction`, `tools`, `rag` (`name`, `mode`, `topK`), the `guardrails` and `piiPolicies` in effect after the application → workflow → agent cascade, `judges`, `maxRetries`, `instructions`; a router's `router` — `decidedBy`, `model`, `provider`, `instructions`, its `routes` with `spawn` and `failure`; an action's `action` — `compensateWith`, `committedBy` (component names, #339), only when it declares one |
| `edges`    | every edge: `from`, `to`, `kind` (`next`, `case`, `route`, `error`, `launch`, `join`, `join-error`), what it `writes` (`value`, `isCase`), the `error` class of a side path, a quorum group's agents |
| `onError`  | the `.onError` table: `at`, `error` (the class), `by` (the side path's first node), `kind`                  |
| `launches` | every launch: `launcher`, `targets`, `isPerItem`, `maxConcurrency`, `maxItems`, its `quorum` (`{ kind, min, max, deadline }` or its `groups`) and its `arbitratedBy` arbiter — with `decidedBy`, `model` and `promptHash` |
| `modelComponents` | every component that calls a model but is no node (#395): model judges, guardrails, arbiters, memories that write summaries, model reply interpreters, PII policies with `model` — each `{ name, kind, promptHash, schemaHash }` (`ComponentKind.Judge`, `Guardrail`, `Arbiter`, `Memory`, `ChannelInterpreter`, `PiiPolicy`); what a VCR cassette compares to find a stale recording ([Testing](Testing#stale-cassettes-395)) |
| `schemas`  | `dtos` — every DTO on its paths by class name, `{ schemaHash, jsonSchema }`; `tools` — every tool by name, `{ promptHash, schemaHash, input, output }` (JSON Schemas) |

A hash that does not apply is left out (`promptHash` of an action, `schemaHash` of a node that
declares no `input` or `output`). The hashes are the ones a run gives: an execution's events carry
the same `configHash`, and each step's `component` the same `promptHash` and `schemaHash`.

```
$ agboss describe --json | jq '.result.workflows[0] | { configHash, node: .nodes[1] | { name, kind, promptHash } }'
{
  "configHash": "b9e483788522…",
  "node": { "name": "draft-agent", "kind": "agent", "promptHash": "10b63db2aa5c…" }
}
```

## The check report (#268)

`agboss check` prints, after the assembly, what one call of each start may cost in counts, seconds and
output tokens — the same rule as the [start log](App#at-start-the-log-the-warnings-describe): only what the
decorators say. Each number says how it is made up: `maxItems` and `maxConcurrency` of the launches on the
way (multiplied out level by level), each workflow's `maxSteps` or its longest path, `maxDepth` of a
workflow launching itself, and the tree's `maxConcurrency` when it is lower than the executions alive at
once. `seconds` is the longest the steps can take (#1462): an action by its timeout, an agent by its
model calls over every attempt of its provider's `retryPolicy` and its `fallback` chain (`timeout` or
`maxStreamDuration`, the longer) and its tool calls, a child workflow once per launch. `output tokens` is
`maxTokens` plus a reasoning budget per attempt of every model call. A pause is listed apart with its own
timeout, and what the figures leave out is said once under the starts: queue, slot, 429 and claim waits
have no declared bound, and the model calls of judges, guardrails, compaction and PII detection are not
added yet. A start with undoable actions has a third row, `rollback seconds`: the sum of the undo
actions' timeouts along its longest path. `compensationTimeout` bounds each undo of a run, not this sum:

```
flow-patterns-application 1.0.0, profiles base+prod

Worst case of one vendor-screening-workflow-start call
  workflow executions     21  1 vendor-screening-workflow + 20 vendor-check-workflow (maxItems 20)
  at the same time        4   1 vendor-screening-workflow + 3 vendor-check-workflow (maxConcurrency 3)
  steps  22  2 in vendor-screening-workflow (longest path) + 20 × 1 in vendor-check-workflow (longest path)
  seconds                 …   1 h 10 min · screening-agent: 12 model calls (1 × 5 min) + 20 tool calls × 30 s; 20 × vendor-check-workflow
  output tokens           …   screening-agent: 12 model calls (1 × 5 min) + 20 tool calls × 30 s; 20 × vendor-check-workflow
  nesting depth           2   vendor-screening-workflow → vendor-check-workflow

not counted in the seconds and output tokens: the model calls of judges, guardrails, memory compaction and PII detection; a tool's own timeout above 30 s; queue, slot, 429 and claim waits

the application needs 3 process variables:
  OPENROUTER_API_KEY   secret
  OPENROUTER_BASE_URL  value, optional
  SQLITE_PATH          value, has a default
```

It lists the process variables the application's `defineEnv` references need — names only, each
`value` or `secret`, `optional` / `has a default` when it may stay unset, never a value
([Environments](Environments#the-cli)). `--json` carries the report as `result.report`: `title`,
`starts` (`start`, `workflow`, `rows` of `measure`, `total`, `madeUp`) and `environment`
(`variables`, absent when the application reads none).

`agboss migrate imports [<path>…]` rewrites imports of the deprecated entries to the current ones (the list:
`agboss help migrate`).

Note: `agboss` is also the oh-my-zsh git plugin's alias for `git commit` — `npx agboss` in a project always works.

## "Star us on GitHub" line

An interactive call ends with one line on **stderr**, after the command's own output (also when the
command fails; the exit code is unchanged):

```
⭐ Like AGBoss? Star us on GitHub: https://github.com/agbossjs/agboss
```

It is never written to stdout, and it is hidden when stderr is not a terminal (pipes, scripts), `CI`
is set, `--json` or `--quiet` is passed, or `AGBOSS_NO_STAR=1`. `agboss help` lists the variable.
