/**
 * #1609 — a priced call in code no budget holds back: an automatic undo, a side path's undo action, a limit's own reaction.
 * It is never refused for a budget (the money has to go back), its declared price is booked once whatever ends the call,
 * and while its outcome is unknown the price is reserved for everybody else.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  Action,
  Application,
  Budget,
  BudgetPeriod,
  BudgetScope,
  CompensationReason,
  CompensationStatus,
  Decision,
  DecisionModel,
  ExecutionStatus,
  Idempotency,
  LimitError,
  OutboundRecovery,
  Reconciliation,
  SpendRecorder,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type BudgetHandler,
} from "../../src/index.js";
import { builtApplicationOf } from "../../src/application/create-app.js";
import { TEST_IDEMPOTENCY_KEYS } from "../../src/application/idempotency-key.js";
import type { Class } from "../../src/components/injection.js";
import { WorkflowStartTextDto } from "../../src/dto/index.js";
import { CostLedgerRepository } from "../../src/infrastructure/cost-ledger.repository.js";
import { SWEEP_EVERY } from "../../src/infrastructure/recovery.js";
import {
  TestDecisionsModelProvider,
  TestModelProvider,
} from "../../src/testing/test-model-provider.js";
import { TestConcurrency, testWith, type TestApp } from "../../src/testing/index.js";
import type { DecideSpec } from "../../src/llm/gateway.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { ScriptBook } from "../../src/testing/script-book.js";
import { createScriptedGateway } from "../../src/testing/scripted-gateway.js";
import { days, seconds, usd, type Usd } from "../../src/units/index.js";
import { usageRecord } from "../helpers.js";
import { execute, onStart, toAction, toFinish, toWorkflow } from "../helpers/flow.js";
import { sqliteTestStorage } from "../infrastructure/sqlite/fixtures/sqlite-test-storage.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";

sqliteFilePerTest();

const CHARGE = 0.5;
const REFUND = 0.75;

const bank = {
  /** What the booking pays: the tenant's whole budget is $1. */
  booking: CHARGE,
  refund: "ok" as "ok" | "unknown",
  onUnknown: "hold" as "hold" | "fail",
  sent: [] as string[],
  /** The refund was paid, its undo action still at work until `goOn` is called; a step's payment waits for `payAfter`. */
  whenRefunded: undefined as ((goOn: () => void) => void) | undefined,
  payAfter: Promise.resolve(),
};

beforeEach(() => {
  bank.booking = CHARGE;
  bank.refund = "ok";
  bank.onUnknown = "hold";
  bank.sent.length = 0;
  bank.whenRefunded = undefined;
  bank.payAfter = Promise.resolve();
});

/** Until the undo action is at work after its payment: what lets it go on. */
const refunded = (): Promise<() => void> =>
  new Promise((resolve) => {
    bank.whenRefunded = resolve;
  });

@Budget({ name: "app-daily-budget", scope: BudgetScope.Application, period: BudgetPeriod.Day })
class AppDailyBudget implements BudgetHandler {
  maxSpend(): Usd {
    return usd(100);
  }
}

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

class DeclinedError extends Error {}

interface Told {
  readonly message: WorkflowStartTextDto;
}

const paid = (idempotency: Idempotency, name: string, price: number, isUnknown = false) =>
  idempotency.sendOnce({
    name,
    target: "bank",
    operation: "pay",
    request: { name },
    timeout: seconds(1),
    ttl: Ttl.Forever,
    costPerCall: usd(price),
    onUnknown: bank.onUnknown,
    recovery: OutboundRecovery.permanentLookup<{ paid: boolean }>(() =>
      Promise.resolve(Reconciliation.unknown("still waiting")),
    ),
    send: () => {
      bank.sent.push(name);
      return isUnknown ? Promise.reject(new Error("timeout")) : Promise.resolve({ paid: true });
    },
  });

@Action({
  name: "refund-action",
  description: "Gives the money back through a priced call",
  effect: "idempotent",
  timeout: seconds(15),
  input: { message: WorkflowStartTextDto },
  deps: [Idempotency],
})
class RefundAction {
  constructor(private readonly idempotency: Idempotency) {}

