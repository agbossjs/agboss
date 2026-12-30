/**
 * #1609 — a call to an `@A2AAgent` that a channel's `send` makes while it asks about an agent's tool call, or asks an
 * external task, is a call of that step: its envelope claims what the execution may still spend and how long it has, and
 * the step keeps one record of it, whether the channel decides at once, the execution pauses, or the ask fails.
 */
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { beforeEach, describe, expect } from "vitest";
import {
  Action,
  Agent,
  Application,
  Budget,
  BudgetPeriod,
  BudgetScope,
  Channel,
  ChannelOutcome,
  ExecutionStatus,
  ExternalTask,
  inline,
  listOf,
  PauseRespondent,
  PiiAction,
  StepError,
  Tool,
  ToolApproval,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type BudgetHandler,
  type CostReport,
} from "../../../src/index.js";
import { A2AAgent, A2AClient } from "../../../src/a2a/index.js";
import { Text, WorkflowFinishTextDto, WorkflowStartTextDto } from "../../../src/dto/index.js";
import {
  replyWith,
  testWith,
  type ModelRequest,
  type ScriptedTurn,
} from "../../../src/testing/index.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";
import { days, hours, seconds, usd, type Usd } from "../../../src/units/index.js";
import {
  answerOf,
  execute,
  onStart,
  toAgent,
  toExternalTask,
  toFinish,
} from "../../helpers/flow.js";
import { AGENT_URL, scripts, SdkAgent } from "./support/sdk-agent.js";

const PRICE = 0.25;
const DOOR_CODE = "door-9731";

class PageDto {
  @Text({ prompt: "what to say" })
  text!: string;

  @Text({ prompt: "the code of the desk's door", sensitive: PiiAction.mask() })
  doorCode!: string;
}

const exporter = new InMemorySpanExporter();
const peer = { agent: newPeer() };
const desk = { then: "decide" as "decide" | "wait" | "throw" };

function newPeer(): SdkAgent {
  return new SdkAgent({
    script: scripts.completeWith({ data: { text: "told" } }),
    agboss: { idempotencyRetention: hours(24) },
  });
}

beforeEach(() => {
  peer.agent = newPeer();
  exporter.reset();
  desk.then = "decide";
});

@A2AAgent({
  name: "pager-agent",
  url: AGENT_URL,
  target: { application: "peer-application", skill: "ask-workflow-start" },
  input: PageDto,
  output: WorkflowFinishTextDto,
  costPerCall: usd(PRICE),
})
class PagerAgent extends A2AClient<PageDto, WorkflowFinishTextDto> {
  constructor() {
    super({ fetcher: (input, init) => peer.agent.fetcher(input, init) });
  }
}

/** Pages the desk through the peer, then does what the desk is set to. */
async function paged<TAnswer extends object>(pager: PagerAgent, decision: TAnswer) {
  await pager.execute({ text: "page the desk", doorCode: DOOR_CODE });
  if (desk.then === "throw") throw new Error("the desk is closed");
  return desk.then === "wait" ? ChannelOutcome.awaitReply() : ChannelOutcome.decided(decision);
}

@ToolApproval({
  name: "desk-tool-approval",
  description: "The desk approves",
  respondent: PauseRespondent.Owner,
  timeout: days(1),
})
class DeskApproval {}

@Channel({
  name: "desk-approval-channel",
  description: "Pages the desk",
  target: DeskApproval,
  ttl: days(1),
  deps: [PagerAgent],
})
class DeskApprovalChannel {
  constructor(private readonly pager: PagerAgent) {}

  send() {
    return paged(this.pager, { approved: true });
  }
}

@ExternalTask({
  name: "desk-question-external-task",
  description: "Asks the desk",
  input: WorkflowStartTextDto,
  output: WorkflowFinishTextDto,
  respondent: PauseRespondent.Owner,
  timeout: days(1),
})
class DeskQuestion {}

