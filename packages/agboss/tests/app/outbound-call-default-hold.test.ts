/**
 * Money-join 4a: the default `onUnknown: "hold"` on `Idempotency.sendOnce` holds the execution
 * when the gateway's answer is unknown; once a person settles the pending call as executed, the
 * execution completes with one payment. In memory and on SQLite.
 */
import { beforeEach, describe, expect } from "vitest";
import {
  Action,
  Application,
  ExecutionHistoryRepository,
  ExecutionStatus,
  HoldReason,
  Idempotency,
  OutboundRecovery,
  Reconciliation,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
} from "../../src/index.js";
import { WorkflowFinishTextDto, WorkflowStartTextDto } from "../../src/dto/index.js";
import { SWEEP_EVERY } from "../../src/infrastructure/recovery.js";
import { testWith } from "../../src/testing/index.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { days, hours, seconds } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { execute, onStart } from "../helpers/flow.js";
import { sqliteTestStorage } from "../infrastructure/sqlite/fixtures/sqlite-test-storage.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import { MODEL_PROVIDERS } from "../judges/fixtures/judged.workflow.js";

sqliteFilePerTest();

const gateway = {
  sent: 0,
  shouldDrop: true,
};

@Action({
  name: "dh-pay-action",
  description: "Pays with default onUnknown (hold)",
  effect: "idempotent",
  timeout: seconds(30),
  input: { message: WorkflowStartTextDto },
  output: WorkflowFinishTextDto,
  deps: [Idempotency],
})
class PayAction {
  constructor(private readonly idempotency: Idempotency) {}

  async execute(input: { message: WorkflowStartTextDto }): Promise<WorkflowFinishTextDto> {
    const outcome = await this.idempotency.sendOnce<{ orderId: string }, { paymentId: string }>({
      name: "dh-pay",
      key: `order:${input.message.text}`,
      target: "bank",
      operation: "charge",
      request: { orderId: input.message.text },
      timeout: seconds(5),
      ttl: hours(24),
      recovery: OutboundRecovery.permanentLookup(() =>
        Promise.resolve(Reconciliation.unknown("gateway unreachable")),
      ),
      send: () => {
        gateway.sent += 1;
        if (gateway.shouldDrop) return Promise.reject(new Error("connection dropped after charge"));
        return Promise.resolve({ paymentId: "pay-1" });
      },
    });
    return { text: outcome.result.paymentId };
  }
}

@WorkflowStart({
  name: "dh-start-workflow-start",
  description: "Starts",
  input: WorkflowStartTextDto,
})
class DhStart {}

@WorkflowFinish({
  name: "dh-finish-workflow-finish",
  description: "Finishes",
  output: WorkflowFinishTextDto,
})
class DhFinish {}

@Workflow({
  name: "dh-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [onStart(DhStart).toAction(PayAction).toFinish(DhFinish)],
})
class DhWorkflow {}

function appOf(isSqlite: boolean) {
  @Application({
    name: `dh-${isSqlite ? "sqlite" : "memory"}-application`,
    version: "1.0.0",
    modelProvider: TestModelProvider,
    workflows: [DhWorkflow],
    providers: [...MODEL_PROVIDERS],
    budgets: TEST_BUDGETS,
    retention: { executionRecords: hours(24) },
    ...(isSqlite ? { storage: sqliteTestStorage() } : {}),
  })
  class DhApplication {}
  return DhApplication;
}

beforeEach(() => {
  gateway.sent = 0;
  gateway.shouldDrop = true;
});

for (const isSqlite of [false, true]) {
  const test = testWith(appOf(isSqlite), { storage: "listed" });

  describe(
    isSqlite
      ? "outbound default onUnknown hold (SQLite)"
      : "outbound default onUnknown hold (memory)",
    () => {
      test("holds on unknown outcome, settles by a person, finishes with one payment", async ({
        app,
        clock,
      }) => {
        const paused = await execute(app, DhStart, { text: "o-1" }, { threadId: "t-dh" });
        expect(paused).toMatchObject({ status: ExecutionStatus.Paused, isHeld: true });
        const held = await app.listHeld({ tenantId: "default" });
        expect(held.items).toMatchObject([
          { threadId: "t-dh", reason: HoldReason.EffectOutcomeUnknown },
        ]);
        expect(gateway.sent).toBe(1);

        const { calls } = await app.pendingOutboundCallsOf({ tenantId: "default" });
        expect(calls).toHaveLength(1);
        await clock.advance(seconds(6));
        await app.settleOutboundCall({
          id: String(calls[0]?.idempotencyKey),
          outcome: "executed",
          result: { paymentId: "pay-1" },
          actor: { id: "operator" },
          reason: "confirmed on bank statement",
        });

        for (let i = 0; i < 6; i += 1) await clock.advance(SWEEP_EVERY);

        expect(gateway.sent).toBe(1);
        expect((await app.listHeld({ tenantId: "default" })).items).toEqual([]);
        const callsAfter = await app.outboundCallsOf({
          tenantId: "default",
          rootExecutionId: "execution-1",
        });
        expect(callsAfter.find((c) => c.name === "dh-pay")).toMatchObject({
          status: "completed",
          settlement: { outcome: "executed" },
        });
        const record = await app
          .resolve(ExecutionHistoryRepository)
          .findByTenantIdAndExecutionId("default", "execution-1");
        expect(record?.status).toBe("finished");
      });
    },
  );
}