  async execute(_input: Told): Promise<void> {
    await paid(this.idempotency, "refund", REFUND, bank.refund === "unknown");
    await new Promise<void>((goOn) => {
      if (bank.whenRefunded === undefined) goOn();
      else bank.whenRefunded(goOn);
    });
  }
}

@Action({
  name: "book-action",
  description: "Books, and records what that cost",
  effect: "at-least-once",
  reason: "it changes nothing outside the test",
  timeout: seconds(15),
  input: { message: WorkflowStartTextDto },
  compensateWith: RefundAction,
  deps: [SpendRecorder],
})
class BookAction {
  constructor(private readonly spendRecorder: SpendRecorder) {}

  execute(_input: Told): Promise<void> {
    this.spendRecorder.record({ service: "bank", cost: usd(bank.booking) });
    return Promise.resolve();
  }
}

@Action({
  name: "refund-asked-action",
  description: "Asks a model about the refund",
  effect: "idempotent",
  timeout: seconds(15),
  input: { message: WorkflowStartTextDto },
  deps: [DecisionModel, Idempotency],
})
class RefundAskedAction {
  constructor(
    private readonly decisionModel: DecisionModel,
    private readonly idempotency: Idempotency,
  ) {}

  async execute({ message }: Told): Promise<void> {
    await this.decisionModel.decide(
      { state: { text: message.text }, questions: { fine: Decision.boolean("Is it fine?") } },
      { modelProvider: TestDecisionsModelProvider },
    );
    await paid(this.idempotency, "asked", 0);
  }
}

@Action({
  name: "book-asked-action",
  description: "Books for the whole budget; its undo asks a model",
  effect: "at-least-once",
  reason: "it changes nothing outside the test",
  timeout: seconds(15),
  input: { message: WorkflowStartTextDto },
  compensateWith: RefundAskedAction,
  deps: [SpendRecorder],
})
class BookAskedAction {
  constructor(private readonly spendRecorder: SpendRecorder) {}

  execute(_input: Told): Promise<void> {
    this.spendRecorder.record({ service: "bank", cost: usd(1) });
    return Promise.resolve();
  }
}

@Action({
  name: "survey-action",
  description: "Costs what the booking costs, and has no undo",
  effect: "at-least-once",
  reason: "it changes nothing outside the test",
  timeout: seconds(15),
  input: { message: WorkflowStartTextDto },
  deps: [SpendRecorder],
})
class SurveyAction {
  constructor(private readonly spendRecorder: SpendRecorder) {}

  execute(_input: Told): Promise<void> {
    this.spendRecorder.record({ service: "survey", cost: usd(bank.booking) });
    return Promise.resolve();
  }
}

@Action({
  name: "decline-action",
  description: "Fails",
  effect: "at-least-once",
  reason: "it changes nothing outside the test",
  timeout: seconds(15),
  input: { message: WorkflowStartTextDto },
})
class DeclineAction {
  execute(_input: Told): Promise<void> {
    return Promise.reject(new DeclinedError("declined"));
  }
}

@Action({
  name: "notify-action",
  description: "Tells somebody through a priced call",
  effect: "idempotent",
  timeout: seconds(15),
  input: { message: WorkflowStartTextDto },
  deps: [Idempotency],
})
class NotifyAction {
  constructor(private readonly idempotency: Idempotency) {}

  async execute(_input: Told): Promise<void> {
    await paid(this.idempotency, "notify", REFUND);
  }
}

@Action({
  name: "pay-action",
  description: "Pays through a priced call, as a step like any other",
  effect: "idempotent",
  timeout: seconds(15),
  input: { message: WorkflowStartTextDto },
  deps: [Idempotency],
})
class PayAction {
  constructor(private readonly idempotency: Idempotency) {}

  async execute(_input: Told): Promise<void> {
    await bank.payAfter;
    await paid(this.idempotency, "pay", REFUND);
  }
}

interface Flowed {
  readonly start: Class;
  readonly flow: Class;
}

