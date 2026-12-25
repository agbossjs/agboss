/**
 * Red-first coverage for independent review of `6816eeca6` (P1-1, P1-2, P1-3, P2-4, P2-5, P2-6,
 * P2-7, P3-9, P3-11) on both in-memory and SQLite stores.
 */
import { beforeEach, describe, expect, vi } from "vitest";
import { ExecutionObserverManager } from "../../src/core/observer-manager.js";
import { Application } from "../../src/application/application.js";
import { HeldLease } from "../../src/app/held-lease.js";
import { CANCEL_REQUEST_KEY } from "../../src/app/interrupt-requests.js";
import { InterruptMode } from "../../src/app/interrupt-types.js";
import { LeasedCheckpointSaver } from "../../src/app/leased-checkpointer.js";
import { isHandedOver } from "../../src/app/handed-over.js";
import { ExecutionLeaseLostError } from "../../src/app/lease-lost.js";
import { ExecutionStatus } from "../../src/app/types.js";
import { DEFAULT_TENANT_ID } from "../../src/flow/context/tenant-context.js";
import { HoldReason } from "../../src/infrastructure/execution-hold.js";
import {
  ExecutionLeaseRepository,
  ExecutionRecordRepository,
  ExecutionTreeRepository,
  PausedExecutionRepository,
  PauseStatus,
  type ExecutionOutput,
} from "../../src/index.js";
import { callTool, replyWith, testWith } from "../../src/testing/index.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { execute } from "../helpers/flow.js";
import {
  Charge,
  Clerk,
  hooks,
  LeaseApplication,
  LeaseLog,
  LeaseWorkflow,
  OrderWorkflowStart,
  ReceiptDto,
  resetLease,
  seen,
} from "../infrastructure/fixtures/lease.workflow.js";
import { sqliteTestStorage } from "../infrastructure/sqlite/fixtures/sqlite-test-storage.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";

@Application({
  name: "lease-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  storage: sqliteTestStorage(),
  workflows: [LeaseWorkflow],
  observers: [LeaseLog],
  budgets: TEST_BUDGETS,
})
class SqliteLeaseApplication {}

import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";

sqliteFilePerTest();
beforeEach(resetLease);

