# Testing — `@agboss/core/testing`

Test an application without models and without the network, from its first day: the real
container, components and graph rules of every workflow, with **everything external replaced
automatically**. `testWith(Application)` is the only form (#261) — `testWith(Workflow)` does not
compile; one workflow is tested through its start with `app.execute`, and a library workflow
through a small test `@Application` of its own. Vitest (≥ 3.2) is an
optional peer dependency.

**A test application names its model provider (#1313, #1328).** `/testing` makes no provider of its
own: an application that uses a model and names no `modelProvider` fails at assembly with
`[model.missing-provider]`, in a test as in production. `TestModelProvider` (`@agboss/core/testing`)
is the provider to name — `@Application({ modelProvider: TestModelProvider })` serves every chat
agent, and the script (`mockModel`, `replyWith`) answers each call before the provider is reached. A
component that decides on a decision model (a judge, arbiter, guardrail or reply interpreter) names
`modelProvider: TestDecisionsModelProvider`, because a decision model has its own protocol.

```ts
// vitest.config.ts — agbossVitest() loads AGBoss in the test's module graph and registers the matchers
import { defineConfig } from "vitest/config";
import { agbossVitest } from "@agboss/core/testing/vitest";

export default defineConfig({ test: agbossVitest({ include: ["tests/**/*.test.ts"] }) });
```

## The vitest preset: one module graph (#497)

`agbossVitest(test?)` (`@agboss/core/testing/vitest`) returns the `test` options of a vitest config:

- `server.deps.inline` gains `/@agboss\//`. Installed from npm, `@agboss/core` is an external
  dependency of vitest: Node loads it, and every project file the core loads by path — the
  `*.application.ts` the framework's own `workflowOf(W)` (`@agboss/core/internal`) finds next to `W`,
  the application's profile configs, eval suites — bypasses vite. Node cannot run their decorators, and
  even through tsx they would be a second module graph, whose application lists another class object
  than the test's `W`. Inlined, the core and
  every file it loads go through vite, in the test's own graph. (In this monorepo the workspace link
  is inlined anyway, which is why only the published package showed it.) #891: the pattern is
  `/@agboss\//`, every `@agboss` package — a store package (`@agboss/mongodb`, `@agboss/redis`,
  `@agboss/postgres`) left external would load a core of its own, its classes undecorated for the
  test's.
- `setupFiles` gains `@agboss/core/testing/setup`, once.
- `env.AGBOSS_WARM_EXECUTION` is `"1"` (#1650): the setup file then loads, before the first test, the
  modules the core loads lazily on the first `app.execute` (about a hundred and fifty, transformed by
  vite the first time). Without it the first test of every file pays for them inside its own 5 s: 0.4 s
  on a developer machine, over 5 s on a loaded CI runner. The work is the same, moved out of the test's
  time budget; set the variable to `"0"` in your `env` to turn it off.
- Inlined, vite reads the core's source maps: `@agboss/core` and `@agboss/cli` ship their `src/`
  beside `dist/` (#645), so a test run prints no "Sourcemap … points to missing source files" and a
  stack trace inside the core names a line of `node_modules/@agboss/core/src/…` you can open.
- Your own `setupFiles` and `server.deps.inline` are merged, never replaced (`inline: true` is kept as
  it is); every other option passes through, and calling it twice adds nothing twice. The entry
  imports only vitest's types.

Without it, `workflowOf(W)` (`@agboss/core/internal`, no API for a project: its tests use
`testWith(App)`; the CLI loads everything through tsx in one graph) throws
`TestSetupError` when the application file's import fails, or when the file's application lists a
class named like `W` but not `W` itself:
`the application of <workflow> was loaded outside vitest's module graph; use agbossVitest() from @agboss/core/testing/vitest in vitest.config.ts`,
the original error as its `cause`. The older form — a raw `setupFiles: ["@agboss/core/testing/setup"]`
— still registers the matchers, but leaves the core external.

The guard: `npm run check:packed` (CI's `packed-project` job, on every pull request) packs
`@agboss/core` and `@agboss/cli`, creates a project outside the workspace with the packed CLI
(`agboss create`), installs the tarballs (checked: installed, not linked), runs its tests with a
test of its own that assembles a workflow through `workflowOf` of `@agboss/core/internal` (the
guard's probe, not what a project writes), `agboss describe` and `agboss check` — then the same probe
under a plain config, which must fail with that `TestSetupError`. It also fails (#645) when a shipped
`dist/**/*.js.map` names a source the tarball lacks, when the test run prints vite's missing-sources
warning, or when a test failing inside the core names a frame the installed package does not have.
Its installs are reproducible (#523): the tarballs go in by path, and their dependencies' ranges
resolve to releases at least three days old (`npm install --before=<now − 3 days>`; the maintainer
may set `AGBOSS_NPM_BEFORE` to an ISO date at release time, locally) — a release minutes old never
enters a CI run (`RELEASE_CHECKLIST.md` → Dependency installs).

<!--
```ts file=job-scout.ts
import { inline, Agent, Application, DecidedBy, Injectable, Tool, ToolApproval, PauseRespondent, Router, onStart, Workflow, WorkflowFinish, WorkflowStart, toAgent, toAction, toRouter, toFinish, Ttl } from "@agboss/core";
import { days } from "@agboss/core/units";
import { List, Text, WorkflowFinishTextDto, WorkflowStartTextDto } from "@agboss/core/dto";
import { McpServer, McpServerClient, McpTransport } from "@agboss/core/mcp";
import { hours } from "@agboss/core/units";
const model = "moonshotai/kimi-k2.6";
export class FileRead { @Text() path!: string; }
export class FileContent { @Text() content!: string; }
export class FileWrite { @Text() path!: string; @Text() content!: string; }
const tools = { read_text_file: { input: FileRead, output: FileContent }, write_file: { input: FileWrite, output: FileContent } };
@McpServer({ name: "shortlist", transport: McpTransport.Stdio, command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "."], tools })
export class ShortlistServer extends McpServerClient<typeof tools> {}
export class ChosenJob { @Text() title!: string; @Text() link!: string; }
export class ChosenJobs { @List(ChosenJob) jobs!: ChosenJob[]; }
export class SavedJobs { @List(Text) added!: string[]; }
@ToolApproval({ name: "owner-tool-approval", description: "The owner approves the save", respondent: PauseRespondent.Owner, timeout: hours(24) })
export class OwnerApproval {}
@Tool({
  name: "save-shortlist-tool",
  description: "Saves jobs",
  effect: "at-least-once", reason: "the shortlist is saved under the call's idempotency key, so a repeat overwrites the same row",
  approval: OwnerApproval,
  input: ChosenJobs,
  output: SavedJobs,
  deps: [ShortlistServer],
})
export class SaveShortlist {
  constructor(private readonly server: ShortlistServer) {}
  async execute({ jobs }: ChosenJobs): Promise<SavedJobs> {
    await this.server.call("write_file", {
      path: "shortlist.md",
      content: jobs
        .map((job) => job.link)
        .join("\n"),
    });
    return { added: jobs.map((job) => job.title) };
  }
}
@Injectable()
export class OrderBook { statusOf(orderId: string): Promise<string> { return Promise.resolve(`order ${orderId} shipped`); } }
export class OrderQuery { @Text() orderId!: string; }
export class OrderInfo { @Text() status!: string; }
@Tool({ name: "order-status-tool", description: "An order's status", effect: "read-only", input: OrderQuery, output: OrderInfo, deps: [OrderBook] })
export class OrderStatus {
  constructor(private readonly book: OrderBook) {}
  async execute({ orderId }: OrderQuery): Promise<OrderInfo> { return { status: await this.book.statusOf(orderId) }; }
}
export class JobQuery { @Text() query!: string; }
export class JobList { @List(Text) jobs!: string[]; }
@Tool({ name: "greenhouse-jobs-tool", description: "Finds jobs", effect: "read-only", input: JobQuery, output: JobList })
export class GreenhouseJobs { execute(): Promise<JobList> { return Promise.resolve({ jobs: [] }); } }
@Agent({ name: "scout-agent", description: "Finds jobs", prompt: inline("Find jobs."), model, tools: [GreenhouseJobs, OrderStatus] }) export class Scout {}
@Agent({ name: "shortlist-agent", description: "Saves jobs", prompt: inline("Save jobs."), model, tools: [SaveShortlist] }) export class Shortlist {}
@Agent({ name: "writer-agent", description: "Writes", prompt: inline("Write."), model }) export class Writer {}
@Agent({ name: "reviewer-agent", description: "Reviews", prompt: inline("Review."), model }) export class Reviewer {}
@WorkflowStart({ name: "chat-workflow-start", description: "A message", input: WorkflowStartTextDto })
export class ChatWorkflowStart {}
@WorkflowFinish({ name: "chat-workflow-finish", description: "The answer", output: WorkflowFinishTextDto })
export class ChatWorkflowFinish {}
@Router({ name: "main-router", description: "Routes", decidedBy: DecidedBy.Model, prompt: inline("Pick who handles the message."), model: "typesafe/jev-1.13", input: { message: WorkflowStartTextDto }, routes: [{ prompt: "Finding jobs", target: Scout }, { prompt: "Saving jobs", target: Shortlist }, { prompt: "Writing", target: Writer }, { prompt: "Reviewing", target: Reviewer }] })
export class MainRouter {}
@Workflow({
  name: "job-scout-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(ChatWorkflowStart)
      .toRouter(MainRouter)
      .onRoute(
        toAgent(Scout)
          .toFinish(ChatWorkflowFinish),
      )
      .onRoute(
        toAgent(Shortlist)
          .toFinish(ChatWorkflowFinish),
      )
      .onRoute(
        toAgent(Writer)
          .toFinish(ChatWorkflowFinish),
      )
      .onRoute(
        toAgent(Reviewer)
          .toFinish(ChatWorkflowFinish),
      ),
  ],
  defaults: {
    models: { temperature: 0 },
    router: { model: "typesafe/jev-1.13" },
  },
  providers: [OrderBook],
})
export class JobScout {}
@Application({ name: "job-scout-application", version: "1.0.0", workflows: [JobScout] })
export class JobScoutApplication {}
```
-->

<!-- snippet-context
import { ChatWorkflowFinish, ChatWorkflowStart, GreenhouseJobs, JobScout, JobScoutApplication, MainRouter, OrderBook, OrderStatus, Reviewer, SaveShortlist, Scout, Shortlist, ShortlistServer, Writer } from "./job-scout.js";
const job = { title: "Senior Engineer", link: "https://boards.greenhouse.io/acme/jobs/1" };
-->

```ts
import { replyWith, callTool, routeTo, testWith } from "@agboss/core/testing";
import { expect } from "vitest";

const test = testWith(JobScoutApplication);

test("saving waits for approval; after it the agent's answer ends the turn", async ({ app, mockModel, mockMcp }) => {
  mockModel(MainRouter).thenReturn(routeTo(Shortlist)); // one router call: the agent's answer finishes the turn
  mockModel(Shortlist).thenReturn(callTool(SaveShortlist, { jobs: [job] }), replyWith("Saved 1 job."));
  mockMcp(ShortlistServer).thenReturn({
    read_text_file: () => Promise.reject(new Error("ENOENT")),
    write_file: () => Promise.resolve({ content: "ok" }),
  });

  const paused = await app.execute(ChatWorkflowStart, { text: "save the first job" });
  const pauseId = paused.pending[0]?.pauseId ?? ""; // a ThreadOwner pause lists its id (Pauses)
  const done = await app.resume({ pauseId, decision: { approved: true } });

  expect(paused).toHavePausedAt(Shortlist);
  expect(done).toFinishWith(ChatWorkflowFinish, { text: "Saved 1 job." });
  expect(mockModel(MainRouter).requests).toHaveLength(1);
});
```

Components are referenced **by class** everywhere; strings only for data.

## `testWith(Application, { real?, allowNetwork?, seal?, storage?, instances?, concurrency?, services?, profile?, … })`

A Vitest `test` whose fixtures are:

| Fixture   | What it is                                                                                 |
| --------- | ------------------------------------------------------------------------------------------ |
| `app`     | the application's [App](App) (`execute`, `resume`, `cancel`, `close`) — built on first use (`execute`, or `await app.ready()` for a test that executes nothing; a second `ready()` does nothing), so `mockService` in the test body takes effect; plus `app.clock` and slices |
| `mockModel` | the script of an agent or a router: `mockModel(Scout).thenReturn(…)`                            |
| `mockService`  | a typed mock injected instead of a component (a budget too: `mockService(TenantDailyBudget).maxSpend`) |
| `mockMcp`   | the stub of an MCP server                                                                  |
| `apps`    | with `testWith(App, { instances: 2 })`: every instance of the application (`apps[0]` is `app`), each its own container and instance id, over one set of stores and one clock (on [`storage: "listed"`](#stores-in-a-test) SQLite only through a file, not `:memory:`) ([Several instances](Several-instances#testing-several-instances)) |
| `clock`   | the test's [`VirtualClock`](#the-clock) — the application's `Clock`, shared by its instances: `await clock.advance(seconds(31))` |
| `leases`  | a frozen process (#471): `leases.freeze(apps[0])` holds that instance's lease store calls and lease timers while its steps run on, `leases.thaw(apps[0])` lets them go ([Several instances](Several-instances#testing-several-instances)) |
| `recoverApp` | `await recoverApp()` closes the current app (its `onStop` hooks run, as on a real stop) and returns a new one, with the settings of `apps[0]` (`instances[0]`), over the same test state (the infrastructure the first app created — checkpoints, records, ledger, paused executions — the clock, the ids); the closed app fails every call with `test.app-closed` |

The whole application is assembled when the test starts: a broken workflow fails every test of
the file before it runs, the message naming it.

**Isolation.** Each test gets a new container, new instances of every provider and new
infrastructure: the application's own clock, ids and logger when it lists them, and
[stores in memory](#stores-in-a-test) whatever it lists. Nothing one test leaves is seen by the next.

### Stores in a test

A test runs on **fresh stores in memory** (#1625). Before anything is constructed, every store the application lists is taken out:
its `storage` (database, cluster and objects) and each store in `providers`. The TTLs, keys and compression of its
`@DatabaseStorage` still apply. No connection string is read and no database is opened. What the listed
drivers themselves must hold is checked by `agboss check`, not by such a test.

**A green `testWith` run therefore says nothing about your database**, also when the application lists PostgreSQL: its queries, its
transactions and its migrations are tested only with `storage: "listed"`.

| The test needs | Write |
| --- | --- |
| its own rows, shared with no other test | nothing: that is the default, for two tests of one file too |
| to close the application and open it again on the same rows (recovery) | `await recoverApp()`: it returns a new app over the test's stores, clock and ids |
| two instances on the same rows | `testWith(App, { instances: 2 })` |
| the database itself | `testWith(App, { storage: "listed" })` |
| one store of its own (a fake, a spy) | `testWith(App, { services: [SpyLedgerRepository] })` |

- **A profile opens no store.** `testWith(App, { profile: "prod" })` runs on the models, the limits and the TTLs of `prod`, in memory, also when `prod.config.ts`
  names a `storage`. To test on a database of a profile, write both: `testWith(App, { profile: "test-database", storage: "listed" })` opens the storage
  `test-database.config.ts` names, in the place of the one `@Application` lists.
- **What cannot be replaced is refused by name** (`test.setup`), before any connection: a component that injects a store by its own class
  instead of its contract, a repository on the connection of the listed storage (`SqliteConnection`), and a child with
  `ChildPlacement.IsolatedWorker`, whose process opens the listed database itself.
- `createApp` in a test is not `testWith`: it opens what the application lists. `testModule` runs on the stores its test lists.
- On `storage: "listed"` the rows stay after the test and the ids start again in each one, so give every test a database of its own.

A test that needs longer than the project's `testTimeout` gets its own limit, `test("a long run", { timeout: 60_000 }, async ({ app }) => …)`,
or its file does, `vi.setConfig({ testTimeout: 60_000 })`. A `timeout` on the `describe` around it has no effect: Vitest 3 does
not hand it on to a test made by `test.extend`, and `testWith` makes such tests. For the same reason a `retry` or `repeats`
given to the test itself has none.

### Everything external is replaced

- **Models** → scripted (the model gateway is replaced). An agent or router without a script is a
  blocked live call. Guardrails nobody scripted **pass** (`mockModel(G).thenReturn(decideWith({ blocks:
  0.9 }))` blocks); a `@Memory` that compacts, if nobody scripted it, writes a fixed summary
  (`mockModel(ConversationMemory).thenReturn(replyWith("…"))` scripts it, #120 PR 3).
- **MCP servers** → stubs: `mockMcp(Server).thenReturn({ <server tool>: handler })`; `.calls` lists what
  the server got. A server tool without a handler fails the test with the server's and the tool's
  name. `real: [Server]` connects that server for real (an integration test).
- **Network** → blocked: any `fetch` or `node:http(s)` request to a host not in `allowNetwork` fails
  before it leaves the process. `allowNetwork: ["localhost"]` covers every loopback address
  (`127.0.0.1`, `::1`). Each call answers to its own test's hosts (#1606): calls running at once
  never borrow each other's, the guard stays on until the last of them ends, and a request whose
  test is unknown — two `test.concurrent` bodies at once, a timer a finished test left — is blocked
  unless a loopback server the test started opened its host.

- **Raw sockets, processes and threads** → open, unless the test is sealed. The guard above sees `fetch` and `node:http(s)`. A
  client that opens a socket itself (a database driver, Redis, Kafka, SMTP, gRPC), a child process, a worker thread and `module.register` get
  through, so replace such a client with `mockService` or `services`. `testWith(App, { seal: true })` refuses them (#1625): a TCP,
  TLS or local socket to a host outside `allowNetwork`, a datagram, `child_process`, `Worker` and `module.register`. A refused socket ends with its
  `error` event, the others throw, and the test fails even when the code swallows it. Files and name lookups stay open, and so
  does what a process started before the test does. While two sealed tests run at once, an attempt whose test is unknown is refused.

A blocked call fails with **`test.live-call-blocked`** and a message naming the class, the server
tool or the host — even when the run swallowed it (a tool error the agent read): the call that ran
it (`app.execute`, `app.resume`, a slice) throws it.

### A profile in a test

`testWith(App, { profile: "scout-low-thinking" })` runs every workflow of the application, the child
workflows too, on the profiles of `src/config/` next to the application file
(`scout-low-thinking.config.ts|yaml`, over `base.config.*`; several: `"a,b"`, `"a+b"` or `["a", "b"]`,
layered left to right), as `createApp(App, { profile })` does, with the models still scripted and no
keys (#895, #1318). Without a `profile` a test runs on the one `agboss test --profile <list>` names (`AGBOSS_TEST_PROFILE`; a test with
`storage: "listed"` is refused there until it names its own: a run does not choose the database a test opens),
else on `test` — never on dev's values — and no
`test.config.*` is no layer. The read-only `app.settings` (by workflow name) is what the profiles
applied: `expect(app.settings["scout-workflow"]?.agents["scout-agent"]?.thinking).toEqual({ budgetTokens: 2000 })`; its
`version` is the profile's. An unknown profile is a `ProfileError` listing the profiles that exist,
and a model a profile switches to one its provider does not list fails the assembly with
`[model.unknown-model]`, not the first call. See [Configuration](Configuration#profiles-srcconfig-1318).

### Variables in a test

`testWith(App, { env: configureEnv(appEnv, { auditUrl: "http://audit.test" }) })` (one or a list) sets
variables of a `defineEnv` for the test, over the profile's own. An override reaches every reference of
that `defineEnv`: what a component reads with `deps: [appEnv]`, and what its options name — a storage
driver's `path`, a provider's URL — so no reader sees another value. A secret is no override: it
comes from its process variable only, and a `configureEnv` that sets one is refused. `testWith` copies
the process's variables when it makes the test's app, before the test body runs: a `vi.stubEnv` goes in a
`beforeAll` (or the value in `env`), not inside the test.

## Scripted models

<!-- snippet-context
import { ModelFailure, callTool, failWith, replyWith, routeTo, testWith } from "@agboss/core/testing";
import { ChatWorkflowFinish, ChatWorkflowStart, GreenhouseJobs, JobScout, JobScoutApplication, MainRouter, OrderBook, OrderStatus, Reviewer, SaveShortlist, Scout, Shortlist, ShortlistServer, Writer } from "./job-scout.js";
testWith(JobScoutApplication)("scripts", ({ mockModel }) => {
// @snippet
});
-->

```ts
mockModel(Scout).thenReturn(callTool(GreenhouseJobs, { query: "TypeScript" }), replyWith("3 jobs found"));
mockModel(MainRouter).thenReturn(routeTo(Scout), routeTo(Writer)); // one decision per run
mockModel(Writer).thenReturn(replyWith("first")).thenReturnAlways(replyWith("again"));
mockModel(Reviewer).thenReturn(failWith(ModelFailure.Timeout));
```

| Turn                                              | Meaning                                                                       |
| -------------------------------------------------- | -------------------------------------------------------------------------------- |
| `replyWith(text, { cost?, truncated? })`             | the agent's model answers; `cost: usd(0.002)` is priced as output tokens       |
| `replyWith(Dto, value, { cost? })`                  | an agent with `output` answers through its answer tool (`answer-<dto>`): a class of its output — a class outside its `oneOf` does not compile (#262); a list output with an array; `cost` is the execution's spend |
| `callTool(Tool, args)`                            | the agent's model calls a tool — `args` typed by the tool's input DTO; with generated types (`agboss check`) a tool the agent does not list (its `tools`, a tool-mode knowledge base's `search-<rag>-tool`) does not compile (#679) |
| `callTools(callTool(A, a), callTool(B, b), …)`    | one move calling several tools at once (#508): each call its own task — at once under `TestConcurrency.Real`; one of the agent's typed turns like `callTool`, no cast (#679), each call of a tool it lists |
| `routeTo(...targets)`, `routeTo(Target, { reason?, confidence?, cost? })` | what the router's model chose, checked against `Route<R>` (#262, Q55): exactly one target after `.onRoute(…)`; before `.inParallel([toAgent(…)])` the `OnDemand` targets it launches — `routeTo()` only with an `Always` route, an `Always` target does not compile |
| `decideWith(answers, { cost? })`                  | a decision model answers by question id (a judge, a model arbiter, a router before a launch) |
| `waitFor(seconds(31))`                            | not a call of its own: the next turn answers only after that long on the test's clock (`clock.advance`) |
| `streamWith(["3 jobs ", "found"], { cost? })`      | a text answer a streaming run hears chunk by chunk (#1311); a call that does not stream gets the chunks joined, as `replyWith` would give it |
| `failStreamAfter(["3 jo"], ModelFailure.Timeout)` | the stream breaks after its chunks: a streaming run hears them, then the text is discarded (`StreamDiscardReason.StreamBroken`) and the call fails as `failWith` does |
| `failWith(ModelFailure.Timeout \| RateLimited \| ServerError \| NetworkError)` (the same enum as `@agboss/core/models`) | the call fails: an agent fails the run at the agent, a router with `StepError.Router` (`step.router`, the failure as its cause) |
| `callToolWithInvalidArguments(Tool, args)`        | the model calls a tool with arguments its input check refuses — `args` of any shape, no cast (#395): the tool never runs, the call is `ToolCallStatus.InvalidArguments`, counted in `step.validationAttempts`, and the model reads why |
| `callToolWithTruncatedArguments(Tool, partialArgs)` | the call is cut at the output limit: `{"orderId":"7` as the provider's `invalid_tool_calls`, `finish_reason: "length"` — recorded `InvalidArguments`, the tool never runs |
| `replyWithInvalidAnswer(Dto, fields, { cost? })`  | an agent with `output` answers through the answer tool of a class of its output (checked like `replyWith`) with fields that do not fit it: an invalid answer, sent back; the third fails the step with `StepError.AgentAnswerInvalid` (`step.agent.invalid-answer`) |

- **By position, never by call order across components:** a component's n-th model call gets its
  n-th turn, counted over the whole test (every run and every app of it). LangGraph never repeats a
  checkpointed call, so a run resumed after `recoverApp()` continues the same script — "a paused run survives a restart".
- A script shorter than the run fails with `test.script-exhausted`
  (`script exhausted for Writer: 1 turn scripted, asked for #2`) — or end it with `.thenReturnAlways(turn)`.
- `routeTo(X)` for a node that is not among the router's routes fails with `test.not-a-route`; an
  agent scripted with `routeTo` or a router with `replyWith` fails with `test.wrong-script` — for a
  component the generated types know (`agboss check`), both do not compile. A judge or an arbiter
  (no generated entry) is scripted unchecked.

### The model's mistakes — a validation retry

A tool call or an answer that does not validate is scripted as is, no cast (#395):

<!-- snippet-context
import { callTool, callToolWithInvalidArguments, callToolWithTruncatedArguments, replyWith, routeTo, testWith } from "@agboss/core/testing";
import { expect } from "vitest";
import { ChatWorkflowStart, JobScoutApplication, MainRouter, OrderStatus, Scout } from "./job-scout.js";
testWith(JobScoutApplication)("invalid turns", async ({ app, mockModel }) => {
// @snippet
});
-->

```ts
mockModel(MainRouter).thenReturn(routeTo(Scout));
mockModel(Scout).thenReturn(
  callToolWithInvalidArguments(OrderStatus, { orderId: 7 }), // refused by its input check
  callToolWithTruncatedArguments(OrderStatus, { orderId: "7" }), // cut JSON: {"orderId":"7
  callTool(OrderStatus, { orderId: "7" }),
  replyWith("Order 7 has shipped."),
);
const result = await app.execute(ChatWorkflowStart, { text: "where is order 7?" });
expect(result.toolCalls.at(-1)?.step.validationAttempts).toBe(2); // the two before it
```

An agent with `output` gives an answer that does not fit its class with
`replyWithInvalidAnswer(OfferDraftDto, { body: "no text field" })`: the third in a row fails the step
with `StepError.AgentAnswerInvalid` — `rejects.toFailWith(StepError.AgentAnswerInvalid, { code:
"step.agent.invalid-answer" })`.

### Binding turns to the input — `when(…)`

`mockModel(X).when(partial)` gives its turns to the calls whose input matches, whatever their order or
depth; the calls no `when(…)` matches take the script's own turns. The partial is over **values**,
typed by `PartialValues<InputOf<X>>` (#262): a deep partial of each field's `value` — the producer
is not compared (where a value came from is `toFollowPath`'s and `agboss describe`'s), so moving a
step does not break a data script; a misspelled field does not compile. Agents and model routers
only.

<!-- snippet-context
import { replyWith, routeTo, testWith } from "@agboss/core/testing";
import { JobScoutApplication, MainRouter, Scout, Writer } from "./job-scout.js";
testWith(JobScoutApplication)("when", ({ mockModel }) => {
// @snippet
});
-->

```ts
mockModel(MainRouter).when({ message: { text: "find jobs" } }).thenReturn(routeTo(Scout));
mockModel(MainRouter).when({ message: { text: "write it up" } }).thenReturn(routeTo(Writer));
mockModel(Scout).thenReturn(replyWith("3 jobs found"));
mockModel(Writer).thenReturn(replyWith("A summary."));
```

- A key left out is not checked; a key given as `undefined` matches only an absent field —
  `when({ review: undefined })` for the first visit of a loop, `when({ review: { status: … } })` for
  the next.
- A `listOf` field is compared by length and position (`when({ companies: [] })` is an empty list);
  an element of a polymorphic list may be matched by its class with `expect.any(CompanyScoreDto)`. A
  `historyOf` field takes `{ current?, previous? }`. Vitest's asymmetric matchers
  (`expect.stringContaining(…)`) work anywhere.
- A call no script matches fails the test, naming its input: `test.no-matching-script` —
  `no script of mockModel(Scout) matches the input {"profile":{"summary":"Go"}}`; a `when(…)` that ran
  out fails as `test.script-exhausted`.

### A script is an expectation

When the test's body passed, a `thenReturn` turn no call took, a `when(…)` nothing matched and a
`mockTool(…).thenFail(…)` no call caused fail the test at its end (`test.unused-script`, each one
named: `mockModel(MainRouter): 1 scripted turn never used`). A `thenReturnAlways` turn is never one —
use it for a call that may or may not come (a router with one route decides without its model). A
test that already failed reports its own failure, not the leftovers. A branch cancelled while it
waits never answers: script only what it gets to.

### Parallel launches

A router before `.inParallel([toAgent(…)])` (#273) decides its `OnDemand` routes with one yes/no per
route: script it with `routeTo(...)` — the `OnDemand` targets it launches, `routeTo()` for none
(only with an `Always` route) — or with `decideWith`, P(yes) per target `name`; on a decision
model and on a chat model alike (for a chat model, above 0.5 is `true` in its answer tool):

<!-- snippet-context
import { decideWith, testWith } from "@agboss/core/testing";
import { JobScoutApplication, MainRouter } from "./job-scout.js";
testWith(JobScoutApplication)("launch decisions", ({ mockModel }) => {
// @snippet
});
-->

```ts no-check: MainRouter of this page chooses one route; a launching router takes the same lines
mockModel(SupportRouter).thenReturn(routeTo(RefundPolicyAgent), routeTo());
mockModel(SupportRouter).thenReturn(decideWith({ "refund-policy-agent": 0.9, "loyalty-agent": 0.1 }));
```

Branches run one at a time in a test, in listed / item order
([Parallel branches](#parallel-branches--testconcurrency)), so the copies of one agent (and the
runs of a per-item launch) take their turns by copy and item; under `TestConcurrency.Real` they take
them in the order they call their model. When a reply must fit the item, answer by the request with
`.respondWith(…)` (below), or bind it to the item with `when(…)`. The join's values keep listed / item order
whatever order the branches answered in; assert on `result.launches` (`items`, `taken`, each
branch's `status`) and on `result.path`, where a copy is `critic-agent#2` — `toFollowPath` takes
the class for each copy (`[…, CriticAgent, CriticAgent, …]`).

### Quorums and arbiters

A model arbiter (#279) is scripted like a decision model, by its class, with one answer per arriving
answer — the question's key is `counts`: `mockModel(ValidScoreArbiter).thenReturn(decideWith({ counts:
0.9 }))` (on a chat model alike: above 0.5 is `true`). Its requests show what it judged: the
criterion (`questions.counts.instructions`) and the answer under `### answer (from <agent>)`; answer
by the agent with `.respondWith(…)`. A code arbiter calls no model — it runs as written; `mockService(Arbiter)`
replaces it. The answers arrive in the order the branches complete: one at a time by default, in
the order a test gives with `TestConcurrency.inOrder([step(A), step(B)])`
([Parallel branches](#parallel-branches--testconcurrency)) — or, for one late answer past a
deadline, an agent with a tool that waits on the application's clock and the `clock` fixture moved
in steps shorter than the lease (three `await clock.advance(seconds(10))`, then `seconds(1)`:
[The clock](#the-clock)). Assert on `result.launches[0]`:
`isQuorumReached`, `group`, and each branch's `status`, `verdict`, `acceptedSequence`, `rejectedBy`.

### Reply interpreters

A model reply interpreter (#267 PR 3) is scripted by its class, its input the pause's `{ ask, reply }`
— so `when(…)` binds a turn to the reply it reads, and its answer is the role's answer DTO:

<!-- snippet-context
import { ToolCallApprovalDecisionDto } from "@agboss/core/dto";
import { replyWith, type ModelScript } from "@agboss/core/testing";
declare function mockModel(target: unknown): ModelScript;
declare class RefundReplyInterpreter {}
-->

```ts
mockModel(RefundReplyInterpreter)
  .when({ reply: "ok, but only half" })
  .thenReturn(
    replyWith(ToolCallApprovalDecisionDto, {
      approved: true,
      overrideInput: { orderId: "7", amountCents: 500 },
    }),
  );
```

A text reply (`replyWith("I cannot tell")`) is the model declining: `app.resume` throws
`PauseError.UninterpretableReply` and the pause stays pending. `.inputs` lists what it read; its request
is a chat request (`system`: the framework's text and its `prompt`; `input`: `### ask` and
`### reply`). An interpreter on a decision model (an approval role's, #267 S124) answers its one
yes / no question — `mockModel(DepositReplyInterpreter).thenReturn(decideWith({ approved: 0.9 }))`
approves (P(yes) > 0.5), `decideWith({ approved: 0.2 })` refuses, `{ cost: usd(…) }` its spend; its
request is `{ kind: "decide", state, questions: { approved: { type: "boolean", … } } }`, the state the
masked `### ask` / `### reply`. A code interpreter calls no model (`mockModel` of it is a setup error) —
the container creates it as written, and `mockService(Interpreter).interpret.mockReturnValue(ChannelInterpretation.understood({ approved: false }))`
(or `ChannelInterpretation.notUnderstood({ reason })`) replaces it; a plain object does not compile.

### What a component sent its model

`mockModel(X).requests` (every request, in order), `.onlyRequest` (fails unless exactly one),
`.lastRequest`, `.toolCalls`. An agent's request is `{ kind: "chat", system, input, messages }`
(`messages`: `{ role, text }` — tool results have role `tool`); a router's is
`{ kind: "decision", input, options, routes, instructions }`; a decision judge's
`{ kind: "decide", input, state, questions }`.

## Parallel branches — `TestConcurrency`

How a test runs the branches of a parallel launch (#262 S33) is its `concurrency` option:

| `testWith(App, { concurrency })`             | Branches                                                                                   |
| -------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `TestConcurrency.Sequential` (the default)   | one at a time, in listed / item order: every run the same, without saying so                 |
| `TestConcurrency.Real`                       | as in production: at once, within `maxConcurrency` (a sliding window)                       |
| `TestConcurrency.inOrder([step(A), step(B)])` | start as usual within `maxConcurrency`; **complete** in that order, through completion gates |

Under `inOrder` each branch runs to its completion point — its node answered or threw — and waits
at its gate; the listed steps complete strictly in list order, the unlisted branches after them in
item order. A gate opens once the branch released before it has ended, so what a completion does — a
sibling branch's failure abort, a quorum decided — lands before the next completes. `step(Node, partial?)` names a
branch with the matcher of `when(…)` (`PartialValues<InputOf<Node>>`; none = any branch of the node,
a repeated step = the next copy); it never supplies an input.

- **A race, the same every run:** `inOrder([step(FailingAgent), step(SlowAgent)])` — the failure
  completes first and `SlowAgent`, waiting at its gate, ends `Cancelled`; listed the other way round,
  `SlowAgent` finishes. A quorum counts the listed steps in their order (`acceptedSequence`), and a
  branch still waiting when it is decided is cancelled at its gate.
- **A waiting step listens to its signal:** a sibling branch's failure, a decided quorum or `app.cancel` ends it
  at once as `Cancelled`, whatever its place in the list.
- **No silent hang:** when no branch can move and the next listed step is not waiting at its gate
  — a step the router never launched, or a slot `maxConcurrency` keeps for a branch that waits —
  the execution fails at once with `test.unreachable-step`, naming the step and the waiting
  branches. A listed step never reached fails the test at its end, like an unused `when(…)`.
- **A limit:** the gates see the branches already dispatched. With executions running at once (two
  `app.execute` calls, `{ instances: 2 }`), a step of a launch another execution has not reached
  yet can be reported unreachable — order the steps of one execution at a time.

<!-- snippet-context
declare class PanelApplication {}
declare class PanelWorkflowStart {}
declare class SkillsAgent {}
declare class RisksAgent {}
declare class HireAgent {}
declare class PanelSummaryAgent {}
declare class ScoreDto {
  score: number;
}
declare class ScoreReviewDto {
  text: string;
}
declare const candidate: never;
-->

```ts
import { expect } from "vitest";
import { BranchStatus, BranchVerdict } from "@agboss/core";
import { replyWith, step, TestConcurrency, testWith } from "@agboss/core/testing";

// two of three count: the hire agent answers first, then the risks agent
const test = testWith(PanelApplication, {
  concurrency: TestConcurrency.inOrder([step(HireAgent), step(RisksAgent)]),
});

test("the first two answers count, the third is cancelled at its gate", async ({ app, mockModel }) => {
  mockModel(SkillsAgent).thenReturn(replyWith(ScoreDto, { score: 7 }));
  mockModel(RisksAgent).thenReturn(replyWith(ScoreDto, { score: 6 }));
  mockModel(HireAgent).thenReturn(replyWith(ScoreDto, { score: 9 }));
  mockModel(PanelSummaryAgent).thenReturn(replyWith(ScoreReviewDto, { text: "summed up" }));

  const result = await app.execute(PanelWorkflowStart, candidate);

  expect(result.launches[0]?.branches).toMatchObject([
    { nodeId: "skills-agent", status: BranchStatus.Cancelled },
    { nodeId: "risks-agent", verdict: BranchVerdict.Counted, acceptedSequence: 2 },
    { nodeId: "hire-agent", verdict: BranchVerdict.Counted, acceptedSequence: 1 },
  ]);
});
```

A surplus answer — two answers for the last place at once — exists only under
`TestConcurrency.Real`: under `inOrder` the second waits at its gate and the decided quorum cancels
it there.

## `mockService(Class)`

A typed mock (`vi.fn()` per method), injected instead of the class; inside the test `mockService(X)`
returns the same instance the app uses:

<!-- snippet-context
import { expect } from "vitest";
import { testWith } from "@agboss/core/testing";
import { ChatWorkflowFinish, ChatWorkflowStart, GreenhouseJobs, JobScout, JobScoutApplication, MainRouter, OrderBook, OrderStatus, Reviewer, SaveShortlist, Scout, Shortlist, ShortlistServer, Writer } from "./job-scout.js";
testWith(JobScoutApplication)("a mock", ({ mockService }) => {
// @snippet
});
-->

```ts
mockService(OrderBook).statusOf.mockResolvedValue("order lost");
// … run …
expect(mockService(OrderBook).statusOf.mock.calls).toEqual([["7"]]);
```

Call it before the first `app.execute` (after it is a clear error). A class the workflow does not use
(not a provider, a tool or a knowledge base of it) is an error too. Mocks have no lifecycle hooks.

**Channels** (#267): a tool that names `AutoApproveChannel` / `AutoRejectChannel` decides at once —
no pause, no pause record. A role's implementation listed in the application is scripted like any
class: `mockService(SlackRefundApprovalChannel).send.mockResolvedValue(ChannelOutcome.decided({ approved:
true }))` goes on at once; left as written, it pauses and the test answers like a webhook —
`app.resume({ pauseId, decision }, { actor })` with the `pauseId` the channel was sent (a
`ThreadOwner` pause: `result.pending[0].pauseId`, with the thread's `ownerId`). Two pauses of one
tree answered at once from `apps[0]` and `apps[1]` (`instances: 2`) test the concurrent answers
([Pauses](Pauses#concurrent-answers)).

### `services` — a class in place of another

`testWith(App, { services: [Replacement] })` (#267 S104, #1328): wherever the application
asks for a class the replacement `extends` — or a port it names with `@Injectable({ injectAs: Port })` —
its container creates `Replacement` instead, over any class the application lists, with the
replacement's own `deps`; `provide(TOKEN, value)` binds a value to an `InjectionToken`. They are the
same `services` the [unit runners](#unit-runners--one-component-on-its-own) take. A channel role is
answered in a test without its transport with `AutoApproveChannel.for(Role)` (or `AutoRejectChannel`),
or with a channel class that `extends` the role. To script the role's own implementation, use `mockService(Implementation).send`;
the `channels` option only replaces the application's `channels` list.

`testWith(App, { only: [CreditWorkflow] })` assembles the application with those workflows and the
child workflows they launch: a large application's siblings stay out of the test. A class that is
no workflow of the application is a `TestSetupError`.


```ts no-check: the role's ChannelAsk / ChannelOutcome come from the generated types of a project
import { AutoApproveChannel, testWith } from "@agboss/core/testing";

// every refund the agent asks for is approved at once: no pause, no Slack
const test = testWith(RefundApplication, {
  services: [AutoApproveChannel.for(RefundApprovalChannel)],
});
```

## `mockAction(A)` and `mockTool(T)`

`mockAction(A)` (#262) watches an action — it still runs as written: `.inputs` is its input of every
call (tracked DTOs, as it read them), and the call matchers below check what it — or an error
handler on a side path — received and returned. `mockTool(T).thenFail(ToolFailure.Timeout)` makes
the tool's next call fail as a real timeout would (the agent's model reads `timed out after 30 s:
it may have run, …`), and `mockTool(T).thenReturn(output, …)` makes it return the output without running `execute`
(#1328); the calls after the scripted ones run the tool. Both before the first `app.execute`. One
component on its own: `app.runAgent(A, message)`, `app.runAction(A, input)`, `app.runRouter(R, message)`,
`app.runTool(T, input)`. `testWith(App, { startAt, modelProvider, channels, tracerProvider })` starts
the clock at `startAt`, replaces the application's `modelProvider` and `channels`, and hands its spans
to a `tracerProvider` of the test's own.

<!-- snippet-context
import { expect } from "vitest";
import { callTool, replyWith, routeTo, testWith, ToolFailure } from "@agboss/core/testing";
import { ChatWorkflowStart, JobScoutApplication, MainRouter, OrderStatus, Scout } from "./job-scout.js";
testWith(JobScoutApplication)("a tool timeout", async ({ app, mockModel, mockTool }) => {
// @snippet
});
-->

```ts
mockTool(OrderStatus).thenFail(ToolFailure.Timeout);
mockModel(MainRouter).thenReturn(routeTo(Scout));
mockModel(Scout).thenReturn(
  callTool(OrderStatus, { orderId: "7" }), // times out
  callTool(OrderStatus, { orderId: "7" }), // runs the tool
  replyWith("Shipped, after a retry."),
);

await app.execute(ChatWorkflowStart, { text: "where is order 7?" });

expect(mockModel(Scout)).toHaveBeenCalledTimes(3);
```

## Slices

One component of the real app on its own; each returns a `UnitRun` (`{ output, spend }`) and takes
`{ tenant }` as its last argument — the application that declares a `tenantContext` refuses a call
with no tenant of its own and none from `testWith(App, { tenant })`
(`ValidationError.TenantRequired`):

- `app.runTool(X, input)` — the tool with its real (or mocked) dependencies → `ToolResult`; it
  runs in an execution of its own, so an injected `ExecutionContext` reads (`step.callId`
  `"tool-slice"`);
- `app.runRouter(X, text)` → the node it chooses;
- `app.runArbiter(X, Target, answer)` → `UnitRun<boolean>`: whether the `@Arbiter` counts an answer of `Target`, as a launch's quorum asks it (a code arbiter's `@Arbitrate(Target)` method or a model arbiter's criterion; one that throws is `StepError.Arbiter`);
- `app.runAgent(X, input, options?)` → an `AgentRun` (`output`, `spend`, `answer`, `variant`, `toolCalls`, `judgeVerdicts`, `guardrailDecisions`): the agent's own visit — its model, prompt, tools, interceptors, guardrails, PII policies, memory and judges — with no flow and no approval pause (a gated tool is approved); `app.renderAgentPrompt(X, input)` what its model would read, with no model call;
- `app.runAction(X, input)` → what its `execute` gives, in a step's frame of an execution of its own.

### `testModule` and `testAgent` — a slice of an application (#1328)

`await testModule({ components: [DeskWorkflow, DeskModelProvider], modelProvider: DeskModelProvider, … })`
assembles the workflows and services you list — nothing else of the application — on one container, one
`VirtualClock` and one set of stores, with the models scripted and the network blocked as in `testWith`.
A workflow in `components` goes to the application's `workflows`, every other class to its `providers`;
the rest of the options are `testWith`'s (`services`, `profile`, `only`, …) and the `@Application`'s
(`tenantContext`, `budgets`, `storage`, `piiPolicies`, …). It gives `runAgent`, `runAction`, `runTool`,
`runRouter`, `runArbiter`, `renderAgentPrompt` (the slices above), `get(token)`, `clock`, `mockModel`, `mockTool`, `mockAction`, `mockService`,
`mockMcp`, `mockRag`, `mockA2A`, and `close()` — which fails the test for a script nothing used. A module
is built with the test's `tenant` and `execution` values, as `testWith` is.

### `testAgent` — one agent, no workflow (#995)

`const agent = await testAgent(DeskAgent, { components: [DeskModelProvider], modelProvider: DeskModelProvider })`
runs one `@Agent` on its own, at `$0`: no `@Workflow` or `@Application` of yours. An agent's prompt, model, tools
and judges are its own declaration, so the test assembles around it a workflow of one agent, the services its tools,
judges and guardrails reach through their `deps` (listed for you: `agent.mockService(OrderBook)` finds the one its
tool uses), and budgets far above what a scripted test spends. Naming `{ workflow: DeskWorkflow }` runs the agent as
that workflow configures it (its defaults, services and policies).

```ts no-check: DeskAgent and its fixtures are the project's
const agent = await testAgent(DeskAgent, { components: [DeskModelProvider], modelProvider: DeskModelProvider });
agent.mockService(OrderBook).find.mockResolvedValue("arrived broken");
agent.mockModel().thenReturn(callTool(LookupTool, { orderId: "9" }), replyWith(DeskAnswerDto, { text: "It arrived broken." }));

const run = await agent.run("Where is order 9?", { tenant: { tenantId: "acme" } });

expect(run.answer).toMatchObject({ text: "It arrived broken." });
expect(run.toolCalls).toHaveLength(1);
```

- `await agent(input)` is the reply — a text agent's text, else its answer's JSON; `agent.run(input)` is the
  `AgentRun` of the same call; `agent.stream(input)` is an async iterable of the call's stream events with the
  call's `result`; `await agent.renderPrompt(input)` is `{ instructions, message }`, what the model reads before
  its first turn.
- `input` is a string — the message as the model reads it — or the agent's declared `input` fields as plain values
  (`{ query: { orderId: "7" } }`, no tracked DTOs): the framework renders them into the message as the flow does,
  and a field the agent does not declare is a `TestSetupError`.
- A call takes `{ tenant, execution, history, ownerId, model }`: the tenant and the execution-context values of
  that call (over the `tenant` / `execution` of the runner's options: an application that declares an
  `executionContext` refuses a call with neither), the thread's earlier turns the agent remembers
  (`history: [{ input, reply }]`), and its own model turns for the call (`model: replyWith(…)`, queued after
  `mockModel()`'s). A runner declared once in a `describe` serves every `it` this way.
- Judges are symmetric: a code `@Judge` always runs; a model `@Judge` nobody scripted passes (so a test of
  something else stays green); `agent.mockModel(PoliteJudge).thenReturn(replyWith("no"), replyWith("yes"))`
  exercises its rejection and the agent's retry.
- The components' lifecycle (`onInit` / `onStart` at the runner's first call, `onStop` / `onDestroy` at
  `agent.close()`) runs once per runner, and `close()` fails the test for a script nothing used.
- The network is blocked for the call alone, for every unit runner and module (`allowNetwork: ["localhost"]` to
  open a loopback server): tests running at once never share each other's hosts.

### `mockRag` and `mockA2A` — the other boundaries

`mockRag(Handbook).thenReturn({ results: [{ source: "leave.md", text: "…" }] })` scripts what a knowledge
base's `retrieve` gives; its pipeline (scope, reranking, PII policies, spend) still runs on it.
`mockA2A(BillingDesk).thenReturn({ answer: "paid" })` scripts what an A2A peer's `execute` / `send` answers.
Both take `.thenFail(error)` and `.reset()`, record `calls`, fail the test for a call with nothing left
(`test.script-exhausted`) and for a script no call took. `mcpServer(Endpoint, { authenticator })` serves the
app as an MCP server on a free loopback port, as `a2aServer` does for A2A.

### `answerPause` and `replyToPause`

After an `execute` that paused, `await answerPause(RefundApproval, { approved: true }, { actor })` answers
the open pause of that target, and `await replyToPause(RefundApproval, "yes, but half")` answers it with a
free-text reply its interpreter reads — the same two calls an eval case's `pauses` list. A target with no open
pause is `test.no-open-pause`.

### `channelSimulator` — the application's channels at `$0` (#1622)

An approval or an external task whose `@Channel` posts to Slack, Telegram or GitHub needs the vendor's client to be
tested end to end. `testWith(App, { simulateChannels: true })` replaces every `@Channel` of the application (a list of
channel classes or pause targets: only those) with a channel that keeps its cards in memory. It has the real channel's
decorator metadata — `name`, `target`, `ttl`, `timeout`, `pollInterval` — and none of its `deps`, so the vendor client is
never built and no request is made; the pause engine, the target's `@WorkingCalendar` and `remindBefore`, the `VirtualClock`
sweeps, the `@ChannelInterpreter` and `permitAnswer` are the real ones. `true` simulates the channels of the targets a pause may escalate to (`escalatesTo`) too, so no vendor channel is built at start; a list simulates only what it names — an escalation target left out keeps its own channel (list it, or use `true`). Without the option every channel is the application's
own, and `channelSimulator` says `test.channel-simulator-not-enabled`. `services: [ChannelSimulator.for(RefundApproval, { ttl })]`
simulates one target alone (`name`, `ttl`, `timeout`, `pollInterval`; the deadline, reminder and calendar are the target's).

```ts no-check: the desk application, its start and its two approval targets are the reader's own
const test = testWith(DeskApplication, { simulateChannels: true, startAt: "2026-01-09T14:30:00.000Z" }); // Friday evening

test("reminded on Sunday, reassigned, answered in words", async ({ app, channelSimulator }) => {
  await app.execute(DeskOrderStart, { orderId: "o-1" });
  const card = channelSimulator.openCardFor(DeskApproval); // cards, openCards, cardsFor(Target)

  await channelSimulator.advanceToReminder(card); // the VirtualClock to the working-time reminder: onPauseExpiring
  const moved = await channelSimulator.reassign(card, { target: LeadApproval, assignees: ["lead"], actor: { id: "ops" } });
  expect(channelSimulator.cardsFor(DeskApproval)[0]).toMatchObject({ open: false, buttonsEnabled: false });
  const done = await channelSimulator.reply(moved, "yes", { actor: { id: "lead" } }); // interpreter, permitAnswer
});
```

`decide(card | Target, decision, { actor, groups? })` clicks a button and `reply(…, text, { actor, groups? })` writes free text
(`app.resume`), `groups` being what the channel verified the person in, for a pause assigned to a `{ group }`;
`setTimeout(…, ttl | null)` changes the deadline; `advancePastDeadline(…)` expires the pause; `enqueuePoll(Target, outcome)`
is what the runtime's next `poll` of that channel gets. A card is a snapshot (`open`, `buttonsEnabled`, `status`, `notices`
told once per `deliveryId`, `replacesPauseId`); clicking a closed or replaced card is `test.simulated-card-closed`, a target
with no open card `test.no-open-pause`. A refused actor (`permitAnswer`) or a reply no interpreter reads leaves the card open.

### A kept execution from one of its steps — `testApp.fork` (#1621)

`app.fork` in a test runs on the scripted models: script the answers of the steps the fork runs, not those before it. The
application must keep its executions (`retention.executionRecords`), or the test passes `records`.

<!-- snippet-context
import { Agent, inline, type App } from "@agboss/core";
import { replyWith, type WorkflowFixtures } from "@agboss/core/testing";
import { expect } from "vitest";
@Agent({ name: "writer-agent", description: "Writes", prompt: inline("Write."), model: "test/model" })
class WriterAgent {}
declare const app: App;
declare const mockModel: WorkflowFixtures["mockModel"];
declare const source: { readonly executionId: string };
-->

```ts
mockModel(WriterAgent).thenReturn(replyWith("Shorter."));

const forked = await app.fork({
  tenantId: "acme",
  executionId: source.executionId,
  fromStep: "writer-agent",
  overrides: { prompts: { "writer-agent": "Answer in one sentence." } },
});

expect(forked.output).toEqual({ text: "Shorter." });
expect(forked.simulation?.effects).toEqual([]);
```

What a fork takes and what it never does: [Execution history](Execution-history#time-travel-debugging-agboss-executions-fork-and-appfork-1621).

## Matchers

| Matcher                                          | On                       | Passes when                                          |
| -------------------------------------------------- | ---------------------------- | ------------------------------------------------------- |
| `toFollowPath([Start, Router, Agent, …])`           | a run result             | the visited nodes are exactly these, in order (node ids are the components' names; a launch's copy `critic-agent#2` is its class) |
| `toFinishWith(Finish, data?)`                    | a run result             | it finished there (with that output)                 |
| `toHavePausedAt(Agent)`                          | a run result             | it waits for a human in that step (`pending[i].step`) |
| `toStopWith(reason?)`                            | a run result             | it ended `ExecutionStatus.Stopped` (`app.stop`; nothing undone), for that `reason` when given (#1341) |
| `toCancelWith(reason?)`                          | a run result             | it ended `ExecutionStatus.Cancelled` (`app.cancel`; its undo done), for that `reason` when given (#1341) |
| `toFailWith(ErrorClass, { …fields, cause? })`    | an error (`.rejects`)    | the error or one it was caused by is of that class (a subclass too) with those fields (deep partials); `cause` names a class further down the chain (#262) |
| `toHaveBeenCalledWith(partial)`                  | `mockModel(X)`, `mockAction(A)` | a call's input matched — the `when(…)` matcher, typed by `InputOf<X>` |
| `toHaveBeenCalledTimes(n)`                       | `mockModel(X)`, `mockAction(A)` | model calls of X (an agent that calls a tool and answers: 2), executions of A |
| `toHaveReturned(XDto, fields?)`                  | `mockModel(X)`, `mockAction(A)` | it returned a value of that class (a text agent: `WorkflowFinishTextDto`) with those fields |
| `toHaveScriptedToolCalls([Tool, …])`             | `mockModel(Agent)`         | its model called exactly these tools, in order (was `toHaveCalledTools`, #395) |
| `toHaveCalledTools([Tool, …])`                   | a run result             | each tool was called at least once by the root's agents, in any order, whatever its status; `.not`: none of them was (#395) |
| `toHaveToolCallMatching(Tool, partialOrCheck)`   | a run result             | some call of `Tool` has an input matching the deep partial, or the check `(input) => boolean` (run on calls whose input passed the tool's input check); `.not`: none does (#395) |
| `toMatchRetrieval({ requiredDocIds?, requiredSources?, forbiddenDocIds?, minRecallAtK?, k? })` | a `testUnit(Rag)` run or its results | within the first `k` results (all without `k`): none of `forbiddenDocIds`, every `requiredSources`, and every `requiredDocIds` (or `minRecallAtK` of them, in `(0, 1]`); `.not`: it does not match; the pure `evaluateRetrieval(results, expectation)` gives the same verdict (#996) |
| `toHaveBeenAskedWith({ input?, system?, … })`      | `mockModel(X)`             | some request has these parts (strings as substrings) |
| `toHaveChildExecutions(W, [{ item, finish \| failedWith \| cancelled }, …])` | a run result | the executions of child workflow `W` in the result's tree, in item order, are exactly these (#263) |
| `toHaveHandledError(E, { at?, by? })`             | a run result             | an error of `E` (or caused by one) happened at `at` and the side path starting at `by` took it (#263) |
| `toHaveCompensated(Action, { by, reason?, status? })` | a run result         | a step of `Action` was undone by the undo action `by` — for `reason` (`CompensationReason.SidePath`, `JoinFailed`), ending `status` (default `CompensationStatus.Compensated`) — read from `result.compensations` (#340) |

Failure messages name the classes: `expected the path ChatStart → MainRouter → Support, it was …`.
The call matchers keep Vitest's names; on anything that is not a script — a `vi.fn()`, a
`mockService(…)` method — they are Vitest's own. `mockModel(X).inputs` lists X's input of every call.

### Asserting the tool calls

`result.toolCalls` lists the root execution's tool calls in call order (`ToolCallRecord`: `step`,
`input`, `output`, `status: ToolCallStatus`, `error?`, `isResultTruncated`, times — [Observability →
tool calls and steps](Observability#tool-calls-and-steps)); `toolCallsOf(Tool, result.toolCalls)`
gives one tool's, typed by its input and output once narrowed by `status`. Assert invariants that
hold whatever the order: which tools ran, with what, how each ended — `toHaveCalledTools` and
`toHaveToolCallMatching` (typed by the tool's input, `ToolCallExpectation<TInput>`) for the usual
ones, `toolCallsOf` for the rest. A child's calls are asserted through `result.children`.

<!-- snippet-context
import type { ExecutionOutput } from "@agboss/core";
import { ToolCallStatus, Tool, toolCallsOf } from "@agboss/core";
import { Text } from "@agboss/core/dto";
import { expect } from "vitest";
import "@agboss/core/testing/setup";
export class OrderQuery {
  @Text() orderId!: string;
}
export class OrderInfo {
  @Text() status!: string;
}
@Tool({ name: "get-order-tool", description: "An order", effect: "read-only", input: OrderQuery, output: OrderInfo })
export class GetOrderTool {
  execute({ orderId }: OrderQuery): Promise<OrderInfo> {
    return Promise.resolve({ status: `order ${orderId} shipped` });
  }
}
@Tool({ name: "delete-order-tool", description: "Deletes", effect: "at-least-once", reason: "a repeated delete of the same order is accepted", input: OrderQuery, output: OrderInfo })
export class DeleteOrderTool {
  execute(): Promise<OrderInfo> {
    return Promise.resolve({ status: "deleted" });
  }
}
declare const result: ExecutionOutput;
-->

```ts
expect(result).toHaveCalledTools([GetOrderTool]); // at least once, any order
expect(result).not.toHaveCalledTools([DeleteOrderTool]); // never
expect(result).toHaveToolCallMatching(GetOrderTool, { orderId: "7" });
expect(result).toHaveToolCallMatching(GetOrderTool, (input) => input.orderId.length > 0);
const lookups = toolCallsOf(GetOrderTool, result.toolCalls);
const succeeded = lookups.filter((call) => call.status === ToolCallStatus.Succeeded);
expect(succeeded.map((call) => call.input.orderId)).toContain("7");
expect(result.toolCalls.every((call) => call.status !== ToolCallStatus.TimedOut)).toBe(true);
```

`result.record.steps` (`{ includeRecord: true }`) has each visit's judge verdicts, guardrail decisions,
spend and `inputHash`.

### Asserting an undo

`result.compensations` lists every undo action that ran, in the order they ended (`[]` when none
did); `toHaveCompensated` reads it. An automatic undo's key is the undone step's key +
`:compensation`, so a mocked service sees it ([Rollback](Rollback#a-failed-join-undoes-its-finished-branches));
its clean-up signal is bounded by `compensationTimeout` on the test's clock —
`await clock.advance(seconds(15))` aborts one still running.

<!-- snippet-context
import { expect } from "vitest";
import { CompensationReason, CompensationStatus, type ExecutionOutput } from "@agboss/core";
declare class BookFlightAction {}
declare class CancelFlightAction {}
declare const result: ExecutionOutput;
-->

```ts
expect(result).toHaveCompensated(BookFlightAction, {
  by: CancelFlightAction,
  reason: CompensationReason.JoinFailed, // the hotel failed: the finished flight was cancelled
});
expect(result.compensations.map((record) => record.status)).toEqual([CompensationStatus.Compensated]);
```

### Errors, caused the real way

The testing API cannot create a framework error by name: a test causes it — `failWith(ModelFailure.…)`,
a rejecting `mockService(…)` method, `mockTool(T).thenFail(ToolFailure.Timeout)`, judges via
`decideWith`, a budget via `mockService(Budget).maxSpend.mockReturnValue(usd(0.01))` plus a scripted cost,
`maxSteps` / `maxVisits` by scripts that reach them, a cancellation by `app.cancel` / `signal` (also
from inside a mock: `mockService(MailerService).send.mockImplementation(() => app.cancel(threadId))`).
An application test checks its own reaction — its `.onError` path and its finish — not the
framework's counting; there is no `limits` option on `testWith`.

<!-- snippet-context
import { expect } from "vitest";
import { StepError } from "@agboss/core";
import { failWith, ModelCallFailedError, ModelFailure, testWith } from "@agboss/core/testing";
import { ChatWorkflowStart, JobScoutApplication, MainRouter } from "./job-scout.js";
testWith(JobScoutApplication)("a failed router", async ({ app, mockModel }) => {
// @snippet
});
-->

```ts
mockModel(MainRouter).thenReturn(failWith(ModelFailure.Timeout));

await expect(app.execute(ChatWorkflowStart, { text: "hi" })).rejects.toFailWith(StepError.Router, {
  nodeId: "main-router",
  cause: ModelCallFailedError,
});
```


### Asserting outdating

`app.execute(…, { includeRecord: true })` returns `result.record` with both channels of the path scope
([Path scope → At run time](Path-scope#at-run-time)): `scope` (current values) and
`outdatedValues` (each with `outdated: { byValueId, reason }`). Ids are deterministic
(`${nodeId}:${visitNumber}/${slot}`), so a test names them:

<!-- snippet-context
import { expect } from "vitest";
import { OutdatedReason, type ExecutionOutput } from "@agboss/core";
declare const result: ExecutionOutput;
-->

```ts
expect(result.record?.outdatedValues.map((value) => [value.valueId, value.outdated])).toEqual([
  ["writer-agent:1/DraftDto", { byValueId: "writer-agent:2/DraftDto", reason: OutdatedReason.Replaced }],
  [
    "reviewer-agent:1/ArticleChangesDto",
    { byValueId: "writer-agent:2/DraftDto", reason: OutdatedReason.BuiltFromReplaced },
  ],
]);
expect(result.record?.scope.find((value) => value.slot === "DraftDto")?.value).toEqual({ text: "v2" });
```

An observer listed in `@Application({ observers })` sees each cascade as one `onValuesOutdated` event
([Observability](Observability#outdated-values)); `mockModel(X).lastRequest.input` shows that no
outdated value reached the model.

### Child workflows

A child workflow (#263, [Workflow as a step](Workflow-as-a-step)) runs fully inside its parent:
script its agents with `mockModel(…)` like the parent's. `result.children` holds a nested record per
child execution (`ChildExecutionRecord`), `result.handledErrors` every failure a side path took;
the two matchers read them:

<!-- snippet-context
import { expect } from "vitest";
import { StepError, LimitError, type ExecutionOutput } from "@agboss/core";
declare class VendorCheckWorkflow {}
declare class VendorScoredWorkflowFinish {}
declare class ScreeningStoppedWorkflowFinish {}
declare const result: ExecutionOutput;
-->

```ts
expect(result).toHaveChildExecutions(VendorCheckWorkflow, [
  { item: { name: "Acme" }, finish: VendorScoredWorkflowFinish },
  { item: { name: "Globex" }, failedWith: LimitError.Steps }, // in the cause chain
  { item: { name: "Initech" }, cancelled: true }, // a sibling failed first (a sibling branch's failure)
]);
expect(result).toHaveHandledError(StepError.Child, {
  at: VendorCheckWorkflow,
  by: ScreeningStoppedWorkflowFinish,
});
```

`item` is the child's start input, or one field of a map input; `failedWith` matches the record's
error or a cause (`StepError.Child` → `StepError.Action` → your domain error). A child
that never started (the launch was aborted first) has no execution: it is a `Cancelled` branch in
`result.launches` only.

## Lifecycle and isolation

- Real components get `onInit` → `onStart` when the app is built and `onStop` → `onDestroy` after the
  test — also when the test failed ([App → Lifecycle hooks](App#lifecycle-hooks)).
- Per test: its own checkpoints, spend ledger, Turns and paused runs (in memory), deterministic ids
  (`thread-1`, `execution-1`, …, [Ids](#ids)) and a clock fixed at the start. Two tests — even in parallel, with the same
  thread id — never see each other.
- `await app.clock.advance("25h")` moves the time (units `ms`, `s`, `m`, `h`, `d`, or a value with
  its unit, `seconds(31)`): a daily budget (`BudgetPeriod.Day`) starts a new UTC day, its counter from zero. The work
  already started first reaches its next wait; then the time jumps and the framework's waits that
  are due wake in time order ([The clock](#the-clock)).

## The clock

All time in the framework is the application's `Clock` (#262) — `now()` and
`sleep(delay, signal?)`, infrastructure like the stores: the system's clock, unless
`@Application({ providers })` lists a class that `extends Clock`. In every test it is the test's
**`VirtualClock`** (`@agboss/core/testing`) — whatever the application lists, since the test controls the
time — the `clock` fixture, `app.clock`, and what a component that injects `Clock` gets. `testWith` always runs on the `VirtualClock`, even when the application lists its own `Clock`: tests never run on real time.

- It starts at `2026-01-05T09:00:00.000Z` (so days and ids are reproducible) and moves only by
  `await clock.advance(…)`: the work already started first reaches its next wait, then the time
  jumps and every wait that is due wakes in time order (two due at one moment: in the order they
  began), each one's work running before the next wakes. A jump of a whole lease (30 s) or longer
  is a running execution's holder frozen for that long: its renewal wakes past the lease's expiry
  and is refused, so its call rejects with `ExecutionLeaseLostError` (#534, #551). To let time pass
  for a live holder — a model call scripted with `waitFor(seconds(31))`, a tool's 30 s timeout, a
  quorum's deadline, a `Retry-After` — advance in steps shorter than the lease
  (`for (let step = 0; step < 3; step += 1) await clock.advance(seconds(10))`, then the rest); a
  frozen holder in a test is that one long jump, or `leases.freeze(app)`.
- **Work with real I/O (#511)**: one turn of the event loop is enough for in-memory work, not for a
  database round trip. `clock.track(promise)` registers work `advance` waits for — before the jump
  and after each wait it wakes — and returns the promise as it is (a rejection reaches its caller,
  not `advance`). The [store contract suites](#store-contract-suites--agbosscoretestingcontracts-481)
  track every store call of their targets. Work that does not settle within
  `new VirtualClock(start, { settleTimeout })` of real time (default 2 s) fails `advance` with
  `UnsettledWorkError` (`test.unsettled-work`, its `inFlight` count): the test never hangs.
- **An erasure waits on the clock (#1689)**: `app.eraseData` of a tree answers one lease after it marked it, so a test moves
  the clock: `const erasing = app.eraseData({ ownerId }); await clock.advance(seconds(31)); await erasing`. An undo that has
  to drain first takes its time on the same clock.
- **Right after `app.execute` (#646)**: `const run = app.execute(…); await clock.advance(…)` is
  deterministic — no fixture, no wait for the model's requests. The first execution of a test file
  loads the core's lazy modules (under `agbossVitest()` through vite's module runner: ~300 turns of the
  event loop), and an execution of an app not built yet builds it first, loading its files by path;
  every one of those loads is `lazyLoad(import(…))` in the core (lint-enforced), and `advance` waits
  for every load in flight — before the jump and after each wait it wakes — so the executions the
  test started reach their next wait on the clock first (a model call scripted with `waitFor`, a step
  slot, a timeout). A load that does not settle within 30 s of real time fails `advance` with
  `UnsettledWorkError`. What `advance` cannot see is work that waits on something else than the
  clock — a promise the test itself holds, a frozen lease store (`leases.freeze`): await that yourself.
  Since `advance` now lets an execution run as far as the clock allows, one it moves to its end may
  reject while `advance` runs: hold its rejection before advancing
  (`const failure = run.catch((error: unknown) => error)`, then `expect(await failure)…`), else
  vitest reports an unhandled rejection.
- What it moves, without real waiting: `applicationContext.startedAt`, the ledger's UTC day, the
  records' times, every lease's `expiresAt` and its renewals, a resume waiting for a tree's lease,
  the recovery sweep, the shutdown timeout, a tool's `timeout`, a model call's timeout, the waits
  between retries and a `429`'s `Retry-After` pause (the circuit breakers are shared by the whole
  process and keep the system's time).
- **A longer real-time limit goes on the test itself**: `test("…", { timeout: 60_000 }, async ({ app }) => { … })`. vitest 3
  gives every test of `testWith` the config's `testTimeout`, so `describe("…", { timeout }, …)` does not reach it.
- A unit test of a component that needs the time passes one itself: `new VirtualClock()` (or
  `new VirtualClock(new Date("2026-03-01T00:00:00Z"))`).

```ts
import { Clock, Injectable } from "@agboss/core";
import { VirtualClock } from "@agboss/core/testing";
import { seconds } from "@agboss/core/units";
import { expect, it } from "vitest";

@Injectable({ deps: [Clock] })
export class ReminderService {
  constructor(private readonly clock: Clock) {}

  async remindLater(): Promise<Date> {
    await this.clock.sleep(seconds(30));
    return this.clock.now();
  }
}

it("reminds after 30 seconds of the clock, at once", async () => {
  const clock = new VirtualClock();
  const reminded = new ReminderService(clock).remindLater();

  await clock.advance(seconds(30));

  expect((await reminded).toISOString()).toBe("2026-01-05T09:00:30.000Z");
});
```

The framework reads no time any other way: `Date.now()`, `new Date()` and `Date()` without
arguments, `performance.now()`, `setTimeout`, `setInterval`, `AbortSignal.timeout`, `Atomics.wait` and the
`node:timers` modules in its sources fail lint (`agboss/no-direct-time`, in `make check`) — the one
real implementation, `SystemClock`, excepted (its module also holds `pauseThread`, the one blocking
wait: synchronous SQLite startup, bounded by the busy timeout, #911).

A test does not read real time either, to assert on it (#509, #523): no test compares real elapsed
time with a fixed number — on a loaded runner a 300 ms floor measures 299 ms. It advances a
`VirtualClock` and asserts what happened before and after (a request still pending at 49 ms of a
50 ms timeout, rejected at 50), or on the order of events (one call started after the other ended);
a "never hangs" bound is the test's own timeout. `npm run check:real-time` (in `make check`) fails
on a comparison matcher against a number whose argument is a duration or a real time read, and
`node scripts/flaky-probe.mjs <file> 50` proves a rewritten test.

The gate runs every test it declares (#630): `npm run coverage` holds vitest's JSON report against
`packages/agboss/test-run.json` (`scripts/check-test-run.mjs`) — every file of the `unit` and
`faults` projects ran a test, each project at least its `minFiles` — and fails naming the project
and the files otherwise. Vitest 3's forks pool skips a `singleFork` project (the fault suite) whole
when another fork of the pool rejects; a test that holds its fork's event loop 60 s — a synchronous
child process — times out the fork's report to vitest and does exactly that. So the core's tests
await their child processes (`tests/helpers/process.ts`; ESLint refuses `spawnSync`,
`execFileSync` and `execSync` there).

## Ids

Every thread id and execution id the framework mints comes from the application's `IdGenerator`
(#313, [App → Infrastructure](App#infrastructure)). Under `testWith` it is a
**`SequentialIdGenerator`** (`@agboss/core/testing`) unless the application lists its own: `thread-1`,
`thread-2`, … for new threads and `execution-1`, `execution-2`, … for executions — a root before its
children, in the order they are made — counted from 1 in every test and shared by its instances
(`instances: 2`, `recoverApp()`), so a test names them. A caller's own `threadId` is used as given.
An application that lists an `IdGenerator` keeps it in its tests too. The ids start again in every
test, so two tests on one kept database (`storage: "listed"` on a SQLite file they share) mint `execution-1` twice:
the second is `ExecutionError.DuplicateExecutionId` (#591) — give each test a store of its own. A `pauseId` never comes from
it: it stays a random 128-bit token (32 hex characters) — read it from `result.pending`.

<!-- snippet-context
import { expect } from "vitest";
import type { ExecutionOutput } from "@agboss/core";
declare const paused: ExecutionOutput;
// @snippet
-->

```ts
expect(paused.threadId).toBe("thread-1");
expect(paused.executionId).toBe("execution-1");
expect(paused.pending[0]?.childExecutionId).toBe("execution-2");
expect(paused.pending[0]?.pauseId).toMatch(/^[0-9a-f]{32}$/);
```

## Three kinds of tests

What each layer checks — scripts, then evaluation, then smoke: [The test split](Test-split).

`agboss create` sets up three Vitest projects by file name — empty ones pass:

| Project       | Files                     | Models                                   |
| -------------- | ---------------------------- | -------------------------------------------- |
| `unit`        | `*.test.ts`               | none — scripts and fakes                 |
| `integration` | `*.integration.test.ts`   | recorded answers ([VCR](#vcr--recorded-runs)), real MCP servers |
| `suites`      | `*.suite.test.ts`         | real models, budget-capped, scheduled    |

`npm test` runs unit + integration; the generated `test:suites` script (`vitest run --project suites`)
runs the suites. A new project's workflow test
(`tests/workflows/<workflow>/<workflow>.workflow.test.ts`) scripts the main router and the first agent.

**`tests/` mirrors `src/` (#474).** A component's unit test sits at its module's path with `.test.ts`
(`tests/tools/refund.tool.test.ts` ↔ `src/tools/refund.tool.ts`,
`tests/billing/routers/refund/refund.router.test.ts` ↔ `src/billing/routers/refund/refund.router.ts`);
a workflow's tests sit in its folder's mirror (`tests/[<domain>/]workflows/<w>/`, any number of
`*.test.ts` there); a whole application's in `tests/<app>.application.test.ts`. Helpers and cassettes
go to a `support/` or `__snapshots__/` folder inside a mirrored folder — the tests that use them sit
beside them (`examples/flow-patterns`: `tests/desk/workflows/desk/__snapshots__/desk-lookup.cassette.json`).
`agboss generate` writes tests there, and the shipped skills' snippets keep to it
(`packages/agboss/tests/docs/skills-layout.test.ts`).

### The test contract of the project gate (#997, #998)

A project turns on `tests: { required: true, command: "npm test" }` in `gates.yaml` (`agboss create` writes it):
`agboss gate check` then reads the source — nothing is run — and wants a test that asserts something for every
component the application reaches that has code of its own (a tool, an action, a router, an arbiter, a judge, a
channel, a service, a budget, a guardrail or a PII policy with a method, …), one that runs every workflow (it
references the workflow or one of its starts), and a `testAgent` one for an agent with tools, knowledge, judges,
guardrails, memory, files or a structured output. Declarations — an application, a storage, a start, an endpoint,
an eval suite, a zero-method guardrail or provider — need none. `todo`, a skipped test, a test with no assertion and
`.only` do not count (`[test.incomplete]`), nor does a missing file (`[test.missing]`); the gate says that a test
exists and is not empty, not that it is good. `agboss generate test --missing` writes a draft of `it.todo`s for each
component that has none (`agboss generate test <src-file>…` for given files), never over a file that exists, and
`agboss gate run` runs `tests.command` after `gate check` (exit 7 when it fails).

## Compile-time tests

Type mistakes are tested too: a `*.test.ts` line marked `// @ts-expect-error — <reason>` must stay a
compile error — `tsc` (in `make check`) fails when such a line compiles. One file per decorator family:

<!-- snippet-context
import { callTool } from "@agboss/core/testing";
import { ChatWorkflowFinish, ChatWorkflowStart, GreenhouseJobs, JobScout, JobScoutApplication, MainRouter, OrderBook, OrderStatus, Reviewer, SaveShortlist, Scout, Shortlist, ShortlistServer, Writer } from "./job-scout.js";
-->

```ts
// @ts-expect-error — orderId is a string in the tool's input DTO
callTool(OrderStatus, { orderId: 42 });
```

What decorator mistakes look like in the compiler's output:

| Code   | Message (shortened)                                               | Typical cause                                              |
| ------ | ------------------------------------------------------------------- | -------------------------------------------------------------- |
| TS1238 | Unable to resolve signature of class decorator …                  | `@Tool({ deps })` does not fit the constructor (order, type, count) |
| TS1240 | Unable to resolve signature of property decorator …               | a DTO field decorator on a field of another type (`@Text()` on a number) |
| TS1270 | Decorator function return type '…' is not assignable to type '…' | the class does not implement what its decorator requires (`ActionHandler`, `WorkflowDefinition`) |

Examples in the framework: `tests/components/compile-time.test.ts`, `tests/dto/types.test.ts`,
`tests/testing/types.test.ts`.

## Unit runners — one component on its own

A component is tested without a workflow by its unit runner (#262 S55, S62, S89): each builds the
component's own container — its `deps` resolved, `services: [Replacement]`
replacing classes by classes (no `new`, no instance: `provide(Class, …)` stays
`[di.instance-provider]`), the `defineEnv` values (`env: configureEnv(appEnv, { … })`, read with `deps: [appEnv]`) — and runs every
call in the frame of its step, as the flow would: an `ExecutionContext` of the execution
`test-execution` (the component's step; the tenant and the execution's values the options give —
`tenantContext` / `tenant`, `executionContext` / `execution`, as [`testExecutionContext`](#testexecutioncontext--)
takes them and checked by the classes' field decorators, a wrong one a `ValidationError.DtoInvalid` when the
runner is made — else the default tenant), `executionContext.signal` aborting
after `timeout` on the runner's `VirtualClock` (`run.clock`), `SpendRecorder` and the component's
model calls into the call's `spend`. A call takes `{ tenant, execution, ownerId, model, timeout }` too: the tenant and execution values of that call over the runner's own, and the answers of the component's model for that call, queued after the runner's — a runner declared once in a `describe` serves every `it`. Every unit runner blocks the network for its own calls (`allowNetwork: ["localhost"]` opens a loopback server), so tests running at once never share each other's hosts. A component that calls a model answers from `model` — one turn
per call, a list for several (`replyWith`, `decideWith`, `routeTo`, `failWith`, typed like
`mockModel(X).thenReturn(…)`). DTO values are plain objects; a step's input fields are
plain DTOs (tracked by default: `Metadata.with(dto, { createdBy: Producer })` states a producer). Every call gives `{ output, spend }`; a
failure rejects as the component threw it.

| Runner                                  | A call                                                     | `output`                                    |
| --------------------------------------- | ---------------------------------------------------------- | ------------------------------------------- |
| `testUnit(Tool, options)`               | `run(input, { timeout })` — default the tool's `timeout`   | the output DTO (input and output validated) |
| `testUnit(Action, options)`           | `run(input, { timeout })`                                  | what `execute` returned, checked against `output` |
| `testUnit(Router, options)`           | `run(input, { timeout })`                                  | the target(s) it chose (`Route<R>`)         |
| `testUnit(Arbiter, options)`         | `run(Agent, answer, { timeout })`                          | whether the answer counts                   |
| `testUnit(Rag, options)`                 | `run(query, { topK, timeout })`                            | its search results (`costUsd` → `spend`)    |
| `testUnit(Judge, options)`             | `run({ output, task, attempt, toolCalls? }, { timeout })` — typed by the judge; `toolCalls` `[]` when not given         | its `JudgeVerdict`              |
| `testUnit(Guardrail, options)`     | `run(text, { element, timeout })`                          | `{ isBlocked, probability, refusal? }`      |
| `testUnit(Role, options)`   | `run({ ask, reply }, { timeout })` — typed by the role (#644) | `{ isUnderstood: true, answer }` or `{ isUnderstood: false, reason }`, as `app.resume({ reply })` reads it |
| `testUnit([Policies], options)`          | `.mask(text)`, `.reveal(text)`                             | the masked text; the revealed one           |
| `testUnit(Memory, options)`   | `run({ previousSummaries, turnsToCompact }, { timeout })` (#395) | `{ summaries, requests }` (`CompactionResult`) |
| `testUnit(Channel \| ChannelSelector \| WorkingCalendar \| HttpAuthenticator \| a code RagReranker \| Budget \| HealthCheck \| a custom ModelProvider \| a FileRedactor \| a FileTranscriber)` (#996) | `run((self) => self.send(ask), { tenant, execution, timeout })` — the component's own method on the instance the container made (`.service`, `.get(token)`, `.mockService(Dependency)`, `.start()` / `.stop()`) | what the method returned |
| `testService(Service \| Observer \| ChannelListener \| A2AAgent)` | the same runner | what the method returned |

<!-- snippet-context
import { OrderBook, OrderStatus } from "./job-scout.js";
-->

```ts
import { Injectable } from "@agboss/core";
import { testUnit } from "@agboss/core/testing";
import { seconds } from "@agboss/core/units";
import { expect, it } from "vitest";

@Injectable()
export class LostOrderBook extends OrderBook {
  override statusOf(orderId: string): Promise<string> {
    return Promise.resolve(`order ${orderId} lost`);
  }
}

it("looks the order up in the book it is given", async () => {
  const runStatus = testUnit(OrderStatus, { services: [LostOrderBook] });

  const { output, spend } = await runStatus({ orderId: "7" }, { timeout: seconds(1) });

  expect(output).toEqual({ status: "order 7 lost" });
  expect(spend.totalUsd).toBe(0);
});
```

- **A tool**: `testUnit` runs `execute` as an agent's tool call runs it: the input validated against its input
  DTO (`ValidationError.DtoInvalid`), the call's `step.callId`, its timeout (`ToolTimeoutError` — move
  `runStatus.clock` past it), the output validated; `SpendRecorder` records as `tool:<name>`.
- **An action**: `testUnit` takes what `execute` takes — `{ order: { … } }`, DTOs as plain objects (tracked by default; `Metadata.with(dto, { createdBy: … })` states a producer)
  — and checks the result against its `output`, spend as
  `action:<name>`.
- **A router**: a code router's `route(input)` on its container, at no cost; a model router's
  texts loaded (`prompt`, the route prompts, checked like at assembly) and its input
  message built from the fields, its model answering from `model` — `routeTo(X)` after
  `.onRoute(…)`, `decideWith({ "<target>": 0.9 })` / `routeTo(…)` for the `OnDemand` routes of a
  launch; a target outside its routes is `StepError.RouterDecision`, a failed call `StepError.Router`.
  A model router without its own `model` decides on a decision model, as `defaults.router` does.
- **An arbiter**: a code arbiter's `@Arbitrate(Target)` method gets the answer, tracked as the target
  gave it; one that injects `ArbiterChatModel` asks its model, and a declarative arbiter asks its model
  with the target's criterion (`model: decideWith({ counts: 0.9 })`, spend as `arbiter:<name>`). One that throws, answers no boolean or whose model does not answer is
  `StepError.Arbiter`, never a rejection.
- **A knowledge base**: `testUnit` calls `retrieve(query, { topK, signal })` (`topK` default the `@Rag`'s); its reported
  `costUsd` is the spend, as `rag:<name>`.
  `testUnit(Rag, { documents: [{ id, source, text, title?, url?, metadata?, tenantId?, scopeId? }] })`
  replaces only that read with an in-memory SQLite FTS5 index of the documents (the chunking and
  BM25 of `SqliteFtsRagSource`; `retrieve` is not called): the call's scope (`Shared`, `Tenant`,
  `Owner`, `Custom`) picks the documents of its `tenantId` / `scopeId`, and the reranker and the
  spend stay the pipeline's (#996). A scope none of the documents belongs to is an empty index: the run
  rejects with `StepError.RagIndexEmpty`, unless the `@Rag` says `onEmptyIndex: EmptyIndexPolicy.Continue`.
- **A judge**: `output` is a plain object of the judge's `output` (`JudgeHandler<TOutput>`: a
  `JobReportDto`, `OfferDto | RefusalDto`, `{ text }` for `PlainTextDto`; the items of a `listOf(A, B)`),
  passed to it as an instance of its class, which a `oneOf` or a list of several classes finds by their
  strict schemas — another shape does not compile (#262 S115, #1290); the injected `JudgeChatModel` is the judge's own model
  answering from `model` — `decideWith(…)` on a decision model, `replyWith(…)` on a chat model; the
  wrong call for its kind is `ConfigError.ModelKind`, as at run time. The output is the verdict,
  `JudgeVerdict.passed(…)` / `JudgeVerdict.failed(reason)`. A code judge (`decidedBy:
  DecidedBy.Code`, #396) runs its `judge(input)` alone: no `model` (one is a `TestSetupError`), no
  spend; the judge's assembly rules apply (`[judge.model-on-code-judge]`).
- **A memory** (#395 PR 5): `testUnit` — a `CompactionRunner` — checks the memory's rules first, then
  compacts one `CompactionInput`. A model strategy writes on `model` (`replyWith("…")`, `{ truncated:
  true }` for a summary cut at `summaryMaxTokens`, `{ cost }` for its spend `memory:<name>`):
  `requests` is what its model was sent — its `instructions` (its prompt, or the built-in one) and
  its `input`, the turns as a reader's memory renders them (`start <name>: <json>` / `finish …`), a
  `SingleSummary` with its current summary (the last of `previousSummaries`, `(none yet)` without
  one); the earlier turns a `SummaryQueue` reads as context at run time are not part of the input —
  and `summaries` what readers see next (a queue the latest `summaryQueueLength`, a single summary
  the new one). A cut summary is asked once more, shorter (two requests), then `StepError.Memory`, as
  an empty one. A memory whose class has `compact(input)` (#382, #1303) runs it on the runner's container
  (`deps`, `services`), in a step's frame, its answer checked as at run time; no `model` (one is a
  `TestSetupError`), no requests. A memory with neither `compaction` nor `compact()` writes nothing: a `TestSetupError`. No
  PII policies apply. It checks the request and the plumbing — whether a fact survives compaction is
  an eval case ([Testing suites and comparisons](Testing-Suites-And-Comparisons)).
- **A guardrail** (#120 PR 2): `testUnit` checks the guardrail's own rules first (kebab-case name, one refusal, a
  question, a threshold — a `ConfigError.GraphRules`), then asks its model on the text under its heading
  (`element` names the agent or router, default `test-agent`): `model: decideWith({ blocks: 0.9 })`
  (`{ cost }` for its spend, `guardrail:<name>`), unscripted it passes; a model that does not answer
  rejects with `StepError.Guardrail`. A block is the output `{ isBlocked: true, probability, refusal }`
  — the decorator's text or the class's `refusal()`, computed in the step's frame (`executionContext`
  / `execution` as given) — never a thrown `GuardrailError.Blocked`. A guardrail without its own
  `model` decides on a decision model, as `defaults.guardrail.model` does.
- **PII policies**: `testUnit` checks the policies' own rules first (`[name.not-kebab-case]`,
  `[pii.duplicate-target]`, `[pii.conflicting-rules]`, …: one `ConfigError.GraphRules` with all of them), then
  `mask(text)` gives what a model would read — tokens made with a fixed test key and kept across
  calls, as an execution's `piiTokens` are; a block rule rejects with `PiiError.Refused` — and
  `reveal(text)` what its answer becomes; a policy with a `model` answers from `model`
  (`replyWith('{"found":[{"kind":"person-name","text":"Anna Smith"}]}')`).

<!-- snippet-context
import { Decision, Injectable, Judge, JudgeDecisionModel, JudgeVerdict, PiiAction, PiiKind, PiiPolicy, type JudgeHandler, type JudgeInput } from "@agboss/core";
import { PlainTextDto } from "@agboss/core/dto";
@Judge({ name: "grounded-judge", model: "typesafe/jev-1.13", output: PlainTextDto, deps: [JudgeDecisionModel], maxModelCalls: 4 })
export class GroundedJudge implements JudgeHandler<PlainTextDto> {
  constructor(private readonly judgeModel: JudgeDecisionModel) {}
  async judge({ output, task }: JudgeInput<PlainTextDto>): Promise<JudgeVerdict> {
    const answers = await this.judgeModel.decide({
      state: { task, reply: output.text },
      questions: { grounded: Decision.boolean("Is the reply grounded in the task?") },
    });
    return answers.grounded.probability > 0.5
      ? JudgeVerdict.passed()
      : JudgeVerdict.failed("ground every claim in the task");
  }
}
@PiiPolicy({
  name: "contact-pii-policy",
  description: "Hides contact details",
  rules: [PiiKind.Email.tokenize()],
})
export class ContactPiiPolicy {}
-->

```ts
import { decideWith, testUnit } from "@agboss/core/testing";
import { usd } from "@agboss/core/units";
import { expect, it } from "vitest";

it("a grounded reply passes, at the decision's cost", async () => {
  const runJudge = testUnit(GroundedJudge, {
    model: decideWith({ grounded: 0.9 }, { cost: usd(0.003) }),
  });

  const reply = { text: "Acme hires TS engineers [acme.example]" }; // a PlainTextDto, as an object
  const { output, spend } = await runJudge({
    output: reply,
    task: "Find TS jobs",
    attempt: 0,
  });

  expect(output.passed).toBe(true);
  expect(spend.totalUsd).toBeCloseTo(0.003);
});

it("the model reads a token; its answer gets the address back", async () => {
  const contacts = testUnit([ContactPiiPolicy]);

  const { output: masked } = await contacts.mask("Write to alice@example.com");

  expect(masked).toMatch(/^Write to <email:[0-9a-f]{6,}>$/u);
  expect(contacts.reveal(masked)).toBe("Write to alice@example.com");
});
```

## A payment gateway's checklist — `paymentGatewayChecklist` (#508)

`FakePaymentGateway` is a payment gateway in memory, with each capability a call that leaves the
system relies on switched on or off, and faults to inject; `paymentGatewayChecklist` probes G1–G5
through an adapter — the fake's offline, a sandbox's by hand. The requirements, what each one
gives and what the widely used gateways document: [Payment gateways](Payment-gateways).

## Store contract suites — `@agboss/core/testing/contracts` (#481)

A store implementation outside the core runs the core's own contract suites against itself: one
function per contract (`executionLeaseContract(target)`, …, `checkpointSaverContract(target)`), each
registering `<contract> contract (<target name>)` with a case per rule, every case on two instances
over one backing store and its own `VirtualClock`, each store call tracked on it (#511). The target is `{ name, instance(context), reset?,
close? }` — [Several instances → Writing your own store](Several-instances#writing-your-own-store-the-published-contract-suites-481).
It is an entry of its own: `@agboss/core/testing` does not load it.


A knowledge base source has its own suite in the same entry: `ragSourceContract({ name,
source, documents, reset? })` — scope isolation, re-indexing that replaces, `topK`, the
signal, the cost ([Knowledge bases](Knowledge-bases#prove-it--ragsourcecontract)).

## Lower level

A class created by hand — a budget's `maxSpend()`, a service — takes `testExecutionContext()`;
an MCP server's stub is `mockMcp(Server).thenReturn(handlers)` on a `testModule`; fakes come from
`@langchain/core/utils/testing`.

### `testExecutionContext({ … })`

A component created without the container gets its `ExecutionContext` from
`testExecutionContext(options?)` (#280): a frozen root execution, readable at any time — no
execution running. What is not given takes its default: execution `test-execution`, its own thread,
no owner, a signal nobody aborts, workflow `test-workflow` (or the `@Workflow` class given as
`workflow`), step `test-step` on its first visit (or `step: { component, visitNumber, callId,
itemIndex, copyNumber }` — the step's name from the component's decorator). The idempotency key is
built as at run time. The levels above (#261): the tenant `"default"` of an application
`test-application` on the `test` profile — or `tenantContext` / `tenant`, `executionContext` /
`execution` (the project's subclasses and their values, checked by their decorators like at
`execute`) and `application: { name, version, instanceId, profiles }`; a service of the
tenant or application level takes `testExecutionContext({ … }).tenant` or `.tenant.application`.
Its `fence` (#471) is a held lease of the execution: token 1, scope `<tenant>:test-execution`,
confirmed until `clock` (a `VirtualClock` unless given) plus 30 s; `fence: { token,
leaseExecutionId, trustedUntil, isLost, renewNowFails }` sets each part — `isLost` makes
`assertHeld()` and `renewNow()` refuse with `ExecutionLeaseLostError`, `renewNowFails` (`true`
or an error) only `renewNow()` (a store error right before a webhook). Every unit runner takes the
same `fence` option, its `trustedUntil` on `run.clock`. A component's `Idempotency.runOnce` (#500) runs on the runner's held
lease: the in-memory store by default, and every fenced-effect store the runner creates — the SQLite
one too, on `SqliteDriver.inMemory()` — gets the lease written into the lease store
it reads, at `fence.token` (`isLost` → released, so the effect is refused; past `trustedUntil` →
expired). A second call of one runner is the step run again: `Replayed`.

<!-- snippet-context
import { ExecutionContext, Injectable } from "@agboss/core";
@Injectable({ deps: [ExecutionContext] })
export class ReceiptService {
  constructor(private readonly executionContext: ExecutionContext) {}
  keyOf(): string {
    return this.executionContext.step.idempotencyKey;
  }
}
-->

```ts
import { expect, test } from "vitest";
import { testExecutionContext } from "@agboss/core/testing";

test("the receipt is keyed by the step", () => {
  const receipts = new ReceiptService(
    testExecutionContext({ executionId: "exec-1", step: { visitNumber: 2, callId: "call_1" } }),
  );

  expect(receipts.keyOf()).toBe("exec-1:test-step:2:call_1");
});
```


## Dynamic answers — `.respondWith()`

When the answer depends on the request, script a function instead of a list of turns:

<!-- snippet-context
import { callTool, replyWith, routeTo, testWith } from "@agboss/core/testing";
import { ChatWorkflowFinish, ChatWorkflowStart, GreenhouseJobs, JobScout, JobScoutApplication, MainRouter, OrderBook, OrderStatus, Reviewer, SaveShortlist, Scout, Shortlist, ShortlistServer, Writer } from "./job-scout.js";
testWith(JobScoutApplication)("answers", ({ mockModel }) => {
// @snippet
});
-->

```ts
mockModel(Scout).respondWith((request) =>
  request.kind === "chat" && request.messages.some((line) => line.role === "tool")
    ? replyWith("Here are the jobs.")
    : callTool(GreenhouseJobs, { query: String(request.input) }),
);
mockModel(MainRouter).respondWith((request) =>
  String(request.input).includes("save") ? routeTo(Shortlist) : routeTo(Scout),
);
```

`.reset()` on a `mockModel`, `mockTool`, `mockAction` or `mockMcp` script (as on `mockRag` and `mockA2A`) forgets what was scripted and what was called, so one test can script a second round from nothing.

## The graph at `$0` — `fuzzWorkflowPaths` and `generateDtoValues` (#1623)

A scripted test proves the paths you wrote it for. `fuzzWorkflowPaths(Application, { seed })` explores
the compiled graph itself, on the real runtime, at `$0`: each path is a fresh in-memory test
environment (virtual clock, network blocked, no model, no service mock) whose agents, routers and
actions answer with generated `@Dto` values, steered at every node to an edge no earlier path took —
a `.toOneOf([…])` branch, a route, an `.onError(E, …)` side path (an `E` is thrown), a join's
`.onError` (a branch throws, or a `forEachItem` gets `maxItems + 1` items) — until every edge of
every workflow is covered or `maxPathsPerWorkflow` (default 128) paths ran. Each path's undo
actions are checked: every wave newest first (`fuzz.compensation-order-violated`), each one
`Compensated`, nothing left open by a run that ended without a finish
(`fuzz.dangling-compensation`); a run that rejects is `fuzz.unexpected-runtime-error`; an edge no
path took is `fuzz.uncovered-edges`, its message the counts the search explored — a search that
stops at its limit never passes. Any violation throws `GraphFuzzError` (its `report`, each
violation with the `seed` and `pathIndex` that reproduce it); `throwOnViolation: false` returns
the report instead. The report is plain JSON (`GraphFuzzReport`).

<!-- snippet-context
import { expect } from "vitest";
import { fuzzWorkflowPaths, generateDtoValues } from "@agboss/core/testing";
import { ChosenJobs, JobScoutApplication } from "./job-scout.js";
export async function fuzz(): Promise<void> {
// @snippet
}
-->

```ts
const report = await fuzzWorkflowPaths(JobScoutApplication, { seed: 42 });
expect(report.workflows.every((workflow) => workflow.uncoveredEdges.length === 0)).toBe(true);

// the values themselves: the nominal one, one per boundary of each field, seeded mixes — each validated
const shortlists = generateDtoValues(ChosenJobs, { seed: 42, count: 8 });
expect(shortlists.length).toBeGreaterThan(0);
```

- **Seeded.** The same `seed` gives the same values, paths and report on every machine (no
  `Math.random()`, no wall clock). Without one, `AGBOSS_FUZZ_SEED` (`FUZZ_SEED_ENV_VARIABLE`) when it
  holds a whole number, else `DEFAULT_FUZZ_SEED`.
- **Values.** `generateDtoValues` reads the DTO's decorators: every `@Enum` value, an optional
  field absent and present, a number's `min` / `max`, a text's lengths and its anchored `pattern`
  (a pattern it cannot generate — a look-around, a back-reference — is refused by name), a list at
  `minItems` and `maxItems`, nested DTOs, the codes, dates, phones and keys of the scalar
  decorators; every value passes the DTO's `validate()` and its `@Validate` checks, and a DTO none
  passes after `maxValidateAttempts` is `DtoFuzzError` (`[fuzz.dto-unsatisfiable]`).
- **Files.** A `FileDto` in the input of an agent with `files` is one that agent takes: of its `allowedMediaTypes`, within its
  `maxFileSize`, no more than `maxFiles` at once (agents that read the same DTO: what all of them take), its bytes
  what the type says. The built-in redactor and transcriber answer with no model. A file the agent refuses is a case of its own: the
  first path that gave an agent a file is taken again with a file of a type it does not take and with one over its size, after the others and within
  `maxPathsPerWorkflow`. Such a path has `refusedFile`, and `step.model-file-limit` is what it expects; an agent whose model is called with that
  file is `fuzz.refused-file-read`. A file only code reads is any `FileDto`: name the types with `dtoExamples`.
- **Real code.** `realComponents` runs those classes' own code (an action's `execute`, a code
  router's `route`) on the generated values — `services` replaces what they reach; with any, every
  path the limit allows runs and edge coverage is not required (`requireFullEdgeCoverage`).
- **Loops.** A path visits a node of a loop at most `maxLoopVisits` times (default 1) before it is
  steered to a way out.
- **Not steered yet (#1736).** A correct workflow with one of these does not hold, unless the generated values happen to reach every edge (an `.onError(…)` in this table is never counted by chance):

  | The workflow has | What it ends with |
  | --- | --- |
  | an arbiter with a `model` | `fuzz.unexpected-runtime-error`: `test.live-call-blocked`, "arbiter:… has no script" |
  | an arbiter in code that rejects what is generated | `fuzz.uncovered-edges` |
  | `.joinQuorumGroups(…)` whose groups are complete at once: the first by `priority` always wins | `fuzz.uncovered-edges` |
  | an external task or a tool approval: nobody answers, so the run stops there | `fuzz.uncovered-edges` |
  | `.onFinish(F, …)` or `.onError(…)` after `.toWorkflow(W)` | `fuzz.uncovered-edges` |
  | `.join().onError(…)` over branches that are all child workflows, or `skip()` that error: none is made to fail | `fuzz.uncovered-edges` |
  | `.joinQuorum({ min })` below the number of branches, or `.joinQuorumGroups(…)`, with an `.onError(…)`: one failure is not enough | `fuzz.uncovered-edges` |
  | a model router in `toRouter(R).chooseMany([…])` | `fuzz.uncovered-edges` |

  Give such a workflow a test of its own: script the arbiter with `mockModel(TheArbiter)`, answer the pause, make one group late. In a fuzz suite
  scope the run with `workflows`, or set `requireFullEdgeCoverage: false` for the uncovered edges; the report lists them either way. `agboss test
  <workflow> --fuzz` with no test has no such setting: exit 7 there is no finding about the workflow.
- **Failures read as a summary.** `GraphFuzzError.message` opens with the count by code and the seed
  to rerun with, then one line per violation: its code, workflow, path index and what was found
  (an uncovered edge as `from|to|kind|error|writes|case`).

## Crash and takeover at `$0` — `verifyCrashRecovery` (#1623)

`verifyCrashRecovery(Application, { setup, execute, assertRecovered?, seams?, allowZeroSeams? })`
holds the primary instance at every `Idempotency.runOnce` and `sendOnce` the execution reaches,
lets a second instance take the tree over, thaws the primary, and checks that every effect
happened once and the run ended as the clean one did.

- `setup` and `execute` get a `CrashRecoveryContext`: `app` and `apps`, `clock`, `mockModel`,
  `mockAction`, `mockTool`, `mockService`, `mockMcp`, and `recordSideEffect(key)` for a fake's own
  effects.
- It returns a `CrashRecoveryReport`, or throws `CrashRecoveryViolationError`.
- The phases, the invariants and what it catches:
  [Guarantees across processes](Guarantees-across-processes#your-own-workflows-seams--verifycrashrecovery-1623).
- `AGBOSS_CHAOS` (`CHAOS_ENV_VARIABLE`) is the variable the CLI's chaos run (#1625) sets for the suites that run it.

<!-- snippet-context
import { expect } from "vitest";
import { verifyCrashRecovery } from "@agboss/core/testing";
import { ChatWorkflowStart, JobScoutApplication } from "./job-scout.js";
export async function chaos(): Promise<void> {
// @snippet
}
-->

```ts
const report = await verifyCrashRecovery(JobScoutApplication, {
  execute: ({ app }) => app.execute(ChatWorkflowStart, { text: "save the jobs" }),
  allowZeroSeams: true, // this example's workflow protects no effect; a real one leaves it out
});
expect(report.scenarios.every((scenario) => scenario.zombieFenced)).toBe(true);
```

## Blind spots

1. **Child workflows** (#263) run fully: script the child's agents like the parent's —
   `toHaveChildExecutions` / `toHaveHandledError` check how each child ended
   ([below](#child-workflows)).
2. **Side effects outside the container**: code that calls `fetch` directly is blocked like any live
   call and cannot be replaced with `mockService` — put side effects in `@Injectable` services.
3. **The graph is tested by running it**: assembly rules are checked when the test starts; the paths
   a run can take are proven by the runs you script (`toFollowPath`).

## `agboss test` — the project's tests as one envelope (#1625)

`agboss test [<target…>] [--vcr <mode>] [--vcr-node <name>] --json` runs the project's vitest and prints a single `agboss`
envelope (`jq .schema` is `1`) instead of the runner's output, which goes to stderr. A target is a file or a glob, or the name of a
component or workflow (`agboss test billing-agent`) resolved, from the source, to the tests that cover it; a component with no test
is exit 7 (`test.missing`), an unknown name exit 2. `--vcr replay|record|auto|record-stale|update-missing` sets
`AGBOSS_VCR_MODE` for the run and `--vcr-node <name>` sets `AGBOSS_VCR_TARGETS` (#1622); each failure carries the file, the test, the
message and, for a cassette that no longer matches, the lines of its `cassetteDiff`. Exit 0 when everything passes, 7
(`tests.failed`) when anything fails or the run outlasts `--timeout`. `--fuzz` sets `AGBOSS_FUZZ=1`, `--chaos` sets `AGBOSS_CHAOS=1` and `--seed <n>` sets `AGBOSS_FUZZ_SEED` (a whole number from 0), for the suites
that call `fuzzWorkflowPaths` and `verifyCrashRecovery`. Each of those calls appends a summary (the workflows by name, the seed, paths and edges, the violations with
their codes) to the file `AGBOSS_TEST_SUMMARY_FILE` names, and the envelope carries them as `result.fuzz.runs` and `result.chaos.runs`; a violation
is exit 7 even when the suite's own test passed. The same seed gives the same paths. Exit 0 under a flag means that proof was made
and held **for every workflow asked for** that has something to prove (`--chaos` on one with no `Idempotency` seam has not, see below): the named ones, or every workflow of the application when no target was given (its
application must be set, else exit 3 before a test runs). A suite answers for the workflows it ran and for no other; the rest are
proved directly, beside the tests. When the target is a file and its tests make no such proof, the run is exit 7 (`test.unproven`).

### A workflow with no test: `--fuzz` and `--chaos`

`agboss test billing-workflow --fuzz --chaos --json` needs no test file. When no test covers the workflow, or no suite that ran
proved it, the application is loaded in a process of its own and the workflow is proved directly, on the same envelope and exit codes;
`test.missing` stays for every other component, and for a workflow without the flags.

- On the `test` profile, or the one `--profile <list>` names (`test,strict` layers both), with the models scripted; `result.profile` says which. A
  suite may choose its own (`testWith(App, { profile })`, `fuzzWorkflowPaths(App, { profile })`), so with `--profile` every workflow asked for is proved
  directly, whatever the suites proved; without `--fuzz` or `--chaos` the option is the profile of the tests that name none ([A profile in a test](#a-profile-in-a-test)). **Every store the application lists is replaced by the in-memory one before anything
  is constructed**: its `storage`, and each provider that implements an infrastructure contract. ([`testWith`](#stores-in-a-test) replaces the stores too,
  but a test can ask for the listed ones; a proof cannot.)
- A repository of your own on the framework's `SqliteConnection` works: a workflow that reaches one runs on a SQLite database in memory,
  a new one for each run, which the instances of a recovery share; the application's file is never opened. It has the tables a component
  makes when it is constructed (`connection.ensureSchema(…)`, `connection.startupWork(…)`), as at every start. A migration run outside the
  application (a script, a CLI) does not run there: the error `no such table` says so, and the workflow needs a test of its own.
- Refused before the start, by name: a workflow that reaches a component on the connection of a store package (`PostgresConnection`,
  `MongoConnection`, `RedisConnection`, one of your own that reads the storage's settings) or one that injects a store by its own class
  or behind a token of your own,
  and a child with `ChildPlacement.IsolatedWorker`. The application's other workflows are proved, and never construct that component.
- `--fuzz` is `fuzzWorkflowPaths` on that one workflow.
- `--chaos` is `verifyCrashRecovery` on each of its starts: a generated input, generated answers of its agents and model routers, and
  **the actions' and code routers' own code**, which holds the `Idempotency` seams. An action that needs what a test would mock (a
  provider's client) fails the run, and that is a failure in `result.failures` named `billing-workflow --chaos`: write the test.
- A `FileDto` it generates is one the agents on the way take, as under `--fuzz`; the built-in redactor and transcriber answer with no model.
- One path per start, out of every loop and never down an error path; `--seed` picks another. A workflow no component of which
  injects `Idempotency` has **nothing to verify**: its run has `nothingToVerify: true`, a warning names it, and it is neither held nor a
  failure, so a run of such workflows alone is exit 0. One that has a seam the run did not reach is `chaos.no-idempotency-seams`, exit 7:
  take another path with `--seed`, or write the test. A seam inside a tool is not reached, since the agent's turn is generated.

**The process is sealed**, since `--chaos` runs your actions' own code, unmocked; the command says so before it starts and in `warnings`.

| What the code does | What happens |
| --- | --- |
| Calls `fetch` or `node:http` | refused as in a test, and a failure `test.live-call-blocked` that names the host, even when the code swallows the error |
| Opens a connection (TCP, TLS, HTTP/2, UDP, a local socket), looks up a name, listens on a port | the same, as `proof.sealed` |
| Starts a process or a worker thread, signals another process, gives the module loader's thread code (`module.register`), writes a trace file (`node:trace_events`) | the same, as `proof.sealed`; of a command only the program is named |
| Opens a `node:sqlite` file, in the temporary folder too | the same, as `proof.sealed`; only `:memory:` opens |
| Writes a file | allowed in the temporary folder of the run, which is removed; elsewhere the call fails with Node's `ERR_ACCESS_DENIED`, and is a failure `proof.sealed` that names the file, even when the code swallows the error |
| Reads a file | allowed, everywhere |
| Reads an environment variable | it sees `PATH`, the language, the time zone and a few more harmless ones; never a credential of your shell, nor the project's `.env`, unless the project's code loads it (`dotenv/config`, `process.loadEnvFile`): an error of yours that quotes such a value is then in the output. `HOME` is an empty folder. A variable the application requires is set with `configureEnv` in the `test` profile |
| Loads a native addon | refused by Node (`ERR_DLOPEN_DISABLED`), and a failure `proof.sealed`; while the application's module loads there is no proof at all, exit 7. Write a test of such a workflow |

What was refused is named first. A violation of the same run may be its consequence (an action that gives up when it cannot write
never reaches its seam): deal with the refusal, not with the workflow.

The seal keeps ordinary code in. It is no sandbox for code that means to get out: such code can read your files and reach Node's
internals, so run the proofs only on a project whose code you would run anyway.

## VCR — recorded runs

Instead of scripts, a test can answer from a **cassette**: recorded once with the real models, then
replayed in every later run — in milliseconds, without a key or network.

<!-- snippet-context
import { ChatWorkflowFinish, ChatWorkflowStart, GreenhouseJobs, JobScout, JobScoutApplication, MainRouter, OrderBook, OrderStatus, Reviewer, SaveShortlist, Scout, Shortlist, ShortlistServer, Writer } from "./job-scout.js";
-->

```ts
import { expect } from "vitest";
import { VcrMode, testWith } from "@agboss/core/testing";

const test = testWith(JobScoutApplication, {
  vcr: {
    cassetteName: "onboarding", // __snapshots__/onboarding.cassette.json
    mode: process.env.CI ? VcrMode.Replay : VcrMode.Auto, // the default already
  },
});

test("the scout answers a first message", async ({ app }) => {
  const result = await app.execute(ChatWorkflowStart, { text: "Hi, I'm looking for a job" });
  expect(result).toFinishWith(ChatWorkflowFinish);
});
```

1. **Recording** (first run, with a model key): every model call — agents, judges, compaction,
   routers, guardrails, decision judges — goes to the real model and is written to
   `<dir>/<cassetteName>.cassette.json` (`dir` defaults to `__snapshots__` next to the test file).
   Commit the cassette. On a project's first day nothing else is set up: a recording reads the keys of the
   project's `.env` (in the working directory) that the process does not set, and may reach the hosts of
   the application's `@ModelProvider`s — a tool's or an MCP server's host stays blocked; a replay and every
   run under `CI` read no file and open no host. A transport `@ModelProvider` ([Model providers](Model-providers),
   #385) records like an HTTP one, with no key when it needs none (#439): the recording builds the
   providers as `createApp` does — the transport created by the test app's container on its first
   call, its `onInit` → `onStart` first — so an offline project records its cassettes at $0.
2. **Replay** (CI and later runs): answers come from the cassette. A call is matched by the model,
   the bound tools and every message; a request the cassette does not hold — a changed prompt, a new
   tool — fails with `CassetteMissingError` (`test.cassette-missing`): re-record it. A replay never
   creates a provider, a transport one included.

Modes: `VcrMode.Auto` (default outside CI) records a missing cassette and replays an existing one;
`VcrMode.Record` always calls the models and rewrites the file; `VcrMode.Replay` (default under `CI`)
only replays and fails without a cassette; `VcrMode.RecordStale` replays and records anew only the
stale components (below). The process variable `AGBOSS_VCR_MODE` — a member's value — overrides
every test's own `mode` for one run: `AGBOSS_VCR_MODE=record-stale npm test`;
`VcrMode.UpdateMissing` (`update-missing`) and `vcr.targets` are below (#1622).

Under `CI` no test records against real models (#839, fail closed): a mode that would — `Record`,
`RecordStale`, or `Auto` with no cassette, whether `vcr.mode` or `AGBOSS_VCR_MODE` set it — fails
the test app's start with `[vcr.record-in-ci]` (a `TestSetupError` naming where the mode came from,
`CI` and the remedy), before any model is asked. Record without `CI` and commit the cassette; a CI
job that records on purpose sets `AGBOSS_VCR_RECORD_IN_CI=1` (or `true` — any other value is no
opt-in).

### Selective updates — `UpdateMissing` and `targets` (#1622)

`RecordStale` rewrites the file from what one run visited, so `vitest -t "one test"` would drop the
recordings of the other tests that share the cassette. Two ways re-record less:

- **`VcrMode.UpdateMissing`** (`AGBOSS_VCR_MODE=update-missing`): every recording of a component that
  did not change is replayed at `$0`, every recording the run does not visit stays in the file, and
  the real model is called only for a request the cassette has none for. A component that changed since it
  was recorded is a `StaleCassetteError` — never recorded over its other recordings, so a cassette
  `agboss gate check --cassettes` reads never mixes two prompts — unless it is a target (below). No cassette
  yet: everything is recorded.
- **`vcr: { cassetteName, targets: [RefundAgent] }`** or `AGBOSS_VCR_TARGETS=refund-agent,triage-router`
  (the component classes or their kebab-case names; the two add up): only these components' calls are recorded
  anew — their old recordings are replaced, their hashes changed or not — and every other component replays at
  `$0`. Targets turn a mode that only replays (`Replay`, `Auto`) into `RecordStale`; `AGBOSS_VCR_MODE=replay` with
  targets contradicts itself (`[vcr.targets-with-replay]`); a name the application has no model component of is
  `[vcr.unknown-target]`, listing the known ones.

Both record against real models, so under `CI` they are refused like every recording (`[vcr.record-in-ci]`) unless
`AGBOSS_VCR_RECORD_IN_CI=1`.

### Parallel branches and readable misses (#1622)

A cassette is written in a canonical order — by component key, kind and request — never in the order calls arrived
in, so `.inParallel(…)` and `.forEachItem(…)` branches that finish in another order change no byte of the file
(equal requests keep their order: the n-th recording of a request is the n-th call's), and replay matches by request,
whichever branch asks first (`TestConcurrency.Sequential`, `Real` or `inOrder(…)`).

Beside its opaque request hash an interaction keeps `requestSummary` (optional: a version 2 cassette recorded
before it replays unchanged): the model, the bound tools' names, every message's role and text — a file part as
`{ type: "agboss_part", kind, mediaType, sha256 }`, never its bytes —, a router's instructions and input, a
judge's questions, an embeddings batch's texts cut to 160 characters. It is never matched on. When a replay misses,
`CassetteMissingError` (and `StaleCassetteError`) carries `cassetteDiff` — JSON-serializable: the cassette `file`, the
`key`, the `kind`, how many interactions it holds for that key, the `closestMatchIndex` and the `differences`
(`{ path, recorded, actual }`: `model`, `tools`, `messages[1].content`) — and its message prints the closest recording
and up to 12 differences, each value cut to 400 characters:

```text
cassette.json has no recording of this agent:refund-agent request (1 recorded for agent:refund-agent: a prompt, tool or input changed) — …
  closest recording: interactions[0] of agent:refund-agent
  messages[1].content: recorded "Refund order 42" → now "Refund order 43"
```

### Stale cassettes (#395)

A cassette (version 2) keeps, with every recorded call, the component that made it and that
component's `promptHash` / `schemaHash` — the join keys of `agboss describe --json` (an agent's
instructions and its input / output DTOs, a model router's prompt and routes). A replay checks them
against the application before it answers a component:

- the component's prompt or schema changed since it was recorded, or the application no longer has
  it → `StaleCassetteError` (`vcr.stale-cassette`; `file`, `component`, `changes` —
  `CassetteChange.Prompt` / `Schema` / `Removed`), its message naming the fix;
- the fix is never a hand edit: `AGBOSS_VCR_MODE=record-stale npm test` re-records the stale
  components' calls (a model key needed for those only), keeps every other recording as it is, and
  writes the cassette again — review the new answers in its diff, then run the evals: they are new
  model behaviour;
- `agboss gate check` finds the same without running a test, where `gates.yaml` declares
  `cassettes: {}` — every `*.cassette.json` under the working directory (`node_modules`, `dist`,
  `.agboss` skipped), `[vcr.stale-cassette]` per stale component, exit 7 ([CLI](CLI#run-inspect-evaluate)).

Every component that calls a model has its join keys (#395 PR 5b; `modelComponents` of `agboss
describe --json`), so each is checked the same way: a model judge by the `reply` it judges (its
questions are its code's — a change of them is a request that no longer matches,
`CassetteMissingError`), a model guardrail by its question, a model arbiter by its prompt and
criteria, a compaction that writes summaries by its prompt and strategy, a model reply interpreter
by its instructions and answer, a PII policy that detects with a model by the kinds it asks for. A
component decided by code calls no model and is never in a cassette. A **version 1** cassette (recorded before #395, no
hashes) is no longer read: a replay fails with `CassetteMissingError` and `agboss gate check <trigger>`
(with `cassettes: {}` in `gates.yaml`) lists it as unreadable — re-record it with `AGBOSS_VCR_MODE=record npm test`. A recorded reply keeps its unparsable tool calls
(`invalid_tool_calls`) too.

## Files — `mockModel(FileTranscriber)`, `mockModel(FileRedactor)` (#899)

An agent that reads files makes its model calls as ever: `mockModel(Agent)`'s `requests[i].parts` lists each
file part as `{ kind, mediaType, filename?, sizeBytes, sha256 }` — never its bytes. The built-in transcriber
and redactor run on a model of their own, scripted as `mockModel(FileTranscriber)` (a text) and
`mockModel(FileRedactor)` (the regions as JSON, `{"regions":[{"target":"card-number","x":0.1,"y":0.2,"w":0.3,"h":0.1}]}`);
a project's own `FileRedactor` is listed in `providers` and runs as written. A cassette hashes a part as
`{ kind, mediaType, sha256 }` and keeps no bytes. See [Files for models](Files-for-models).
