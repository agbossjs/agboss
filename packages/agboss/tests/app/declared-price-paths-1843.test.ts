/**
 * #1843 — a declared price on the paths beside a call's first attempt in a step of the path: in a branch of a launch, at
 * a resend of a call that failed for sure, at a call replayed in a branch, and at a recovery whose ledger fails or keeps
 * the call's entry no more. In memory and on SQLite; the resend also between two instances.
 */
import { beforeEach, describe, expect, vi } from "vitest";
import {
  Action,
  Application,
  Budget,
  BudgetPeriod,
  BudgetScope,
  ExecutionStatus,
  Idempotency,
  LogLevel,
  OutboundRecovery,
  Reconciliation,
  SpendRecorder,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  listOf,
  type BudgetHandler,
  type IdempotencySendOptions,
} from "../../src/index.js";
import type { Class } from "../../src/components/injection.js";
import { Text, WorkflowStartTextDto } from "../../src/dto/index.js";
import { CostLedgerRepository } from "../../src/infrastructure/cost-ledger.repository.js";
import { ExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import {
  OutboundCallRepository,
  OutboundCallStatus,
} from "../../src/infrastructure/outbound-call.repository.js";
import { SWEEP_EVERY } from "../../src/infrastructure/recovery.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { TestConcurrency, testWith, type TestApp } from "../../src/testing/index.js";
import { days, hours, minutes, seconds, usd, type Usd } from "../../src/units/index.js";
import { settle } from "./fixtures/fence-takeover.js";
import { execute, onStart, toAction } from "../helpers/flow.js";
import { logged, RecordingLogger, resetLogged } from "../helpers/log.js";
import { sqliteTestStorage } from "../infrastructure/sqlite/fixtures/sqlite-test-storage.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";

sqliteFilePerTest();

const ORDER = "order:1";

/** The bank: what it answers to a call of a name, what the call of the order costs, and what it was sent. */
const bank = {
  answers: new Map<string, "ok" | "unknown" | "refused">(),
  orderPrice: 0.6,
  sent: [] as string[],
  /** How long the bank keeps the order's record. */
  ttl: Ttl.Forever as IdempotencySendOptions<unknown, unknown>["ttl"],
};

/** The branch that pays later, and what it waits for. */
const later = { isStarted: false, isFirstBooked: false };

beforeEach(() => {
  bank.answers.clear();
  bank.orderPrice = 0.6;
  bank.sent.length = 0;
  bank.ttl = Ttl.Forever;
  later.isStarted = false;
  later.isFirstBooked = false;
  resetLogged();
});

@Budget({ name: "tenant-daily-budget", scope: BudgetScope.Tenant, period: BudgetPeriod.Day })
class TenantDailyBudget implements BudgetHandler {
  maxSpend(): Usd {
    return usd(1);
  }
}

@Budget({
  name: "application-daily-budget",
  scope: BudgetScope.Application,
  period: BudgetPeriod.Day,
})
class ApplicationDailyBudget implements BudgetHandler {
  maxSpend(): Usd {
    return usd(100);
  }
}

@Budget({ name: "exec-budget", scope: BudgetScope.Execution })
class ExecBudget implements BudgetHandler {
  maxSpend(): Usd {
    return usd(1);
  }
}

const pay = (idempotency: Idempotency, name: string, price: number, key?: string) =>
  idempotency.sendOnce({
    name,
    ...(key === undefined ? {} : { key }),
    target: "bank",
    operation: "charge",
    request: { name },
    timeout: seconds(1),
    ttl: bank.ttl,
    costPerCall: usd(price),
    onUnknown: "hold",
    isDefiniteFailure: () => bank.answers.get(name) === "refused",
    recovery: OutboundRecovery.permanentLookup<{ paid: boolean }>(() =>
      Promise.resolve(Reconciliation.unknown("not settled yet")),
    ),
    send: () => {
      bank.sent.push(name);
      return (bank.answers.get(name) ?? "ok") === "ok"
        ? Promise.resolve({ paid: true })
        : Promise.reject(new Error("no answer"));
    },
  });

const PAYING = {
  description: "Pays",
  effect: "idempotent",
  timeout: seconds(15),
  input: { message: WorkflowStartTextDto },
  deps: [Idempotency],
} as const;

/** An action that pays `price` under `name`. */
function payingOf(action: string, name: string, price: number): Class {
  @Action({ ...PAYING, name: `${action}-action` })
  class Paying {
    constructor(private readonly idempotency: Idempotency) {}

    async execute(): Promise<void> {
      await pay(this.idempotency, name, price);
    }
  }
  return Paying;
}

const First = payingOf("first-sixty", "first", 0.6);
const Second = payingOf("second-sixty", "second", 0.6);
const Over = payingOf("over", "over", 5);
const Ninety = payingOf("ninety", "ninety", 0.9);
/** Pays $0.60 once its sibling runs. */
@Action({ ...PAYING, name: "side-by-side-action" })
class SideBySide {
  constructor(private readonly idempotency: Idempotency) {}

  async execute(): Promise<void> {
    while (!later.isStarted) await settle();
    await pay(this.idempotency, "side", 0.6);
  }
}

/** Under way while its sibling pays, then pays what there is room for. */
@Action({ ...PAYING, name: "later-action" })
class Later {
  constructor(private readonly idempotency: Idempotency) {}

  async execute(): Promise<void> {
    later.isStarted = true;
    while (!later.isFirstBooked) await settle();
    await pay(this.idempotency, "later", 0.1);
  }
}

const Cheap = payingOf("cheap", "cheap", 0.1);
const Held = payingOf("held", "held", 0.1);

@Action({ ...PAYING, name: "order-action" })
class Order {
  constructor(private readonly idempotency: Idempotency) {}

  async execute(): Promise<void> {
    await pay(this.idempotency, "order", bank.orderPrice, ORDER);
  }
}

/** The same order under its business key, paid already, then another call there is room for. */
@Action({ ...PAYING, name: "order-again-action" })
class OrderAgain {
  constructor(private readonly idempotency: Idempotency) {}

  async execute(): Promise<void> {
    await pay(this.idempotency, "order", bank.orderPrice, ORDER);
    await pay(this.idempotency, "extra", 0.3);
  }
}

@Action({ ...PAYING, name: "give-back-action", description: "Gives the money back" })
class GiveBack {
  constructor(private readonly idempotency: Idempotency) {}

  async execute(): Promise<void> {
    await pay(this.idempotency, "back", 0.05);
  }
}

/** Two payments in one step, and what undoes them: cut off in the second one, it runs again only for its undo. */
@Action({
  ...PAYING,
  name: "two-payments-action",
  compensateWith: GiveBack,
  deps: [Idempotency, SpendRecorder],
})
class TwoPayments {
  constructor(
    private readonly idempotency: Idempotency,
    private readonly spendRecorder: SpendRecorder,
  ) {}

  async execute(): Promise<void> {
    // what only the second run spends, beside the prices it reads again
    if (bank.sent.includes("held"))
      this.spendRecorder.record({ service: "look-up", cost: usd(0.02) });
    await pay(this.idempotency, "cheap", 0.1);
    await pay(this.idempotency, "held", 0.1);
  }
}

@Action({
  name: "done-action",
  description: "Does nothing",
  effect: "at-least-once",
  reason: "it has no effect",
  timeout: seconds(15),
  input: { message: WorkflowStartTextDto },
})
class Done {
  execute(): Promise<void> {
    return Promise.resolve();
  }
}

class ItemDto {
  @Text({ prompt: "item" })
  item!: string;
}

@Action({
  name: "items-action",
  description: "Two items",
  effect: "at-least-once",
  reason: "it has no effect",
  timeout: seconds(15),
  input: { message: WorkflowStartTextDto },
  output: listOf(ItemDto),
})
class Items {
  execute(): Promise<ItemDto[]> {
    return Promise.resolve([{ item: "item-0" }, { item: "item-1" }]);
  }
}

@Action({
  name: "pay-item-action",
  description: "Pays for an item",
  effect: "idempotent",
  timeout: seconds(15),
  input: { item: ItemDto },
  deps: [Idempotency],
})
class PayItem {
  constructor(private readonly idempotency: Idempotency) {}

  async execute({ item }: { readonly item: ItemDto }): Promise<void> {
    await pay(this.idempotency, item.item, 0.6);
  }
}

function makeApp(name: string, isSqlite: boolean) {
  const workflowOf = (part: string, build: (start: Class, finish: Class) => unknown) => {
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
      runTtl: days(30),
      historyTtl: Ttl.Forever,
      flow: [build(Start, Finish)] as never,
    })
    class Flow {}
    return { start: Start as Class, flow: Flow };
  };

  const flows = {
    over: workflowOf("over", (s, f) =>
      onStart(s)
        .inParallel([toAction(Over), toAction(Done)])
        .join()
        .toFinish(f),
    ),
    branches: workflowOf("branches", (s, f) =>
      onStart(s)
        .inParallel([toAction(First), toAction(Second)])
        .join()
        .toFinish(f),
    ),
    siblings: workflowOf("siblings", (s, f) =>
      onStart(s)
        .inParallel([toAction(SideBySide), toAction(Later)])
        .join()
        .toFinish(f),
    ),
    items: workflowOf("items", (s, f) =>
      onStart(s)
        .toAction(Items)
        .forEachItem(toAction(PayItem), { takeFirst: 2, maxConcurrency: 1 })
        .join()
        .toFinish(f),
    ),
    order: workflowOf("order", (s, f) => onStart(s).toAction(Order).toFinish(f)),
    replayed: workflowOf("replayed", (s, f) =>
      onStart(s).toAction(Order).toAction(OrderAgain).toFinish(f),
    ),
    ninety: workflowOf("ninety", (s, f) => onStart(s).toAction(Ninety).toFinish(f)),
    single: workflowOf("single", (s, f) => onStart(s).toAction(First).toFinish(f)),
    undone: workflowOf("undone", (s, f) => onStart(s).toAction(TwoPayments).toFinish(f)),
    held: workflowOf("held", (s, f) => onStart(s).toAction(Cheap).toAction(Held).toFinish(f)),
  };

  @Application({
    name: `${name}-application`,
    version: "1.0.0",
    modelProvider: TestModelProvider,
    providers: [RecordingLogger],
    ...(isSqlite ? { storage: sqliteTestStorage({ pii: { secret: "PRICE_PII_SECRET" } }) } : {}),
    workflows: Object.values(flows).map(({ flow }) => flow),
    budgets: [TenantDailyBudget, ApplicationDailyBudget, ExecBudget],
    retention: { executionRecords: days(30) },
  })
  class PriceApplication {}

  return { application: PriceApplication, flows };
}

