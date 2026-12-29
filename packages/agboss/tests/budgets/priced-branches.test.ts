/**
 * #1609 — a priced call (`costPerCall`) in a branch of a launch is held to the budgets as one on the main path is: it reserves
 * its price, is refused before it is sent when there is no room, keeps its price while its outcome is unknown and is booked
 * once. What a branch reserved or replays never stops a sibling the budget has room for.
 */
import { beforeEach, describe, expect } from "vitest";
import {
  Action,
  Application,
  Budget,
  BudgetPeriod,
  BudgetScope,
  ExecutionStatus,
  Idempotency,
  OutboundRecovery,
  Reconciliation,
  SpendRecorder,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type BudgetHandler,
} from "../../src/index.js";
import type { Class } from "../../src/components/injection.js";
import { WorkflowStartTextDto } from "../../src/dto/index.js";
import { CostLedgerRepository } from "../../src/infrastructure/cost-ledger.repository.js";
import { SWEEP_EVERY } from "../../src/infrastructure/recovery.js";
import { TestConcurrency, testWith, type TestApp } from "../../src/testing/index.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { days, seconds, usd, type Usd } from "../../src/units/index.js";
import { execute, onStart, toAction } from "../helpers/flow.js";
import { sqliteTestStorage } from "../infrastructure/sqlite/fixtures/sqlite-test-storage.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";

sqliteFilePerTest();

interface Call {
  readonly name: string;
  readonly price: number;
  /** Its answer never comes: nobody knows whether it was carried out. */
  readonly isUnknown?: boolean;
  /** Answered only once the call of this name was sent or, for `true`, once the sibling's step went on. */
  readonly after?: string;
}

/** The bank, and what each branch does there; the tenant's whole budget is $1. */
class Bank {
  left: readonly Call[] = [];
  right: readonly Call[] = [];
  /** What the right branch records through `SpendRecorder` before its calls. */
  recorded = 0;
  readonly sent: string[] = [];
  readonly aborted: string[] = [];
  readonly #waiting = new Map<string, (() => void)[]>();
  readonly #reached = new Set<string>();

