/**
 * #1843 — additional two-instance cases for answered calls cut off by a cancel: in-process child
 * ended by another instance, remote child ended by another instance, crash between the undo's mark
 * (`markUndoBegun`) and its answer, and takeover while the re-run executes.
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
} from "../../src/index.js";
import { Text, WorkflowStartTextDto } from "../../src/dto/index.js";
import { OutboundCallRepository } from "../../src/infrastructure/outbound-call.repository.js";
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
  killOnRerun: false,
  killOnUndoMark: false,
  killAfterAnswerCancel: false,
  withBusinessKey: false,
  killed: false,
};

function resetState(): void {
  state.sent = [];
  state.atAnswer = byHand();
  state.killOnRerun = false;
  state.killOnUndoMark = false;
  state.killAfterAnswerCancel = false;
  state.withBusinessKey = false;
  state.killed = false;
  resetRecovery();
  resetLogged();
}

const base = {
  timeout: seconds(30),
  effect: "idempotent",
  input: { message: WorkflowStartTextDto },
} as const;

const callBank = (idempotency: Idempotency, name: string, tag: string, key?: string) =>
  idempotency.sendOnce({
    ...{ name, target: "bank", request: { tag }, ...(key === undefined ? {} : { key }) },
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

const killHolder = async (): Promise<never> => {
  state.killed = true;
  kill(seen.leases.at(-1)?.holderInstanceId ?? "nobody");
  return new Promise<never>(() => undefined);
};

@Action({
  ...{ ...base, name: "case-refund-action", description: "Refunds" },
  input: { charge: ChargeDto },
  deps: [Idempotency],
})
class CaseRefund {
  constructor(private readonly idempotency: Idempotency) {}
  async execute({ charge }: { charge: ChargeDto }): Promise<void> {
    await callBank(this.idempotency, "refund", `refund:${charge.id}`);
  }
}

@Action({
  ...{ ...base, name: "case-charge-action", description: "Charges" },
  deps: [Idempotency, ExecutionContext],
  output: ChargeDto,
  compensateWith: CaseRefund,
})
class CaseCharge {
  constructor(
    private readonly idempotency: Idempotency,
    private readonly context: ExecutionContext,
  ) {}
  async execute(): Promise<ChargeDto> {
    if (this.context.step.isForUndo && state.killOnRerun && !state.killed) {
      await killHolder();
    }
    const { result } = await callBank(
      this.idempotency,
      "charge",
      "charge",
      state.withBusinessKey ? "order-1" : undefined,
    );
    if (!this.context.step.isForUndo) {
      state.atAnswer.resolve(undefined);
      if (state.killAfterAnswerCancel) {
        await new Promise<void>((resolve) => {
          this.context.signal.addEventListener(
            "abort",
            () => {
              resolve();
            },
            { once: true },
          );
        });
        if (!state.killed) await killHolder();
      }
      await waitForAbort(this.context.signal);
    }
    return Object.assign(new ChargeDto(), { id: result.id });
  }
}

@Action({
  ...{ ...base, effect: "at-least-once", reason: "no-op", name: "case-after-action" },
  description: "After",
  input: { charge: ChargeDto },
})
class CaseAfter {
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

@WorkflowStart({ name: "case-row-workflow-start", description: "s", input: WorkflowStartTextDto })
class CaseRowStart {}
@WorkflowFinish({
  name: "case-row-workflow-finish",
  description: "f",
  output: WorkflowStartTextDto,
})
class CaseRowFinish {}
@Workflow({
  ...settings,
  name: "case-row-workflow",
  flow: [onStart(CaseRowStart).toAction(CaseCharge).toAction(CaseAfter).toFinish(CaseRowFinish)],
})
class CaseRowWorkflow {}

@WorkflowStart({
  name: "case-local-child-workflow-start",
  description: "s",
  input: WorkflowStartTextDto,
})
class LocalChildStart {}
@WorkflowFinish({
  name: "case-local-child-workflow-finish",
  description: "f",
  output: WorkflowStartTextDto,
})
class LocalChildFinish {}
@Workflow({
  ...settings,
  name: "case-local-child-workflow",
  placement: ChildPlacement.CurrentProcess,
  flow: [
    onStart(LocalChildStart).toAction(CaseCharge).toAction(CaseAfter).toFinish(LocalChildFinish),
  ],
})
class LocalChildWorkflow {}

@WorkflowStart({
  name: "case-local-parent-workflow-start",
  description: "s",
  input: WorkflowStartTextDto,
})
class LocalParentStart {}
@WorkflowFinish({
  ...{ name: "case-local-parent-workflow-finish", description: "f" },
  output: WorkflowStartTextDto,
})
class LocalParentFinish {}
@Workflow({
  ...settings,
  name: "case-local-parent-workflow",
  flow: [onStart(LocalParentStart).toWorkflow(LocalChildWorkflow).toFinish(LocalParentFinish)],
})
class LocalParentWorkflow {}

@WorkflowStart({
  name: "case-remote-child-workflow-start",
  description: "s",
  input: WorkflowStartTextDto,
})
class RemoteChildStart {}
@WorkflowFinish({
  ...{ name: "case-remote-child-workflow-finish", description: "f" },
  output: WorkflowStartTextDto,
})
class RemoteChildFinish {}
@Workflow({
  ...settings,
  name: "case-remote-child-workflow",
  placement: ChildPlacement.AnyWorker,
  flow: [
    onStart(RemoteChildStart).toAction(CaseCharge).toAction(CaseAfter).toFinish(RemoteChildFinish),
  ],
})
class RemoteChildWorkflow {}

@WorkflowStart({
  name: "case-remote-parent-workflow-start",
  description: "s",
  input: WorkflowStartTextDto,
})
class RemoteParentStart {}
@WorkflowFinish({
  ...{ name: "case-remote-parent-workflow-finish", description: "f" },
  output: WorkflowStartTextDto,
})
class RemoteParentFinish {}
@Workflow({
  ...settings,
  name: "case-remote-parent-workflow",
  flow: [onStart(RemoteParentStart).toWorkflow(RemoteChildWorkflow).toFinish(RemoteParentFinish)],
})
class RemoteParentWorkflow {}

const sharedApp = {
  version: "1.0.0",
  workflows: [CaseRowWorkflow, LocalParentWorkflow, RemoteParentWorkflow],
  budgets: TEST_BUDGETS,
  retention: { executionRecords: hours(24) },
} as const;

@Application({
  ...sharedApp,
  name: "case-cancel-memory-application",
  providers: [RecordingLogger, MortalExecutionLeaseRepository, StampedExecutionRecordRepository],
})
class MemoryCaseApplication {}

@Application({
  ...sharedApp,
  name: "case-cancel-sqlite-application",
  providers: [RecordingLogger],
  storage: sqliteTestStorage({ replace: [MortalSqliteExecutionLeaseRepository] }),
})
class SqliteCaseApplication {}

const THREAD = "t-case-cancel";
const TENANT = { tenantId: "default" };
const statusOf = async (app: TestApp) => (await app.getStatusHistory(THREAD)).at(-1)?.toStatus;
const heldOf = async (app: TestApp) => (await app.listHeld(TENANT)).items;
const advanceSecs = async (clock: VirtualClock, times: number): Promise<void> => {
  for (let i = 0; i < times; i += 1) await clock.advance(seconds(5));
};
const waitAnswer = async (clock: VirtualClock): Promise<void> => {
  const answered = { done: false };
  void state.atAnswer.promise.then(() => {
    answered.done = true;
  });
  for (let i = 0; i < 20 && !answered.done; i += 1) {
    await Promise.resolve();
    await clock.advance(seconds(1));
  }
  expect(answered.done).toBe(true);
};

function spyKillOnUndoMark(app: TestApp): void {
  const calls = app.resolve(OutboundCallRepository);
  const mark = calls.markUndoBegun.bind(calls);
  vi.spyOn(calls, "markUndoBegun").mockImplementation(async (key, request) => {
    const answer = await mark(key, request);
    if (state.killOnUndoMark && !state.killed) {
      state.killed = true;
      kill(seen.leases.at(-1)?.holderInstanceId ?? "nobody");
      throw new Error("crashed right after markUndoBegun");
    }
    return answer;
  });
}

for (const [backend, App] of [
  ["in-memory", MemoryCaseApplication],
  ["sqlite", SqliteCaseApplication],
] as const) {
  describe(`answered call cancel two-instance cases (${backend})`, () => {
    const twoTest = testWith(App, { storage: "listed", instances: 2 });

    beforeEach(resetState);

    twoTest(
      "in-process child cut off after answered call, ended by another instance: undone once",
      async ({ apps, clock }) => {
        const [first, second] = apps;
        if (first === undefined || second === undefined) throw new Error("expected 2 instances");
        for (const one of apps) await one.ready();
        state.killAfterAnswerCancel = true;

        const run = execute(first, LocalParentStart, { text: "order" }, { threadId: THREAD });
        await waitAnswer(clock);
        void first.cancel(THREAD).catch(() => undefined);
        void run.catch(() => undefined);
        await advanceSecs(clock, 40);

        expect(instances.dead.size).toBe(1);
        const alive = instances.dead.has("instance-1") ? second : first;
        await vi.waitFor(async () => {
          expect(await heldOf(alive)).toEqual([]);
          expect(await statusOf(alive)).toBe("cancelled");
        });
        expect(state.sent).toEqual(["charge", "refund:ch-1"]);
      },
    );

    twoTest(
      "remote child cut off after answered call, ended by another instance: undone once",
      async ({ apps, clock }) => {
        const [first, second] = apps;
        if (first === undefined || second === undefined) throw new Error("expected 2 instances");
        for (const one of apps) await one.ready();
        state.killAfterAnswerCancel = true;

        const run = execute(first, RemoteParentStart, { text: "order" }, { threadId: THREAD });
        await waitAnswer(clock);
        void first.cancel(THREAD).catch(() => undefined);
        void run.catch(() => undefined);
        await advanceSecs(clock, 40);

        expect(instances.dead.size).toBe(1);
        const alive = instances.dead.has("instance-1") ? second : first;
        await vi.waitFor(async () => {
          expect(await heldOf(alive)).toEqual([]);
          expect(await statusOf(alive)).toBe("cancelled");
        });
        expect(state.sent).toEqual(["charge", "refund:ch-1"]);
      },
    );

    twoTest(
      "crash between markUndoBegun and refund answer: next instance refunds once",
      async ({ apps, clock }) => {
        const [first, second] = apps;
        if (first === undefined || second === undefined) throw new Error("expected 2 instances");
        for (const one of apps) await one.ready();
        state.withBusinessKey = true;
        state.killOnUndoMark = true;
        spyKillOnUndoMark(first);
        spyKillOnUndoMark(second);

        const run = execute(first, CaseRowStart, { text: "order" }, { threadId: THREAD });
        await state.atAnswer.promise;
        void first.cancel(THREAD).catch(() => undefined);
        void run.catch(() => undefined);
        await clock.advance(SWEEP_EVERY);
        await advanceSecs(clock, 40);

        expect(instances.dead.size).toBe(1);
        const alive = instances.dead.has("instance-1") ? second : first;
        await vi.waitFor(async () => {
          expect(await heldOf(alive)).toEqual([]);
          expect(await statusOf(alive)).toBe("cancelled");
        });
        expect(state.sent).toEqual(["charge", "refund:ch-1"]);
      },
    );

    twoTest(
      "takeover while the re-run runs: next instance re-runs and refunds once",
      async ({ apps, clock }) => {
        const [first, second] = apps;
        if (first === undefined || second === undefined) throw new Error("expected 2 instances");
        for (const one of apps) await one.ready();
        state.killOnRerun = true;

        const run = execute(first, CaseRowStart, { text: "order" }, { threadId: THREAD });
        await state.atAnswer.promise;
        void first.cancel(THREAD).catch(() => undefined);
        void run.catch(() => undefined);
        await advanceSecs(clock, 40);

        expect(instances.dead.size).toBe(1);
        const alive = instances.dead.has("instance-1") ? second : first;
        await vi.waitFor(async () => {
          expect(await heldOf(alive)).toEqual([]);
          expect(await statusOf(alive)).toBe("cancelled");
        });
        expect(state.sent).toEqual(["charge", "refund:ch-1"]);
      },
    );
  });
}
