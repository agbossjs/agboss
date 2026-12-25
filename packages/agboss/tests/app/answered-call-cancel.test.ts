/**
 * A call of an undoable action that was answered normally, whose step is then cut off by a cancel, is undone once — in memory
 * and on SQLite. Covers: throwing on abort, ignoring abort and returning, refunding in catch (holds instead of double-refund),
 * crash between undo's mark and its answer, failing refund, child on another instance, branch of a launch, own error before
 * cancel, and an at-least-once action (holds with needsUndoByHand).
 */
import { beforeEach, describe, expect, vi } from "vitest";
import {
  Action,
  Application,
  ChildPlacement,
  ExecutionContext,
  Idempotency,
  OutboundRecovery,
  Reconciliation,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  listOf,
} from "../../src/index.js";
import { Text, WorkflowStartTextDto } from "../../src/dto/index.js";
import { SWEEP_EVERY } from "../../src/infrastructure/recovery.js";
import { testWith, type VirtualClock } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { days, hours, seconds } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { byHand } from "../helpers/by-hand.js";
import { execute, onStart, toAction } from "../helpers/flow.js";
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
  mode: "throw-on-abort" as "throw-on-abort" | "ignore-abort" | "refund-in-catch" | "own-error",
  afterAnswer: byHand<undefined>(),
  atAnswer: byHand<undefined>(),
  failRefund: false,
  killOnRefund: false,
  killed: false,
};

function resetState(): void {
  state.sent = [];
  state.mode = "throw-on-abort";
  state.afterAnswer = byHand();
  state.atAnswer = byHand();
  state.failRefund = false;
  state.killOnRefund = false;
  state.killed = false;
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
  ...{ ...base, name: "refund-answered-action", description: "Refunds" },
  input: { charge: ChargeDto },
  deps: [Idempotency],
})
class RefundAnswered {
  constructor(private readonly idempotency: Idempotency) {}
  async execute({ charge }: { charge: ChargeDto }): Promise<void> {
    if (state.killOnRefund && !state.killed) {
      state.killed = true;
      kill(seen.leases.at(-1)?.holderInstanceId ?? "nobody");
      await new Promise<never>(() => undefined);
    }
    if (state.failRefund) throw new Error("refund refused");
    await callBank(this.idempotency, "refund", `refund:${charge.id}`);
  }
}

async function runCharge(idempotency: Idempotency, context: ExecutionContext): Promise<ChargeDto> {
  const { result } = await callBank(idempotency, "charge", "charge");
  if (!context.step.isForUndo) {
    if (state.mode !== "refund-in-catch") state.atAnswer.resolve(undefined);
    if (state.mode === "own-error") throw new Error("own failure before cancel");
    if (state.mode === "ignore-abort") {
      await state.afterAnswer.promise;
    } else if (state.mode === "refund-in-catch") {
      try {
        throw new Error("local failure after charge");
      } catch {
        await callBank(idempotency, "refund-in-catch", "refund:catch");
      }
      state.atAnswer.resolve(undefined);
      await waitForAbort(context.signal);
    } else {
      await waitForAbort(context.signal);
    }
  }
  return Object.assign(new ChargeDto(), { id: result.id });
}

@Action({
  ...{ ...base, name: "charge-answered-action", description: "Charges" },
  deps: [Idempotency, ExecutionContext],
  output: ChargeDto,
  compensateWith: RefundAnswered,
})
class ChargeAnswered {
  constructor(
    private readonly idempotency: Idempotency,
    private readonly context: ExecutionContext,
  ) {}
  execute(): Promise<ChargeDto> {
    return runCharge(this.idempotency, this.context);
  }
}

@Action({
  ...{ ...base, effect: "at-least-once", reason: "runs once", name: "charge-once-answered-action" },
  ...{ description: "Charges once", deps: [Idempotency, ExecutionContext], output: ChargeDto },
  compensateWith: RefundAnswered,
})
class ChargeOnceAnswered {
  constructor(
    private readonly idempotency: Idempotency,
    private readonly context: ExecutionContext,
  ) {}
  execute(): Promise<ChargeDto> {
    return runCharge(this.idempotency, this.context);
  }
}

const noted = {
  ...base,
  effect: "at-least-once",
  reason: "no-op test helper",
} as const;

@Action({
  ...{ ...noted, name: "after-answered-action", description: "After" },
  input: { charge: ChargeDto },
})
class AfterAnswered {
  execute(): Promise<void> {
    return Promise.resolve();
  }
}

@Action({
  ...{ ...noted, name: "beside-answered-action", description: "Beside", output: ChargeDto },
})
class BesideAnswered {
  execute(): Promise<ChargeDto> {
    return Promise.resolve(Object.assign(new ChargeDto(), { id: "none" }));
  }
}

@Action({
  ...{ ...noted, name: "join-answered-action", description: "Join" },
  input: { charges: listOf(ChargeDto) },
})
class JoinAnswered {
  execute(): Promise<void> {
    return Promise.resolve();
  }
}

