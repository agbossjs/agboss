# Components

A workflow is built from **annotated classes**, one per file, in folders by kind — Angular style.
Decorators carry metadata; behaviour is a contract the class implements (like `implements OnInit`);
dependencies come through the **constructor**. The compiler checks every link. Decision:
[ADR-0009](ADR-0009-Angular-style-components-with-constructor-injection). Every block on this page
compiles against the current package.

```
examples/flow-patterns/src/
  flow-patterns.application.ts     @Application — its workflows, infrastructure, budgets
  credit/                          a domain: kind folders only
    workflows/credit/              credit.workflow.ts (the paths, maxSteps, providers) + its starts and finishes
    agents/<n>/  routers/<n>/  actions/  dto/  services/  repositories/  errors/  sql/
```

`examples/flow-patterns` uses every kind below; the standalone examples of agbossjs/agboss-examples
(job-scout among them, as [`08-job-scout`](https://github.com/agbossjs/agboss-examples/tree/main/08-job-scout)) do too — see [Example](Example).

## Project layout (#474)

What `agboss create` / `agboss generate` write, what `SKILL.md` and every snippet of the shipped
skills show, and what `examples/flow-patterns` keeps to (checked by
`packages/agboss/tests/docs/skills-layout.test.ts`):

```
src/
  <app>.application.ts             the application — at the src/ root
  config/                          its profiles (`<name>.config.ts`) and its `*.env.ts` — at the src/ root
  [<domain>/]                      optional, one level: holds kind folders only
    workflows/<w>/                 <w>.workflow.ts + its *.workflow-start.ts and *.workflow-finish.ts
    agents/<n>/                    <n>.agent.ts + <n>.prompt.md
    routers/<n>/  judges/<n>/  arbiters/<n>/  compactions/<n>/  guardrails/<n>/  channel-interpreters/<n>/
    dto/<n>.dto.ts                 one DTO per file (never dtos/)
    tools/  actions/  services/  repositories/  schemas/  sql/  errors/  budgets/  …
tests/                             mirrors src/ (Testing → Three kinds of tests)
```

- **One class per file**, in the folder of its kind; a prompt-bearing component (agent, router,
  judge, arbiter, compaction, guardrail, reply interpreter) in its own folder — even a code one
  without a prompt file.
- **A domain** (`src/billing/`) is any folder that is not a kind folder; it holds only kind folders.
  A folder named like a kind (`src/dto/`) is that kind.
- [`08-job-scout`](https://github.com/agbossjs/agboss-examples/tree/main/08-job-scout) (agbossjs/agboss-examples, out of this repository since #489) keeps its older
  flat layout (`workflow-starts/`, `agents/<n>.agent.ts`).

## Component rules

Every component reads the same way, top to bottom:

1. **The decorator holds metadata** (name, description, input / output DTOs, `deps`). A flow
   node's `name` is kebab-case and ends with its kind — `support-agent`, `main-router`,
   `charge-action`, `chat-workflow-start`, `chat-workflow-finish`, `shop-workflow`
   (`[name.kind-suffix]`) — explicit, never derived from the class, and unique in the application:
   it keys records, checkpoints, traces and the generated types.
2. **The constructor holds the dependencies** — `private readonly` parameters, each named after its
   type (`ordersService: OrdersService`); the execution comes the same way
   (`deps: [ExecutionContext]`, [below](#the-execution-context)).
3. **The methods implement a contract**:
   - your own implementation → `implements` the contract (`ToolHandler<In, Out>` for `@Tool`,
     `ActionHandler<Self>` for `@Action`, `RouterHandler<Self>` for a code `@Router`
     (`decidedBy: DecidedBy.Code`, [Routers](Routers#routers-decided-by-code)), `JudgeHandler<TReply>` for `@Judge`,
     `BeforeToolCall` and / or `AfterToolCall` for a `@ToolInterceptor`, [Tools](Tools#tool-interceptors));
   - extending a standard implementation → `extends` it (`RagSource` for `@Rag` — `retrieve` is its one abstract method, [Knowledge bases](Knowledge-bases); `SqliteFtsRagSource`, `McpServerClient`) and
     mark overridden methods `override` (`noImplicitOverride` is on).

   **The check is on the decorator line; `implements` is documentation** (#120 PR 4). Every contract
   is a function-typed property (`readonly run: (input) => …`), not a method signature, so its
   parameters are checked with strict variance: a method that takes less than the contract gives it
   (`retrieve(query: "faq")` on a `@Rag`, `findMatches(text: "x")` on a `@PiiPolicy`,
   `refusal(kind: PiiKind.Iban)` on a policy with two block rules, `capabilities(model: "x/one")` on
   a `@ModelProvider`) does not compile on the decorator — with or without `implements`. The
   decorators whose method's types are known on that line check it there: `@Tool`,
   `@Rag`, `@Judge`, `@PiiPolicy` (its detector's `findMatches`, a declarative policy's
   `refusal(kind)`), `@InputGuardrail` / `@OutputGuardrail` without `refusal`, `@Budget`,
   `@HealthCheck`, `@ModelProvider`. The generated ones (`ActionHandler<Self>`, `RouterHandler<Self>`,
   `ChannelInterpreterHandler<Self>`, a channel's `send`) are checked by
   `implements` with the same strict variance. Every relation by class — the kinds in
   `guardrails` / `piiPolicies` / `exclude…`, a router's `routes` against the flow, `@Tool({ channel })`,
   `routeTo(X)` and `toFollowPath([…])` in tests — is checked at assembly or in the test, never by the
   compiler (empty component classes are alike to it).
4. **Data is a DTO**: a class with one field decorator per field (`@agboss/core/dto`), so the class is
   both the type and the runtime check. See [DTOs](#dtos).
5. **Input/output lives in services** (`@Injectable`, `*.service.ts`: HTTP, files, model calls);
   **helpers are pure** (`*.helper.ts`: parsing, filters, scores).

## File conventions

One component per file, the kind in the name; `agboss create` / `agboss generate` follow them:

| File                                           | Holds                                                                    |
| ---------------------------------------------- | ------------------------------------------------------------------------------- |
| `workflows/<w>/<w>.workflow.ts`                | the `@Workflow` module                                                   |
| `workflows/<w>/<name>.workflow-start.ts`       | a `@WorkflowStart` — where a run starts ([Workflow](Workflow))           |
| `routers/<name>/<name>.router.ts`              | a `@Router` with its routes ([Routers](Routers))                         |
| `actions/<name>.action.ts`                     | an `@Action` — code without a model                                      |
| `arbiters/<name>/<name>.arbiter.ts`            | an `@Arbiter` — whether an answer counts for a quorum ([Parallel](Parallel#arbiters)) |
| `agents/<name>-agent.options.ts`               | an options const two agents share (`satisfies Omit<AgentOptions, …>`)    |
| `workflows/<w>/<name>.workflow-finish.ts`      | a `@WorkflowFinish` — where a run finishes                               |
| `agents/<name>/<name>.agent.ts` + `<name>.prompt.md` | an `@Agent`; its prompt file in `promptUrls: ["./<name>.prompt.md"]`     |
| `tools/<name>.tool.ts` + `tests/tools/<name>.tool.test.ts` | a `@Tool` and its test (`tests/` mirrors `src/`)             |
| `dto/<name>.dto.ts`                            | one DTO class (plain data) — of a tool, a server, a path                 |
| `mcp/<name>.server.ts`                         | an `@McpServer` and the server tools it uses (`extends McpServerClient`) |
| `mcp/<name>.mcp.ts`                            | a `@Tool` with its `@McpServer` in `deps`                                |
| `rag/<name>.rag.ts`                            | a `@Rag` knowledge base                                                  |
| `rerankers/<name>.reranker.ts`                 | a `@Reranker` of a knowledge base (#703)                                 |
| `tool-interceptors/<name>.tool-interceptor.ts` | a `@ToolInterceptor` — before / after an agent's tool calls ([Tools](Tools#tool-interceptors)) |
| `services/<name>.service.ts`                   | an `@Injectable` (like an Angular service)                               |
| `helpers/<name>.helper.ts`                     | plain functions                                                          |
| `config/<name>.config.ts`                      | a profile's values ([Configuration](Configuration#profiles-srcconfig-1318)) |
| `<name>.env.ts`                                | the `defineEnv` of the application, next to it or in `config/` (`agboss create`: `config/app.env.ts`; [Environments](Environments)) |

Prompts are `prompt` (inline) or `promptUrls` (files next to the component, read relative to the
declaring module), plus `promptVariables`; `{{variables}}` are checked at assembly
(`[prompt.unknown-variable]`), a missing file fails with `[prompt.missing-file]`. **Prompts are
normalised at load** and the normalised text is what is sent and fingerprinted (#120 PR 4): the
byte order mark, `\r\n` line breaks and blank lines at the edges are removed, the text is Unicode
NFC; indentation, spaces and tabs inside a line and blank lines between paragraphs are kept as
written. The inline `prompt` and each `promptUrls` file are normalised on their own and joined with
one blank line (a blank file adds none) — for agents, routers and their routes, guardrails,
compactions, reply interpreters, an arbiter's `prompt` and criteria, and a profile's prompt
override alike. Prompts are instructions only: what a node reads comes in its input message ([Path scope](Path-scope)), never
as `{{input.…}}` (`[prompt.input-in-instructions]`).

## A tool

```ts file=tools/search-orders.dto.ts
import { Enum, Text } from "@agboss/core/dto";

export class OrderQuery {
  @Text({ prompt: "the order id, e.g. A-1042" })
  orderId!: string;
}

export class OrderStatus {
  @Enum(["placed", "shipped", "delivered"])
  status!: "placed" | "shipped" | "delivered";

  @Text({ prompt: "expected delivery day, YYYY-MM-DD" })
  eta!: string;
}
```

```ts file=services/orders.service.ts
import { Injectable } from "@agboss/core";
import type { OrderStatus } from "../tools/search-orders.dto.js";

@Injectable()
export class OrdersService {
  find(orderId: string): Promise<OrderStatus> {
    return Promise.resolve({ status: orderId.startsWith("A") ? "shipped" : "placed", eta: "2026-11-02" });
  }
}
```

```ts file=tools/search-orders.tool.ts
import { ExecutionContext, Tool, type ToolHandler } from "@agboss/core";
import { OrdersService } from "../services/orders.service.js";
import { OrderQuery, OrderStatus } from "./search-orders.dto.js";

@Tool({
  name: "search-orders-tool",
  description: "Find an order's status by its id",
  effect: "read-only",
  input: OrderQuery,
  output: OrderStatus,
  deps: [ExecutionContext, OrdersService],
})
export class SearchOrders implements ToolHandler<OrderQuery, OrderStatus> {
  constructor(
    private readonly executionContext: ExecutionContext,
    private readonly ordersService: OrdersService,
  ) {}

  execute(query: OrderQuery): Promise<OrderStatus> {
    this.executionContext.signal.throwIfAborted();
    return this.ordersService.find(query.orderId);
  }
}
```

- `run` is checked against the decorator's DTOs (a mismatch is a compile error); the core validates
  input and output, applies `timeout` and returns errors to the model (`invalid input: …`).
- `deps` lists the constructor's dependencies **in order** — a missing, extra or reordered entry is a
  compile error (standard decorators have no parameter-type metadata, so they are listed once).
- `run` gets only its input — there is no `ctx` parameter (#280); the execution, its step and the
  call's idempotency key come from the injected `ExecutionContext`.
- Test it on its own with `testUnit(SearchOrders, { overrides: [override(OrderBook, FakeOrderBook)] })`
  — its own container, the frame of a tool call, no `new` ([Tools](Tools#testing),
  [Testing](Testing#unit-runners--one-component-on-its-own)).

## DTOs

Data shapes — tool inputs and outputs, server tools, the inputs and outputs of flow nodes — are
**classes with one field decorator per field**, imported from `@agboss/core/dto`. A DTO on a path (a
node's `input` / `output`) ends with `Dto` (`[dto.name]`) and its class
name is unique (`[dto.duplicate-name]`: in its workflow at assembly, across the project's workflows
for the generated types of `agboss check`, #371); on paths they are wrapped as
`listOf(Dto)`, `oneOf(A, B)`, `optional(Dto)` (input only), `historyOf(Dto, { maxPrevious })` (input
only: the current value and its earlier versions, [Path scope](Path-scope)). zod stays inside the framework.
Decision: [ADR-0013](ADR-0013-DTO-classes-instead-of-zod); ready-made ones: [Standard DTOs](Standard-DTOs).

```ts
import { Enum, Integer, List, Text } from "@agboss/core/dto";

export class JobQuery {
  @Text({ prompt: "what the user wants", minLength: 20 })
  profile!: string;

  @List(Text, { prompt: "places or cities", minItems: 1 })
  locations!: string[];

  @Integer({ prompt: "how many jobs", min: 1, max: 50, default: 20 })
  count!: number;

  @Enum(["remote", "office"], { optional: true })
  mode?: "remote" | "office";
}
```

| Decorator                                                          | Field type  | Checked at runtime                                       |
| ------------------------------------------------------------------ | ----------- | -------------------------------------------------------- |
| `@Text({ minLength?, maxLength?, pattern? })`                      | `string`    | length; `pattern` — your own format (say it in `prompt`) |
| `@Integer({ min?, max? })` / `@Float({ min?, max? })`              | `number`    | whole / finite number, range                             |
| `@Bool()`                                                          | `boolean`   | —                                                        |
| `@Email()`, `@Url()`, `@Uuid()`                                    | `string`    | format                                                   |
| `@IsoDateTime()` / `@IsoDate()` / `@IsoDuration()`                 | `string`    | ISO 8601; a date-time **needs an offset or `Z`**         |
| `@DecimalString({ scale? })`                                       | `string`    | `"19.99"`, at most `scale` digits after the point        |
| `@CurrencyCode()` / `@CountryCode()`                               | `string`    | ISO 4217 (`USD`) / ISO 3166-1 alpha-2 (`IL`), from lists |
| `@PhoneNumber()` / `@MediaType()` / `@TimeZone()`                  | `string`    | E.164 / `type/subtype` / IANA zone (or `UTC`)            |
| `@Enum([values])`                                                  | their union | one of the values                                        |
| `@List(Dto or Text…, { minItems?, maxItems? })` / `@Nested(Dto)`   | `T[]` / `T` | each element / the nested DTO                            |

Every decorator takes `prompt` (what the model reads — the field's JSON Schema `description`),
`optional: true` or a `default`, `sensitive: PiiAction.…` (#120: a masking action applied to the
field on its way into a model and wherever the arguments are shown — [Guards → PII
policies](Guards#pii-policies)) and `example`.

- **The compiler checks**: the decorator fits the field's type (`@Text` on a `number`), `optional: true`
  ↔ `name?:` both ways, `@Enum` values ≡ the field's union, the element type of `@List` / `@Nested`.
- **At runtime** (a `ValidationError.DtoInvalid` with the field path and the reason): integer vs decimal,
  formats, lengths, ranges, list sizes, code lists, cross-field rules of the standard DTOs.
- **At startup**: a field without a decorator → `dto.undecorated-field`; methods, accessors or
  `#private` fields → `dto.not-plain-data`. A DTO is plain data, so object literals fit it.
- **Field order** is the declaration order — the order the model reads and fills the fields in.
- **Names**: a tool's input and output are a pair from one noun — `FileRead` → `FileContent`,
  `JobQuery` → `JobMatches`. A tool that takes nothing: `input: NoInputDto`. A flow DTO ends with `Dto`
  (`OrderRequestDto`, `OfferDraftDto`).

## An agent

<!-- snippet-context
import { inline } from "@agboss/core";
import { SearchOrders } from "./tools/search-orders.tool.js";
-->

```ts
import { Agent } from "@agboss/core";
import { Reasoning } from "@agboss/core/models";

@Agent({
  name: "support-agent",
  description: "Answers questions about orders", // what routers read
  prompt: "./support.prompt.md", // a file next to this one; or prompt: inline("…")
  model: "moonshotai/kimi-k2.6",
  reasoning: Reasoning.off(),
  maxTokens: 2000,
  tools: [SearchOrders],
})
export class SupportAgent {}
```

Without `input` / `output` it is a **text agent**: it reads the message (`WorkflowStartTextDto`)
and answers text. With them it reads its fields from the path's scope and answers through answer
tools ([Agents](Agents)):

```ts no-check: a fragment — the DTOs are declared by the project
@Agent({
  name: "editor-agent",
  description: "Rewrites the draft by the review notes",
  promptUrls: ["./editor.prompt.md"],
  model: "moonshotai/kimi-k2.6",
  input: { draft: OfferDraftDto, changes: ChangesRequestedDto }, // read by type from the path
  output: OfferDraftDto, // or oneOf(ADto, BDto), listOf(XDto); what it is about: in the flow
  maxVisits: 2, // the third edit is refused before its model call
})
export class EditorAgent {}
```

Two stages of the same work are two classes sharing an options const — one class is one node:

```ts no-check: a fragment — the DTOs are declared by the project
// agents/reviewer-agent.options.ts
export const reviewerAgentOptions = {
  promptUrls: ["./reviewer.prompt.md"],
  model: "moonshotai/kimi-k2.6",
  input: { article: ArticleDto },
  output: ReviewDto,
} satisfies Omit<AgentOptions, "name" | "description">;

// agents/final-reviewer.agent.ts
@Agent({ ...reviewerAgentOptions, name: "final-reviewer-agent", description: "Reviews before publishing" })
export class FinalReviewerAgent {}
```

The options must be a static object (a call or a conditional spread → `[agent.dynamic-options]`).
The other options — `temperature`, `cache`, `maxToolCalls`, `memory`,
`judges` + `maxRetries`, `rag`, guardrails
and PII policies — are on [Configuration](Configuration) and the pages of each feature. How the
agent runs: [Agents](Agents).

## An action

Code without a model, a node of the flow (`.toAction(ChargeAction)`):

```ts no-check: a fragment — the DTOs are declared by the project
@Action({
  timeout: seconds(30),
  name: "charge-action",
  description: "Charges the card",
  effect: "at-least-once", reason: "the payment service takes the step's idempotency key, so a repeat is one charge",
  input: { order: OrderDto },
  output: ReceiptDto,
  deps: [ExecutionContext, PaymentsService],
})
export class ChargeAction implements ActionHandler<ChargeAction> {
  constructor(
    private readonly executionContext: ExecutionContext,
    private readonly paymentsService: PaymentsService,
  ) {}

  async execute(input: InputOf<ChargeAction>): Promise<OutputOf<ChargeAction>> {
    // each field is { value, producer }; the step's key is the charge's idempotency key
    return this.paymentsService.charge(
      input.order,
      this.executionContext.step.idempotencyKey,
    );
  }
}
```

An action gets only its input; the execution comes through `deps: [ExecutionContext]`. What it
throws is the step's failure (`StepError.Action`, the original in `cause`), taken by an
`.onError(…)` right after it ([Rollback](Rollback)).

## An arbiter

An `@Arbiter` (#279) decides whether one answer of a parallel launch counts for its quorum; it is
attached in the flow with `.arbitratedBy(X)` and never chooses where to go. There is no `decidedBy`:
the class itself says how it decides. An empty class with `@Arbiter({ prompt, criteria, model? })` is
a model arbiter — one `criteria` entry per agent of the launch. A class with `@Arbiter({ name?, deps? })`
and one or more `@Arbitrate(AgentA, AgentB)` methods decides by code: the method takes the answer
(the plain answer; the copy or item through `deps: [ExecutionContext]`) and returns
`boolean | Promise<boolean>` (`true` counts the answer, `false` refuses it). With `ArbiterChatModel` in
`deps` a method may also ask its own model (`this.arbiterModel.decide(…)` / `invoke(…)`). No
`…Handler` interface: `@Arbitrate(…targets)` types the method itself, so a wrong answer type, return
type or an extra parameter does not compile; coverage is `[arbiter.unhandled-agent]` at assembly. The whole contract
is on [Parallel](Parallel#arbiters).

## The execution context

`ExecutionContext` (#280) is the one context of an execution — the type and the DI token. Any
component takes it through its constructor, like every other dependency, and names the parameter
`executionContext`:

<!-- snippet-context
import { Text } from "@agboss/core/dto";
export class AuditRecordDto {
  @Text() executionId!: string;
  @Text() key!: string;
}
-->

```ts
import { ExecutionContext, Injectable } from "@agboss/core";

/** A shared service: called from an action or a tool, it reads the step that called it. */
@Injectable({ deps: [ExecutionContext] })
export class AuditService {
  readonly records: AuditRecordDto[] = [];

  constructor(private readonly executionContext: ExecutionContext) {}

  record(): AuditRecordDto {
    const { executionId, step } = this.executionContext;
    const entry = { executionId, key: step.idempotencyKey };
    this.records.push(entry);
    return entry;
  }
}
```

- **Data only, read-only**: `executionId`, `threadId`, `ownerId`, `signal`, `workflow`
  (`WorkflowDescriptor`: `type`, `name`, `version`, `startedVersion`, `configHash`), `step`
  (`StepDescriptor`: `component` — its class, `name`, `kind`, `promptHash`, `schemaHash` —,
  `nodeId`, `visitNumber`, `idempotencyKey`, `callId`, `itemIndex`, `copyNumber`,
  `toolLoopIteration`, `validationAttempts`) and
  the tree (`parent`, `root`, `depth`, `itemIndex` — a per-item child's, #263 — `executionOf(W)`). No container, no
  I/O, no input, no metadata: domain data come through `input`, anything that calls out is a service.
- **Live, not a snapshot**: every read gives the current execution and step — one frame per node
  visit and per tool call — so a service (one instance for the app, like the one above) is safe in parallel
  branches. A read outside an execution (a constructor at start) or after its step ended (a
  forgotten promise) throws `ExecutionContextUnavailableError` (`context.unavailable`).
- **Parent and root** are objects (`parent?.executionId`, `root.executionId`); `executionOf(W)` finds
  the nearest execution of `@Workflow` `W` in the chain. All three return the project's own subclass
  type (`this`). Above it, `executionContext.tenant` (`TenantContext`) and
  `executionContext.tenant.application` (`ApplicationContext`) — the levels, and the project's
  subclasses declared in `@Application({ tenantContext, executionContext })` (#261).

Field reference: [Context and Authorization](Context-And-Authorization).

### Conventions

What `agboss generate`, the examples and these pages follow — a style guide, not checked:

- an explicit return type on every method;
- `implements …Handler` where the kind has one (`ToolHandler<In, Out>`, `ActionHandler<Self>`,
  `RouterHandler<Self>`, `JudgeHandler<TReply>`, `ChannelHandler`);
- `@Injectable` classes named by role: `…Repository` (database access), `…Service` (calls to an
  external service), `…Provider` (system things the app runs on);
- injected fields named after their type (`ordersService: OrdersService`); the execution context's
  parameter is `executionContext`;
- no decision by matching text (`text.includes("refund")`): a model turns text into a typed DTO,
  code decides by types and enums.

## MCP

A server declares the server tools the workflow uses; an MCP tool is a tool with the server injected
(more: [Mcp](Mcp)):

```ts file=mcp/shortlist.dto.ts
import { List, Text } from "@agboss/core/dto";

export class FileRead {
  @Text({ prompt: "path inside the shortlist folder" }) path!: string;
}
export class FileContent {
  @Text({ prompt: "the file's text" }) content!: string;
}
export class FileWrite {
  @Text() path!: string;
  @Text() content!: string;
}
export class FileWritten {
  @Text() content!: string;
}
export class ChosenJobs {
  @List(Text, { prompt: "links of the jobs the user chose", minItems: 1 }) jobs!: string[];
}
export class SavedJobs {
  @List(Text) added!: string[];
}
```

```ts file=mcp/shortlist.server.ts
import { McpServer, McpServerClient, McpTransport } from "@agboss/core/mcp";
import { FileContent, FileRead, FileWrite, FileWritten } from "./shortlist.dto.js";

const tools = {
  read_text_file: { input: FileRead, output: FileContent },
  write_file: { input: FileWrite, output: FileWritten },
};

@McpServer({
  name: "shortlist",
  transport: McpTransport.Stdio,
  command: "npx",
  args: ["-y", "@modelcontextprotocol/server-filesystem", "./shortlist"],
  tools,
})
export class ShortlistServer extends McpServerClient<typeof tools> {}
```

```ts file=mcp/save-shortlist.mcp.ts
import { InjectionToken, PauseRespondent, Tool, ToolApproval, type ToolHandler } from "@agboss/core";
import { hours } from "@agboss/core/units";
import { ChosenJobs, SavedJobs } from "./shortlist.dto.js";
import { ShortlistServer } from "./shortlist.server.js";

export const SHORTLIST = new InjectionToken<string>("SHORTLIST");

// a write the thread's owner approves first: an owner's pause needs no channel
@ToolApproval({
  name: "save-shortlist-tool-approval",
  description: "The owner approves a write to the shortlist",
  respondent: PauseRespondent.Owner,
  timeout: hours(24),
})
export class SaveShortlistToolApproval {}

@Tool({
  name: "save-shortlist-tool",
  description: "Save the jobs the user chose to their shortlist",
  effect: "at-least-once", reason: "the shortlist is saved under the call's idempotency key, so a repeat overwrites the same row",
  approval: SaveShortlistToolApproval,
  input: ChosenJobs,
  output: SavedJobs,
  deps: [ShortlistServer, SHORTLIST], // the MCP server is a dependency like any other: connected at start
})
export class SaveShortlist implements ToolHandler<ChosenJobs, SavedJobs> {
  constructor(
    private readonly server: ShortlistServer,
    private readonly file: string,
  ) {}

  async execute({ jobs }: ChosenJobs): Promise<SavedJobs> {
    const { content } = await this.server.call("read_text_file", { path: this.file }); // typed by `tools`
    const added = jobs.filter((job) => !content.includes(job));
    await this.server.call("write_file", { path: this.file, content: [content, ...added].join("\n") });
    return { added };
  }
}
```

- `server.call(name, args)` — the name and arguments are checked by the compiler (by the DTOs'
  fields), validated and parsed by the declared DTOs.
- At startup every declared server tool must exist on the server with a compatible input schema, or
  the app stops naming it.
- Test without a process: `mockMcp(ShortlistServer).thenReturn({ write_file: … })` in a workflow test, a `testModule` or a `testAgent` ([Testing](Testing)).

## A knowledge base

`@Rag` classes in `rag/`, bound by agents with a required mode, their `@Reranker`s in `rerankers/` — see [Knowledge bases](Knowledge-bases).

## The module

<!-- snippet-context
import { toAgent, Ttl } from "@agboss/core";
import { inline, Agent, DecidedBy, Router, WorkflowFinish, WorkflowStart } from "@agboss/core";
import { WorkflowFinishTextDto } from "@agboss/core/dto";
import { SearchOrders } from "./tools/search-orders.tool.js";
import { SaveShortlist, SHORTLIST } from "./mcp/save-shortlist.mcp.js";
@WorkflowStart({ name: "chat-workflow-start", description: "A message", input: WorkflowStartTextDto })
export class ChatWorkflowStart {}
@WorkflowFinish({ name: "chat-workflow-finish", description: "The answer", output: WorkflowFinishTextDto })
export class ChatWorkflowFinish {}
@Agent({ name: "support-agent", description: "Orders", prompt: inline("Answer about orders."), model: "moonshotai/kimi-k2.6", tools: [SearchOrders] })
export class SupportAgent {}
@Agent({ name: "shortlist-agent", description: "Shortlist", prompt: inline("Keep the shortlist."), model: "moonshotai/kimi-k2.6", tools: [SaveShortlist] })
export class ShortlistAgent {}
@Router({ name: "main-router", description: "Routes", decidedBy: DecidedBy.Model, prompt: inline("Pick who handles the message."), model: "typesafe/jev-1.13", input: { message: WorkflowStartTextDto }, routes: [{ prompt: "Orders", target: SupportAgent }, { prompt: "The shortlist", target: ShortlistAgent }] })
export class MainRouter {}
-->

```ts
import { Workflow, provide, onStart } from "@agboss/core";
import { days } from "@agboss/core/units";
import { WorkflowStartTextDto } from "@agboss/core/dto";
import { ShortlistServer } from "./mcp/shortlist.server.js";
import { OrdersService } from "./services/orders.service.js";

@Workflow({
  name: "shop-workflow",
  version: "2.0.0", runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(ChatWorkflowStart)
      .toRouter(MainRouter)
      .onRoute(
        toAgent(SupportAgent)
          .toFinish(ChatWorkflowFinish),
      )
      .onRoute(
        toAgent(ShortlistAgent)
          .toFinish(ChatWorkflowFinish),
      ),
  ],
  defaults: {
    models: { temperature: 0 },
    router: { model: "typesafe/jev-1.13" },
    tools: { maxToolCalls: 8 },
  },
  executionLimits: { maxSteps: 6 },
  providers: [OrdersService, ShortlistServer, provide(SHORTLIST, "./shortlist/shortlist.md")],
})
export class Shop {} // money: the application's @Budgets (FinOps → Budgets)
```

- `providers` registers what components inject: classes (`@Injectable({ deps })`, created by the
  container), values (`provide(TOKEN, value)` for an `InjectionToken<T>`; a raw
  `{ provide, useValue }` does not compile) and classes for a token (`provide(TOKEN, Class)`, #891:
  the container creates the class, its own `deps` injected, and registers it under that token only —
  a dependency on a contract it extends never finds it there, so
  `provide(EXECUTION_ID_STORE, PostgresExecutionLeaseRepository)` gives a Redis lease store its
  durable ids without a second lease store; a class listed too is one instance). The core provides `ExecutionContext` (the current
  execution, [above](#the-execution-context)), `JudgeChatModel` / `JudgeDecisionModel` (a judge's own chat / decision model,
  [Judges](Judges-And-Quality-Gates)), `ROUTER_FACTORY` (router engines for cheap decisions inside
  components — their spend during a tool call is the tool's) and the context levels —
  `ApplicationContext` (`name`, `version`, `instanceId`, `startedAt`, `profiles`, `host`), the application's
  [`defineEnv`](Environments) (`deps: [appEnv]`), `TenantContext` and the declared subclasses
  ([Context and Authorization](Context-And-Authorization)).
- **One container per application instance, no scopes** (#261): it holds the providers of the
  `@Application` and of every workflow it lists, one instance per class (`OrdersService` listed by
  two workflows is one instance), every listed class created at start. There is no `scope` option
  and no per-execution container.
- **Infrastructure** — `CostLedgerRepository`, `ExecutionRecordRepository`,
  `PausedExecutionRepository`, `BaseCheckpointSaver`, the `Clock`, the `IdGenerator` (#313: every
  thread and execution id the framework mints) and the rest of
  [App → Infrastructure](App#infrastructure) — is listed **only** in
  `@Application({ providers })`; a class that extends one in a workflow's `providers` fails with
  `[di.infrastructure-in-workflow]` ([App → Infrastructure](App#infrastructure)).
- **Implementation by inheritance**: a dependency on a contract (an abstract class) gets the one listed
  class that is it or `extends` it — the same instance as asking for that class; none listed → the
  framework's default implementation of the contract, if it has one; two →
  `[di.ambiguous-implementation] AuditService depends on AuditRepository, and 2 listed classes implement it: …`.
- **No `new`**: the container creates every instance. `providers` take classes; values go only with an
  `InjectionToken` — `provide(AuditRepository, new MemoryAuditRepository())` fails with
  `[di.instance-provider]`. One token with two different values (in two workflows, or twice in one)
  fails with `[di.conflicting-values]` — use different tokens or a `defineEnv` value.
- **Assembly** (`testWith` / `createApp`, before the first request): the dependency graph is checked
  and every instance is created once, dependencies first. A cycle, an unregistered provider
  (`Consumer: "TOKEN" is not registered …`), an undecorated class in `providers`
  (`[di.undecorated-provider]`), a channel role with no or two implementations in
  `@Application({ providers })` (`[di.missing-implementation]`, `[di.ambiguous-implementation]`,
  #267), a missing
  prompt file or prompt variable fail with the component's name.
- **Lifecycle hooks**: `implements OnInit, OnStart, OnStop, OnDestroy`, each optional
  ([App → Lifecycle hooks](App#lifecycle-hooks)).

### Components keep no state

One execution is not tied to one application instance: after a pause another instance may continue
it. So a component holds no state of an execution — neither a field set in a method nor a
`Map<executionId, …>`. It reads the execution from the live `ExecutionContext`; data that must outlive
a step live in the graph state (a node's `output` on the path); caches and deduplication are your own
service over external storage:

<!-- snippet-context
import { Injectable } from "@agboss/core";
interface RedisClient {
  sAdd(key: string, member: string): Promise<number>;
}
@Injectable()
export class RedisClientProvider {
  readonly client: RedisClient = { sAdd: () => Promise.resolve(1) };
}
// @snippet
-->

```ts
@Injectable({ deps: [RedisClientProvider] })
export class SeenJobsRepository {
  constructor(private readonly redisClientProvider: RedisClientProvider) {}

  async markSeen(executionId: string, jobId: string): Promise<boolean> {
    const added: number = await this.redisClientProvider.client.sAdd(`seen:${executionId}`, jobId);
    return added === 1;
  }
}
```

`agboss check` reads the source for the same rule (#1460): `[state.instance-field]`,
`[state.static-field]` and `[state.module-binding]`, the last one also for state a helper module the
component reaches keeps. A deliberate in-process memo is marked with the narrow hatch
`@AllowInProcessState({ reason })` — a reason that is never empty, printed by `agboss describe` and
covered by `configHash`; the check then accepts that component's state and exempts nothing else.

The lint rule `agboss/no-component-state` flags an assignment to `this.x` (`=`, `+=`, `++`) outside
the constructor of any component the container creates — `@Injectable`, `@Tool`, `@Action`,
`@Router`, `@WorkflowFinish`, `@Channel`, `@ChannelInterpreter`, `@InputGuardrail` /
`@OutputGuardrail`, `@ToolInterceptor` (#384), `@PiiPolicy`, `@Judge`, `@Arbiter`, `@Compaction`, `@Budget`, `@HealthCheck`,
`@ModelProvider` (`@agboss/core/models`), `@McpServer` / `@McpEndpoint` (`@agboss/core/mcp`), `@Rag`
(`@agboss/core/rag`), `@A2AAgent` (`@agboss/core/a2a`). The list is one module of the framework
(`src/components/component-decorators.ts`, #402); a test fails when an exported class decorator
is neither in it nor named as not a component (`@Agent`, `@WorkflowStart`, `@Workflow`,
`@Application`, `@ToolApproval`, `@ExternalTask`, `@McpEndpoint`, `@A2AEndpoint`: metadata, never instantiated).
- `agboss describe` shows each tool's dependencies.

## Add…

- **a tool** — `tools/<name>.dto.ts` + `tools/<name>.tool.ts`, listed in an agent's `tools`; a service
  it needs goes in `providers`.
- **an agent** — `agents/<name>.agent.ts` (+ `<name>.prompt.md`), one route in its router's `routes`,
  and its path in the router's choice (`route(NewAgent).toFinish(…)`).
- **an action** — `actions/<name>.action.ts`, a step of a path (`.toAction(NewAction)`).
- **an MCP server** — an `@McpServer` class and the `@Tool`s that call it, in `mcp/`; the tools list the server in their `deps`, the workflow lists it in `providers`.
- **another application to call** — an `@A2AAgent` in `a2a/<name>.a2a-agent.ts` (its `target`, `input`,
  `output`), listed in `providers`; what you serve — an `@A2AEndpoint` in `a2a/<name>.a2a-endpoint.ts`,
  listed in `@Application({ endpoints })` ([A2A](A2A#7-declared-contracts-398-pr-3)).

`agboss generate <kind> <full name> --workflow <workflow's full name>` (alias `agb g`; `agboss g
agent billing-agent --workflow desk-workflow`) writes and wires each of them,
then regenerates `.agboss/types.d.ts` ([CLI](CLI)).