/** What the ledger holds for the tenant on the day of `now`. */
async function tenantSpent(app: TestApp, now: Date): Promise<number> {
  const usage = await app.resolve(CostLedgerRepository).findUsageByCounter({
    budget: "tenant-daily-budget",
    scope: BudgetScope.Tenant,
    key: "default",
    period: now.toISOString().slice(0, 10),
  });
  return usage.spent;
}

const callsOf = async (app: TestApp, status: OutboundCallStatus) =>
  (
    await app
      .resolve(OutboundCallRepository)
      .findAllByTenantIdAndStatus({ tenantId: "default", status, limit: 10 })
  ).items;

/** An operator found that the one pending call was carried out. */
async function settledExecuted(app: TestApp): Promise<void> {
  const [call] = await callsOf(app, OutboundCallStatus.Pending);
  if (call === undefined) throw new Error("no call is pending");
  await app.settleOutboundCall({
    tenantId: "default",
    id: call.idempotencyKey,
    outcome: "executed",
    result: { paid: true },
    actor: { id: "ada" },
    reason: "the bank shows it",
  });
}

const statusOf = async (app: TestApp, executionId: string) =>
  (await app.resolve(ExecutionRecordRepository).findByTenantIdAndRunId("default", executionId))
    ?.status;

const codesOf = (level: LogLevel) =>
  logged.filter((entry) => entry.level === level).map((entry) => entry.code);