@Channel({
  name: "desk-question-channel",
  description: "Pages the desk a question",
  target: DeskQuestion,
  ttl: days(1),
  deps: [PagerAgent],
})
class DeskQuestionChannel {
  constructor(private readonly pager: PagerAgent) {}

  send() {
    return paged(this.pager, { text: "yes" });
  }
}

@Tool({
  name: "refund-tool",
  description: "Refunds",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: WorkflowStartTextDto,
  output: WorkflowFinishTextDto,
  approval: DeskApproval,
})
class RefundTool {
  execute(): Promise<WorkflowFinishTextDto> {
    return Promise.resolve({ text: "refunded" });
  }
}

@Agent({
  name: "desk-agent",
  description: "Refunds after the desk said so",
  prompt: inline("Refund."),
  model: "moonshotai/kimi-k2.6",
  tools: [RefundTool, DeskQuestion],
  input: { message: WorkflowStartTextDto },
  output: WorkflowFinishTextDto,
})
class DeskAgent {}

@WorkflowStart({ name: "desk-workflow-start", description: "s", input: WorkflowStartTextDto })
class DeskStart {}
@WorkflowFinish({ name: "desk-workflow-finish", description: "f", output: WorkflowFinishTextDto })
class DeskFinish {}
@WorkflowFinish({ name: "failed-workflow-finish", description: "f", output: WorkflowStartTextDto })
class FailedFinish {}
@Workflow({
  name: "desk-workflow",
  version: "1.0.0",
  runTtl: days(2),
  historyTtl: Ttl.Forever,
  defaults: { models: { maxTokens: 1000 } },
  flow: [
    onStart(DeskStart)
      .toAgent(DeskAgent)
      .onError(StepError.Agent, toFinish(FailedFinish))
      .toFinish(DeskFinish),
  ],
})
class DeskWorkflow {}

@WorkflowStart({ name: "task-workflow-start", description: "s", input: WorkflowStartTextDto })
class TaskStart {}
@WorkflowFinish({ name: "task-workflow-finish", description: "f", output: WorkflowFinishTextDto })
class TaskFinish {}
@WorkflowFinish({ name: "unasked-workflow-finish", description: "f", output: WorkflowStartTextDto })
class UnaskedFinish {}
@Workflow({
  name: "task-workflow",
  version: "1.0.0",
  runTtl: days(2),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(TaskStart)
      .toExternalTask(DeskQuestion)
      .onError(StepError.ExternalTask, toFinish(UnaskedFinish))
      .toFinish(TaskFinish),
  ],
})
class TaskWorkflow {}

@Action({
  timeout: seconds(5),
  name: "merge-action",
  description: "Merges the two answers",
  effect: "read-only",
  input: { answers: listOf(WorkflowFinishTextDto) },
  output: WorkflowFinishTextDto,
})
class MergeAction {
  execute(): Promise<WorkflowFinishTextDto> {
    return Promise.resolve({ text: "both" });
  }
}

@WorkflowStart({ name: "both-workflow-start", description: "s", input: WorkflowStartTextDto })
class BothStart {}
@WorkflowFinish({ name: "both-workflow-finish", description: "f", output: WorkflowFinishTextDto })
class BothFinish {}
@WorkflowFinish({ name: "neither-workflow-finish", description: "f", output: WorkflowStartTextDto })
class NeitherFinish {}
@Workflow({
  name: "both-workflow",
  version: "1.0.0",
  runTtl: days(2),
  historyTtl: Ttl.Forever,
  defaults: { models: { maxTokens: 1000 } },
  flow: [
    onStart(BothStart)
      .inParallel([toAgent(DeskAgent), toExternalTask(DeskQuestion)])
      .join()
      .onError(StepError, toFinish(NeitherFinish))
      .toAction(MergeAction)
      .toFinish(BothFinish),
  ],
})
class BothWorkflow {}

