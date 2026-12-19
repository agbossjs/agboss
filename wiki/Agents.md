# Agents — the agent's own loop

An `@Agent` runs the framework's **own loop** (#150, `src/graph/agent-loop/`): a compiled LangGraph
subgraph per agent, added to the workflow graph as **one node**, so `describe` and the flow stay
readable. There is no `createAgent` and no LangChain middleware — the loop owns cost accounting,
timeouts, approval and limits. Decision: [ADR-0015](ADR-0015-Own-agent-loop).

## The loop

```mermaid
flowchart LR
  I[input] --> M[model]
  M -- tool calls --> B[boundary]
  M -- no calls --> A[agent-reply]
  M -- an answer tool --> AN[agent-answer]
  M -- run budget spent --> E((end))
  B --> AP[approval]
  AP --> AP
  B --> T[tool × N]
  AP --> T
  B --> C[collect]
  T --> C
  C --> M
  A --> E
  AN --> E
```

| Node | Does |
| --- | --- |
| `input` | once per call of the agent: the thread's memory as a message of its own, then the **input message** — its `input` fields from the path's scope, context-mode knowledge, the decisions on its own calls in this execution |
| `model` | one model turn (through the internal model gateway) with the agent's tools bound; checks the run budget and `modelCalls` before, records usage and checks `toolCalls` after |
| `boundary` | the move joins the conversation; for each call, in order: tool judges → agent judges `beforeToolCall`; a call to a tool the agent does not have is answered `Tool error: there is no tool "…"` |
| `approval` | asks about **one** call that waits (pause seam) and records the decision by `callId` |
| `tool` | one task (`Send`) per allowed call: runs the tool with the run's signal + its `timeout`; stores the result (or `Tool error: …`) under its `callId`; reported costs join the loop's usage |
| `collect` | tool messages in the **call order**, `afterToolCall` (tool, then agent) for calls that ran, decisions recorded; back to `model` |
| `agent-reply` | a text agent's answer: `beforeAgentAnswer`, then the text leaves the loop |
| `agent-answer` | a structured answer through an answer tool: validated by the DTO, `beforeAgentAnswer`, then it leaves the loop as the step's value |

## The request: static first, then the input message