const input = { text: "a" };

for (const store of ["memory", "sqlite"] as const) {
  const { application, flows } = makeApp(`price-${store}`, store === "sqlite");

  describe(`#1843: declared prices off the first attempt's path, on ${store}`, () => {
    const test = testWith(application, { storage: "listed" });

    test("a branch's call over the budget is refused before it is sent", async ({ app, clock }) => {
      await expect(execute(app, flows.over.start, input, { threadId: "t" })).rejects.toMatchObject({
        code: "limit.budget",
      });

      expect(bank.sent).toEqual([]);
      expect(await tenantSpent(app, clock.now())).toBe(0);
    });

    test("two branches cannot both take the room of one", async ({ app, clock }) => {
      await expect(
        execute(app, flows.branches.start, input, { threadId: "t" }),
      ).rejects.toMatchObject({ code: "limit.budget" });

      expect(bank.sent).toHaveLength(1);
      expect(await tenantSpent(app, clock.now())).toBe(0.6);
    });

    test("nor can two items of a list", async ({ app, clock }) => {
      await expect(execute(app, flows.items.start, input, { threadId: "t" })).rejects.toMatchObject(
        { code: "limit.budget" },
      );

      expect(bank.sent).toEqual(["item-0"]);
      expect(await tenantSpent(app, clock.now())).toBe(0.6);
    });

    test("a refused call sent again needs room for its price: none, and nothing is sent", async ({
      app,
      clock,
    }) => {
      bank.answers.set("order", "refused");
      await expect(execute(app, flows.order.start, input, { threadId: "t-1" })).rejects.toThrow();
      await execute(app, flows.ninety.start, input, { threadId: "t-2" });
      bank.answers.set("order", "ok");

      await expect(
        execute(app, flows.order.start, input, { threadId: "t-3" }),
      ).rejects.toMatchObject({ code: "limit.budget" });

      expect(bank.sent).toEqual(["order", "ninety"]);
      expect(await tenantSpent(app, clock.now())).toBe(0.9);
      expect(await callsOf(app, OutboundCallStatus.Failed)).toMatchObject([
        { name: "order", attempt: 1 },
      ]);
    });

    test("a refused call sent again is booked at its price now, to the counters of who sent it", async ({
      app,
      clock,
    }) => {
      bank.answers.set("order", "refused");
      await expect(execute(app, flows.order.start, input, { threadId: "t-1" })).rejects.toThrow();
      bank.answers.set("order", "ok");
      bank.orderPrice = 0.25;
      await clock.advance(days(1));

      const { status, executionId } = await execute(app, flows.order.start, input, {
        threadId: "t-2",
      });

      expect(status).toBe(ExecutionStatus.Finished);
      expect(await tenantSpent(app, clock.now())).toBe(0.25);
      const [call] = await callsOf(app, OutboundCallStatus.Completed);
      expect(call).toMatchObject({ attempt: 2, cost: { usd: 0.25 } });
      const period = clock.now().toISOString().slice(0, 10);
      expect(call?.cost?.counters).toContainEqual({
        budget: "tenant-daily-budget",
        scope: BudgetScope.Tenant,
        key: "default",
        period,
      });
      expect(call?.cost?.counters.map(({ key }) => key)).toContain(executionId);
    });

    test("a paid call replayed is not counted twice while the ledger is slow: the next one has its room", async ({
      app,
      clock,
    }) => {
      await app.ready();
      const ledger = app.resolve(CostLedgerRepository);
      const saveAll = ledger.saveAll.bind(ledger);
      vi.spyOn(ledger, "saveAll").mockImplementation(async (...write) => {
        for (let turn = 0; turn < 20; turn += 1) await settle();
        await saveAll(...write);
      });

      const { status } = await execute(app, flows.replayed.start, input, { threadId: "t" });

      expect(status).toBe(ExecutionStatus.Finished);
      expect(bank.sent).toEqual(["order", "extra"]);
      expect(await tenantSpent(app, clock.now())).toBeCloseTo(0.9, 9);
    });

    test("paid again under its business key once the first record's ttl is over: two payments, both booked", async ({
      app,
      clock,
    }) => {
      await app.ready();
      bank.ttl = hours(1);
      bank.orderPrice = 0.2;
      await execute(app, flows.order.start, input, { threadId: "t-1" });
      for (let minute = 0; minute < 180; minute += 1) await clock.advance(minutes(1));
      await execute(app, flows.order.start, input, { threadId: "t-2" });

      expect(bank.sent).toEqual(["order", "order"]);
      expect(await tenantSpent(app, clock.now())).toBe(0.4);
    });

    test("held for longer than the ledger keeps entries, then settled: the tree goes on", async ({
      app,
      clock,
    }) => {
      await app.ready();
      bank.answers.set("held", "unknown");
      const { executionId } = await execute(app, flows.held.start, input, { threadId: "t" });
      for (let hour = 0; hour < 72; hour += 1) await clock.advance(hours(1));

      await settledExecuted(app);
      for (let sweep = 0; sweep < 6; sweep += 1) await clock.advance(SWEEP_EVERY);

      expect(await statusOf(app, executionId)).toBe("answered");
      expect(bank.sent).toEqual(["cheap", "held"]);
      expect(codesOf(LogLevel.Error)).toEqual([]);
      expect(codesOf(LogLevel.Warn)).toContain("cost-ledger.booking-expired");
    });

    test.for([0, 72])(
      "cancelled over a call, settled %d hours later: the step run again for its undo books each spend once, and the tree ends at the first look",
      async (heldFor, { app, clock }) => {
        await app.ready();
        bank.answers.set("held", "unknown");
        const { executionId } = await execute(app, flows.undone.start, input, { threadId: "t" });
        await app.cancel("t");
        for (let hour = 0; hour < heldFor; hour += 1) await clock.advance(hours(1));
        await clock.advance(seconds(6));

        await settledExecuted(app);
        const settledAt = clock.now();
        for (let sweep = 0; sweep < 6; sweep += 1) await clock.advance(SWEEP_EVERY);

        expect(codesOf(LogLevel.Error)).toEqual([]);
        expect(codesOf(LogLevel.Warn)).not.toContain("execution.end-handed-over");
        expect(bank.sent).toEqual(["cheap", "held", "back"]);
        expect(await statusOf(app, executionId)).toBe("cancelled");
        expect((await app.listHeld({ tenantId: "default" })).items).toEqual([]);
        // the refund and the look-up are of this day; the payments too, unless they are three days old
        expect(await tenantSpent(app, settledAt)).toBeCloseTo(heldFor === 0 ? 0.27 : 0.07, 9);
      },
    );

    test("a ledger that fails once as the tree is taken: the next look takes it again", async ({
      app,
      clock,
    }) => {
      await app.ready();
      bank.answers.set("held", "unknown");
      const { executionId } = await execute(app, flows.held.start, input, { threadId: "t" });
      await clock.advance(seconds(5));
      await settledExecuted(app);
      const ledger = app.resolve(CostLedgerRepository);
      const write = vi.spyOn(ledger, "saveAll").mockRejectedValueOnce(new Error("ledger down"));

      // second by second: a lease left held would be renewed all along
      for (let second = 0; second < 180; second += 1) await clock.advance(seconds(1));

      expect(codesOf(LogLevel.Error)).toContain("cost-ledger.booking-failed");
      expect(write.mock.calls.length).toBeGreaterThan(1);
      expect(await statusOf(app, executionId)).toBe("answered");
      expect(await tenantSpent(app, clock.now())).toBe(0.2);
    });
  });
}