@Budget({ name: "exec-budget", scope: BudgetScope.Execution })
class ExecBudget implements BudgetHandler {
  maxSpend(): Usd {
    return usd(1);
  }
}
@Budget({ name: "tenant-daily-budget", scope: BudgetScope.Tenant, period: BudgetPeriod.Day })
class TenantDailyBudget implements BudgetHandler {
  maxSpend(): Usd {
    return usd(100);
  }
}
@Budget({ name: "app-daily-budget", scope: BudgetScope.Application, period: BudgetPeriod.Day })
class AppDailyBudget implements BudgetHandler {
  maxSpend(): Usd {
    return usd(100);
  }
}

@Application({
  name: "desk-application",
  version: "1.0.0",
  modelProvider: TestModelProvider,
  workflows: [DeskWorkflow, TaskWorkflow, BothWorkflow],
  providers: [DeskApprovalChannel, DeskQuestionChannel],
  budgets: [ExecBudget, TenantDailyBudget, AppDailyBudget],
})
class DeskApplication {}

const test = testWith(DeskApplication, {
  tracerProvider: new BasicTracerProvider({
    spanProcessors: [new SimpleSpanProcessor(exporter)],
  }),
});
const order = { text: "order" };

const asksOnce =
  (tool: string) =>
  (request: ModelRequest): ScriptedTurn =>
    request.kind === "chat" && request.messages.some(({ role }) => role === "tool")
      ? replyWith(WorkflowFinishTextDto, { text: "done" })
      : { kind: "tool-call", tool, args: order };

/** Who spent more than nothing. */
const paidBy = ({ byCaller }: CostReport): Record<string, number> =>
  Object.fromEntries(Object.entries(byCaller).filter(([, sum]) => sum > 0));

const PLACES = [
  ["an approval", DeskStart, "refund-tool", { approved: true }, "failed-workflow-finish"],
  [
    "an agent's question",
    DeskStart,
    "desk-question-external-task",
    { text: "yes" },
    "failed-workflow-finish",
  ],
  ["an external task's step", TaskStart, undefined, { text: "yes" }, "unasked-workflow-finish"],
] as const;

for (const [place, start, tool, answer, failed] of PLACES) {
  describe(`#1609: a peer called by the channel of ${place}`, () => {
    const caller =
      tool === undefined ? "external-task:desk-question-external-task" : `tool:${tool}`;

    test("its envelope claims the budget left after its own price", async ({ app, mockModel }) => {
      mockModel(DeskAgent).respondWith(asksOnce(tool ?? ""));

      const done = await execute(app, start, order);

      expect(done.status).toBe(ExecutionStatus.Finished);
      const [sent] = peer.agent.envelopes;
      expect(sent?.envelope.budget).toEqual({ remaining: "0.75", currency: "USD" });
    });

    for (const then of ["decide", "wait", "throw"] as const) {
      test(`${then}: recorded once with the step, charged once`, async ({ app, mockModel }) => {
        desk.then = then;
        mockModel(DeskAgent).respondWith(asksOnce(tool ?? ""));
        const opts = { includeRecord: true, threadId: "t-1", ownerId: "ann" } as const;

        let done = await execute(app, start, order, opts);
        if (then === "wait") {
          expect(done.status).toBe(ExecutionStatus.Paused);
          expect(paidBy(done.spend)).toEqual({ [caller]: PRICE });
          done = await app.resume(answerOf(done, answer), { ownerId: "ann", includeRecord: true });
        }

        expect(done.status).toBe(ExecutionStatus.Finished);
        if (then === "throw") expect(done.path.at(-1)).toBe(failed);
        expect(peer.agent.count("SendMessage")).toBe(1);
        expect(done.spend.totalUsd).toBeCloseTo(PRICE, 6);
        expect(paidBy(done.spend)).toEqual({ [caller]: PRICE });
        expect(done.record?.a2aCalls).toMatchObject([
          {
            agent: "pager-agent",
            operation: "execute",
            status: "succeeded",
            input: { text: "page the desk", doorCode: "<door-code>" },
            output: { text: "told" },
          },
        ]);
        // the call waited in the checkpoint as it was made: neither the record nor a span shows its sensitive field
        expect(JSON.stringify(done.record)).not.toContain(DOOR_CODE);
        const spans = exporter
          .getFinishedSpans()
          .map(({ attributes, events, status }) => JSON.stringify([attributes, events, status]));
        expect(spans.length).toBeGreaterThan(0);
        expect(spans.filter((span) => span.includes(DOOR_CODE))).toEqual([]);
      });
    }
  });
}

