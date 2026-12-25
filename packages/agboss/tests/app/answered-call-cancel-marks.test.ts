/**
 * #1843 — an answered call of a cut-off undoable step must never be lost when its
 * `cutOffByCancelKey` mark is missing or cannot be written: death between the bank's stored answer
 * and the mark, a mark write failing once or for good, and a missing checkpoint with a mark.
 */
import { beforeEach, describe, expect, vi } from "vitest";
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
import { Text, WorkflowStartTextDto } from "../../src/dto/index.js";
import { BaseCheckpointSaver } from "../../src/langchain-adapter/checkpoints.js";
import { ExecutionTreeRepository } from "../../src/infrastructure/execution-tree.repository.js";
import { SWEEP_EVERY } from "../../src/infrastructure/recovery.js";
import { testWith, type VirtualClock } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { days, hours, seconds } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { byHand } from "../helpers/by-hand.js";
import { execute, onStart } from "../helpers/flow.js";
import { RecordingLogger, resetLogged } from "../helpers/log.js";
import {
  kill,
  levers as instances,
  MortalExecutionLeaseRepository,
  resetRecovery,
  seen,
  StampedExecutionRecordRepository,
} from "../infrastructure/fixtures/recovery.workflow.js";
import { sqliteTestStorage } from "../infrastructure/sqlite/fixtures/sqlite-test-storage.js";
import {
  MortalSqliteExecutionLeaseRepository,
  sqliteFilePerTest,
} from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";

sqliteFilePerTest();

class ChargeDto {
  @Text({ prompt: "the charge id" })
  id!: string;
}

const state = {
  sent: [] as string[],
  atAnswer: byHand<undefined>(),
  killOnMark: false,
  killed: false,
  markFailuresLeft: 0,
  hideCheckpointAfterMark: false,
  hideCheckpoint: false,
};

function resetState(): void {
  state.sent = [];
  state.atAnswer = byHand();
  state.killOnMark = false;
  state.killed = false;
  state.markFailuresLeft = 0;
  state.hideCheckpointAfterMark = false;
  state.hideCheckpoint = false;
  resetRecovery();
  resetLogged();
}

const base = {
  timeout: seconds(30),
  effect: "idempotent",
  input: { message: WorkflowStartTextDto },
} as const;

const callBank = (idempotency: Idempotency, name: string, tag: string) =>
  idempotency.sendOnce({
    ...{ name, target: "bank", request: { tag } },
    ...{ timeout: seconds(5), ttl: Ttl.Forever },
    recovery: OutboundRecovery.permanentLookup<{ id: string }>(() =>
      Reconciliation.unknown("bank unavailable"),
    ),
    send: () => {
      state.sent.push(tag);
      return Promise.resolve({ id: "ch-1" });
    },
  });

const waitForAbort = (signal: AbortSignal): Promise<never> =>
  new Promise((_, reject) => {
    if (signal.aborted) {
      reject(signal.reason as Error);
      return;
    }
    signal.addEventListener(
      "abort",
      () => {
        reject(signal.reason as Error);
      },
      { once: true },
    );
  });

@Action({
  ...{ ...base, name: "mark-refund-action", description: "Refunds" },
  input: { charge: ChargeDto },
  deps: [Idempotency],
})
class MarkRefund {
  constructor(private readonly idempotency: Idempotency) {}
  async execute({ charge }: { charge: ChargeDto }): Promise<void> {
    await callBank(this.idempotency, "refund", `refund:${charge.id}`);
  }
}

@Action({
  ...{ ...base, name: "mark-charge-action", description: "Charges" },
  deps: [Idempotency, ExecutionContext],
  output: ChargeDto,
  compensateWith: MarkRefund,
})
class MarkCharge {
  constructor(
    private readonly idempotency: Idempotency,
    private readonly context: ExecutionContext,
  ) {}
  async execute(): Promise<ChargeDto> {
    const { result } = await callBank(this.idempotency, "charge", "charge");
    if (!this.context.step.isForUndo) {
      state.atAnswer.resolve(undefined);
      await waitForAbort(this.context.signal);
    }
    return Object.assign(new ChargeDto(), { id: result.id });
  }
}

