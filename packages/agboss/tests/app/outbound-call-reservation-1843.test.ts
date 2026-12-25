/**
 * #1843 — declared price reservation for outbound calls: a call's `costPerCall` stays reserved against `@Budget` while
 * its outcome is unknown (stored in `OutboundCallRepository`, not memory), holds over restarts, takeovers, pauses, holds,
 * cancels, and for a child against the root's budget; booked ONCE when settled or reconciled as executed; released when
 * not executed. Never twice, never lost, never negative.
 */
import { beforeEach, describe, expect } from "vitest";
import {
  Action,
  Application,
  Budget,
  BudgetPeriod,
  BudgetScope,
  ChildPlacement,
  ExecutionStatus,
  Idempotency,
  OutboundRecovery,
  Reconciliation,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type BudgetHandler,
} from "../../src/index.js";
import type { Class } from "../../src/components/injection.js";
import { WorkflowStartTextDto } from "../../src/dto/index.js";
import { SWEEP_EVERY } from "../../src/infrastructure/recovery.js";
import { CostLedgerRepository } from "../../src/infrastructure/cost-ledger.repository.js";
import { OutboundCallRepository } from "../../src/infrastructure/outbound-call.repository.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { testWith, type TestApp } from "../../src/testing/index.js";
import { days, seconds, usd, type Usd } from "../../src/units/index.js";
import { execute, onStart } from "../helpers/flow.js";
import { settle } from "./fixtures/fence-takeover.js";
import { sqliteTestStorage } from "../infrastructure/sqlite/fixtures/sqlite-test-storage.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";

sqliteFilePerTest();

const bank = {
  outcome: "unknown" as "unknown" | "ok" | "definite-fail",
  reconcile: "unknown" as "unknown" | "completed" | "not-executed",
  sent: [] as string[],
};

