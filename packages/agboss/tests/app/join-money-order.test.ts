/**
 * Join-money contracts (#1852 + #1843 + #1609):
 * 1. Late answer arriving during the `#1852` wait is seen by the reading of owed calls and refunded once.
 * 2. Late answer arriving after the wait expires holds the tree (`EffectOutcomeUnknown`), never silence.
 * 3. A stop between passes over a tree with a hold of calls loses nothing.
 * 4. A pause between passes over a tree with an owed undo loses nothing; a cancel after it refunds once.
 */
import { beforeEach, describe, expect } from "vitest";
import {
  Action,
  Application,
  ExecutionStatus,
  HoldReason,
  Idempotency,
  InterruptMode,
  OutboundRecovery,
  Reconciliation,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
} from "../../src/index.js";
import { Text, WorkflowStartTextDto } from "../../src/dto/index.js";
import { DEFAULT_TENANT_ID } from "../../src/flow/context/tenant-context.js";
import {
  ExecutionLeaseRepository,
  ExecutionRecordRepository,
  ExecutionTreeRepository,
  OutboundCallRepository,
  OutboundCallStatus,
} from "../../src/index.js";
import { testWith } from "../../src/testing/index.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { days, seconds } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { byHand } from "../helpers/by-hand.js";
import { execute, onStart } from "../helpers/flow.js";
import { passLive } from "../helpers/live-time.js";
import { until } from "../helpers/until.js";
import { sqliteTestStorage } from "../infrastructure/sqlite/fixtures/sqlite-test-storage.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";

sqliteFilePerTest();

class ChargeDto {
  @Text({ prompt: "charge id" })
  id!: string;
}

const state = {
  sent: [] as string[],
  bankStarted: byHand<undefined>(),
  bankReply: byHand<{ id: string }>(),
  afterRefund: false,
  secondStepRan: false,
  secondStepEntered: byHand<undefined>(),
  secondStepGate: byHand<undefined>(),
  reconcileAsUnknown: true,
};

function resetState(): void {
  state.sent = [];
  state.bankStarted = byHand();
  state.bankReply = byHand();
  state.afterRefund = false;
  state.secondStepRan = false;
  state.secondStepEntered = byHand();
  state.secondStepGate = byHand();
  state.reconcileAsUnknown = true;
}

beforeEach(resetState);

const base = {
  timeout: seconds(30),
  effect: "idempotent",
  input: { message: WorkflowStartTextDto },
} as const;

const COMPENSATION_BOUND = seconds(5);

@Action({
  ...{ ...base, name: "jm-refund-action", description: "Refunds a charge" },
  input: { charge: ChargeDto },
  deps: [Idempotency],
})
class JmRefund {
  constructor(private readonly idempotency: Idempotency) {}
  async execute({ charge }: { charge: ChargeDto }): Promise<void> {
    await this.idempotency.sendOnce({
      name: "refund",
      target: "bank",
      request: { id: charge.id },
      timeout: seconds(5),
      ttl: Ttl.Forever,
      recovery: OutboundRecovery.permanentLookup<{ id: string }>(() =>
        Reconciliation.unknown("bank unavailable"),
      ),
      send: () => {
        state.sent.push(`refund:${charge.id}`);
        state.afterRefund = true;
        return Promise.resolve({ id: `ref-${charge.id}` });
      },
    });
  }
}

@Action({
  ...{ ...base, name: "jm-charge-action", description: "Charges with controlled answer timing" },
  output: ChargeDto,
  compensateWith: JmRefund,
  deps: [Idempotency],
})
class JmCharge {
  constructor(private readonly idempotency: Idempotency) {}
  async execute(): Promise<ChargeDto> {
    const { result } = await this.idempotency.sendOnce({
      name: "charge",
      target: "bank",
      request: { amount: 10 },
      timeout: seconds(3),
      ttl: Ttl.Forever,
      recovery: OutboundRecovery.permanentLookup<{ id: string }>(() =>
        state.reconcileAsUnknown
          ? Reconciliation.unknown("no lookup")
          : Reconciliation.completed({ id: "ch-1" }),
      ),
      send: async () => {
        state.sent.push("charge");
        state.bankStarted.resolve(undefined);
        return state.bankReply.promise;
      },
    });
    return Object.assign(new ChargeDto(), { id: result.id });
  }
}

