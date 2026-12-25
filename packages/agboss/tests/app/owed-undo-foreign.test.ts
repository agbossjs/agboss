/**
 * #1843 / #1621: an undo owed after a cancel cuts off a call whose outcome was unknown must pass the same mark and reliance
 * check as every other undo, in memory and on SQLite. When another execution replays and relies on the settled call, the
 * first execution's refund does not run and the first execution stays held naming the reliant execution.
 */
import { describe, expect } from "vitest";
import {
  Action,
  Application,
  ExecutionContext,
  Idempotency,
  OutboundRecovery,
  Reconciliation,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
} from "../../src/index.js";
import { Text } from "../../src/dto/index.js";
import { SWEEP_EVERY } from "../../src/infrastructure/recovery.js";
import { testWith, type TestApp } from "../../src/testing/index.js";
import type { VirtualClock } from "../../src/testing/clock.js";
import { days, hours, seconds } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { execute, onStart } from "../helpers/flow.js";
import { RecordingLogger } from "../helpers/log.js";
import { sqliteTestStorage } from "../infrastructure/sqlite/fixtures/sqlite-test-storage.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";

sqliteFilePerTest();

class OrderDto {
  @Text({ prompt: "the order" })
  orderId!: string;
}

class ChargeDto {
  @Text({ prompt: "the charge" })
  id!: string;
}

const state = {
  sent: [] as string[],
  loseFirst: true,
};

const base = {
  effect: "idempotent",
  timeout: seconds(30),
  input: { order: OrderDto },
  deps: [Idempotency, ExecutionContext],
} as const;

@Action({
  ...{ ...base, name: "refund-action", description: "Refunds" },
  input: { order: OrderDto, charge: ChargeDto },
})
class Refund {
  constructor(private readonly idempotency: Idempotency) {}
  async execute({ order }: { order: OrderDto; charge: ChargeDto }): Promise<void> {
    await this.idempotency.sendOnce({
      ...{ name: "refund", key: `refund:${order.orderId}`, target: "bank" },
      ...{ request: { orderId: order.orderId }, timeout: seconds(5), ttl: Ttl.Forever },
      recovery: OutboundRecovery.permanentLookup<{ id: string }>(() =>
        Reconciliation.unknown("bank unavailable"),
      ),
      send: () => {
        state.sent.push(`refund:${order.orderId}`);
        return Promise.resolve({ id: "re-1" });
      },
    });
  }
}

@Action({
  ...{ ...base, name: "charge-action", description: "Charges" },
  output: ChargeDto,
  compensateWith: Refund,
})
class Charge {
  constructor(private readonly idempotency: Idempotency) {}
  async execute({ order }: { order: OrderDto }): Promise<ChargeDto> {
    const { result } = await this.idempotency.sendOnce({
      ...{ name: "charge", key: `charge:${order.orderId}`, target: "bank" },
      ...{ request: { orderId: order.orderId }, timeout: seconds(5), ttl: Ttl.Forever },
      recovery: OutboundRecovery.permanentLookup<{ id: string }>(() =>
        Reconciliation.unknown("bank unavailable"),
      ),
      send: () => {
        state.sent.push(`charge:${order.orderId}`);
        if (state.loseFirst) {
          state.loseFirst = false;
          return Promise.reject(new Error("socket hang up"));
        }
        return Promise.resolve({ id: `ch-${order.orderId}` });
      },
    });
    return Object.assign(new ChargeDto(), { id: result.id });
  }
}

@Action({
  ...{ ...base, name: "receipt-action", description: "Reads charge" },
  input: { charge: ChargeDto },
})
class Receipt {
  execute(): Promise<void> {
    return Promise.resolve();
  }
}

@WorkflowStart({ name: "owed-foreign-workflow-start", description: "s", input: OrderDto })
class Start {}

@WorkflowFinish({ name: "owed-foreign-workflow-finish", description: "f", output: OrderDto })
class Finish {}

@Workflow({
  name: "owed-foreign-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  defaults: { models: { maxTokens: 1000 } },
  flow: [onStart(Start).toAction(Charge).toAction(Receipt).toFinish(Finish)],
})
class OwedForeignWorkflow {}

const appConfig = {
  version: "1.0.0",
  workflows: [OwedForeignWorkflow],
  budgets: TEST_BUDGETS,
  providers: [RecordingLogger],
  retention: { executionRecords: hours(24) },
} as const;

@Application({ ...appConfig, name: "owed-foreign-memory-application" })
class MemoryAppApplication {}

@Application({
  ...appConfig,
  name: "owed-foreign-sqlite-application",
  storage: sqliteTestStorage(),
})
class SqliteAppApplication {}

const swept = async (clock: VirtualClock): Promise<void> => {
  for (let sweep = 0; sweep < 4; sweep += 1) await clock.advance(SWEEP_EVERY);
};

const heldOf = async (app: TestApp) => (await app.listHeld({ tenantId: "default" })).items;

for (const [backend, App] of [
  ["in-memory", MemoryAppApplication],
  ["sqlite", SqliteAppApplication],
] as const) {
  describe(`#1843 / #1621 owed undo reliance check (${backend})`, () => {
    const test = testWith(App, { storage: "listed" });

    test("does not refund a settled call that another execution relies on", async ({
      app,
      clock,
    }) => {
      state.sent = [];
      state.loseFirst = true;

      const first = await execute(app, Start, { orderId: "o1" }, { threadId: "t-first" });
      expect(await app.cancel("t-first")).toEqual({ cancelled: true, isUndoPending: true });
      await clock.advance(seconds(6));

      const [call] = (await app.pendingOutboundCallsOf({ tenantId: "default" })).calls;
      expect(call?.idempotencyKey).toBeDefined();
      await app.settleOutboundCall({
        id: String(call?.idempotencyKey),
        outcome: "executed",
        result: { id: "ch-o1" },
        actor: { id: "ada" },
        reason: "confirmed in bank",
      });

      const second = await execute(app, Start, { orderId: "o1" }, { threadId: "t-second" });
      expect(second.status).toBe("finished");

      await swept(clock);

      expect(state.sent).toEqual(["charge:o1"]);
      expect(await heldOf(app)).toMatchObject([
        {
          executionId: first.executionId,
          reason: "effect-outcome-unknown",
          unknownEffects: [
            {
              name: "charge-action",
              mixed: {
                own: ["charge"],
                reliedOn: [{ name: "charge", executionIds: [second.executionId] }],
              },
            },
          ],
        },
      ]);
      expect((await app.getStatusHistory("t-first")).at(-1)?.toStatus).toBe("held");
    });
  });
}