for (const store of ["memory", "sqlite"] as const) {
  const { application, flows } = makeApp(`price-real-${store}`, store === "sqlite");

  describe(`#1843: branches that pay at the same time, on ${store}`, () => {
    const test = testWith(application, { storage: "listed", concurrency: TestConcurrency.Real });

    test("a branch's paid call is counted once: its sibling is not stopped", async ({
      app,
      clock,
    }) => {
      await app.ready();
      const ledger = app.resolve(CostLedgerRepository);
      const saveAll = ledger.saveAll.bind(ledger);
      vi.spyOn(ledger, "saveAll").mockImplementation(async (...write) => {
        later.isFirstBooked = true;
        await saveAll(...write);
      });

      const { status } = await execute(app, flows.siblings.start, input, { threadId: "t" });

      expect(status).toBe(ExecutionStatus.Finished);
      expect(bank.sent).toEqual(["side", "later"]);
      expect(await tenantSpent(app, clock.now())).toBeCloseTo(0.7, 9);
    });
  });
}

const two = makeApp("price-two", true);

describe("#1843: a resend's price between two instances on sqlite", () => {
  const pair = testWith(two.application, { storage: "listed", instances: 2 });

  pair(
    "the price of the attempt under way is what the other instance finds reserved",
    async ({ apps, clock }) => {
      const [first, second] = apps as [TestApp, TestApp];
      await first.ready();
      await second.ready();
      bank.answers.set("order", "refused");
      bank.orderPrice = 0.3;
      await expect(
        execute(first, two.flows.order.start, input, { threadId: "t-1" }),
      ).rejects.toThrow();

      bank.answers.set("order", "unknown");
      bank.orderPrice = 0.6;
      const held = await execute(second, two.flows.order.start, input, { threadId: "t-2" });
      expect(held.status).toBe(ExecutionStatus.Paused);

      // $0.30, the price of the attempt that failed, would leave room for this one
      await expect(
        execute(first, two.flows.single.start, input, { threadId: "t-3" }),
      ).rejects.toMatchObject({ code: "limit.budget" });
      expect(bank.sent).toEqual(["order", "order"]);

      await clock.advance(seconds(5));
      await settledExecuted(first);
      expect(await tenantSpent(second, clock.now())).toBe(0.6);
    },
  );
});