@Action({
  ...{ ...base, effect: "at-least-once", reason: "no-op", name: "mark-after-action" },
  description: "After",
  input: { charge: ChargeDto },
})
class MarkAfter {
  execute(): Promise<void> {
    return Promise.resolve();
  }
}

@WorkflowStart({ name: "mark-row-workflow-start", description: "s", input: WorkflowStartTextDto })
class MarkRowStart {}
@WorkflowFinish({
  name: "mark-row-workflow-finish",
  description: "f",
  output: WorkflowStartTextDto,
})
class MarkRowFinish {}
@Workflow({
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  defaults: { models: { maxTokens: 1000 } },
  name: "mark-row-workflow",
  flow: [onStart(MarkRowStart).toAction(MarkCharge).toAction(MarkAfter).toFinish(MarkRowFinish)],
})
class MarkRowWorkflow {}

const sharedApp = {
  version: "1.0.0",
  workflows: [MarkRowWorkflow],
  budgets: TEST_BUDGETS,
  retention: { executionRecords: hours(24) },
} as const;

@Application({
  ...sharedApp,
  name: "mark-cancel-memory-application",
  providers: [RecordingLogger, MortalExecutionLeaseRepository, StampedExecutionRecordRepository],
})
class MemoryMarkApplication {}

@Application({
  ...sharedApp,
  name: "mark-cancel-sqlite-application",
  providers: [RecordingLogger],
  storage: sqliteTestStorage({ replace: [MortalSqliteExecutionLeaseRepository] }),
})
class SqliteMarkApplication {}

const THREAD = "t-mark-cancel";
const TENANT = { tenantId: "default" };
const statusOf = async (app: TestApp) => (await app.getStatusHistory(THREAD)).at(-1)?.toStatus;
const heldOf = async (app: TestApp) => (await app.listHeld(TENANT)).items;
const advanceSecs = async (clock: VirtualClock, times: number): Promise<void> => {
  for (let i = 0; i < times; i += 1) await clock.advance(seconds(5));
};
const sweep = async (clock: VirtualClock, times = 4): Promise<void> => {
  for (let i = 0; i < times; i += 1) await clock.advance(SWEEP_EVERY);
};

function spyMarkWrites(app: TestApp): void {
  const trees = app.resolve(ExecutionTreeRepository);
  const save = trees.saveIfAbsentInTree.bind(trees);
  vi.spyOn(trees, "saveIfAbsentInTree").mockImplementation(async (tree, key, value) => {
    if (key.startsWith("@agboss/cut-off-by-cancel/")) {
      if (state.killOnMark && !state.killed) {
        state.killed = true;
        kill(seen.leases.at(-1)?.holderInstanceId ?? "nobody");
        await new Promise<never>(() => undefined);
      }
      if (state.markFailuresLeft > 0) {
        state.markFailuresLeft -= 1;
        throw new Error("cut-off mark write failed");
      }
      const saved = await save(tree, key, value);
      if (state.hideCheckpointAfterMark) state.hideCheckpoint = true;
      return saved;
    }
    return save(tree, key, value);
  });
}

function spyHideCheckpoint(app: TestApp): void {
  const saver = app.resolve(BaseCheckpointSaver);
  const list = saver.list.bind(saver);
  vi.spyOn(saver, "list").mockImplementation(async function* (config, options) {
    if (state.hideCheckpoint) return;
    for await (const tuple of list(config, options)) yield tuple;
  });
}