@Action({
  timeout: seconds(30),
  effect: "at-least-once",
  reason: "test step after charge",
  name: "jm-after-action",
  description: "Runs after charge",
  input: { charge: ChargeDto },
  output: ChargeDto,
})
class JmAfter {
  async execute({ charge }: { charge: ChargeDto }): Promise<ChargeDto> {
    state.secondStepRan = true;
    state.secondStepEntered.resolve(undefined);
    await state.secondStepGate.promise;
    return charge;
  }
}

@Action({
  timeout: seconds(30),
  effect: "at-least-once",
  reason: "test step after pause point",
  name: "jm-tail-action",
  description: "Runs after jm-after-action",
  input: { charge: ChargeDto },
  output: ChargeDto,
})
class JmTail {
  execute({ charge }: { charge: ChargeDto }): Promise<ChargeDto> {
    return Promise.resolve(charge);
  }
}

@WorkflowStart({
  name: "jm-workflow-start",
  description: "Starts join-money flow",
  input: WorkflowStartTextDto,
})
class JmStart {}

@WorkflowFinish({
  name: "jm-workflow-finish",
  description: "Finishes join-money flow",
  output: ChargeDto,
})
class JmFinish {}

@Workflow({
  name: "jm-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  defaults: { models: { maxTokens: 1000 } },
  flow: [onStart(JmStart).toAction(JmCharge).toAction(JmAfter).toAction(JmTail).toFinish(JmFinish)],
})
class JmWorkflow {}

@Application({
  name: "jm-memory-application",
  version: "1.0.0",
  modelProvider: TestModelProvider,
  workflows: [JmWorkflow],
  budgets: TEST_BUDGETS,
  executionLimits: { compensationTimeout: COMPENSATION_BOUND },
})
class JmMemoryApplication {}

@Application({
  name: "jm-sqlite-application",
  version: "1.0.0",
  modelProvider: TestModelProvider,
  storage: sqliteTestStorage(),
  workflows: [JmWorkflow],
  budgets: TEST_BUDGETS,
  executionLimits: { compensationTimeout: COMPENSATION_BOUND },
})
class JmSqliteApplication {}

const memTest = testWith(JmMemoryApplication);
const sqliteTest = testWith(JmSqliteApplication, { storage: "listed" });

describe("cancel wait order (#1852 + #1843)", () => {
  for (const [label, test] of [
    ["memory", memTest],
    ["sqlite", sqliteTest],
  ] as const) {
    test(`late answer arriving during the wait refunds once (${label})`, async ({ app, clock }) => {
      await app.ready();
      const threadId = `jm-during-${label}`;
      const run = execute(app, JmStart, { text: "go" }, { threadId });
      await state.bankStarted.promise;

      const cancelling = app.cancel(threadId);
      await passLive(clock, seconds(2));
      // answer arrives inside the 5s compensation bound, after the cancel abort fired
      state.bankReply.resolve({ id: "ch-1" });
      await passLive(clock, seconds(1));

      await cancelling;
      const output = await run;
      expect(output.status).toBe(ExecutionStatus.Cancelled);
      expect(state.sent).toEqual(["charge", "refund:ch-1"]);
      expect(state.secondStepRan).toBe(false);
      expect((await app.listHeld()).items).toEqual([]);
    });

    test(`late answer arriving after the wait holds, never silence (${label})`, async ({
      app,
      clock,
    }) => {
      await app.ready();
      const threadId = `jm-after-${label}`;
      const run = execute(app, JmStart, { text: "go" }, { threadId });
      await state.bankStarted.promise;

      const cancelling = app.cancel(threadId);
      // advance past sendOnce's 3s bound while the bank has not answered yet
      await passLive(clock, seconds(4));

      await cancelling;
      const output = await run;
      expect(output).toMatchObject({
        status: ExecutionStatus.Paused,
        holdReason: HoldReason.EffectOutcomeUnknown,
      });
      const held = (await app.listHeld()).items;
      expect(held).toHaveLength(1);
      expect(held[0]?.unknownEffects?.map((effect) => effect.name)).toContain("charge");
      expect(state.sent).toEqual(["charge"]);

      // late answer arrives after the wait: the hold stays (never silently cleared or forgotten)
      state.bankReply.resolve({ id: "ch-1" });
      await passLive(clock, seconds(1));
      expect((await app.listHeld()).items).toHaveLength(1);
    });
  }
});

