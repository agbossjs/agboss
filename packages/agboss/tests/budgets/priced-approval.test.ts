/**
 * #1609 — what the code of an approval pays (a channel's `send` that makes a priced call or records a spend) is the step's
 * spend like any other: booked once, in the budgets and in the execution's spend, whether the approver decides at once, the
 * execution pauses, or the ask fails after it was paid for.
 */
import { beforeEach, describe, expect, vi } from "vitest";
import {
  Agent,
  Application,
  Budget,
  BudgetPeriod,
  BudgetScope,
  Channel,
  ChannelOutcome,
  ExecutionStatus,
  ExternalTask,
  Idempotency,
  inline,
  OutboundRecovery,
  PauseRespondent,
  Reconciliation,
  SpendRecorder,
  StepError,
  Tool,
  ToolApproval,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type BudgetHandler,
  type CostReport,
} from "../../src/index.js";
import { WorkflowFinishTextDto, WorkflowStartTextDto } from "../../src/dto/index.js";
import { ExecutionHistoryRepository } from "../../src/infrastructure/execution-history.repository.js";
import { CostLedgerRepository } from "../../src/infrastructure/cost-ledger.repository.js";
import {
  replyWith,
  testWith,
  type ModelRequest,
  type ScriptedTurn,
  type TestApp,
} from "../../src/testing/index.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { days, seconds, usd, type Usd } from "../../src/units/index.js";
import { answerOf, execute, onStart, toFinish } from "../helpers/flow.js";

type Pays = "call" | "record";

const desk = {
  pays: "call" as Pays,
  price: 0.25,
  then: "decide" as "decide" | "reject" | "wait" | "throw",
  sent: 0,
  ran: 0,
};

beforeEach(() => {
  Object.assign(desk, { pays: "call", price: 0.25, then: "decide", sent: 0, ran: 0 });
});

/** A paid text message to the approver, then what the desk is set to. */
async function asked<TAnswer extends object>(
  idempotency: Idempotency,
  spendRecorder: SpendRecorder,
  decision: TAnswer,
) {
  if (desk.pays === "record") {
    desk.sent += 1;
    spendRecorder.record({ service: "sms", cost: usd(desk.price) });
  } else {
    await idempotency.sendOnce<{ to: string }, { sent: boolean }>({
      name: "sms",
      target: "sms",
      request: { to: "boss" },
      timeout: seconds(5),
      ttl: Ttl.Forever,
      costPerCall: usd(desk.price),
      recovery: OutboundRecovery.permanentLookup<{ sent: boolean }>(() =>
        Promise.resolve(Reconciliation.unknown("not asked")),
      ),
      send: () => {
        desk.sent += 1;
        return Promise.resolve({ sent: true });
      },
    });
  }
  if (desk.then === "throw") throw new Error("the desk is closed");
  if (desk.then === "wait") return ChannelOutcome.awaitReply();
  return ChannelOutcome.decided(
    desk.then === "reject" ? { approved: false, reason: "no" } : decision,
  );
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
  description: "Texts the desk",
  target: DeskApproval,
  ttl: days(1),
  deps: [Idempotency, SpendRecorder],
})
class DeskApprovalChannel {
  constructor(
    private readonly idempotency: Idempotency,
    private readonly spendRecorder: SpendRecorder,
  ) {}

  send() {
    return asked(this.idempotency, this.spendRecorder, { approved: true });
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
  description: "Texts the desk a question",
  target: DeskQuestion,
  ttl: days(1),
  deps: [Idempotency, SpendRecorder],
})
class DeskQuestionChannel {
  constructor(
    private readonly idempotency: Idempotency,
    private readonly spendRecorder: SpendRecorder,
  ) {}