The model sees, in this order: the **static part** — the agent's instructions (its prompt, rendered
with `promptVariables` only), its tools and answer tools sorted by name, JSON keys sorted — then the
thread's **memory** (finished turns as `start <name>: <input>` / `finish <name>: <output>`, plus
compaction summaries), then the **input message**, then the loop's own turns. The static part is the
same for every run of the agent, so a provider that caches reads it from the cache (Wiki →
[Model providers](Model-providers)). An agent of a recursive workflow whose `oneOf` variant leads to
the workflow itself has **two** static parts (#264): on the last level (`depth === maxDepth`) that
variant's answer tool is left out ([Workflow as a step → Recursion](Workflow-as-a-step#recursion-264)),
so levels `1 … maxDepth - 1` share one warmed prefix and `maxDepth` has its own — expected, not a
cache miss to chase. The input message has one block per `input` field in
declaration order:

```text
### draft (from editor-agent)
{
  "text": "…"
}

### changes (from reviewer-agent)
{
  "notes": "…"
}
```

An absent `optional` field is `### field` and `none`. A field in the instructions as `{{input.…}}`
fails assembly (`[prompt.input-in-instructions]`) — it would change the static part each run.

`{{key}}` values come from `promptVariables` — on `@Application`, `@Workflow` and the component (`@Agent`,
`@Router`, the guardrails, a `@Memory` compaction, a reply interpreter); the nearest level wins. A value
is a text or a `defineEnv` reference (`appEnv.companyName`), read once when the application is assembled.
A `secret(…)` is never a value: it fails assembly with `[prompt.secret-in-instructions]`, so a secret
cannot reach a prompt or a model. A key of a component no `{{key}}` of its prompt uses is
`[prompt.unused-variable]` (reported by `agboss check`).

## Answers

- An agent **without `output`** is a text agent: its last turn without tool calls is its answer.
  Without `input` it reads the message (`WorkflowStartTextDto`) and may lead only to a
  `WorkflowFinishTextDto` finish (`[flow.text-agent-target]`).
- An agent **with `output`** (`XDto`, `oneOf(ADto, BDto)`, `listOf(…)`) answers through **answer
  tools**, one per variant: `answer-<kebab of the DTO class>` (`answer-offer-draft-dto`), whose
  parameters are the DTO's JSON schema; the variant is the tool's name, never guessed by shape. The
  step ends when the model calls exactly one answer tool and no regular tool in that message.
- **One answer, one call (#649).** An agent whose only tools are its answer tools (and whose output
  is not a list of variants) sends `parallel_tool_calls: false` to OpenAI-compatible servers: OpenAI's
  models call tools in parallel by default and would otherwise answer several times in one move. A
  move that still holds several calls of answer tools is the one answer when they repeat it exactly
  (the same tool, the same arguments) — no retry spent — and refused when they differ: the framework
  never picks one of several different answers, and the step's `StepError.AgentAnswerInvalid` names
  "N different answers in one move". An agent with tools of its own, or a list of variants, is bound
  as before (parallel calls of its own tools are its loop's to run). A transport provider gets no
  hint; the same rule for repeats and differences holds.
- Invalid answers go back to the model and spend a retry: arguments that fail the DTO, plain text
  instead of an answer tool, two different answers or an answer tool mixed with regular tools (none
  of that message's tools runs). After 2 retries the step fails with `StepError.AgentAnswerInvalid`
  (`step.agent.invalid-answer`), which `.onError` can take. A model that cannot call tools fails
  assembly for an agent with `output` (`[model.no-tool-calling]`).

## The move boundary — in this order

the agent's input guardrails in the loop's input node, before the first model call (#120 — on the
masked input message; a resume never checks again) → the move boundary → **approval** → run → the
answer → the agent's judges ([Judges and quality gates](Judges-And-Quality-Gates)) → its output
guardrails as the answer leaves the loop ([Guards](Guards#guardrails)). The `@Guardrail` hooks of tool
calls (`beforeToolCall`, `afterToolCall`, `onChannelDecision`, `beforeAgentAnswer`) are removed
(#120 PR 2); checks of tool calls return as tool-point judges (#123).

## Stored calls, crash and resume

- Every finished call's result is stored in the loop's state under its `callId`, checkpointed node
  by node (`durability: "sync"`); each tool call is its own task, so it is stored as soon as it
  finishes.
- **Nothing finished is repeated**: after a pause, a resume or a restart in a new process the loop
  reads stored results — the model is not asked again for a turn it already made.
- **A call interrupted by a crash may run again** (at-least-once). The tool gets the same
  `executionContext.step.callId` — **side-effecting tools must pass `step.idempotencyKey` (it ends
  with the call id) to the external service**.
- `callId` is the provider's tool call id; when a provider gives none, the loop assigns one unique
  within the run.

## Tool errors are recoverable

An exception, invalid arguments, an invalid result or an unknown tool reach the model as the call's
result (`Tool error: …`); the loop continues.

## Parallel calls

Calls of one model turn that need no approval run **concurrently**; results are handed to the model
in call order. Calls needing approval are asked first, one per pause, in call order.

## Limits per call of the agent

| Limit | Default | Key when hit |
| --- | --- | --- |
| `modelCalls` | 12 | `agents.<name>.limits.modelCalls` |
| `toolCalls` | 20 | `agents.<name>.limits.toolCalls` |

Counted from the flow handing the agent its work to its answer. Until `@Agent({ limits })` (#152),
`modelCalls` comes from `executionLimits.maxModelCalls` (default 12) and `toolCalls` from `executionLimits.maxToolCalls` (the agent's, then `defaults.tools.maxToolCalls`) when set.
Hitting one **fails** the run with `LimitError`; the loop's spend so far still reaches the
ledger. `agboss describe` shows them: `limits: modelCalls 12 (default) · toolCalls 8`. An exhausted
budget of the execution (#261: its own, its tenant's or the application's) ends the loop before the
next model call with `LimitError.Budget` ([FinOps](FinOps#at-run-time)).

## Spin protection: `loopPolicy` (#1525)

An agent's loop never stops or reminds its model for repeating itself unless the agent declares it:
`@Agent({ executionLimits: { loopPolicy } })`, or `defaults.tools.loopPolicy` of its workflow or
application (an agent's own replaces it whole). Without one the loop runs as it always did, up to
`toolCalls`.

| Field | What it counts | At `remindAt` | At `failAt` |
| --- | --- | --- | --- |
| `identicalCalls` | calls of one tool with the same arguments among the visit's latest `windowSize` calls (default `maxToolCalls`: the whole visit) | the call is **not run**: the model reads `Not run: …` and a trusted `<system-reminder>`; its record is `ToolCallStatus.Replied` | `LimitError.ToolSpin` (`reason: identical-call`) before the move's approvals are asked |
| `consecutiveErrors` | calls of one tool in a row that were refused, failed or had invalid arguments (an ok call of it resets) | the tool runs; its own guide is kept and a spin reminder follows | `LimitError.ToolSpin` (`reason: consecutive-errors`) |

The arguments are compared after the `before` hooks settled them, as a SHA-256 digest of their
key-sorted JSON (`{ a: 1, b: 2 }` and `{ b: 2, a: 1 }` are one call; no value is kept), in the move's
order — `A(x) → A(x)`, `A(x) → B(y) → A(x)` and a move `[A(x), A(x)]` alike. A call the policy answers
or fails is never sent to its `@ToolApproval`. The visit's calls are kept in the loop's state
(`spinLog`: tool, digest, outcome) only for an agent that declares a policy, so a resume after a pause
or a crash counts on. `ignoreTools` lists the tools never counted. The reminders are the framework's
texts, read only by an agent that declared the policy, in the run's `<system-reminder token>` frame
(#1527).

Thresholds are whole numbers from 2, `remindAt` (optional) below `failAt`, `failAt` at most the agent's
`maxToolCalls`; `windowSize` from 1; an ignored tool must be one of the agent's; a policy declares at
least one threshold — else `[limits.loop-policy-invalid]` at `agboss check`. `agboss describe` prints
`loopPolicy: identicalCalls remind 2, fail 3 · consecutiveErrors remind 3, fail 4 · window 20`, the
policy is in `configHash` and in the resume contract: adding it, lowering a threshold, widening the
window or counting a tool it ignored is `[resume.tightened-limit]` for an execution resting at or
before the agent.

`LimitError.ToolSpin` (`limit.tool-spin`) carries `agent`, `tool`, `reason`, `count`, `limit`,
`key` (`agents.<name>.loopPolicy.identicalCalls`), the path and the loop's whole spend
(`usage`, `spentUsd`) — [FinOps](FinOps#at-run-time). `.onError(LimitError.ToolSpin, toFinish(…))`
takes it.

`agboss eval mine-traces`, `eval score-traces` and `eval run` look for the same patterns in kept
executions and eval cases at $0 — on agents with or without a policy — and report `agent.tool-spin`
(`spinDetected`, `findings`), naming `loopPolicy` ([CLI](CLI)).

## Approval

A tool declared with an `approval` (`@Tool({ approval: RefundToolApproval })`, a `@ToolApproval` target whose
channels are listed in `@Application({ channels })` — [Tools → Approval channels](Tools#approval-channels)) waits for a decision before
it runs: the target's channel's `send` decides at once (`ChannelOutcome.decided`), or the call pauses
(`ExecutionOutput.pending`, one entry per waiting call — parallel branches each wait on their own)
and `app.resume({ pauseId, decision })` answers it with a `ToolCallApprovalDecisionDto`
([Pauses](Pauses), [Pause seam](Pause-seam)). Approved → the call runs; rejected → the model reads
`Tool error: the call was rejected by <who answered>[: reason]`.

## Answer files (#899)

An agent whose output has file fields returns only files it saw: the answer tool takes `{ file: <n> }`,
the number in the headings (`file 3 of 5`, numbered once per visit across fields and sources), mapped back
to the descriptor with the digest it was read as (`AnswerFiles.SeenInVisit`, the default). The original is
returned only if `FileView.Original` was among its views. `AnswerFiles.Any` takes the model's own
descriptors: a `url` only `https:` on the workflow `@FilePolicy`'s `allowedOrigins`, a `fileId` only one the root execution holds.
`[files.answer-file-unseen]` at start for file fields in an answer whose agent saw no original to return.
Output guardrails read the answer's files pinned to that digest; a file that changed fails closed.

## Testing

An agent answers by script in a workflow test: `replyWith(text)`, `replyWith(Dto, value)` (a
structured answer, through its answer tool), `callTool(Tool, args)` (args typed by the tool's input
DTO), or a function of the request with `.respondWith(...)` ([Testing](Testing)):

<!--
```ts file=support.workflow.ts
import { inline, Agent, Tool, Workflow, WorkflowFinish, WorkflowStart, onStart, toAgent, toFinish, Ttl } from "@agboss/core";
import { days } from "@agboss/core/units";
import { Integer, Text, WorkflowFinishTextDto, WorkflowStartTextDto } from "@agboss/core/dto";
class RefundRequest { @Integer({ prompt: "the amount, USD" }) amount!: number; }
class RefundDone { @Text() status!: string; }
@Tool({ name: "refund-tool", description: "Refunds an amount", effect: "at-least-once", reason: "the payment service takes the call's idempotency key, so a repeat is one refund", input: RefundRequest, output: RefundDone })
export class RefundTool { execute(): Promise<RefundDone> { return Promise.resolve({ status: "refunded" }); } }
@WorkflowStart({ name: "chat-workflow-start", description: "A message", input: WorkflowStartTextDto })
export class ChatStart {}
@WorkflowFinish({ name: "chat-workflow-finish", description: "The answer", output: WorkflowFinishTextDto })
export class ChatFinish {}
@Agent({ name: "support-agent", description: "Helps", prompt: inline("Help the customer."), model: "moonshotai/kimi-k2.6", tools: [RefundTool] })
export class SupportAgent {}
@Workflow({
  name: "support-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(ChatStart)
      .toAgent(SupportAgent)
      .toFinish(ChatFinish),
  ],
})
export class SupportWorkflow {}
```
-->

<!-- snippet-context
import { ChatFinish, ChatStart, RefundTool, SupportAgent, SupportWorkflow } from "./support.workflow.js";
-->

```ts
import { expect } from "vitest";
import { callTool, replyWith, testWith } from "@agboss/core/testing";
import { Application } from "@agboss/core";

@Application({ name: "support-application", version: "1.0.0", workflows: [SupportWorkflow] })
class SupportApplication {}

const test = testWith(SupportApplication); // an application, never the workflow itself

test("a refund request calls the refund tool, then answers", async ({ app, mockModel }) => {
  mockModel(SupportAgent).respondWith((request) =>
    request.kind === "chat" && request.messages.some((line) => line.role === "tool")
      ? replyWith("Refunded.")
      : callTool(RefundTool, { amount: 100 }),
  );

  const result = await app.execute(ChatStart, { text: "refund me 100" });

  expect(mockModel(SupportAgent)).toHaveCalledTools([RefundTool]);
  expect(result).toFinishWith(ChatFinish, { text: "Refunded." });
});
```