for (const [backend, App] of [
  ["in-memory", MemoryMarkApplication],
  ["sqlite", SqliteMarkApplication],
] as const) {
  describe(`cut-off mark failure and missing mark (${backend})`, () => {
    const twoTest = testWith(App, { storage: "listed", instances: 2 });

    beforeEach(resetState);

    twoTest(
      "death between stored answer and cut-off mark: other instance still undoes once",
      async ({ apps, clock }) => {
        const [first, second] = apps;
        if (first === undefined || second === undefined) throw new Error("expected 2 instances");
        for (const one of apps) await one.ready();
        state.killOnMark = true;
        spyMarkWrites(first);

        const run = execute(first, MarkRowStart, { text: "order" }, { threadId: THREAD });
        await state.atAnswer.promise;
        void first.cancel(THREAD).catch(() => undefined);
        void run.catch(() => undefined);
        await advanceSecs(clock, 40);

        expect(instances.dead.size).toBe(1);
        const alive = instances.dead.has("instance-1") ? second : first;
        await vi.waitFor(async () => {
          expect(await statusOf(alive)).toBe("cancelled");
        });
        expect(state.sent).toEqual(["charge", "refund:ch-1"]);
        expect(await heldOf(alive)).toEqual([]);
      },
    );

    twoTest(
      "mark write fails once: hands over and other instance undoes once",
      async ({ apps, clock }) => {
        const [first, second] = apps;
        if (first === undefined || second === undefined) throw new Error("expected 2 instances");
        for (const one of apps) await one.ready();
        state.markFailuresLeft = 1;
        spyMarkWrites(first);

        const run = execute(first, MarkRowStart, { text: "order" }, { threadId: THREAD });
        await state.atAnswer.promise;
        void first.cancel(THREAD).catch(() => undefined);
        void run.catch(() => undefined);
        await sweep(clock, 6);
        await advanceSecs(clock, 30);

        await vi.waitFor(async () => {
          expect(await statusOf(second)).toBe("cancelled");
        });
        expect(state.sent).toEqual(["charge", "refund:ch-1"]);
        expect(await heldOf(second)).toEqual([]);
      },
    );

    twoTest(
      "mark write fails for good: never ends silently, still undoes once",
      async ({ apps, clock }) => {
        const [first, second] = apps;
        if (first === undefined || second === undefined) throw new Error("expected 2 instances");
        for (const one of apps) await one.ready();
        state.markFailuresLeft = Number.POSITIVE_INFINITY;
        spyMarkWrites(first);
        spyMarkWrites(second);

        const run = execute(first, MarkRowStart, { text: "order" }, { threadId: THREAD });
        await state.atAnswer.promise;
        void first.cancel(THREAD).catch(() => undefined);
        void run.catch(() => undefined);
        await sweep(clock, 6);
        await advanceSecs(clock, 30);

        await vi.waitFor(async () => {
          expect(await statusOf(second)).toBe("cancelled");
        });
        expect(state.sent).toEqual(["charge", "refund:ch-1"]);
        expect(await heldOf(second)).toEqual([]);
      },
    );

    twoTest(
      "missing checkpoint with a cut-off mark on an answered call: held naming the call",
      async ({ apps, clock }) => {
        const [first, second] = apps;
        if (first === undefined || second === undefined) throw new Error("expected 2 instances");
        for (const one of apps) await one.ready();
        state.hideCheckpointAfterMark = true;
        spyMarkWrites(first);
        spyHideCheckpoint(first);
        spyHideCheckpoint(second);

        const run = execute(first, MarkRowStart, { text: "order" }, { threadId: THREAD });
        await state.atAnswer.promise;
        void first.cancel(THREAD).catch(() => undefined);
        void run.catch(() => undefined);
        await sweep(clock, 6);
        await advanceSecs(clock, 20);

        await vi.waitFor(async () => {
          expect(await statusOf(second)).toBe("held");
        });
        expect(state.sent).toEqual(["charge"]);
        expect(await heldOf(second)).toMatchObject([
          {
            reason: "effect-outcome-unknown",
            unknownEffects: [{ name: "charge", needsUndoByHand: true }],
          },
        ]);
      },
    );
  });
}