async function until(isDone: () => Promise<boolean>, what: string): Promise<void> {
  for (let tick = 0; tick < 1000; tick += 1) {
    if (await isDone()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error(`never: ${what}`);
}

const rootOf = async (
  records: ExecutionRecordRepository,
  thread: string,
): Promise<string | undefined> =>
  (await records.lastTurns(DEFAULT_TENANT_ID, thread, 1))[0]?.runId ?? undefined;

const pair = (apps: readonly TestApp[]): readonly [TestApp, TestApp] => {
  const [first, other] = apps;
  if (first === undefined || other === undefined) throw new Error("the test runs two instances");
  return [first, other];
};

type StrictKind =
  | "immediate-pause"
  | "hold"
  | "immediate-pause-in-putWrites"
  | "after-step-stop"
  | "mark-only-stop"
  | "mark-only-cancel"
  | "fail-closed-find"
  | "fail-closed-marked"
  | "fail-closed-pause";

interface ScenarioDeps {
  readonly kind: StrictKind;
  readonly thread: string;
  readonly tree: { readonly tenantId: string; readonly rootExecutionId: string };
  readonly other: TestApp;
  readonly otherLeases: ExecutionLeaseRepository;
  readonly otherTrees: ExecutionTreeRepository;
  readonly firstTrees: ExecutionTreeRepository;
  readonly firstLeases: ExecutionLeaseRepository;
  readonly origFind: ExecutionTreeRepository["findByIdInTree"];
}

interface AssertDeps {
  readonly kind: StrictKind;
  readonly thread: string;
  readonly moved: Promise<ExecutionOutput>;
  readonly resumed: { readonly call: Promise<ExecutionOutput> | undefined };
  readonly other: TestApp;
  readonly firstRecords: ExecutionRecordRepository;
  readonly firstPauses: PausedExecutionRepository;
  readonly getPauseId: () => string;
  readonly getCounts: () => { readonly taken: number; readonly entered: number };
  readonly pauseEvents: readonly {
    readonly isExternallyPaused: boolean;
    readonly isHeld?: boolean | undefined;
    readonly holdReason?: HoldReason | undefined;
    readonly pending: readonly unknown[];
  }[];
  readonly clearAfterRequest: () => void;
}

async function assertEndedScenario(d: AssertDeps): Promise<boolean> {
  const { kind, thread, moved, firstRecords } = d;
  if (kind.startsWith("fail-closed-")) {
    const err = await moved.catch((e: unknown) => e);
    d.clearAfterRequest();
    expect(err).toBeInstanceOf(ExecutionLeaseLostError);
    expect(isHandedOver(err)).toBe(true);
    expect(d.getCounts()).toEqual({ taken: 0, entered: 0 });
    await expect(d.resumed.call).resolves.toMatchObject({ status: ExecutionStatus.Finished });
    return true;
  }
  if (kind === "after-step-stop" || kind === "mark-only-stop") {
    await expect(moved).resolves.toMatchObject({ status: ExecutionStatus.Stopped });
    expect(seen.charges).toEqual([]);
    expect(d.getCounts()).toEqual({ taken: 0, entered: 0 });
    expect(seen.cancels).toEqual([]);
    expect((await firstRecords.lastTurns(DEFAULT_TENANT_ID, thread, 1))[0]?.status).toBe("stopped");
    return true;
  }
  if (kind === "mark-only-cancel") {
    await expect(moved).resolves.toMatchObject({ status: ExecutionStatus.Cancelled });
    expect(seen.charges).toEqual([]);
    expect(d.getCounts()).toEqual({ taken: 0, entered: 0 });
    expect((await firstRecords.lastTurns(DEFAULT_TENANT_ID, thread, 1))[0]?.status).toBe(
      "cancelled",
    );
    return true;
  }
  return false;
}

async function assertScenario(d: AssertDeps): Promise<void> {
  if (await assertEndedScenario(d)) return;
  const { kind, thread, moved, resumed, other, firstPauses, pauseEvents } = d;
  if (kind === "hold") {
    await expect(moved).resolves.toMatchObject({
      status: ExecutionStatus.Paused,
      isHeld: true,
      holdReason: HoldReason.CheckpointUnreadable,
    });
    expect(seen.charges).toEqual([]);
    expect(d.getCounts()).toEqual({ taken: 0, entered: 0 });
    expect(pauseEvents.at(-1)).toMatchObject({
      isHeld: true,
      holdReason: HoldReason.CheckpointUnreadable,
    });
    expect(
      (await firstPauses.findByTenantIdAndPauseId(DEFAULT_TENANT_ID, d.getPauseId()))?.status,
    ).toBe(PauseStatus.Resolved);
    return;
  }
  await expect(moved).resolves.toMatchObject({
    status: ExecutionStatus.Paused,
    isExternallyPaused: true,
  });
  expect(seen.charges).toEqual([]);
  expect(d.getCounts().taken).toBe(0);
  if (kind === "immediate-pause") {
    expect(d.getCounts().entered).toBe(0);
    expect(pauseEvents.at(-1)).toMatchObject({ isExternallyPaused: true });
  }
  expect(
    (await firstPauses.findByTenantIdAndPauseId(DEFAULT_TENANT_ID, d.getPauseId()))?.status,
  ).toBe(PauseStatus.Resolved);
  await expect(resumed.call).resolves.toMatchObject({ status: ExecutionStatus.Paused });
  d.clearAfterRequest();
  expect((await other.unpause(thread)).status).toBe(ExecutionStatus.Finished);
  expect(seen.charges).toEqual(["10 USD"]);
}

async function applyRequest(d: ScenarioDeps): Promise<void> {
  const { kind, thread, tree, other, otherLeases, otherTrees, firstTrees, firstLeases, origFind } =
    d;
  if (kind === "immediate-pause") {
    other.pause(thread, { mode: InterruptMode.Immediate }).catch(() => undefined);
    await until(async () => (await otherLeases.pauseOf(tree)).pause !== undefined, "pause mark");
  } else if (kind === "hold") {
    await otherLeases.raiseFrameworkHold(tree, {
      reason: HoldReason.CheckpointUnreadable,
      heldByBuildId: "build-next",
    });
  } else if (kind === "after-step-stop") {
    other.stop(thread, { mode: InterruptMode.AfterStep }).catch(() => undefined);
    await until(
      async () => (await otherTrees.findByIdInTree(tree, CANCEL_REQUEST_KEY)) !== undefined,
      "after-step stop key",
    );
  } else if (kind === "mark-only-stop") {
    await otherLeases.requestStop(tree, InterruptMode.Immediate);
  } else if (kind === "mark-only-cancel") {
    await otherLeases.requestCancel(tree);
  } else if (kind === "fail-closed-find") {
    firstTrees.findByIdInTree = async (at, key) => {
      if (key === CANCEL_REQUEST_KEY) throw new Error("tree store down");
      return origFind(at, key);
    };
  } else if (kind === "fail-closed-marked") {
    firstLeases.markedOf = () => Promise.reject(new Error("markedOf down"));
  } else if (kind === "fail-closed-pause") {
    firstLeases.pauseOf = () => Promise.reject(new Error("pauseOf down"));
  }
}

for (const [label, appClass] of [
  ["memory", LeaseApplication],
  ["sqlite", SqliteLeaseApplication],
] as const) {
  const test = testWith(appClass, { storage: "listed", instances: 2 });

  describe(`strict pre-pass checks and answer preservation (${label})`, () => {
    for (const kind of [
      "immediate-pause",
      "hold",
      "immediate-pause-in-putWrites",
      "after-step-stop",
      "mark-only-stop",
      "mark-only-cancel",
      "fail-closed-find",
      "fail-closed-marked",
      "fail-closed-pause",
    ] as const) {
      test(kind, async ({ apps, mockModel }) => {
        const thread = `t-strict-${label}-${kind}`;
        const clerk = mockModel(Clerk).thenReturn(callTool(Charge, { text: "10 USD" }));
        if (kind.includes("pause") || kind.startsWith("fail-closed-"))
          clerk.thenReturn(replyWith(ReceiptDto, { text: "charged" }));

        const [first, other] = pair(apps);
        await first.ready();
        await other.ready();

        const firstPauses = first.resolve(PausedExecutionRepository);
        const firstTrees = first.resolve(ExecutionTreeRepository);
        const firstRecords = first.resolve(ExecutionRecordRepository);
        const firstLeases = first.resolve(ExecutionLeaseRepository);
        const otherLeases = other.resolve(ExecutionLeaseRepository);
        const otherTrees = other.resolve(ExecutionTreeRepository);

        const origSave = firstPauses.save.bind(firstPauses);
        const origMarkTaken = firstPauses.markTakenByTenantIdAndPauseId.bind(firstPauses);
        const origFind = firstTrees.findByIdInTree.bind(firstTrees);
        const origMarkedOf = firstLeases.markedOf.bind(firstLeases);
        const origPauseOf = firstLeases.pauseOf.bind(firstLeases);

        let pauseId = "";
        let rootId = "";
        let afterRequest = false;
        let injectedInPutWrites = false;
        let takenAfterRequest = 0;
        let stepEnteredAfterRequest = 0;
        const pauseEvents: {
          readonly isExternallyPaused: boolean;
          readonly isHeld?: boolean | undefined;
          readonly holdReason?: HoldReason | undefined;
          readonly pending: readonly unknown[];
        }[] = [];
        const resumed: { call: Promise<ExecutionOutput> | undefined } = { call: undefined };

        const realEnterStep = Reflect.get<HeldLease, "enterStep">(HeldLease.prototype, "enterStep");
        const realPutWrites = Reflect.get<LeasedCheckpointSaver, "putWrites">(
          LeasedCheckpointSaver.prototype,
          "putWrites",
        );
        const spyEnterStep = vi
          .spyOn(HeldLease.prototype, "enterStep")
          .mockImplementation(function (this: HeldLease, ...args) {
            if (afterRequest && args[0]?.isUndo !== true) stepEnteredAfterRequest += 1;
            return realEnterStep.apply(this, args);
          });
        const spyPutWrites = vi
          .spyOn(LeasedCheckpointSaver.prototype, "putWrites")
          .mockImplementation(async function (this: LeasedCheckpointSaver, ...args) {
            if (kind === "immediate-pause-in-putWrites" && afterRequest && !injectedInPutWrites) {
              injectedInPutWrites = true;
              const tree = { tenantId: DEFAULT_TENANT_ID, rootExecutionId: rootId };
              await otherLeases.requestPause(tree, { mode: InterruptMode.Immediate });
              // Wait: let the putWrites call itself proceed so the pause races resume writing
            }
            return realPutWrites.apply(this, args);
          });
        const realOnPause = Reflect.get<ExecutionObserverManager, "onExecutionPause">(
          ExecutionObserverManager.prototype,
          "onExecutionPause",
        );
        const spyPauseEvent = vi
          .spyOn(ExecutionObserverManager.prototype, "onExecutionPause")
          .mockImplementation(function (this: ExecutionObserverManager, event) {
            if (afterRequest) pauseEvents.push(event);
            return realOnPause.call(this, event);
          });

        firstPauses.save = async (paused) => {
          await origSave(paused);
          const [pending] = paused.run.pending;
          if (resumed.call !== undefined || pending === undefined) return;
          pauseId = pending.pauseId;
          rootId = paused.run.runId;
          resumed.call = other.resume({ pauseId, decision: { approved: true } });
          resumed.call.catch(() => undefined);
          await until(async () => {
            const stored = await firstPauses.findByTenantIdAndPauseId(paused.run.tenantId, pauseId);
            return stored?.status === PauseStatus.Resolved;
          }, "the other instance recorded its answer");
        };

        firstPauses.markTakenByTenantIdAndPauseId = async (tenantId, id) => {
          if (afterRequest) takenAfterRequest += 1;
          return origMarkTaken(tenantId, id);
        };

        hooks.onResume = async () => {
          delete hooks.onResume;
          const rootExecutionId = (await rootOf(firstRecords, thread)) ?? "";
          rootId = rootExecutionId;
          const tree = { tenantId: DEFAULT_TENANT_ID, rootExecutionId };
          await applyRequest({
            kind,
            thread,
            tree,
            other,
            otherLeases,
            otherTrees,
            firstTrees,
            firstLeases,
            origFind,
          });
          afterRequest = true;
        };

        try {
          const moved = execute(
            first,
            OrderWorkflowStart,
            { text: "charge" },
            { threadId: thread },
          );

          await assertScenario({
            kind,
            thread,
            moved,
            resumed,
            other,
            firstRecords,
            firstPauses,
            getPauseId: () => pauseId,
            getCounts: () => ({ taken: takenAfterRequest, entered: stepEnteredAfterRequest }),
            pauseEvents,
            clearAfterRequest: () => {
              afterRequest = false;
            },
          });
        } finally {
          firstPauses.save = origSave;
          firstPauses.markTakenByTenantIdAndPauseId = origMarkTaken;
          firstTrees.findByIdInTree = origFind;
          firstLeases.markedOf = origMarkedOf;
          firstLeases.pauseOf = origPauseOf;
          spyEnterStep.mockRestore();
          spyPutWrites.mockRestore();
          spyPauseEvent.mockRestore();
        }
      });
    }

    test("dual-paused event lists a still-open sibling business pause (P2-7)", async ({
      apps,
      mockModel,
    }) => {
      const thread = `t-strict-${label}-dual-pending`;
      mockModel(Clerk).thenReturn(callTool(Charge, { text: "10 USD" }));
      const [first, other] = pair(apps);
      await first.ready();
      await other.ready();

      const firstPauses = first.resolve(PausedExecutionRepository);
      const firstRecords = first.resolve(ExecutionRecordRepository);
      const otherLeases = other.resolve(ExecutionLeaseRepository);
      const origSave = firstPauses.save.bind(firstPauses);
      const pauseEvents: {
        readonly isExternallyPaused: boolean;
        readonly pending: readonly { readonly pauseId?: string | undefined }[];
      }[] = [];
      let afterRequest = false;
      let siblingPauseId = "";
      const resumed: { call: Promise<ExecutionOutput> | undefined } = { call: undefined };

      const realOnPause = Reflect.get<ExecutionObserverManager, "onExecutionPause">(
        ExecutionObserverManager.prototype,
        "onExecutionPause",
      );
      const spyPauseEvent = vi
        .spyOn(ExecutionObserverManager.prototype, "onExecutionPause")
        .mockImplementation(function (this: ExecutionObserverManager, event) {
          if (afterRequest) pauseEvents.push(event);
          return realOnPause.call(this, event);
        });

      firstPauses.save = async (paused) => {
        const [firstPending] = paused.run.pending;
        if (resumed.call !== undefined || firstPending === undefined) {
          await origSave(paused);
          return;
        }
        // Save a sibling still-Pending pause record in the same stored run before resuming the first
        const existing = await firstPauses.findByTenantIdAndPauseId(
          paused.run.tenantId,
          firstPending.pauseId,
        );
        siblingPauseId = `${firstPending.pauseId}-sibling`;
        if (existing !== undefined) {
          await firstPauses.findOrCreateByStepKey({
            ...existing,
            pauseId: siblingPauseId,
            stepKey: `${existing.stepKey}-sibling`,
            status: PauseStatus.Pending,
          });
        }
        await origSave({
          ...paused,
          run: {
            ...paused.run,
            pending: [...paused.run.pending, { ...firstPending, pauseId: siblingPauseId }],
          },
        });
        resumed.call = other.resume({
          pauseId: firstPending.pauseId,
          decision: { approved: true },
        });
        resumed.call.catch(() => undefined);
        await until(async () => {
          const stored = await firstPauses.findByTenantIdAndPauseId(
            paused.run.tenantId,
            firstPending.pauseId,
          );
          return stored?.status === PauseStatus.Resolved;
        }, "first answer recorded");
      };

      hooks.onResume = async () => {
        delete hooks.onResume;
        const rootExecutionId = (await rootOf(firstRecords, thread)) ?? "";
        const tree = { tenantId: DEFAULT_TENANT_ID, rootExecutionId };
        await otherLeases.requestPause(tree, { mode: InterruptMode.AfterStep, reason: "maint" });
        afterRequest = true;
      };

      try {
        const moved = await execute(
          first,
          OrderWorkflowStart,
          { text: "charge" },
          { threadId: thread },
        );
        expect(moved).toMatchObject({ status: ExecutionStatus.Paused, isExternallyPaused: true });
        expect(pauseEvents.at(-1)?.pending.map((p) => p.pauseId)).toEqual([siblingPauseId]);
        await expect(resumed.call).resolves.toMatchObject({ status: ExecutionStatus.Paused });
      } finally {
        firstPauses.save = origSave;
        spyPauseEvent.mockRestore();
      }
    });

    test("first pass AfterStep pause before Turn record creates record+checkpoint and unpause finishes (P2-6)", async ({
      apps,
      mockModel,
    }) => {
      const thread = `t-strict-${label}-first-pause`;
      mockModel(Clerk)
        .thenReturn(callTool(Charge, { text: "10 USD" }))
        .thenReturn(replyWith(ReceiptDto, { text: "charged" }));
      const [first, other] = pair(apps);
      await first.ready();
      await other.ready();

      const firstLeases = first.resolve(ExecutionLeaseRepository);
      const firstRecords = first.resolve(ExecutionRecordRepository);
      const firstPauses = first.resolve(PausedExecutionRepository);
      const origOnStart = Reflect.get<ExecutionObserverManager, "onExecutionStart">(
        ExecutionObserverManager.prototype,
        "onExecutionStart",
      );
      let injected = false;
      const spyStart = vi
        .spyOn(ExecutionObserverManager.prototype, "onExecutionStart")
        .mockImplementation(async function (this: ExecutionObserverManager, event) {
          if (!injected) {
            injected = true;
            await firstLeases.requestPause(
              { tenantId: event.tenantId, rootExecutionId: event.rootExecutionId },
              { mode: InterruptMode.AfterStep, reason: "hold-at-start" },
            );
          }
          return origOnStart.call(this, event);
        });

      try {
        const parked = await execute(
          first,
          OrderWorkflowStart,
          { text: "charge" },
          { threadId: thread },
        );
        expect(parked).toMatchObject({
          status: ExecutionStatus.Paused,
          isExternallyPaused: true,
          reason: "hold-at-start",
        });
        expect(seen.charges).toEqual([]);
        const [record] = await firstRecords.lastTurns(DEFAULT_TENANT_ID, thread, 1);
        expect(record?.status).toBe("paused");

        // Unpausing starts from the initial checkpoint, hits the approval pause, and resumes cleanly
        const resumedToApproval = await other.unpause(thread);
        expect(resumedToApproval.status).toBe(ExecutionStatus.Paused);
        if (!("pending" in resumedToApproval)) throw new Error("expected approval pauses");
        const [approval] = resumedToApproval.pending;
        if (approval?.pauseId === undefined) throw new Error("expected approval pause");
        const finished = await other.resume({
          pauseId: approval.pauseId,
          decision: { approved: true },
        });
        expect(finished.status).toBe(ExecutionStatus.Finished);
        expect(seen.charges).toEqual(["10 USD"]);
        const stored = await firstPauses.findByTenantIdAndPauseId(
          DEFAULT_TENANT_ID,
          approval.pauseId,
        );
        expect(stored?.status).toBe(PauseStatus.Taken);
      } finally {
        spyStart.mockRestore();
      }
    });

    test("first pass Immediate stop before first node resolves Stopped, never Cancelled (P3-11)", async ({
      apps,
    }) => {
      const thread = `t-strict-${label}-first-stop`;
      const [first] = pair(apps);
      await first.ready();

      const firstLeases = first.resolve(ExecutionLeaseRepository);
      const origOnStart = Reflect.get<ExecutionObserverManager, "onExecutionStart">(
        ExecutionObserverManager.prototype,
        "onExecutionStart",
      );
      let injected = false;
      const spyStart = vi
        .spyOn(ExecutionObserverManager.prototype, "onExecutionStart")
        .mockImplementation(async function (this: ExecutionObserverManager, event) {
          if (!injected) {
            injected = true;
            await firstLeases.requestStop(
              { tenantId: event.tenantId, rootExecutionId: event.rootExecutionId },
              InterruptMode.Immediate,
            );
          }
          return origOnStart.call(this, event);
        });

      try {
        const stopped = await execute(
          first,
          OrderWorkflowStart,
          { text: "charge" },
          { threadId: thread },
        );
        expect(stopped).toMatchObject({ status: ExecutionStatus.Stopped });
        expect(seen.charges).toEqual([]);
        expect(seen.cancels).toEqual([]);
      } finally {
        spyStart.mockRestore();
      }
    });
  });
}