function makeApp(name: string, isSqlite: boolean) {
  const flows: Class[] = [];
  const wf = (part: string, build: (start: Class, finish: Class) => unknown): Flowed => {
    @WorkflowStart({
      name: `${name}-${part}-workflow-start`,
      description: part,
      input: WorkflowStartTextDto,
    })
    class Start {}
    @WorkflowFinish({
      name: `${name}-${part}-workflow-finish`,
      description: part,
      output: WorkflowStartTextDto,
    })
    class Finish {}
    @Workflow({
      name: `${name}-${part}-workflow`,
      version: "1.0.0",
      runTtl: days(1),
      historyTtl: Ttl.Forever,
      flow: [build(Start, Finish)] as never,
    })
    class Flow {}
    flows.push(Flow);
    return { start: Start, flow: Flow };
  };

  const automatic = wf("automatic", (s, f) =>
    onStart(s).toAction(BookAction).toAction(DeclineAction).toFinish(f),
  );
  const sidePath = wf("side", (s, f) =>
    onStart(s)
      .toAction(BookAction)
      .toAction(DeclineAction)
      .onError(DeclinedError, toAction(RefundAction).toFinish(f))
      .toFinish(f),
  );
  const limit = wf("limit", (s, f) =>
    onStart(s)
      .toAction(SurveyAction)
      .toAction(DeclineAction)
      .onError(LimitError.Budget, toAction(NotifyAction).toFinish(f))
      .toFinish(f),
  );
  // the same undo, started by each part of a tree that can end on its own
  const child = wf("child", (s, f) =>
    onStart(s).toAction(BookAction).toAction(DeclineAction).toFinish(f),
  );
  const booked = wf("booked", (s, f) => onStart(s).toAction(BookAction).toFinish(f));
  const parts = {
    "the execution's end": automatic,
    "a failed child": wf("parent", (s, f) => onStart(s).toWorkflow(child.flow).toFinish(f)),
    "a failed step after a finished child": wf("later", (s, f) =>
      onStart(s)
        .toWorkflow(booked.flow)
        .toAction(DeclineAction)
        .onError(DeclinedError, toFinish(f))
        .toFinish(f),
    ),
    "a failed join": wf("join", (s, f) =>
      onStart(s)
        .inParallel([toAction(BookAction), toAction(DeclineAction)])
        .join()
        .toFinish(f),
    ),
    "a refund the budget held back": wf("held-back", (s, f) =>
      onStart(s)
        .toAction(BookAction)
        .toAction(RefundAction)
        .onError(LimitError.Budget, toFinish(f))
        .toFinish(f),
    ),
  };
  const asked = wf("asked", (s, f) =>
    onStart(s).toAction(BookAskedAction).toAction(DeclineAction).toFinish(f),
  );
  const step = wf("step", (s, f) => onStart(s).toAction(PayAction).toFinish(f));
  // the undo is of a branch that goes on by itself: its sibling is not cancelled
  const beside = wf("beside", (s, f) =>
    onStart(s)
      .inParallel([
        toWorkflow(parts["a failed step after a finished child"].flow),
        toAction(PayAction),
      ])
      .join()
      .toFinish(f),
  );

  @Application({
    name: `${name}-application`,
    version: "1.0.0",
    modelProvider: TestModelProvider,
    ...(isSqlite ? { storage: sqliteTestStorage({ pii: { secret: "RES_PII_SECRET" } }) } : {}),
    workflows: flows,
    budgets: [AppDailyBudget, TenantDailyBudget, ExecBudget],
    retention: { executionRecords: days(1) },
  })
  class PricedUndoApplication {}
  return {
    application: PricedUndoApplication,
    automatic,
    sidePath,
    limit,
    step,
    beside,
    parts,
    asked,
  };
}

/** What the tenant's counter of the day holds. */
async function tenantSpent(app: Pick<TestApp, "resolve">, now: Date): Promise<number> {
  const usage = await app.resolve(CostLedgerRepository).findUsageByCounter({
    budget: "tenant-daily-budget",
    scope: BudgetScope.Tenant,
    key: "default",
    period: now.toISOString().slice(0, 10),
  });
  return usage.spent;
}