describe("#1609: several asks of one execution", () => {
  const opts = { includeRecord: true, threadId: "t-1", ownerId: "ann" } as const;
  const resumed = { ownerId: "ann", includeRecord: true } as const;

  test("two approvals of one move, each waited for: one record for each", async ({
    app,
    mockModel,
  }) => {
    desk.then = "wait";
    mockModel(DeskAgent).respondWith((request: ModelRequest): ScriptedTurn =>
      request.kind === "chat" && request.messages.some(({ role }) => role === "tool")
        ? replyWith(WorkflowFinishTextDto, { text: "done" })
        : {
            kind: "tool-calls",
            calls: [
              { kind: "tool-call", tool: "refund-tool", args: order },
              { kind: "tool-call", tool: "desk-question-external-task", args: order },
            ],
          },
    );

    const first = await execute(app, DeskStart, order, opts);
    const second = await app.resume(answerOf(first, { approved: true }), resumed);
    expect(second.status).toBe(ExecutionStatus.Paused);
    const done = await app.resume(answerOf(second, { text: "yes" }), resumed);

    expect(done.status).toBe(ExecutionStatus.Finished);
    const callIds = done.record?.a2aCalls?.map(({ step }) => step.callId) ?? [];
    expect(callIds).toHaveLength(2);
    expect(new Set(callIds).size).toBe(2);
    expect(done.spend.totalUsd).toBeCloseTo(2 * PRICE, 6);
  });

  test("a step that waits on while its sibling is answered keeps its record", async ({
    app,
    mockModel,
  }) => {
    desk.then = "wait";
    mockModel(DeskAgent).respondWith(asksOnce("refund-tool"));

    const both = await execute(app, BothStart, order, opts);
    expect(both.pending).toHaveLength(2);
    const isApproval = both.pending[0]?.target === "desk-tool-approval";
    const answers = [{ approved: true }, { text: "yes" }];
    const [first, last] = isApproval ? answers : answers.toReversed();
    const one = await app.resume(answerOf(both, first), resumed);
    expect(one.status).toBe(ExecutionStatus.Paused);
    const done = await app.resume(answerOf(one, last), resumed);

    expect(done.status).toBe(ExecutionStatus.Finished);
    expect(peer.agent.count("SendMessage")).toBe(2);
    expect(done.record?.a2aCalls?.map(({ step }) => step.nodeId).toSorted()).toEqual([
      "desk-agent",
      "desk-question-external-task",
    ]);
    expect(done.spend.totalUsd).toBeCloseTo(2 * PRICE, 6);
  });

  for (const asker of ["desk-agent", "desk-question-external-task"] as const) {
    test(`a branch of ${asker} whose ask fails after its call keeps the record`, async ({
      app,
      mockModel,
    }) => {
      desk.then = "throw";
      // the agent asks nobody when the external task is to fail
      mockModel(DeskAgent).respondWith(
        asker === "desk-agent"
          ? asksOnce("refund-tool")
          : () => replyWith(WorkflowFinishTextDto, { text: "done" }),
      );

      const done = await execute(app, BothStart, order, opts);

      expect(done.path.at(-1)).toBe("neither-workflow-finish");
      expect(peer.agent.count("SendMessage")).toBe(1);
      expect(done.record?.a2aCalls?.map(({ step }) => step.nodeId)).toEqual([asker]);
      expect(done.spend.totalUsd).toBeCloseTo(PRICE, 6);
    });
  }
});
