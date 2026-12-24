# Tools

A tool is a `@Tool` class in its workflow's `tools/` folder — see [Components](Components) for the
pattern (constructor dependencies, an `execute` method, tests with `new`).

<!-- snippet-context
import { InjectionToken } from "@agboss/core";
interface IssuesApi { search(query: string, signal: AbortSignal): Promise<IssueList> }
const ISSUES_API = new InjectionToken<IssuesApi>("ISSUES_API");
-->

```ts
import { ExecutionContext, Tool } from "@agboss/core";
import { List, Text } from "@agboss/core/dto";
import { seconds } from "@agboss/core/units";

export class Issue {
  @Text() title!: string;
  @Text() url!: string;
}

export class IssueQuery {
  @Text({ prompt: "words to search the issues for" })
  query!: string;
}

export class IssueList {
  @List(Issue)
  issues!: Issue[];
}

@Tool({
  name: "search-issues-tool",
  description: "Search the team's issues",
  effect: "read-only",
  input: IssueQuery,
  output: IssueList,
  timeout: seconds(10), // with units — there is no timeoutMs
  deps: [ExecutionContext, ISSUES_API],
})
export class SearchIssues {
  constructor(
    private readonly executionContext: ExecutionContext,
    private readonly issuesApi: IssuesApi,
  ) {}

  execute({ query }: IssueQuery): Promise<IssueList> {
    return this.issuesApi.search(query, this.executionContext.signal);
  }
}
```