const settledAs = async (app: TestApp, outcome: "executed" | "not-executed") => {
  const { calls } = await app.pendingOutboundCallsOf({ tenantId: "default" });
  expect(calls.map((call) => call.name)).toEqual(["refund"]);
  await app.settleOutboundCall({
    tenantId: "default",
    id: calls[0]?.idempotencyKey ?? "",
    outcome,
    actor: { id: "ada" },
    reason: "looked it up",
  });
};

for (const store of ["memory", "sqlite"] as const) {
  const built = makeApp(`undo1609-${store}`, store === "sqlite");
  const order = { text: "order" };

  describe(`#1609: priced calls no budget holds back, on ${store}`, () => {
    const test = testWith(built.application, {
      storage: "listed",
      concurrency: TestConcurrency.Real,
    });

    test.for([0.5, 1])(
      "an automatic undo's call goes out and is booked once, the booking having cost %d dollars",
      async (booking, { app, clock }) => {
        bank.booking = booking;

        // at $1 the budget itself fails the execution, below it the declined step does
        await expect(execute(app, built.automatic.start, order)).rejects.toThrow(
          booking === 1 ? /allows \$1/ : /declined/,
        );

        expect(bank.sent).toEqual(["refund"]);
        expect(await tenantSpent(app, clock.now())).toBeCloseTo(booking + REFUND, 6);
      },
    );

    test("an automatic undo's call of unknown outcome stays reserved, and is booked once when settled", async ({
      app,
      clock,
    }) => {
      bank.refund = "unknown";
      const held = await execute(app, built.automatic.start, order, { threadId: "t-held" });
      expect(held.status).toBe(ExecutionStatus.Paused);
      expect(await tenantSpent(app, clock.now())).toBeCloseTo(CHARGE, 6);

      // $0.50 spent and $0.75 reserved: another execution of the tenant has no room for a step
      await expect(execute(app, built.step.start, order)).rejects.toMatchObject({
        code: "limit.budget",
      });
      expect(bank.sent).toEqual(["refund"]);

      await clock.advance(seconds(5));
      await settledAs(app, "executed");
      expect(await tenantSpent(app, clock.now())).toBeCloseTo(CHARGE + REFUND, 6);

      // the hold ends by itself, the undo runs again and reads the call: neither sent nor booked a second time
      for (let sweep = 0; sweep < 4; sweep += 1) await clock.advance(SWEEP_EVERY);
      expect(bank.sent).toEqual(["refund"]);
      expect(await tenantSpent(app, clock.now())).toBeCloseTo(CHARGE + REFUND, 6);
    });

    test.for(Object.entries(built.parts))(
      "the undo of %s: its call of unknown outcome is booked when an operator finds it carried out",
      async ([part, { start }], { app, clock }) => {
        bank.refund = "unknown";
        bank.onUnknown = "fail";
        if (part === "a refund the budget held back") bank.booking = 1;
        await execute(app, start, order).catch(() => undefined);
        expect(bank.sent).toEqual(["refund"]);
        expect(await tenantSpent(app, clock.now())).toBeCloseTo(bank.booking, 6);

        await clock.advance(seconds(5));
        await settledAs(app, "executed");

        expect(await tenantSpent(app, clock.now())).toBeCloseTo(bank.booking + REFUND, 6);
      },
    );

    test.for(Object.entries(built.parts))(
      "the undo of %s: its finished payment counts while it is still at work, for another execution",
      async ([part, { start }], { app, clock }) => {
        // without the refund there is room for a payment, with it there is none
        bank.booking = part === "a refund the budget held back" ? 1 : 0.1;
        const atWork = refunded();
        const undoing = execute(app, start, order).catch(() => undefined);
        const goOn = await atWork;

        const other = execute(app, built.step.start, order);
        await expect(other).rejects.toMatchObject({ code: "limit.budget" });
        expect(await tenantSpent(app, clock.now())).toBeCloseTo(bank.booking + REFUND, 6);
        goOn();
        await undoing;

        expect(bank.sent).toEqual(["refund"]);
        expect(await tenantSpent(app, clock.now())).toBeCloseTo(bank.booking + REFUND, 6);
      },
    );

    test("an undo's finished payment counts while it is still at work, for a sibling branch", async ({
      app,
      clock,
    }) => {
      bank.booking = 0.1;
      const atWork = refunded();
      bank.payAfter = atWork.then(() => undefined);
      const running = execute(app, built.beside.start, order);
      const refused = expect(running).rejects.toMatchObject({ code: "limit.budget" });
      const goOn = await atWork;
      // the sibling asks for its payment now; its launch cannot end before the undo does
      for (let turn = 0; turn < 20; turn += 1) await new Promise((next) => setImmediate(next));
      goOn();
      await refused;

      expect(bank.sent).toEqual(["refund"]);
      expect(await tenantSpent(app, clock.now())).toBeCloseTo(0.1 + REFUND, 6);
    });

    test("a reservation of an undo's call is released once it is settled as not executed", async ({
      app,
      clock,
    }) => {
      bank.refund = "unknown";
      bank.onUnknown = "fail";
      bank.booking = 0.2;
      await expect(execute(app, built.automatic.start, order)).rejects.toThrow();
      await expect(execute(app, built.step.start, order)).rejects.toMatchObject({
        code: "limit.budget",
      });

      await clock.advance(seconds(5));
      await settledAs(app, "not-executed");

      expect(await execute(app, built.step.start, order)).toMatchObject({
        status: ExecutionStatus.Finished,
      });
      expect(await tenantSpent(app, clock.now())).toBeCloseTo(0.2 + REFUND, 6);
    });

    test("a side path's undo is not refused for the price of its call", async ({ app, clock }) => {
      const done = await execute(app, built.sidePath.start, order);

      expect(done.status).toBe(ExecutionStatus.Finished);
      expect(done.compensations).toMatchObject([
        { reason: CompensationReason.SidePath, status: CompensationStatus.Compensated },
      ]);
      expect(bank.sent).toEqual(["refund"]);
      expect(await tenantSpent(app, clock.now())).toBeCloseTo(CHARGE + REFUND, 6);
    });

    test("the reaction to an exhausted budget makes its priced call", async ({ app, clock }) => {
      bank.booking = 1;

      const done = await execute(app, built.limit.start, order);

      expect(done.status).toBe(ExecutionStatus.Finished);
      expect(bank.sent).toEqual(["notify"]);
      expect(await tenantSpent(app, clock.now())).toBeCloseTo(1 + REFUND, 6);
    });

    test("a step like any other is still refused before its call is sent", async ({ app }) => {
      bank.booking = CHARGE;
      await expect(execute(app, built.automatic.start, order)).rejects.toThrow(/declined/);
      bank.sent.length = 0;

      await expect(execute(app, built.step.start, order)).rejects.toMatchObject({
        code: "limit.budget",
      });

      expect(bank.sent).toEqual([]);
    });
  });
}

it("#1609: an undo's model call is made past a spent budget, and counted once", async () => {
  const built = makeApp("undo1609-asked", false);
  const decide = vi.fn((spec: DecideSpec) =>
    Promise.resolve({
      answers: { fine: { type: "boolean" as const, probability: 0.9 } },
      usage: usageRecord(spec.caller, 0.25),
    }),
  );
  const clock = new VirtualClock();
  const gateway = { ...createScriptedGateway(new ScriptBook()), decide };
  const options = { gateway, withoutIdempotencyKeys: true as const }; // the test's keys, below
  const { app } = await builtApplicationOf(built.application, options, {
    clock,
    registersBuild: true,
    idempotencyTestKeys: TEST_IDEMPOTENCY_KEYS,
  });

  await expect(execute(app, built.asked.start, { text: "order" })).rejects.toMatchObject({
    code: "limit.budget",
  });

  expect(decide).toHaveBeenCalledTimes(1);
  expect(bank.sent).toEqual(["asked"]);
  expect(await tenantSpent(app, clock.now())).toBeCloseTo(1.25, 6);
  await app.close();
});