beforeEach(() => {
  bank.outcome = "unknown";
  bank.reconcile = "unknown";
  bank.sent.length = 0;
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

function sendPriced(
  idempotency: Idempotency,
  name: string,
  price: Usd,
  onUnknown: "hold" | "fail" = "hold",
) {
  return idempotency.sendOnce({
    name,
    target: "stripe",
    operation: "charge",
    request: { name },
    timeout: seconds(1),
    ttl: Ttl.Forever,
    costPerCall: price,
    onUnknown,
    isDefiniteFailure: () => bank.outcome === "definite-fail",
    recovery: OutboundRecovery.permanentLookup<{ paid: boolean }>(() => {
      if (bank.reconcile === "completed")
        return Promise.resolve(Reconciliation.completed({ paid: true }));
      if (bank.reconcile === "not-executed") return Promise.resolve(Reconciliation.notExecuted());
      return Promise.resolve(Reconciliation.unknown("still waiting"));
    }),
    send: () => {
      bank.sent.push(name);
      if (bank.outcome === "ok") return Promise.resolve({ paid: true });
      return Promise.reject(new Error("timeout"));
    },
  });
}

@Action({
  name: "charge-sixty-action",
  description: "Charges $0.60",
  effect: "idempotent",
  timeout: seconds(15),
  input: { message: WorkflowStartTextDto },
  deps: [Idempotency],
})
class ChargeSixtyAction {
  constructor(private readonly idempotency: Idempotency) {}

  async execute({ message }: { readonly message: WorkflowStartTextDto }): Promise<void> {
    await sendPriced(this.idempotency, message.text, usd(0.6), "fail");
  }
}

@Action({
  name: "charge-held-action",
  description: "Charges $0.60 and holds on unknown outcome",
  effect: "idempotent",
  timeout: seconds(15),
  input: { message: WorkflowStartTextDto },
  deps: [Idempotency],
})
class ChargeHeldAction {
  constructor(private readonly idempotency: Idempotency) {}

  async execute({ message }: { readonly message: WorkflowStartTextDto }): Promise<void> {
    await sendPriced(this.idempotency, message.text, usd(0.6), "hold");
  }
}

@Action({
  name: "charge-second-sixty-action",
  description: "Tries a second $0.60 charge",
  effect: "idempotent",
  timeout: seconds(15),
  input: { message: WorkflowStartTextDto },
  deps: [Idempotency],
})
class ChargeSecondSixtyAction {
  constructor(private readonly idempotency: Idempotency) {}

  async execute({ message }: { readonly message: WorkflowStartTextDto }): Promise<void> {
    await sendPriced(this.idempotency, `${message.text}-2`, usd(0.6), "fail");
  }
}

@Action({
  name: "charge-negative-action",
  description: "Tries a negative price",
  effect: "idempotent",
  timeout: seconds(15),
  input: { message: WorkflowStartTextDto },
  deps: [Idempotency],
})
class ChargeNegativeAction {
  constructor(private readonly idempotency: Idempotency) {}

  async execute(): Promise<void> {
    await sendPriced(this.idempotency, "neg", usd(-0.5), "fail");
  }
}

@Action({
  name: "catch-unknown-action",
  description: "Calls $0.60 (unknown, caught), then tries $0.60 again",
  effect: "idempotent",
  timeout: seconds(15),
  input: { message: WorkflowStartTextDto },
  deps: [Idempotency],
})
class CatchUnknownAction {
  constructor(private readonly idempotency: Idempotency) {}

  async execute({ message }: { readonly message: WorkflowStartTextDto }): Promise<void> {
    await sendPriced(this.idempotency, `${message.text}-1`, usd(0.6), "fail").catch(
      () => undefined,
    );
    await sendPriced(this.idempotency, `${message.text}-2`, usd(0.6), "fail");
  }
}

function makeApp(name: string, isSqlite: boolean) {
  const wf = (
    part: string,
    build: (start: Class, finish: Class) => unknown[],
    placement?: ChildPlacement,
  ) => {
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
      ...(placement === undefined ? {} : { placement }),
      flow: build(Start, Finish) as never,
    })
    class Flow {}
    return { start: Start as Class, flow: Flow };
  };

  const single = wf("single", (s, f) => [onStart(s).toAction(ChargeSixtyAction).toFinish(f)]);
  const held = wf("held", (s, f) => [onStart(s).toAction(ChargeHeldAction).toFinish(f)]);
  const caught = wf("caught", (s, f) => [onStart(s).toAction(CatchUnknownAction).toFinish(f)]);
  const neg = wf("neg", (s, f) => [onStart(s).toAction(ChargeNegativeAction).toFinish(f)]);
  const child = wf(
    "child",
    (s, f) => [onStart(s).toAction(ChargeHeldAction).toFinish(f)],
    ChildPlacement.AnyWorker,
  );
  const parent = wf("parent", (s, f) => [
    onStart(s).toWorkflow(child.flow).toAction(ChargeSecondSixtyAction).toFinish(f),
  ]);

  @Application({
    name: `${name}-application`,
    version: "1.0.0",
    modelProvider: TestModelProvider,
    ...(isSqlite ? { storage: sqliteTestStorage({ pii: { secret: "RES_PII_SECRET" } }) } : {}),
    workflows: [single.flow, held.flow, caught.flow, neg.flow, child.flow, parent.flow],
    budgets: [AppDailyBudget, TenantDailyBudget, ExecBudget],
    retention: { executionRecords: days(1) },
  })
  class ResApplication {}

  return {
    application: ResApplication,
    single: single.start,
    held: held.start,
    caught: caught.start,
    neg: neg.start,
    parent: parent.start,
  };
}

/** Reads today's tenant-daily-budget counter from the ledger. */
async function tenantSpent(app: TestApp, now: Date): Promise<number> {
  const period = now.toISOString().slice(0, 10);
  const usage = await app.resolve(CostLedgerRepository).findUsageByCounter({
    budget: "tenant-daily-budget",
    scope: BudgetScope.Tenant,
    key: "default",
    period,
  });
  return usage.spent;
}