const settings = {
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  defaults: { models: { maxTokens: 1000 } },
} as const;

@WorkflowStart({ name: "ans-row-workflow-start", description: "s", input: WorkflowStartTextDto })
class RowStart {}
@WorkflowFinish({ name: "ans-row-workflow-finish", description: "f", output: WorkflowStartTextDto })
class RowFinish {}
@Workflow({
  ...settings,
  name: "ans-row-workflow",
  flow: [onStart(RowStart).toAction(ChargeAnswered).toAction(AfterAnswered).toFinish(RowFinish)],
})
class RowWorkflow {}

@WorkflowStart({ name: "ans-once-workflow-start", description: "s", input: WorkflowStartTextDto })
class OnceStart {}
@WorkflowFinish({
  ...{ name: "ans-once-workflow-finish", description: "f" },
  output: WorkflowStartTextDto,
})
class OnceFinish {}
@Workflow({
  ...settings,
  name: "ans-once-workflow",
  flow: [
    onStart(OnceStart).toAction(ChargeOnceAnswered).toAction(AfterAnswered).toFinish(OnceFinish),
  ],
})
class OnceWorkflow {}

@WorkflowStart({
  ...{ name: "ans-branch-workflow-start", description: "s" },
  input: WorkflowStartTextDto,
})
class BranchStart {}
@WorkflowFinish({
  ...{ name: "ans-branch-workflow-finish", description: "f" },
  output: WorkflowStartTextDto,
})
class BranchFinish {}
@Workflow({
  ...settings,
  name: "ans-branch-workflow",
  flow: [
    onStart(BranchStart)
      .inParallel([toAction(BesideAnswered), toAction(ChargeAnswered)])
      .join()
      .toAction(JoinAnswered)
      .toFinish(BranchFinish),
  ],
})
class BranchWorkflow {}

@WorkflowStart({ name: "ans-child-workflow-start", description: "s", input: WorkflowStartTextDto })
class ChildStart {}
@WorkflowFinish({
  ...{ name: "ans-child-workflow-finish", description: "f" },
  output: WorkflowStartTextDto,
})
class ChildFinish {}
@Workflow({
  ...settings,
  name: "ans-child-workflow",
  placement: ChildPlacement.AnyWorker,
  flow: [
    onStart(ChildStart).toAction(ChargeAnswered).toAction(AfterAnswered).toFinish(ChildFinish),
  ],
})
class ChildWorkflow {}

@WorkflowStart({
  ...{ name: "ans-parent-workflow-start", description: "s" },
  input: WorkflowStartTextDto,
})
class ParentStart {}
@WorkflowFinish({
  ...{ name: "ans-parent-workflow-finish", description: "f" },
  output: WorkflowStartTextDto,
})
class ParentFinish {}
@Workflow({
  ...settings,
  name: "ans-parent-workflow",
  flow: [onStart(ParentStart).toWorkflow(ChildWorkflow).toFinish(ParentFinish)],
})
class ParentWorkflow {}

const sharedApp = {
  version: "1.0.0",
  workflows: [RowWorkflow, OnceWorkflow, BranchWorkflow, ParentWorkflow],
  budgets: TEST_BUDGETS,
  retention: { executionRecords: hours(24) },
} as const;

@Application({
  ...sharedApp,
  name: "answered-cancel-memory-application",
  providers: [RecordingLogger, MortalExecutionLeaseRepository, StampedExecutionRecordRepository],
})
class MemoryAnsweredApplication {}

@Application({
  ...sharedApp,
  name: "answered-cancel-sqlite-application",
  providers: [RecordingLogger],
  storage: sqliteTestStorage({ replace: [MortalSqliteExecutionLeaseRepository] }),
})
class SqliteAnsweredApplication {}

const THREAD = "t-answered";
const TENANT = { tenantId: "default" };
const statusOf = async (app: TestApp) => (await app.getStatusHistory(THREAD)).at(-1)?.toStatus;
const heldOf = async (app: TestApp) => (await app.listHeld(TENANT)).items;
const advance = async (clock: VirtualClock, times = 4): Promise<void> => {
  for (let i = 0; i < times; i += 1) await clock.advance(SWEEP_EVERY);
};
const advanceSecs = async (clock: VirtualClock, times: number): Promise<void> => {
  for (let i = 0; i < times; i += 1) await clock.advance(seconds(5));
};