  reach(mark: string): void {
    this.#reached.add(mark);
    for (const go of this.#waiting.get(mark) ?? []) go();
  }

  reached(mark: string): Promise<void> {
    if (this.#reached.has(mark)) return Promise.resolve();
    return new Promise((resolve) => {
      this.#waiting.set(mark, [...(this.#waiting.get(mark) ?? []), resolve]);
    });
  }
}

let bank = new Bank();

beforeEach(() => {
  bank = new Bank();
});

async function made(idempotency: Idempotency, calls: readonly Call[]): Promise<void> {
  for (const { name, price, isUnknown, after } of calls) {
    await idempotency.sendOnce<{ name: string }, { paid: boolean }>({
      name,
      target: "bank",
      operation: "pay",
      request: { name },
      timeout: seconds(5),
      ttl: Ttl.Forever,
      costPerCall: usd(price),
      recovery: OutboundRecovery.permanentLookup<{ paid: boolean }>(() =>
        Promise.resolve(Reconciliation.unknown("still waiting")),
      ),
      send: async ({ signal }) => {
        bank.sent.push(name);
        const cutOff = (): void => void bank.aborted.push(name);
        signal.addEventListener("abort", cutOff);
        bank.reach(name);
        if (after !== undefined) await bank.reached(after);
        // the sibling's report is synchronous: a stop it caused has aborted the signal by now
        signal.removeEventListener("abort", cutOff);
        if (isUnknown === true) throw new Error("timeout");
        return { paid: true };
      },
    });
    bank.reach(`${name} booked`);
  }
}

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

@Action({
  name: "left-action",
  description: "Pays",
  effect: "idempotent",
  timeout: seconds(15),
  input: { message: WorkflowStartTextDto },
  deps: [Idempotency],
})
class LeftAction {
  constructor(private readonly idempotency: Idempotency) {}

  execute(_input: { readonly message: WorkflowStartTextDto }): Promise<void> {
    return made(this.idempotency, bank.left);
  }
}

@Action({
  name: "right-action",
  description: "Pays beside it",
  effect: "idempotent",
  timeout: seconds(15),
  input: { message: WorkflowStartTextDto },
  deps: [Idempotency, SpendRecorder],
})
class RightAction {
  constructor(
    private readonly idempotency: Idempotency,
    private readonly spendRecorder: SpendRecorder,
  ) {}

  async execute(_input: { readonly message: WorkflowStartTextDto }): Promise<void> {
    if (bank.recorded > 0) {
      await bank.reached("left");
      this.spendRecorder.record({ service: "survey", cost: usd(bank.recorded) });
      bank.reach("recorded");
    }
    await made(this.idempotency, bank.right);
  }
}

function makeApp(name: string, isSqlite: boolean) {
  const flows: Class[] = [];
  const wf = (part: string, build: (start: Class, finish: Class) => unknown): Class => {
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
    return Start;
  };
  const branches = wf("branches", (s, f) =>
    onStart(s)
      .inParallel([toAction(LeftAction), toAction(RightAction)])
      .join()
      .toFinish(f),
  );
  const step = wf("step", (s, f) => onStart(s).toAction(LeftAction).toFinish(f));

  @Application({
    name: `${name}-application`,
    version: "1.0.0",
    modelProvider: TestModelProvider,
    ...(isSqlite ? { storage: sqliteTestStorage({ pii: { secret: "RES_PII_SECRET" } }) } : {}),
    workflows: flows,
    budgets: [AppDailyBudget, TenantDailyBudget, ExecBudget],
    retention: { executionRecords: days(1) },
  })
  class PricedBranchesApplication {}
  return { application: PricedBranchesApplication, branches, step };
}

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

async function settledAs(app: TestApp, outcome: "executed" | "not-executed"): Promise<void> {
  const { calls } = await app.pendingOutboundCallsOf({ tenantId: "default" });
  expect(calls).toHaveLength(1);
  await app.settleOutboundCall({
    tenantId: "default",
    id: calls[0]?.idempotencyKey ?? "",
    outcome,
    actor: { id: "ada" },
    reason: "looked it up",
  });
}

for (const store of ["memory", "sqlite"] as const) {
  const built = makeApp(`branches1609-${store}`, store === "sqlite");
  const order = { text: "order" };

  describe(`#1609: priced calls of parallel branches, on ${store}`, () => {
    const test = testWith(built.application, {
      storage: "listed",
      concurrency: TestConcurrency.Real,
    });

    test("of two calls the budget has room for one: the second is refused before it is sent", async ({
      app,
      clock,
    }) => {
      bank.left = [{ name: "left", price: 0.75 }];
      bank.right = [{ name: "right", price: 0.75 }];

      await expect(execute(app, built.branches, order)).rejects.toMatchObject({
        code: "limit.budget",
      });

      expect(bank.sent).toHaveLength(1);
      expect(await tenantSpent(app, clock.now())).toBeLessThanOrEqual(0.75);
    });

    test("two calls in flight at once, both within the budget: neither booking stops the other", async ({
      app,
      clock,
    }) => {
      bank.left = [{ name: "left", price: 0.4, after: "right" }];
      bank.right = [{ name: "right", price: 0.4, after: "left booked" }];

      const done = await execute(app, built.branches, order);

      expect(done.status).toBe(ExecutionStatus.Finished);
      expect(bank.aborted).toEqual([]);
      expect(done.spend.totalUsd).toBeCloseTo(0.8, 6);
      expect(await tenantSpent(app, clock.now())).toBeCloseTo(0.8, 6);
    });

    test("a sibling's spend does not cut off a call that is only reserved", async ({
      app,
      clock,
    }) => {
      bank.recorded = 0.3;
      bank.left = [{ name: "left", price: 0.75, after: "recorded" }];

      const done = await execute(app, built.branches, order);

      expect(done.status).toBe(ExecutionStatus.Finished);
      expect(bank.aborted).toEqual([]);
      expect(await tenantSpent(app, clock.now())).toBeCloseTo(1.05, 6);
    });

    test("a call of unknown outcome stays reserved, and is booked once when settled", async ({
      app,
      clock,
    }) => {
      bank.left = [{ name: "left", price: 0.4 }];
      bank.right = [{ name: "right", price: 0.4, isUnknown: true, after: "left booked" }];
      const held = await execute(app, built.branches, order, { threadId: "t-held" });
      expect(held.status).toBe(ExecutionStatus.Paused);
      expect(await tenantSpent(app, clock.now())).toBeCloseTo(0.4, 6);

      // $0.40 spent and $0.40 reserved leave no room for $0.30
      bank.left = [{ name: "other", price: 0.3 }];
      await expect(execute(app, built.step, order)).rejects.toMatchObject({ code: "limit.budget" });
      expect(bank.sent).toEqual(["left", "right"]);
      bank.left = [{ name: "left", price: 0.4 }];

      await clock.advance(seconds(10));
      await settledAs(app, "executed");
      expect(await tenantSpent(app, clock.now())).toBeCloseTo(0.8, 6);

      for (let sweep = 0; sweep < 4; sweep += 1) await clock.advance(SWEEP_EVERY);
      expect(await app.pendingOutboundCallsOf({ tenantId: "default" })).toMatchObject({
        calls: [],
      });
      expect(bank.sent).toEqual(["left", "right"]);
      expect(await tenantSpent(app, clock.now())).toBeCloseTo(0.8, 6);
    });

    test("a call settled as not carried out gives its room back", async ({ app, clock }) => {
      bank.right = [{ name: "right", price: 0.75, isUnknown: true }];
      await execute(app, built.branches, order, { threadId: "t-held" });
      await clock.advance(seconds(10));
      await settledAs(app, "not-executed");

      bank.left = [{ name: "other", price: 0.75 }];
      const done = await execute(app, built.step, order);

      expect(done.status).toBe(ExecutionStatus.Finished);
      expect(await tenantSpent(app, clock.now())).toBeCloseTo(0.75, 6);
    });

    test.for(["branches", "step"] as const)(
      "calls read again after a hold count once: the next one the budget has room for goes out (%s)",
      async (flow, { app, clock }) => {
        bank.left = [
          { name: "first", price: 0.6 },
          { name: "second", price: 0.1, isUnknown: true },
          { name: "third", price: 0.2 },
        ];
        const held = await execute(app, built[flow], order, { threadId: "t-replay" });
        expect(held.status).toBe(ExecutionStatus.Paused);

        await clock.advance(seconds(10));
        const { calls } = await app.pendingOutboundCallsOf({ tenantId: "default" });
        await app.settleOutboundCall({
          tenantId: "default",
          id: calls[0]?.idempotencyKey ?? "",
          outcome: "executed",
          result: { paid: true },
          actor: { id: "ada" },
          reason: "looked it up",
        });
        for (let sweep = 0; sweep < 4; sweep += 1) await clock.advance(SWEEP_EVERY);

        expect(bank.sent).toEqual(["first", "second", "third"]);
        expect(await tenantSpent(app, clock.now())).toBeCloseTo(0.9, 6);
      },
    );
  });
}