describe("stop and pause between passes over owed/held calls", () => {
  memTest("stop over a tree with a hold of calls loses nothing", async ({ app, clock }) => {
    await app.ready();
    const threadId = "jm-stop-held";
    const run = execute(app, JmStart, { text: "go" }, { threadId });
    await state.bankStarted.promise;

    // cancel hits the wait bound and leaves the tree held on the pending charge call
    const cancelling = app.cancel(threadId);
    await passLive(clock, seconds(4));
    await cancelling;
    await run;

    const records = app.resolve(ExecutionRecordRepository);
    const rootId = (await records.lastTurns(DEFAULT_TENANT_ID, threadId, 1))[0]?.runId ?? "";
    const calls = app.resolve(OutboundCallRepository);
    const before = await calls.findAllByTenantIdAndRootExecutionId(DEFAULT_TENANT_ID, rootId);
    expect(before.some((c) => c.name === "charge" && c.status === OutboundCallStatus.Pending)).toBe(
      true,
    );

    const stopping = app.stop(threadId, { mode: InterruptMode.Immediate });
    // Guarantee A6: an expired call whose send() was still out leaves the lease to expire
    await passLive(clock, seconds(31));
    await stopping;
    state.bankReply.resolve({ id: "ch-1" });
    // the call record and the tree's hold/stop state stay durable: nothing lost, nothing refunded
    const after = await calls.findAllByTenantIdAndRootExecutionId(DEFAULT_TENANT_ID, rootId);
    expect(after.some((c) => c.name === "charge" && c.status === OutboundCallStatus.Pending)).toBe(
      true,
    );
    expect(state.sent).toEqual(["charge"]);
    expect(state.secondStepRan).toBe(false);
  });

  memTest(
    "pause between steps over a tree with an owed undo loses nothing; cancel refunds once",
    async ({ app, clock }) => {
      await app.ready();
      const threadId = "jm-pause-owed";
      const run = execute(app, JmStart, { text: "go" }, { threadId });
      await state.bankStarted.promise;
      state.bankReply.resolve({ id: "ch-1" });
      await state.secondStepEntered.promise;

      const records = app.resolve(ExecutionRecordRepository);
      const rootId = (await records.lastTurns(DEFAULT_TENANT_ID, threadId, 1))[0]?.runId ?? "";
      const leases = app.resolve(ExecutionLeaseRepository);
      const trees = app.resolve(ExecutionTreeRepository);
      const tree = { tenantId: DEFAULT_TENANT_ID, rootExecutionId: rootId };

      // pause AfterStep while the second step is still finishing
      const pausing = app.pause(threadId, { mode: InterruptMode.AfterStep });
      await until(
        async () => (await leases.pauseOf(tree)).pause !== undefined,
        "durable pause mark",
      );
      state.secondStepGate.resolve(undefined);
      await pausing;
      const paused = await run;
      expect(paused.status).toBe(ExecutionStatus.Paused);
      expect(state.sent).toEqual(["charge"]);

      // cancelling the paused tree still sees the completed charge and refunds it exactly once
      const calls = app.resolve(OutboundCallRepository);
      const stored = await calls.findAllByTenantIdAndRootExecutionId(DEFAULT_TENANT_ID, rootId);
      expect(
        stored.some((c) => c.name === "charge" && c.status === OutboundCallStatus.Completed),
      ).toBe(true);
      expect(await trees.findByIdInTree(tree, "@agboss/unwinding")).toBeUndefined();

      await app.cancel(threadId);
      await passLive(clock, seconds(1));
      expect(state.sent).toEqual(["charge", "refund:ch-1"]);
    },
  );
});