  send() {
    return asked(this.idempotency, this.spendRecorder, { text: "yes" });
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
    desk.ran += 1;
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
@Workflow({
  name: "desk-workflow",
  version: "1.0.0",
  runTtl: days(2),
  historyTtl: Ttl.Forever,
  defaults: { models: { maxTokens: 1000 } },
  flow: [onStart(DeskStart).toAgent(DeskAgent).toFinish(DeskFinish)],
})
class DeskWorkflow {}

@WorkflowStart({ name: "closed-workflow-start", description: "s", input: WorkflowStartTextDto })
class ClosedStart {}
@WorkflowFinish({ name: "closed-workflow-finish", description: "f", output: WorkflowFinishTextDto })
class ClosedFinish {}
@WorkflowFinish({ name: "failed-workflow-finish", description: "f", output: WorkflowStartTextDto })
class FailedFinish {}
@Workflow({
  name: "closed-workflow",
  version: "1.0.0",
  runTtl: days(2),
  historyTtl: Ttl.Forever,
  defaults: { models: { maxTokens: 1000 } },
  flow: [
    onStart(ClosedStart)
      .toAgent(DeskAgent)
      .onError(StepError.Agent, toFinish(FailedFinish))
      .onError(StepError.PauseExpired, toFinish(FailedFinish))
      .toFinish(ClosedFinish),
  ],
})
class ClosedWorkflow {}

@WorkflowStart({ name: "parent-workflow-start", description: "s", input: WorkflowStartTextDto })
class ParentStart {}
@WorkflowFinish({ name: "parent-workflow-finish", description: "f", output: WorkflowFinishTextDto })
class ParentFinish {}
@WorkflowFinish({ name: "orphan-workflow-finish", description: "f", output: WorkflowStartTextDto })
class OrphanFinish {}
@Workflow({
  name: "parent-workflow",
  version: "1.0.0",
  runTtl: days(2),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(ParentStart)
      .toWorkflow(DeskWorkflow)
      .onError(StepError, toFinish(OrphanFinish))
      .toFinish(ParentFinish),
  ],
})
class ParentWorkflow {}

@Budget({ name: "tenant-daily-budget", scope: BudgetScope.Tenant, period: BudgetPeriod.Day })
class TenantDailyBudget implements BudgetHandler {
  maxSpend(): Usd {
    return usd(1);
  }
}
@Budget({ name: "exec-budget", scope: BudgetScope.Execution })
class ExecBudget implements BudgetHandler {
  maxSpend(): Usd {
    return usd(1);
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
  workflows: [DeskWorkflow, ClosedWorkflow, ParentWorkflow],
  providers: [DeskApprovalChannel, DeskQuestionChannel],
  budgets: [TenantDailyBudget, ExecBudget, AppDailyBudget],
  retention: { executionRecords: days(3) },
})
class DeskApplication {}

const test = testWith(DeskApplication);
const order = { text: "order" };

/** The agent asks for the tool, then ends with what it got. */
const asksOnce =
  (tool: string) =>
  (request: ModelRequest): ScriptedTurn =>
    request.kind === "chat" && request.messages.some(({ role }) => role === "tool")
      ? replyWith(WorkflowFinishTextDto, { text: "done" })
      : { kind: "tool-call", tool, args: order };

/** What the tenant's counter of the day holds. */
async function tenantSpent(app: TestApp, now: Date): Promise<number> {
  const usage = await app.resolve(CostLedgerRepository).findUsageByCounter({
    budget: "tenant-daily-budget",
    scope: BudgetScope.Tenant,
    key: "default",
    period: now.toISOString().slice(0, 10),
  });
  return usage.spent;
}

/**
 * Who spent what the ledger was given from now on: an entry counts once by its id. A priced call books its price as the
 * service's before its step reports it under the same id: the step's name for it is the one compared.
 */
async function ledgerCallersOf(app: TestApp): Promise<() => Record<string, number>> {
  await app.ready();
  const saved = vi.spyOn(app.resolve(CostLedgerRepository), "saveAll");
  return () => {
    const made = saved.mock.calls.flatMap(([, entries]) => entries).filter((e) => e.costUsd > 0);
    const isOwn = (id: string) =>
      made.some((e) => e.ledgerId === id && !e.caller.startsWith(SERVICE));
    const named = made.filter((e) => !e.caller.startsWith(SERVICE) || !isOwn(e.ledgerId));
    const entries = new Map(named.map((e) => [`${e.ledgerId} ${e.caller}`, e]));
    const sums: Record<string, number> = {};
    for (const { caller, costUsd } of entries.values())
      sums[caller] = (sums[caller] ?? 0) + costUsd;
    return sums;
  };
}
const SERVICE = "service:outbound:";

/** The spend is the call's of `tool`, and of nobody else: once, in the tools' category, as the ledger names it. */
function expectSpentBy(
  { spend }: { readonly spend: CostReport },
  tool: string,
  ledger: () => Record<string, number>,
): void {
  const paid = Object.entries(spend.byCaller).filter(([, sum]) => sum > 0);
  expect(paid).toEqual([[`tool:${tool}`, 0.25]]);
  expect(Object.entries(spend.byCategory).filter(([, sum]) => sum > 0)).toEqual([["tools", 0.25]]);
  expect(spend.totalUsd).toBeCloseTo(0.25, 6);
  expect(ledger()).toEqual({ [`tool:${tool}`]: 0.25 });
}

for (const [asks, tool, answer] of [
  ["an approval", "refund-tool", { approved: true }],
  ["a question", "desk-question-external-task", { text: "yes" }],
] as const) {
  describe(`#1609: what the channel of ${asks} pays inside an agent's loop`, () => {
    for (const pays of ["call", "record"] as const) {
      const how = pays === "call" ? "a priced sendOnce" : "SpendRecorder";

      test(`${how}, decided at once: booked once, the execution's spend`, async ({
        app,
        clock,
        mockModel,
      }) => {
        desk.pays = pays;
        const ledger = await ledgerCallersOf(app);
        mockModel(DeskAgent).respondWith(asksOnce(tool));

        const done = await execute(app, DeskStart, order);

        expect(done.status).toBe(ExecutionStatus.Finished);
        expect(desk.sent).toBe(1);
        expectSpentBy(done, tool, ledger);
        expect(await tenantSpent(app, clock.now())).toBeCloseTo(0.25, 6);
      });

      test(`${how}, then the pause: in the paused spend, counted once after the answer`, async ({
        app,
        clock,
        mockModel,
      }) => {
        desk.pays = pays;
        const ledger = await ledgerCallersOf(app);
        desk.then = "wait";
        mockModel(DeskAgent).respondWith(asksOnce(tool));

        const paused = await execute(app, DeskStart, order, { threadId: "t-1", ownerId: "ann" });

        expect(paused.status).toBe(ExecutionStatus.Paused);
        expectSpentBy(paused, tool, ledger);
        expect(await tenantSpent(app, clock.now())).toBeCloseTo(0.25, 6);

        const done = await app.resume(answerOf(paused, answer), { ownerId: "ann" });

        expect(done.status).toBe(ExecutionStatus.Finished);
        expect(desk.sent).toBe(1);
        expectSpentBy(done, tool, ledger);
        expect(await tenantSpent(app, clock.now())).toBeCloseTo(0.25, 6);
      });

      test(`${how}, then a failed ask: the side path's execution holds it once`, async ({
        app,
        clock,
        mockModel,
      }) => {
        desk.pays = pays;
        const ledger = await ledgerCallersOf(app);
        desk.then = "throw";
        mockModel(DeskAgent).respondWith(asksOnce(tool));

        const done = await execute(app, ClosedStart, order);

        expect(done.path.at(-1)).toBe("failed-workflow-finish");
        expectSpentBy(done, tool, ledger);
        expect(await tenantSpent(app, clock.now())).toBeCloseTo(0.25, 6);
      });

      test(`${how}, then nobody answers: the expired ask's spend is the same, counted once`, async ({
        app,
        clock,
        mockModel,
      }) => {
        desk.pays = pays;
        desk.then = "wait";
        const ledger = await ledgerCallersOf(app);
        mockModel(DeskAgent).respondWith(asksOnce(tool));
        const { executionId } = await execute(app, ClosedStart, order, { threadId: "t-1" });

        await clock.advance(days(1));
        const histories = app.resolve(ExecutionHistoryRepository);
        const ended = await vi.waitFor(async () => {
          const [record] = await histories.findAllByExecutionId(executionId);
          expect(record?.status).toBe(ExecutionStatus.Finished);
          return record;
        });

        expect(desk.sent).toBe(1);
        expect(desk.ran).toBe(0);
        if (ended === undefined) expect.fail("no history");
        expectSpentBy(ended, tool, ledger);
      });

      test(`${how}: the next one the budget has no room for is refused`, async ({
        app,
        clock,
        mockModel,
      }) => {
        desk.pays = pays;
        desk.price = pays === "call" ? 0.75 : 1;
        mockModel(DeskAgent).respondWith(asksOnce(tool));
        await execute(app, DeskStart, order).catch(() => undefined);
        const { ran } = desk;

        await expect(execute(app, DeskStart, order)).rejects.toThrow(/budget/);

        expect(desk.sent).toBe(1);
        expect(desk.ran).toBe(ran);
        expect(await tenantSpent(app, clock.now())).toBeCloseTo(desk.price, 6);
      });
    }
  });
}

describe("#1609: whose the spend of an ask is", () => {
  for (const pays of ["call", "record"] as const) {
    test(`${pays}: a rejected approval's is the tool's that never ran`, async ({
      app,
      mockModel,
    }) => {
      Object.assign(desk, { pays, then: "reject" });
      const ledger = await ledgerCallersOf(app);
      mockModel(DeskAgent).respondWith(asksOnce("refund-tool"));

      const done = await execute(app, DeskStart, order);

      expect(desk.ran).toBe(0);
      expectSpentBy(done, "refund-tool", ledger);
    });
  }

  for (const then of ["decide", "wait", "throw"] as const) {
    test(`${then}: a child's is in its parent's spend as the child and the ledger name it`, async ({
      app,
      mockModel,
    }) => {
      desk.then = then;
      const ledger = await ledgerCallersOf(app);
      mockModel(DeskAgent).respondWith(asksOnce("refund-tool"));

      const opts = { threadId: "t-1", ownerId: "ann" };
      let done = await execute(app, ParentStart, order, opts);
      if (then === "wait")
        done = await app.resume(answerOf(done, { approved: true }), { ownerId: "ann" });

      expect(done.status).toBe(ExecutionStatus.Finished);
      expectSpentBy(done, "refund-tool", ledger);
    });
  }
});