for (const [backend, App] of [
  ["in-memory", MemoryAnsweredApplication],
  ["sqlite", SqliteAnsweredApplication],
] as const) {
  describe(`answered call cut off by cancel (${backend})`, () => {
    const test = testWith(App, { storage: "listed" });
    const twoTest = testWith(App, { storage: "listed", instances: 2 });

    beforeEach(resetState);

    test("throws on abort: charge is undone once and execution ends cancelled", async ({
      app,
      clock,
    }) => {
      const run = execute(app, RowStart, { text: "order" }, { threadId: THREAD });
      await state.atAnswer.promise;
      expect(await app.cancel(THREAD)).toEqual({ cancelled: true, isUndoPending: true });
      await run;
      await advance(clock);

      expect(state.sent).toEqual(["charge", "refund:ch-1"]);
      expect(await statusOf(app)).toBe("cancelled");
      expect(await heldOf(app)).toEqual([]);
    });

    test("ignores abort and returns: charge is undone once, never twice", async ({
      app,
      clock,
    }) => {
      state.mode = "ignore-abort";
      const run = execute(app, RowStart, { text: "order" }, { threadId: THREAD });
      await state.atAnswer.promise;
      expect(await app.cancel(THREAD)).toEqual({ cancelled: true, isUndoPending: true });
      state.afterAnswer.resolve(undefined);
      await run;
      await advance(clock);

      expect(state.sent).toEqual(["charge", "refund:ch-1"]);
      expect(await statusOf(app)).toBe("cancelled");
      expect(await heldOf(app)).toEqual([]);
    });

    test("refunds in its catch: holds for a person instead of undoing twice", async ({
      app,
      clock,
    }) => {
      state.mode = "refund-in-catch";
      const run = execute(app, RowStart, { text: "order" }, { threadId: THREAD });
      await state.atAnswer.promise;
      expect(await app.cancel(THREAD)).toEqual({ cancelled: true, isUndoPending: true });
      await run;
      await advance(clock);

      expect(state.sent).toEqual(["charge", "refund:catch"]);
      expect(await statusOf(app)).toBe("held");
      expect(await heldOf(app)).toMatchObject([
        {
          reason: "effect-outcome-unknown",
          unknownEffects: [
            { name: "charge", needsUndoByHand: true },
            { name: "refund-in-catch", needsUndoByHand: true },
          ],
        },
      ]);
    });

    test("refund fails: ends failed with CompensationFailed", async ({ app, clock }) => {
      state.failRefund = true;
      const run = execute(app, RowStart, { text: "order" }, { threadId: THREAD });
      await state.atAnswer.promise;
      await app.cancel(THREAD);
      await expect(run).rejects.toThrow("refund refused");
      await advance(clock);

      expect(state.sent).toEqual(["charge"]);
      expect(await statusOf(app)).toBe("failed");
    });

    test("at-least-once action cut off after answered call: held with needsUndoByHand", async ({
      app,
      clock,
    }) => {
      const run = execute(app, OnceStart, { text: "order" }, { threadId: THREAD });
      await state.atAnswer.promise;
      await app.cancel(THREAD);
      await run;
      await advance(clock);

      expect(state.sent).toEqual(["charge"]);
      expect(await statusOf(app)).toBe("held");
      expect(await heldOf(app)).toMatchObject([
        {
          reason: "effect-outcome-unknown",
          unknownEffects: [{ name: "charge", needsUndoByHand: true }],
        },
      ]);
    });

    test("branch of a launch cut off after answered call: undone once", async ({ app, clock }) => {
      const run = execute(app, BranchStart, { text: "order" }, { threadId: THREAD });
      await state.atAnswer.promise;
      await app.cancel(THREAD);
      await run;
      await advance(clock);

      expect(state.sent).toEqual(["charge", "refund:ch-1"]);
      expect(await statusOf(app)).toBe("cancelled");
    });

    test("own error before cancel: treated as today (not owed by cancel)", async ({
      app,
      clock,
    }) => {
      state.mode = "own-error";
      await execute(app, RowStart, { text: "order" }, { threadId: THREAD }).catch(() => undefined);
      await advance(clock);

      expect(state.sent).toEqual(["charge"]);
      expect(await statusOf(app)).toBe("failed");
      expect(await heldOf(app)).toEqual([]);
    });

    twoTest(
      "crash between undo mark and answer: next instance finishes once",
      async ({ apps, clock }) => {
        const [first, second] = apps;
        if (first === undefined || second === undefined) throw new Error("expected 2 instances");
        for (const one of apps) await one.ready();
        state.killOnRefund = true;

        const run = execute(first, RowStart, { text: "order" }, { threadId: THREAD });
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
      },
    );

    twoTest(
      "child on another instance cut off after answered call: undone once",
      async ({ apps, clock }) => {
        const [first, second] = apps;
        if (first === undefined || second === undefined) throw new Error("expected 2 instances");
        for (const one of apps) await one.ready();

        const run = execute(first, ParentStart, { text: "order" }, { threadId: THREAD });
        const answered = { done: false };
        void state.atAnswer.promise.then(() => {
          answered.done = true;
        });
        for (let i = 0; i < 20 && !answered.done; i += 1) {
          await Promise.resolve();
          await clock.advance(seconds(1));
        }
        expect(answered.done).toBe(true);
        await first.cancel(THREAD);
        void run.catch(() => undefined);
        await advanceSecs(clock, 30);

        await vi.waitFor(async () => {
          expect(await statusOf(first)).toBe("cancelled");
        });
        expect(state.sent).toEqual(["charge", "refund:ch-1"]);
        expect(await heldOf(second)).toEqual([]);
      },
    );
  });
}