/** Reads the single pending call's idempotency key for `default`. */
async function pendingCallId(app: TestApp): Promise<string> {
  const { calls } = await app.pendingOutboundCallsOf({ tenantId: "default" });
  const first = calls[0];
  if (first === undefined) throw new Error("expected a pending outbound call");
  return first.idempotencyKey;
}

for (const store of ["memory", "sqlite"] as const) {
  const built = makeApp(`res1843-${store}`, store === "sqlite");

  describe(`#1843: outbound-call price reservation on ${store}`, () => {
    const test = testWith(built.application, { storage: "listed" });

    test("reserves declared price while unknown so a second call cannot overspend, releases on not-executed", async ({
      app,
      clock,
    }) => {
      // First call ($0.60) is unknown; second call ($0.60) inside the same execution would exceed $1.00
      await expect(
        execute(app, built.caught, { text: "order-1" }, { threadId: "t-1" }),
      ).rejects.toMatchObject({ code: "limit.budget" });
      expect(bank.sent).toEqual(["order-1-1"]);
      expect(await tenantSpent(app, clock.now())).toBe(0);

      // A new execution on the same tenant also sees the $0.60 reservation and refuses another $0.60 call
      await expect(
        execute(app, built.single, { text: "order-2" }, { threadId: "t-2" }),
      ).rejects.toMatchObject({ code: "limit.budget" });

      // Advance past attempt timeout, settle as not-executed -> reservation is released!
      await clock.advance(seconds(5));
      const id = await pendingCallId(app);
      await app.settleOutboundCall({
        tenantId: "default",
        id,
        outcome: "not-executed",
        actor: { id: "ada" },
        reason: "bank never received it",
      });
      expect(await tenantSpent(app, clock.now())).toBe(0);

      // Now a $0.60 call succeeds!
      bank.outcome = "ok";
      const ok = await execute(app, built.single, { text: "order-3" }, { threadId: "t-3" });
      expect(ok.status).toBe(ExecutionStatus.Finished);
      expect(await tenantSpent(app, clock.now())).toBeCloseTo(0.6, 6);
    });

    test("books declared price ONCE when settled as executed (including retried settlement)", async ({
      app,
      clock,
    }) => {
      const held = await execute(app, built.held, { text: "order-exec" }, { threadId: "t-exec" });
      expect(held.status).toBe(ExecutionStatus.Paused);
      expect(await tenantSpent(app, clock.now())).toBe(0);

      await clock.advance(seconds(5));
      const id = await pendingCallId(app);
      const req = {
        tenantId: "default",
        id,
        outcome: "executed" as const,
        actor: { id: "ada" },
        reason: "found in bank ledger",
      };
      await app.settleOutboundCall(req);
      await app.settleOutboundCall(req);
      expect(await tenantSpent(app, clock.now())).toBeCloseTo(0.6, 6);
    });

    test("a child's unknown call holds its reservation against the root's budget", async ({
      app,
      clock,
    }) => {
      await app.ready();
      const running = execute(app, built.parent, { text: "order-child" }, { threadId: "t-child" });
      for (let step = 0; step < 3; step += 1) {
        await clock.advance(seconds(10));
        await settle();
      }
      const paused = await running;
      expect(paused.status).toBe(ExecutionStatus.Paused);
      // Pending stripe call belongs to the root execution id (the child launch itself may also have a row without cost)
      const stored = await app
        .resolve(OutboundCallRepository)
        .findAllByTenantIdAndRootExecutionId("default", paused.executionId);
      const charges = stored.filter((call) => call.target === "stripe");
      expect(charges).toHaveLength(1);
      expect(charges[0]?.cost?.usd).toBe(0.6);
      expect(bank.sent).toEqual(["order-child"]);

      // Another execution of the same tenant cannot reserve another $0.60 against the $1.00 tenant budget
      await expect(
        execute(app, built.single, { text: "order-other" }, { threadId: "t-other" }),
      ).rejects.toMatchObject({ code: "limit.budget" });
      expect(await tenantSpent(app, clock.now())).toBe(0);
    });

    test("books declared price ONCE when reconciled as completed after lift", async ({
      app,
      clock,
    }) => {
      const held = await execute(app, built.held, { text: "order-rec" }, { threadId: "t-rec" });
      expect(held.status).toBe(ExecutionStatus.Paused);
      expect(await tenantSpent(app, clock.now())).toBe(0);

      // Now the bank's lookup reports completed; lift the hold and let it reconcile
      bank.reconcile = "completed";
      await app.liftHold({ threadId: "t-rec" });
      for (let sweep = 0; sweep < 4; sweep += 1) await clock.advance(SWEEP_EVERY);
      expect(await tenantSpent(app, clock.now())).toBeCloseTo(0.6, 6);
    });

    test("refuses a negative costPerCall before sending or reserving anything", async ({ app }) => {
      await expect(execute(app, built.neg, { text: "bad" }, { threadId: "t-neg" })).rejects.toThrow(
        /finite number ≥ 0|costPerCall/,
      );
      expect(bank.sent).toEqual([]);
    });

    test("a cancelled unknown call keeps its reservation until settled", async ({ app, clock }) => {
      const held = await execute(
        app,
        built.held,
        { text: "order-cancel" },
        { threadId: "t-cancel", ownerId: "o-1" },
      );
      expect(held.status).toBe(ExecutionStatus.Paused);
      await app.cancel("t-cancel", { ownerId: "o-1" });

      // Still reserved after cancel!
      await expect(
        execute(app, built.single, { text: "order-after-cancel" }, { threadId: "t-after" }),
      ).rejects.toMatchObject({ code: "limit.budget" });

      // Settling as not-executed releases it
      await clock.advance(seconds(5));
      const id = await pendingCallId(app);
      await app.settleOutboundCall({
        tenantId: "default",
        id,
        outcome: "not-executed",
        actor: { id: "ada" },
        reason: "never executed",
      });
      bank.outcome = "ok";
      const ok = await execute(app, built.single, { text: "order-free" }, { threadId: "t-free" });
      expect(ok.status).toBe(ExecutionStatus.Finished);
    });
  });
}