Input and output are DTO classes ([Components → DTOs](Components#dtos)); the model sees the input DTO's
JSON Schema, with each field's `prompt` as its description.

## Contract

| Step of `tool.invoke(raw)`                                | On failure                                                                                                                                                           |
| --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| input validated against the input DTO                     | `error: invalid input: <path>: <issue>` (`jobs[2].url`) — `execute` is not called                                                                                    |
| run is not started if the run is already cancelled        | `error: <abort reason>`                                                                                                                                              |
| `execute` under its `timeout` and the run's `AbortSignal` | `error: timed out after 10 s` / `error: <message>`                                                                                                                   |
| output validated against the output DTO                   | `error: invalid output: …` — a contract bug of the tool; an agent's model does not read it: the tool has run, so its answer is [withheld](Core-PII-Policies) (#1763) |

Results are values — `{ kind: "ok", value, guide? } | { kind: "refused", reason, guide? } |
{ kind: "error", message }` — never exceptions: the model sees `Tool error: …` and can recover.

### After a tool has run

A tool that has run may have made a payment, so its model must never read an error that invites the same call again (#1763). The ways out, and
what the model reads:

| What happens after the tool has run                                              | What the model reads, and why                                                                                                    |
| -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| a file over the inline cap with no file store, or one that is not what its digest says | the answer is [withheld](Core-PII-Policies): the tool HAS run, do not call it again                                              |
| an output that does not fit its DTO                                              | withheld                                                                                                                         |
| an output that throws while it is read                                           | withheld                                                                                                                         |
| an `@AfterTool` / `afterAnyTool` hook that throws, or gives no output of the tool | withheld |
| an MCP server's answer that does not fit its declared output                     | a tool error, thrown inside your own tool; its text says that the server's tool has run and must not be called again             |
| an MCP call that failed                                                          | a tool error; its text says that it [may have run](Mcp) (#1619)                                                                  |
| the tool's own code throws                                                       | a tool error with its message: only the tool knows how far it got                                                                |
| the tool gives `ToolRefusal`                                                     | `Tool refused the call: …`, the tool's own business answer                                                                       |
| the tool's `timeout` passes                                                      | a tool error; its text says that the tool may have run and must not be called again before its effect is checked                 |
| a `block` rule finds a value in the answer, or an input guardrail blocks its files | a tool error; its text says that the tool HAS run and must not be called again, never what a `block` rule found; a guardrail's own refusal text is passed on                        |
| a cancel, a limit, a hold, a lost lease, a reranking that must not be skipped    | nothing: the step ends                                                                                                           |

An `@AfterToolError` / `afterAnyToolError` hook may replace the text of a tool error: keep in it that the tool has run, or may have run. These texts are requests to the model, not locks: a tool that pays makes its call through [`Idempotency`](Several-instances).

## Refusals and guides

A tool may **decline** a call — a business answer, never its failure (#1527): `execute` returns or
throws `ToolRefusal.of({ reason, guide? })`. The model reads `Tool refused the call: <reason>`, the call's
record is `ToolCallStatus.Refused`, and `guide` — the developer's own advice — reaches the model as a
trusted reminder. A valid output may carry advice too: `withToolGuide(output, guide)` rides on the DTO
under a non-enumerable symbol that the framework takes off before the output is validated, so every
reader of the output — a caller, a record, a judge, an `@AfterTool` hook — sees the pure DTO.

```ts file=src/files/shell.tool.ts
import { Tool, ToolRefusal, withToolGuide } from "@agboss/core";
import { Text } from "@agboss/core/dto";

export class ShellCommandDto {
  @Text({ prompt: "a shell command" })
  command!: string;
}

export class ShellOutputDto {
  @Text({ prompt: "what it printed" })
  stdout!: string;
}

@Tool({
  name: "shell-tool",
  description: "Runs a shell command",
  effect: "read-only",
  input: ShellCommandDto,
  output: ShellOutputDto,
})
export class ShellTool {
  execute({ command }: ShellCommandDto): ShellOutputDto | ToolRefusal {
    if (command.startsWith("cat ")) return ToolRefusal.of({ reason: "file read", guide: "Use read-file-tool" });
    if (command.startsWith("rm ")) throw ToolRefusal.of({ reason: "deleting is not allowed" });
    const output = Object.assign(new ShellOutputDto(), { stdout: `ran ${command}` });
    return command.startsWith("tail ") ? withToolGuide(output, "Logs rotate hourly.") : output;
  }
}
```

**What the model reads.** A guide is never a hidden default: nothing changes in a loop where no tool
and no interceptor gives one. The move that brings a run's first guide mints its token (64 bits, from
the application's `IdGenerator` — random in production, sequential under `testWith` and an eval
attempt, so a replay reads the same bytes; kept in the loop's checkpoint) and the system prompt
announces it from then on; each guide is read exactly once, after its call's result, as
`<system-reminder token="…">…</system-reminder>`, and every tool result from that move on is framed as
data — `<tool-data origin="tool:shell-tool" status="refused">…</tool-data>` (`mcp:` / `a2a:` when an
`McpError` / `A2AError` is behind a failure). Inside any tool data — a result, an error, an interceptor's
`reply`, a guide — the frame tags `<system-reminder`, `<tool-data` and their closings are always
neutralized (`<` → `&lt;`), so a server's payload can open no reminder and close no frame. A guide is
bounded by the tool's `maxResultSize` and masked by the PII policies like every text its model reads;
a result the PII policies refuse keeps no guide. Wiki → [Guards](Guards#trusted-guidance-and-tool-data).

`execute` gets only its input (#280 — there is no `ToolContext`). The execution it runs in comes through
the constructor: `deps: [ExecutionContext]` gives `executionId`, `threadId`, `ownerId`, `signal`,
`workflow` and the call's `step` (`callId`, `idempotencyKey`, …)
([Context and Authorization](Context-And-Authorization)). A tool's model spend through
`DecisionModel` is recorded as the tool's; what it pays a service that is not a model it records
with `deps: [SpendRecorder]` — `this.spendRecorder.record({ service, cost: usd(…) })`, counted in
the money limits ([FinOps](FinOps)).

## Effect

Every `@Tool` says what a repeat of its call does — the one required option `effect` (#1459):

- `effect: "read-only"` — it changes nothing outside the run. Only such tools may be called by an agent
  of a direct-reply A2A skill (`[a2a.message-skill-tool]`), and `agboss check` refuses it over a service
  that writes (`[effect.read-only-reaches-write]`). Over a mixed `@McpServer` (`toolEffects` naming at
  least one `"reads"` tool), a `read-only` step may call literal `"reads"` tools (`this.mcp.call("read_note", …)`);
  a writing tool, a computed tool name or a leaked `this.mcp` reference fails closed with
  `[effect.read-only-reaches-write]`, and the run-time guard refuses a writing tool call before the server runs.
- `effect: "idempotent"` — every write goes through `Idempotency` (`runOnce`, `sendOnce`) or a mesh
  `@A2AAgent`, so a takeover or a timeout that runs the call again repeats nothing
  (`[effect.idempotent-unprotected]` when it reaches none of them). A `FencedEffectRepository` protects the
  step's own database writes (`writes-db`, `writes-idempotent`), never a call that leaves the system:
  next to a `writes-external` service it is not enough — that call needs `Idempotency.sendOnce` or a mesh peer.
- `effect: "at-least-once", reason: "a duplicate notice is acceptable"` — the call may repeat and its
  author accepts it, in words `agboss describe` prints; a blank reason is `[effect.reason-required]`.

A tool that says nothing is `[effect.undeclared]`, and `@Tool({ readOnly })` of 0.1.1 is gone. `agboss generate openapi`
writes tools in exactly these three shapes: one per HTTP method, over a port split by what the method does
([CLI](CLI#create-and-generate-angular-like)) — a bare `POST` is `at-least-once` with its reason, never `idempotent`. The
same option, with the same three values, is on `@Action`. The client it writes reads its base URL from `<NAME>_BASE_URL`, bounds every call with
`AbortSignal.timeout`, authenticates per operation (a bearer, basic or `apiKey` secret, an OAuth 2 client-credentials token it fetches and
caches, or the token a `<Name>ApiTokenPort` the project implements gives) and is kept in step with its document by `--sync` (#1625).

### What a service says it does

A tool's statement is checked against what it reaches through `deps` (#1459). That needs one
statement about each client, made once, where the client is held — on the service, on the abstract
port, on the `InjectionToken`, on the MCP server and on the A2A agent. `check` takes it on trust;
everything above it is checked:

```ts
import { Injectable, InjectionToken, Port, Tool } from "@agboss/core";
import { Text } from "@agboss/core/dto";

class MailQueryDto {
  @Text({ prompt: "the address" })
  address!: string;
}

class MailAnswerDto {
  @Text({ prompt: "what was found" })
  found!: string;
}

/** A client of a mail API: one statement, for every tool that holds it. */
@Injectable({ effect: "writes-external" })
export class MailClient {
  send(address: string): Promise<string> {
    return Promise.resolve(`sent to ${address}`);
  }
}

/** The reading half of an API and its writing half are two ports of one class. */
@Port({ effect: "reads" })
export abstract class MailLookup {
  abstract find(address: string): Promise<string>;
}

@Port({ effect: "writes-external" })
export abstract class MailSender {
  abstract send(address: string): Promise<string>;
}

@Injectable({ effect: "writes-external", injectAs: [MailLookup, MailSender] })
export class MailDesk implements MailLookup, MailSender {
  find(address: string): Promise<string> {
    return Promise.resolve(`found ${address}`);
  }
  send(address: string): Promise<string> {
    return Promise.resolve(`sent to ${address}`);
  }
}

/** A client held in a token says what it does, or the token holds pure data. */
export const SENDER = new InjectionToken<{ send(address: string): Promise<string> }>("sender", {
  effect: "writes-external",
});

/** Reads only: it injects the reading port, so it passes `agboss check`; `MailSender` would not. */
@Tool({
  name: "find-mail-tool",
  description: "Looks an address up",
  effect: "read-only",
  input: MailQueryDto,
  output: MailAnswerDto,
  deps: [MailLookup],
})
export class FindMailTool {
  constructor(private readonly lookup: MailLookup) {}

  async execute({ address }: MailQueryDto): Promise<MailAnswerDto> {
    return { found: await this.lookup.find(address) };
  }
}
```

- `effect` on a service, port, token, `@McpServer` (with `toolEffects` for the tools that differ) or
  `@A2AAgent` is one of `"pure"`, `"reads"`, `"writes-idempotent"` (with a `reason`, printed by
  `agboss describe`: an SQL `UPSERT`, an HTTP `PUT` or a call with the client's own key),
  `"writes-db"` (the application's own database, inside `Idempotency.runOnce`) or
  `"writes-external"` (a call that does something, inside `Idempotency.sendOnce`).
- An implementation says at least what each port it serves says (`[effect.port-incompatible]`). A
  tool that injects a port is checked against the port's statement alone.
- A `writes-idempotent` facade that fences its own writes through `Idempotency` (`deps: [Idempotency, …]`)
  — or an abstract `@Port({ effect: "writes-idempotent", reason, fenced: true })` (`fenced` is valid only
  with `writes-idempotent`, `[effect.invalid]` otherwise; every bound implementer must reach `Idempotency`,
  `[effect.port-incompatible]`) — is **self-fenced**: an `idempotent` step calls it directly in `execute()`
  (never inside `runOnce`, `sendOnce`, `fenced`, `reconcile`, `poll` or `isDefiniteFailure`), and
  `agboss check` walks the service's own public methods so its writes sit inside `runOnce`, `sendOnce` or
  `fenced`. A leaf `writes-idempotent` service or port without `Idempotency` / `fenced: true` still runs
  inside `Idempotency.fenced` or `runOnce`.
- A service that holds a client must say so: `[effect.service-undeclared]` when its constructor or
  `deps` reach a port, a token, a third-party client or a framework token that does I/O, or its code
  or a helper module it imports uses `fetch`, `process.env` and the like, or loads a runtime
  import outside `@agboss/*` and the pure Node modules. A service that touches nothing says nothing.
- A tool or an action that does I/O itself (`fetch`, `node:http`, a file write, a child process),
  or through a helper module, is `[effect.ambient-io]` unless it carries
  `@AllowAmbientEffects({ reason })` — a reason that is never empty and is printed by
  `agboss describe`. The hatch exempts nothing from declaring `effect`.
- A component that is read-only by kind — a router, a judge, a guardrail, a `@ToolApproval` or
  `@ExternalTask` and its async hooks — injects nothing that writes (`[effect.read-only-kind]`).
- In an `idempotent` tool or action a write goes through `Idempotency` callback of its kind: a
  `writes-db` call inside `runOnce`, a `writes-external` call inside `sendOnce`'s `send`, a leaf
  `writes-idempotent` call inside `fenced` or `runOnce`, and a self-fenced `writes-idempotent` facade
  directly in `execute()`; anything else (including a computed or writing `@McpServer` tool call outside
  its scope) is `[effect.unprotected-write]`.
- The same rule holds at run time ([ADR-0041](ADR-0041-A-write-is-checked-twice)) for both `idempotent`
  and `read-only` steps: the container hands a class a service that says what it does behind a guard, and
  a call an `idempotent` step makes outside the callback of its kind — a second external call in one
  `sendOnce`, or any write in a `read-only` step — throws `IdempotencyError.UnprotectedWrite` before the
  service runs. `Idempotency.fenced(name, fn)` is the lightweight fence for a leaf `writes-idempotent`
  write; an `at-least-once` step is not wrapped.

## `simulate(input)`: what a dry run answers (#1620)

A `@Tool` or `@Action` that is not `"read-only"` may declare `simulate(input)` beside `execute`: what a dry run
([`app.simulate`](App), [ADR-0046](ADR-0046-Dry-run-intercepts-writes-at-the-effect-and-idempotency-seams)) answers
instead of `execute`. It may read live (`"reads"` services) and must write nothing: `agboss check` reports a write
in it as `[effect.simulate-writes]`, the runtime refuses it under the step's read-only guard, and its result is checked
against `output`. A `"read-only"` step runs live in a dry run, so a `simulate()` on it is `[effect.simulate-on-read-only]`.
`Idempotency.runOnce`, `sendOnce` and `fenced` take the same `simulate` callback.

## Names

A tool's `name` is what the model calls (#268 AC9, #1343a): letters, digits, `_` and `-`, at most 64
characters (`[tool.name-invalid]`, `[tool.name-too-long]`); no `-tool` suffix is needed (`search-issues`,
`search_issues`). A knowledge base has no tool of its own: a `@Tool` injects the `@Rag` (`deps: [JobsRag]`)
and calls `search(query)`, with the ready-made `RagQueryDto` / `RagSearchResultsDto` ([Knowledge bases](Knowledge-bases)).
The tools an MCP server offers keep the server's own names (`read_text_file`, declared in
`@McpServer({ tools })`) — a model never sees them, only the `@Tool` calling them. Every name a
model sees — the framework's answer tools (`answer-<dto>`) too — fits what the providers accept
(OpenAI, Anthropic, Gemini): `[a-zA-Z0-9_-]`, at most 64 characters (`[tool.name-too-long]`,
`[tool.name-invalid]`), and is unique over the agent's tools (`[tool.duplicate-name]`). All found at
assembly, at once, before any model call.

## Timeouts

A call runs under its tool's `timeout` — a value with units, `timeout: seconds(10)` (`@agboss/core/units`;
default 30 s); a bare number does not compile and there is no `timeoutMs` (#268 AC11). The timer runs
on the application's `Clock`, so a test's `clock.advance(…)` moves it.

## Result size

What a model reads of one tool result is bounded (#336), so one huge page or JSON cannot overflow the
model's context on the next turn of the loop: `maxResultSize`, in bytes of the UTF-8 text the model
reads, given with `kilobytes()` (`@agboss/core/units`, 1 KB = 1,024 bytes). The tool's own wins; else
`defaults.tools.maxResultSize` of its workflow, else of its application
([Configuration → `defaults.tools`](Configuration#defaultstools)); nothing set → 128 KB.

<!-- snippet-context
import { Injectable } from "@agboss/core";
import { Text } from "@agboss/core/dto";
@Injectable()
export class PageReader {
  textOf(url: string): Promise<string> {
    return Promise.resolve(url);
  }
}
export class PageQuery {
  @Text() url!: string;
}
export class PageContent {
  @Text() text!: string;
}
-->

```ts
// tools/fetch-page.tool.ts — a tool whose pages may be long sets its own
import { Tool } from "@agboss/core";
import { kilobytes, seconds } from "@agboss/core/units";

@Tool({
  name: "fetch-page-tool",
  description: "Fetches a web page as text",
  effect: "read-only",
  input: PageQuery,
  output: PageContent,
  timeout: seconds(10),
  maxResultSize: kilobytes(256),
  deps: [PageReader],
})
export class FetchPageTool {
  constructor(private readonly pageReader: PageReader) {}

  async execute({ url }: PageQuery): Promise<PageContent> {
    return { text: await this.pageReader.textOf(url) };
  }
}
```

- The bound applies to the **rendered** result — the JSON of the output DTO, or `Tool error: …` for a
  failed call — of a `@Tool` and a knowledge base's `search-<rag>-tool` alike. Over
  it, the text is cut at the last whitespace (space, tab, line break) within the final 256 bytes it
  keeps, else at the bound, never inside a character, and ends with
  `\n[result truncated: 1,048,587 bytes, the first 262,144 kept]` — a framework text the model reads,
  part of every workflow's `configHash`. The result stays useful; it is never turned into an error.
- It is cut **before** PII masking: the policies read only the kept part, the marker follows it in
  what the model reads and in the checkpoint.
- A knowledge base listed in an agent's `rag` is bounded the same way: each knowledge base's block in the
  agent's input message by the agent's `maxResultSize` (its workflow's `defaults.tools`, else 128 KB).
- `onToolEnd` carries `isResultTruncated` (`update` then ends with the marker,
  [Observability](Observability)); `agboss describe` prints each tool's bound and where it came from
  — `maxResultSize 64 KB (desk-application)`, `256 KB (own)`, `128 KB (built-in)` — and
  `describe --json` has it in bytes: `schemas.tools[name].maxResultSize` and each agent's
  `maxResultSize` (its context blocks and the tools without their own).
- A bound that is not a whole number of bytes from 1 (`kilobytes(0)`, `kilobytes(0.1)`) fails
  assembly with `[tools.max-result-size-invalid]`, naming the tool or the workflow, all at once.
- `testUnit(…).run` returns the tool's full output — the bound is what a model reads, not what a
  tool returns.

## Library and workflow tools

A tool lives in its workflow's `tools/` folder (the framework ships none). There is no central
registry: an agent's `tools: [SearchIssues]` **is** the registration.

## MCP

A server declares the tools it offers that the workflow uses (`@McpServer({ tools })`, `extends McpServerClient`);
a `@Tool` lists the server class in its `deps` and calls it in `execute` — see
[Components → MCP](Components#mcp). Secrets are `defineEnv` references in the config, never values.
A server tool that answers with plain text declares `output: PlainTextDto` (`@agboss/core/dto`, the one
field `text`) — the server's text arrives as `{ text }`; `agboss g mcp` writes that by default.

## Agents with tools

<!-- snippet-context
import { Agent } from "@agboss/core";
declare class GreenhouseJobs { execute(input: object): Promise<object> }
-->

```ts
// agents/scout.agent.ts — the workflow sets defaults.tools.maxToolCalls; an agent may override it
@Agent({
  name: "scout",
  description: "Finds jobs",
  prompt: "./scout.prompt.md",
  model: "moonshotai/kimi-k2.6",
  tools: [GreenhouseJobs],
  executionLimits: { maxToolCalls: 4 },
})
export class Scout {}
```

- `tools` lists classes — a missing or not-imported tool does not compile; at startup names are
  re-checked against the registry (`ConfigError.Component`).
- The agent runs the framework's own loop ([Agents](Agents)): usage recorded per model call, the
  execution's budgets checked before each call (one exhausted → `LimitError.Budget`), `maxToolCalls` → `agents.<name>.limits.toolCalls` (default 20) **fails
  the run** with `LimitError`; the loop's spend still reaches the budgets' counters.
- Each call runs as its own task with its own signal; parallel calls of one turn run concurrently.
  In the call, `executionContext.signal` is the call's (#280 S45): the execution's signal (cancel
  included) combined with a timer of the tool's `timeout` (default 30 s), cleared when the call ends — so
  `fetch(url, { signal: this.executionContext.signal })` stops on a cancel and on the call's own
  timeout, while the execution goes on (the model reads `Tool error: timed out after 10 s: it may have run, …`).
- `executionContext.step.callId` is the call's id — the same when a call interrupted by a crash
  runs again — and `executionContext.step.idempotencyKey`
  (`${executionId}:${nodeId}:${visitNumber}[:${itemIndex}]:${callId}`) the key a tool with side
  effects **must** pass to the external service. The key is unique per call (#335): a call the model
  gave no id gets one from its run, visit, turn and position, and an id the provider repeats within
  one move gets its position (`call_0:0`, `call_0:1`) — so two calls of one tool never share a key,
  and a recovered step replays the same ids.
- An instance that loses the tree's lease mid-loop — taken by another instance, or its lease store
  silent until the lease ran out — aborts `executionContext.signal` with `ExecutionLeaseLostError`
  and starts no further model or tool call
  ([Several instances → The execution lease](Several-instances#the-execution-lease)).
- Tool errors do not fail the run: the model reads `Tool error: …` and continues.

## Tool interceptors

A `@ToolInterceptor` (#384) wraps an agent's calls to its own `@Tool`s — a check
of the arguments against the tenant, an audit, a rewrite of a result — without touching the tools.
Its class has `@BeforeTool(Tool)` / `@AfterTool(Tool)` methods (the target-bound hooks, below),
plain `beforeAnyTool(call)` / `afterAnyTool(call)` methods for every tool, or both kinds. A class
with none is `[tool-interceptor.missing-handler]` at assembly; its `name` is optional (kebab-case,
the class name by default); its `deps` are injected by the container like any component's.

<!-- snippet-context
import { TenantContext } from "@agboss/core";
import { List, Text } from "@agboss/core/dto";
export class JobScoutTenantContext extends TenantContext {
  @List(Text)
  allowedCities!: string[];
}
-->

```ts file=src/scout/tenant-scope.tool-interceptor.ts
import { ToolCallDecision, ToolInterceptor, type ToolCallContext, type ToolCallResultContext } from "@agboss/core";

@ToolInterceptor({
  name: "tenant-scope-tool-interceptor",
  description: "Checks that tool arguments respect the tenant's allowed cities",
  deps: [JobScoutTenantContext],
})
export class TenantScopeToolInterceptor {
  constructor(private readonly jobScoutTenantContext: JobScoutTenantContext) {}

  beforeAnyTool(call: ToolCallContext): ToolCallDecision {
    if (
      typeof call.input === "object" &&
      call.input !== null &&
      "city" in call.input &&
      typeof call.input.city === "string" &&
      !this.jobScoutTenantContext.allowedCities.includes(call.input.city)
    ) {
      return ToolCallDecision.reply(`City "${call.input.city}" is not allowed for this tenant.`);
    }
    return ToolCallDecision.allow();
  }
}

@ToolInterceptor({ name: "result-stamp-tool-interceptor", description: "Marks results as checked" })
export class ResultStampToolInterceptor {
  afterAnyTool(call: ToolCallResultContext): unknown {
    return call.output; // the result the model reads: the tool's, or a replacement of its shape
  }
}
```

**Guides and failures (#1527).** A `before` hook guides a call with `ToolCallDecision.allow({ guide })`
(with `input` too) — kept with the prepared call, so it survives the call's approval pause and a resume
on another instance —, an `after` hook with `withToolGuide(output, guide)`. A call its tool refused or
that failed goes past the `after` hooks to the **error hooks**: `@AfterToolError(Tool)` then
`afterAnyToolError(error)`, inner interceptor first, each reading `ToolErrorContext` — `kind`
(`ToolFailureKind.Refused` / `.Error`), `message` (what the model would read), `isRemote` (an
`McpError` or an `A2AError` behind it) — and returning `{ message, guide? }` (the text the model reads
instead, and a trusted guide) or `ToolCallDecision.block(reason)`, which fails the step; anything else
stops the call.

```ts file=src/files/explain.tool-interceptor.ts
import {
  AfterToolError,
  ToolInterceptor,
  type ToolErrorContext,
  type ToolErrorResult,
} from "@agboss/core";
import { ShellTool } from "./shell.tool.js";

@ToolInterceptor({ name: "explain-tool-interceptor", description: "Explains failures to the model" })
export class ExplainToolInterceptor {
  @AfterToolError(ShellTool)
  explainShell(error: ToolErrorContext): ToolErrorResult {
    return { message: error.message, guide: "Read files with read-file-tool." };
  }

  afterAnyToolError(error: ToolErrorContext): ToolErrorResult {
    return error.isRemote
      ? { message: "the service did not answer", guide: "Answer without it." }
      : { message: error.message };
  }
}
```

**Target-bound hooks.** `@BeforeTool(OrderStatusTool)` decides on that tool's calls with its
validated input DTO in hand, `@AfterTool(OrderStatusTool)` reads or replaces its output (and sees the
input); `@BeforeTool(A, B)` shares one method between tools — it takes the union of their inputs and
may rewrite the input only to what every one of them accepts. The `before` method returns a
`ToolCallDecision` (`ToolCallDecision<OrderLookupDto>` when it rewrites the input); a method taking
no input runs before the arguments are validated, one taking it is skipped for invalid arguments (the
tool answers its own invalid-input error). Which method serves which tool is read from the decorator,
never from a name or an arity. A target that is no tool is `[tool-interceptor.target-not-a-tool]`,
two methods for one tool and phase `[tool-interceptor.duplicate-hook]`, a method named like a hook
that is none (the 0.1.0 `beforeToolCall`) `[tool-interceptor.unknown-hook]`. `ToolCall.typeOf(call)`
gives the tool class of a catch-all's `call`, which also carries `agent` and `callId`.

<!-- snippet-context
declare class CityJobsTool {
  execute(input: { readonly city: string }): { readonly listing: string };
}
-->

```ts file=src/scout/city-jobs.tool-interceptor.ts
import { AfterTool, BeforeTool, ToolCallDecision, ToolInterceptor } from "@agboss/core";

@ToolInterceptor({ name: "city-jobs-tool-interceptor", description: "Normalises a city" })
export class CityJobsToolInterceptor {
  @BeforeTool(CityJobsTool)
  trimCity({ city }: { readonly city: string }): ToolCallDecision<{ readonly city: string }> {
    return ToolCallDecision.allow({ input: { city: city.trim() } }); // validated again, then the tool runs
  }

  @AfterTool(CityJobsTool)
  shorten({ listing }: { readonly listing: string }): { readonly listing: string } {
    return { listing: listing.slice(0, 200) };
  }
}
```

**Levels.** `toolInterceptors: [...]` on `@Application` → `@Workflow` → `@Agent` → `@Tool`:
the lists add up, outer first, each class once. `@Workflow({ excludeToolInterceptors })`
removes an application-level one for the whole workflow. `excludeToolInterceptors: [...]` on an
agent removes one its application or workflow lists; on a tool, one listed above it (by its
application, its workflow or an agent that calls it) — excluding one nothing above lists is
`[tool-interceptor.exclude-not-inherited]`, a class in a list that is not a `@ToolInterceptor` is
`[tool-interceptor.not-an-interceptor]`. A child workflow gets its own workflow's lists over the
application's.

**The before hooks decide**, in list order (outer first; an interceptor's `beforeAnyTool(call)` before its
`@BeforeTool` method); the first decision that is not `allow()` ends the chain:

| Decision                            | The tool           | The step                                                                                                              |
| ----------------------------------- | ------------------ | --------------------------------------------------------------------------------------------------------------------- |
| `ToolCallDecision.allow()`          | runs               | goes on (the next interceptor decides first)                                                                          |
| `ToolCallDecision.allow({ input })` | runs, with `input` | goes on (validated against the tool's input DTO again; the next hooks and the tool get it)                            |
| `ToolCallDecision.reply(message)`   | not called         | goes on: the model reads `message` as the call's text result in its loop and may try again                            |
| `ToolCallDecision.block(reason)`    | not called         | fails at once: `StepError.ToolBlocked` (`step.tool-blocked`, a `StepError`: `agent`, `tool`, `interceptor`, `reason`) |

A decision is built only by its factories (a plain object does not compile); in tests compare it
with `toEqual(ToolCallDecision.reply(message))`. `.onError(StepError.ToolBlocked, …)` (or
`StepError`) right after the agent takes a block; the error carries the loop's spend, so the
record and the ledger keep it.

**The after hooks replace the result**, in reverse order (inner interceptor first; its `@AfterTool`
method, then its `afterAnyTool(call)`), on a successful
call only — a tool error goes to the model as it is. `call.output` is the tool's result (or what an
inner interceptor gave); the value returned is validated against the tool's output DTO before the
next one reads it.

**The order of one call**: the arguments checked against the tool's input → the arguments'
PII block rules → each before hook — the arguments as the tool gets them, PII tokens revealed
(`alice@example.com`, never `<email:7f3a91c2d4e5b608>`; `call.input` is `unknown`: narrow it) → the
approval, when the tool has one (its approver sees the arguments masked, as the hooks left them, and
nothing above is run again on resume) → the tool → each after hook → the
`maxResultSize` cut ([Result size](#result-size)) → the PII policies' masking. A `reply`
message is cut and masked the same way.

**In the call's frame**: an injected `ExecutionContext` reads the tool call — `step.callId`,
`step.idempotencyKey` with the call id, the call's `signal` (the execution's and the tool's
`timeout`). The interceptors themselves have no timer of their own.

**Failures.** A before hook that throws, returns no `ToolCallDecision` or an input its tool does
not take fails the step: `StepError.Agent`, its error as the `cause` (`ScopeServiceDownError`,
`TypeError`, `ValidationError.DtoInvalid`), so `.onError(DomainError, …)` takes it through the cause; the
tool does not run. After the tool has run a failure must not make it run again (#1763): an after or error hook that throws,
or gives no output of the tool, does not fail the step. The answer is [withheld](Core-PII-Policies), the model reads that the tool has run,
and the log has an error `tool.answer-withheld` with the tool, the interceptor and the name of the error. **To refuse a call,
decide before the tool runs**: a before hook with `ToolCallDecision.block(reason)` fails the step with `StepError.ToolBlocked`. An error hook can block too. A hook on a
successful answer can change the answer, not refuse the call: a `ToolCallDecision` it returns is no output of the tool, so the answer is withheld. Code that must
end the run after an answer cancels its thread (`app.cancel(threadId, …)`), from the hook too.

**What is intercepted**: an agent's calls to the project's `@Tool` classes — never
its answer tools, a knowledge base's `search-…-tool`, or a tool called on its own (over MCP,
`connectMcp`).

**Visible**: `agboss describe` prints

```
tool interceptors
  audit-tool-interceptor — before, after · on scout-agent: job-search-tool, ping-tool
  tenant-scope-tool-interceptor — before · on scout-agent: job-search-tool, company-tool, ping-tool
```

(`tool interceptors none` without one), `describe --json` each agent's `toolInterceptors` by tool
(only an agent that has one), and `configHash` covers each interceptor's methods and every chain —
a workflow without one keeps its hash.

**Tests**: on the whole application they run as in production; one on its own with
`testUnit` ([Testing](Testing)):

<!-- snippet-context
import { Tool, ToolCallDecision } from "@agboss/core";
import { Text } from "@agboss/core/dto";
import { testUnit } from "@agboss/core/testing";
import { JobScoutTenantContext, TenantScopeToolInterceptor } from "./src/scout/tenant-scope.tool-interceptor.js";
import { expect, it } from "vitest";
export class CityQuery {
  @Text({ prompt: "the city" })
  city!: string;
}
export class CityJobs {
  @Text({ prompt: "the jobs" })
  listing!: string;
}
@Tool({ name: "city-jobs-tool", description: "Jobs in a city", effect: "read-only", input: CityQuery, output: CityJobs })
export class CityJobsTool {
  execute({ city }: CityQuery): Promise<CityJobs> {
    return Promise.resolve({ listing: `Engineer in ${city}` });
  }
}
-->

```ts
it("a city outside the tenant's goes back to the model", async () => {
  const scope = testUnit(TenantScopeToolInterceptor, {
    tenantContext: JobScoutTenantContext,
    tenant: { tenantId: "acme", allowedCities: ["Haifa"] },
  });

  const { output } = await scope.beforeToolCall(CityJobsTool, { city: "Eilat" });

  expect(output).toEqual(
    ToolCallDecision.reply('City "Eilat" is not allowed for this tenant.'),
  );
});
```

`beforeToolCall(Tool, input)` → `{ output: ToolCallDecision, spend }`, `afterToolCall(Tool, input,
output)` → `{ output, spend }` (validated against the tool's output DTO); each call runs in the frame
of a call to that tool (`step.callId` `test-call`) for the tenant and execution given; a method the
class does not have is a `TestSetupError`, a broken rule a `ConfigError.GraphRules`.

## For the model

`toolDefinitionOf(tool)` describes a tool to the agent's chat model (`bindTools`): name, description
and the JSON Schema of the input; validation, timeout and error mapping stay in `invoke`.

**A tool's own words (#1527).** `parameterPrompts` lays the tool's words over a top-level parameter's
description — a shared input DTO keeps its own `prompt`s, nothing is cloned; a key that is no field of
the input does not compile (`[tool.unknown-parameter-prompt]` for a JavaScript caller or an empty
text). `preferInstead` names sibling tools the model should prefer, each with when — a line after the
description, `Prefer the tool read-file-tool instead when reading a file`; `tool` is a class or a thunk
of one declared below. A sibling an agent that lists the tool does not bind is
`[tool.missing-preferred-tool]` at assembly and in `agboss check` (exit 3). Both are in `configHash`,
the manifest's `<workflow>/tool:<name>` prompt slot and `agboss describe` (`· prefers read-file-tool
when reading a file`); a tool that declares neither changes nothing.

```ts file=src/files/grep.tool.ts
import { Tool } from "@agboss/core";
import { Text } from "@agboss/core/dto";
import { ShellOutputDto, ShellTool } from "./shell.tool.js";

export class GrepQueryDto {
  @Text({ prompt: "a pattern" })
  pattern!: string;
}

@Tool({
  name: "grep-tool",
  description: "Searches the workspace",
  effect: "read-only",
  input: GrepQueryDto,
  output: ShellOutputDto,
  parameterPrompts: { pattern: "an extended regular expression, never a file name" },
  preferInstead: [{ tool: ShellTool, when: "running anything but a search" }],
})
export class GrepTool {
  execute({ pattern }: GrepQueryDto): ShellOutputDto {
    return Object.assign(new ShellOutputDto(), { stdout: `searched ${pattern}` });
  }
}
```

## Isolation and tests

`src/tools` imports only `config`, `finops`, `llm`; the rest of the code imports it only through
`src/tools/index.ts` (ESLint) — inside the framework; tool tests run without network.

Decisions: [ADR-0003](ADR-0003-Typed-tools-and-MCP-facades).

## Who can use which tool

An agent's `tools` lists **class references**, so a missing or not-imported tool is a compile error.
To see it all at once — no API key or network needed:

```bash
npm run describe
```

```
  notes  moonshotai/kimi-k2.6 · reasoning off · history 5 turns + 10 summaries
    · note_search (read, local) ← NOTES_FILE — Find the user's saved notes …
    · note_save (write, local, waits for approval) ← NOTES_FILE — Save a note for the user.
unassigned tools: none
```

## Approval channels

A tool that needs a decision before it runs names its approval: `@Tool({ approval })`. The approval
is a **pause target** (#1307) — the project's class that says what is approved, who may answer and
how long the pause may wait; the **channel** that asks the people is a separate class, listed in
`@Application({ channels })` and found through its target, like services through `deps`. One
instance serves every workflow of the application. `AutoApproveChannel.for(Target)` and
`AutoRejectChannel.for(Target)` are the test channels that decide at once:

<!-- snippet-context
import { inline, Agent, Application, Injectable, Workflow, WorkflowFinish, WorkflowStart, onStart, Ttl } from "@agboss/core";
import { days } from "@agboss/core/units";
import { Integer, Text, WorkflowFinishTextDto, WorkflowStartTextDto } from "@agboss/core/dto";
export class RefundCardInputDto {
  @Text() orderId!: string;
  @Integer({ min: 1 }) amountCents!: number;
}
export class RefundCardOutputDto {
  @Text() status!: string;
}
@Injectable()
export class SlackService {
  post(_channel: string, _text: string, _replyKey: string): Promise<void> {
    return Promise.resolve();
  }
}
// @snippet
@Agent({ name: "refund-agent", description: "Refunds", prompt: inline("Refund."), model: "moonshotai/kimi-k2.6", tools: [RefundCardTool] })
export class RefundAgent {}
@WorkflowStart({ name: "refund-workflow-start", description: "A request", input: WorkflowStartTextDto })
export class RefundWorkflowStart {}
@WorkflowFinish({ name: "refund-workflow-finish", description: "The answer", output: WorkflowFinishTextDto })
export class RefundWorkflowFinish {}
@Workflow({
  name: "refund-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [onStart(RefundWorkflowStart).toAgent(RefundAgent).toFinish(RefundWorkflowFinish)],
  providers: [SlackService],
})
export class RefundWorkflow {}
@Application({
  name: "refund-application",
  version: "1.0.0",
  workflows: [RefundWorkflow],
  channels: [SlackRefundApprovalChannel], // the target's channel: its transport
})
export class RefundApplication {}
-->

```ts file=refunds.ts
import { Channel, ChannelOutcome, ExecutionContext, PauseRespondent, Tool, ToolApproval, type ChannelAsk } from "@agboss/core";
import { hours } from "@agboss/core/units";

// approvals/refund.tool-approval.ts — the target: what it approves, who answers, how long it waits
@ToolApproval({
  name: "refund-tool-approval",
  description: "Approves card refunds",
  respondent: PauseRespondent.Delegate,
  timeout: hours(24),
})
export class RefundToolApproval {}

// channels/slack-refund-approval.channel.ts — the transport that asks the people, listed in the application
@Channel({
  name: "slack-refund-approval-channel",
  description: "Asks a finance manager in Slack",
  target: RefundToolApproval,
  ttl: hours(1),
  deps: [ExecutionContext, SlackService],
})
export class SlackRefundApprovalChannel {
  constructor(
    private readonly executionContext: ExecutionContext,
    private readonly slackService: SlackService,
  ) {}

  async send(ask: ChannelAsk<RefundToolApproval>): Promise<ChannelOutcome<RefundToolApproval>> {
    const cents: number = ask.input.amountCents; // typed by the tool's input DTO
    const tenant = this.executionContext.tenant.tenantId;
    await this.slackService.post("#finance", `Refund ${String(cents)}¢ (${tenant})?`, ask.pauseId);
    return ChannelOutcome.awaitReply();
  }
}

// tools/refund-card.tool.ts — the tool names its approval
@Tool({
  name: "refund-card-tool",
  description: "Refunds a card payment",
  effect: "at-least-once", reason: "the payment service takes the call's idempotency key, so a repeat is one refund",
  input: RefundCardInputDto,
  output: RefundCardOutputDto,
  approval: RefundToolApproval,
})
export class RefundCardTool {
  execute({ orderId }: RefundCardInputDto): Promise<RefundCardOutputDto> {
    return Promise.resolve({ status: `refunded ${orderId}` });
  }
}
```

- **A pause target** (#1307) is what a pause waits under: `@ToolApproval({ name, description,
respondent, timeout, … })` for a tool call's approval (the question is the tool's input, the
  answer `ToolCallApprovalDecisionDto` with `overrideInput?`), `@ExternalTask({ name, description,
input, output, respondent, timeout, … })` for a step's or an agent's question (#659). A
  `@Tool({ approval })` names its approval; an external task is asked by a flow step —
  `.toExternalTask(Task)` ([Pauses](Pauses#a-question-the-workflow-asks-toexternaltasktask-659)) —
  or by an agent that lists it in its `tools` (#712). A `@Tool` naming an external task as its
  `approval` is `[channel.wrong-tool]`. `respondent` and `timeout` are required, no defaults:
  `PauseRespondent.Owner` is answered by the thread's owner, `PauseRespondent.Delegate` by whoever
  the channel's side authenticates. A `channelInterpreter` (a `@ChannelInterpreter` class) reads a
  free-text `app.resume({ pauseId, reply })` into the target's answer; one interpreter class on two
  targets is `[channel.shared-interpreter]` ([Pauses → free text](Pauses#answering-with-free-text-appresume-pauseid-reply--options)).
- **A channel** is the transport: `@Channel({ name, description, target, ttl, timeout?, deps? })`
  names the one target it serves and needs no `extends`. List it in `@Application({ channels })`;
  a channel for no target, or in a workflow's `providers`, fails assembly. A target with no
  channel at all is allowed when its `respondent` is `Owner`: the pause waits for `app.resume`
  (a channel-less pause); a `Delegate` target with no channel is `[channel.missing-for-target]`.
  Several channels for one target need a `@ChannelSelector({ target })` that picks one when the
  pause is made (`[channel.ambiguous-for-target]` without it): the record keeps the channel chosen,
  and a re-entry never asks the selector again. Child workflows' targets count too: they need their
  channels in the parent's application.
- **`send(ask: ChannelAsk<Target>): Promise<ChannelOutcome<Target>>`** is the one method: `ask` is
  `{ pauseId, input, toolCall?, … }` (`input` typed by the target's DTOs — `agboss check`
  generates the table). `ChannelOutcome.awaitReply()` — the call pauses and is saved until the
  reply ([Pauses](Pauses), [Pause seam](Pause-seam)); `ChannelOutcome.decided(decision)` — the
  answer now (a rule such as "up to $50 at once", `AutoApproveChannel.for(Target)`): no pause, the
  decision validated like a reply, its pause record closed at once (`PauseResolution.Decided`). A
  `send` that returns anything else fails the step.
- **Who answers** (#267 PR 2, #1307): the target's `respondent`. A `PauseRespondent.Owner` pause is
  answered with the thread's `ownerId` and its `pauseId` is listed in `result.pending`; a
  `PauseRespondent.Delegate` pause — the reply comes through the channel's own system — is answered
  with `app.resume({ pauseId: ask.pauseId, decision }, { tenantId: "acme", actor: { id: "manager-17" } })`, its id never
  listed (it is the right to answer). The `pauseId` is made once per pause, before the first `send`:
  a retried `send` gets the same one — use it as the idempotency key of the post. Several pauses
  at once, concurrent answers, validation: [Pauses](Pauses).

## Testing

A tool is tested on its own with `testUnit` (`@agboss/core/testing`, #262): its own container — its
`deps` resolved, `overrides` replacing classes by classes — and every call in the frame of a tool
call, as the agent loop runs it: the input and output validated against the DTOs, the call's
`executionContext.signal` aborting after `timeout` (default the tool's own `timeout`) on the runner's clock,
`SpendRecorder` into the call's `spend`. A failure rejects as the tool threw it
([Testing → Unit runners](Testing#unit-runners--one-component-on-its-own)):

<!-- snippet-context
import { ExecutionContext, Injectable, Tool } from "@agboss/core";
import { Text } from "@agboss/core/dto";
@Injectable()
export class IssuesApi {
  search(_query: string): Promise<{ title: string }[]> {
    return Promise.reject(new Error("the real issue tracker"));
  }
}
class IssueQuery { @Text() query!: string; }
class IssueCount { @Text() summary!: string; }
@Tool({ name: "count-issues-tool", description: "Counts issues", effect: "read-only", input: IssueQuery, output: IssueCount, deps: [ExecutionContext, IssuesApi] })
class CountIssues {
  constructor(private readonly executionContext: ExecutionContext, private readonly issuesApi: IssuesApi) {}
  async execute({ query }: IssueQuery): Promise<IssueCount> {
    this.executionContext.signal.throwIfAborted();
    return { summary: `${String((await this.issuesApi.search(query)).length)} issues` };
  }
}
-->

```ts
import { testUnit } from "@agboss/core/testing";
import { expect, test } from "vitest";

@Injectable()
export class TwoIssuesApi extends IssuesApi {
  override search(): Promise<{ title: string }[]> {
    return Promise.resolve([{ title: "a" }, { title: "b" }]);
  }
}

test("counts the issues the API found", async () => {
  const countIssues = testUnit(CountIssues, { services: [TwoIssuesApi] });

  const { output } = await countIssues({ query: "login" });

  expect(output).toEqual({ summary: "2 issues" });
});
```

In a workflow test the tool's dependencies are replaced with `mockService(Service)`, and
`app.runTool(CountIssues, input)` runs the tool alone with the app's real (or mocked)
dependencies, in an execution of its own (its `ExecutionContext` reads `step.callId`
`"tool-slice"`) ([Testing](Testing)).

#### MCP facade tools in a dry run (#1708)

With no `mocks.mcp["<server>__<tool>"]`, a dry run answers a facade tool from the `outputSchema` the server listed
(deterministic, checked by the facade's own output); a tool with no `outputSchema` is refused, and says so. See
[ADR-0046](ADR-0046-Dry-run-intercepts-writes-at-the-effect-and-idempotency-seams).