const sqliteTwoApp = makeApp("res1843-two", true);

describe("#1843: reservation holds across instances on sqlite", () => {
  const pair = testWith(sqliteTwoApp.application, { storage: "listed", instances: 2 });

  pair(
    "a second instance refuses a call that would exceed the first instance's stored reservation",
    async ({ apps, clock }) => {
      const [first, second] = apps as [TestApp, TestApp];
      await first.ready();
      await second.ready();

      // Instance 1 holds a $0.60 unknown call (persisted in SQLite)
      const held = await execute(
        first,
        sqliteTwoApp.held,
        { text: "order-a" },
        { threadId: "t-two-a" },
      );
      expect(held.status).toBe(ExecutionStatus.Paused);

      // Instance 2 has no local reservation state — it reads SQLite and refuses another $0.60
      await expect(
        execute(second, sqliteTwoApp.single, { text: "order-b" }, { threadId: "t-two-b" }),
      ).rejects.toMatchObject({ code: "limit.budget" });

      // Instance 2 settles as not-executed -> reservation is released across instances
      await clock.advance(seconds(5));
      const id = await pendingCallId(second);
      await second.settleOutboundCall({
        tenantId: "default",
        id,
        outcome: "not-executed",
        actor: { id: "ada" },
        reason: "never reached bank",
      });
      bank.outcome = "ok";
      const ok = await execute(
        second,
        sqliteTwoApp.single,
        { text: "order-c" },
        { threadId: "t-two-c" },
      );
      expect(ok.status).toBe(ExecutionStatus.Finished);
      expect(await tenantSpent(second, clock.now())).toBeCloseTo(0.6, 6);
    },
  );
});
