/**
 * Further cases of a stop between two passes and a handover:
 * 1a. `endedUnwindingAtTake` read error hands over (`ExecutionLeaseLostError`), leaving tree keys,
 *     `UNWINDING_KEY`, Turn and `Resolved` pause intact so a second instance continues.
 * 1b. `assertRestoredValuesFitOf` store read error hands over (`ExecutionLeaseLostError`), leaving
 *     store intact so a second instance finishes and charges once; a real `RestoredValueInvalidError`
 *     keeps its meaning (not wrapped as a hand-over).
 * 2.  `continueAgent`'s `loadPendingMemory` passes the remaining USD budget after earlier spend.
 * 4.  A parent in another process (separate `remoteChildSignals`) wakes on its next regular 1 s
 *     look when its remote child parks on `AfterStep` pause — without waiting for `pay` to be
 *     interrupted or hanging until `app.unpause`.
 */
import { beforeEach, describe, expect, vi } from "vitest";
import { isHandedOver } from "../../src/app/handed-over.js";
import { InterruptMode } from "../../src/app/interrupt-types.js";
import { ExecutionLeaseLostError } from "../../src/app/lease-lost.js";
import { assertRestoredValuesFitOf } from "../../src/app/restored-check.js";
import { ExecutionStatus } from "../../src/app/types.js";
import { holdReasonOf } from "../../src/app/hold-reason.js";
import { BudgetScope } from "../../src/budgets/budget.js";
import { counterOf } from "../../src/budgets/budget-check.js";
import { CompensationReason } from "../../src/flow/compensation.js";
import { DEFAULT_TENANT_ID } from "../../src/flow/context/tenant-context.js";
import { UNWINDING_KEY } from "../../src/flow/runtime/compensation/unwinding-marks.js";
import { RestoredValueInvalidError } from "../../src/flow/runtime/hold-errors.js";
import { remoteChildSignals } from "../../src/flow/runtime/remote/remote-child-signals.js";
import {
  CostLedgerRepository,
  ExecutionLeaseRepository,
  ExecutionRecordRepository,
  ExecutionTreeRepository,
  HoldReason,
  PausedExecutionRepository,
  PauseStatus,
  type ExecutionOutput,
} from "../../src/index.js";
import { CostSource } from "../../src/finops/cost-source.js";
import { continueAgent } from "../../src/run/continue-agent.js";
import * as compactBeforeRun from "../../src/run/compact-before-run.js";
import { callTool, replyWith, testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { seconds, usd } from "../../src/units/index.js";
import { execute } from "../helpers/flow.js";
import { until } from "../helpers/until.js";
import {
  Charge,
  Clerk,
  hooks,
  LeaseApplication,
  OrderWorkflowStart,
  ReceiptDto,
  resetLease,
  seen,
} from "../infrastructure/fixtures/lease.workflow.js";
import { settle } from "./fixtures/fence-takeover.js";
import {
  FarPausedTreeApplication,
  RemoteStart,
  resetTree,
  tree,
} from "./fixtures/paused-tree.workflow.js";

const leaseTest = testWith(LeaseApplication, { storage: "listed", instances: 2 });
const farChildTest = testWith(FarPausedTreeApplication, { instances: 2 });

beforeEach(() => {
  resetLease();
  resetTree();
});

const pair = (apps: readonly TestApp[]): readonly [TestApp, TestApp] => {
  const [first, other] = apps;
  if (first === undefined || other === undefined) throw new Error("the test runs two instances");
  return [first, other];
};

describe("Third look item 1: unwinding and restored-values read failures hand over", () => {
  leaseTest(
    "endedUnwindingAtTake read failure hands over, preserves store and lets second instance finish unwinding",
    async ({ apps, mockModel }) => {
      const thread = "t-third-look-unwinding";
      mockModel(Clerk).thenReturn(callTool(Charge, { text: "10 USD" }));
      const [first, other] = pair(apps);
      await first.ready();
      await other.ready();

      const firstPauses = first.resolve(PausedExecutionRepository);
      const firstTrees = first.resolve(ExecutionTreeRepository);
      const firstRecords = first.resolve(ExecutionRecordRepository);
      const origSave = firstPauses.save.bind(firstPauses);
      const origFind = firstTrees.findByIdInTree.bind(firstTrees);
      let pauseId = "";
      let rootId = "";
      const resumed: { call: Promise<ExecutionOutput> | undefined } = { call: undefined };

      firstPauses.save = async (paused) => {
        await origSave(paused);
        const [pending] = paused.run.pending;
        if (resumed.call !== undefined || pending === undefined) return;
        pauseId = pending.pauseId;
        rootId = paused.run.runId;
        resumed.call = other.resume({ pauseId, decision: { approved: true } });
        resumed.call.catch(() => undefined);
        await until(async () => {
          const stored = await firstPauses.findByTenantIdAndPauseId(DEFAULT_TENANT_ID, pauseId);
          return stored?.status === PauseStatus.Resolved;
        }, "answer recorded");
      };

      hooks.onResume = async () => {
        delete hooks.onResume;
        const at = { tenantId: DEFAULT_TENANT_ID, rootExecutionId: rootId };
        await firstTrees.saveIfAbsentInTree(at, "sentinel", true);
        await firstTrees.saveIfAbsentInTree(at, UNWINDING_KEY, {
          reason: CompensationReason.ExecutionCancelled,
          cause: { name: "ExecutionCancelledError", message: "cancelled mid-flight" },
        });
        let unwindingReads = 0;
        firstTrees.findByIdInTree = async (target, key) => {
          if (key === UNWINDING_KEY) {
            unwindingReads += 1;
            // First read is `readPrePass`, second read is `unwindingOf` inside `endedUnwindingAtTake`.
            if (unwindingReads === 2) throw new Error("unwindingOf down");
          }
          return origFind(target, key);
        };
      };

      try {
        const err = await execute(
          first,
          OrderWorkflowStart,
          { text: "charge" },
          { threadId: thread },
        ).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(ExecutionLeaseLostError);
        expect(isHandedOver(err)).toBe(true);
        const at = { tenantId: DEFAULT_TENANT_ID, rootExecutionId: rootId };
        expect(await firstTrees.findByIdInTree(at, "sentinel")).toBe(true);
        expect(await firstTrees.findByIdInTree(at, UNWINDING_KEY)).toBeDefined();
        await expect(resumed.call).resolves.toMatchObject({ status: ExecutionStatus.Cancelled });
        expect(seen.charges).toEqual([]);
        const [record] = await firstRecords.lastTurns(DEFAULT_TENANT_ID, thread, 1);
        expect(record?.runId).toBe(rootId);
      } finally {
        firstTrees.findByIdInTree = origFind;
        firstPauses.save = origSave;
      }
    },
  );

  leaseTest(
    "assertRestoredValuesFitOf store error hands over, preserves store and lets second instance finish once",
    async ({ apps, mockModel, clock }) => {
      const thread = "t-third-look-restored-error";
      mockModel(Clerk)
        .thenReturn(callTool(Charge, { text: "10 USD" }))
        .thenReturn(replyWith(ReceiptDto, { text: "charged" }));
      const [first, other] = pair(apps);
      await first.ready();
      await other.ready();

      const firstPauses = first.resolve(PausedExecutionRepository);
      const firstTrees = first.resolve(ExecutionTreeRepository);
      const firstRecords = first.resolve(ExecutionRecordRepository);
      const restoredCheckMod = await import("../../src/app/restored-check.js");
      const origSave = firstPauses.save.bind(firstPauses);
      let pauseId = "";
      let rootId = "";
      let spyRestored: { mockRestore(): void; mock: { calls: unknown[] } } | undefined;

      firstPauses.save = async (paused) => {
        await origSave(paused);
        const [pending] = paused.run.pending;
        if (pauseId !== "" || pending === undefined) return;
        pauseId = pending.pauseId;
        rootId = paused.run.runId;
      };

      try {
        await expect(
          execute(first, OrderWorkflowStart, { text: "charge" }, { threadId: thread }),
        ).resolves.toMatchObject({ status: ExecutionStatus.Paused });
        const at = { tenantId: DEFAULT_TENANT_ID, rootExecutionId: rootId };
        await firstTrees.saveIfAbsentInTree(at, "sentinel", true);
        spyRestored = vi
          .spyOn(restoredCheckMod, "assertRestoredValuesFitOf")
          .mockRejectedValueOnce(new Error("turns down"));
        const err = await other
          .resume({ pauseId, decision: { approved: true } })
          .catch((e: unknown) => e);
        expect(spyRestored).toHaveBeenCalledTimes(1);
        expect(err).toBeInstanceOf(ExecutionLeaseLostError);
        expect(isHandedOver(err)).toBe(true);
        expect(await firstTrees.findByIdInTree(at, "sentinel")).toBe(true);
        expect(
          (await firstPauses.findByTenantIdAndPauseId(DEFAULT_TENANT_ID, pauseId))?.status,
        ).toBe(PauseStatus.Resolved);
        // The recovery sweep takes up the preserved Resolved answer, finishes cleanly, and charges once.
        await clock.advance(seconds(35));
        await until(async () => {
          const [record] = await firstRecords.lastTurns(DEFAULT_TENANT_ID, thread, 1);
          return record?.status === "answered";
        }, "sweep recovers preserved answer");
        expect(seen.charges).toEqual(["10 USD"]);
        expect(
          (await firstPauses.findByTenantIdAndPauseId(DEFAULT_TENANT_ID, pauseId))?.status,
        ).toBe(PauseStatus.Taken);
      } finally {
        spyRestored?.mockRestore();
        firstPauses.save = origSave;
      }
    },
  );

  leaseTest(
    "assertRestoredValuesFitOf keeps RestoredValueInvalidError untouched when values do not fit",
    async () => {
      const invalid = new RestoredValueInvalidError({
        dto: "OrderDto",
        slot: "scope.order",
        fields: ["total"],
      });
      const deps = {
        turns: {
          findByTenantIdAndRunId: () => Promise.resolve({ configHash: "older-config-hash" }),
        },
        config: { name: "lease", version: "1.0.0" },
        graph: {
          nodes: new Map([
            [
              "step",
              {
                fields: [],
              },
            ],
          ]),
          checkpointer: {
            getTuple: () => Promise.resolve(undefined),
          },
        },
      };
      // Trigger RestoredValueInvalidError directly from checkpointer/graph.getState boundary
      // and verify the real hold error stays a hold (never converted to hand-over).
      const error = await assertRestoredValuesFitOf(
        {
          ...deps,
          turns: {
            findByTenantIdAndRunId: () => Promise.reject(invalid),
          },
        } as never,
        {
          tenantId: DEFAULT_TENANT_ID,
          runId: "r-1",
          threadId: "th-1",
          startedVersion: "1.0.0",
        },
      ).catch((e: unknown) => e);
      expect(error).toBe(invalid);
      expect(isHandedOver(error)).toBe(false);
      expect(holdReasonOf(error)).toBe(HoldReason.RestoredValueInvalid);
    },
  );
});

describe("Third look item 2: loadPendingMemory subtracts earlier spend from budgetUsd", () => {
  leaseTest(
    "passes remaining USD budget after an earlier attempt spent",
    async ({ apps, clock }) => {
      const [first] = pair(apps);
      await first.ready();
      const ledger = first.resolve(CostLedgerRepository);
      const runId = "run-pending-mem-budget";
      const budgetRecord = {
        budget: { name: "exec-budget" },
        scope: BudgetScope.Execution,
        key: runId,
        maxSpend: usd(1),
      };
      const earlierRecord = {
        caller: "compaction",
        model: "test-model",
        inputTokens: 100,
        outputTokens: 20,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: usd(0.4),
        costSource: CostSource.Api,
        provider: "test",
      };
      await ledger.saveAll(
        [counterOf(budgetRecord, clock.now())],
        [{ ...earlierRecord, ledgerId: "earlier-1", madeAt: clock.now() }],
      );

      const spyMem = vi.spyOn(compactBeforeRun, "memoryBeforeRun").mockResolvedValue({
        history: [],
        memory: {},
        usage: [],
        compacted: [],
      });
      const fakeSaver = {
        getTuple: () => Promise.resolve(undefined),
        put: () => Promise.resolve({ configurable: {} }),
        putWrites: () => Promise.resolve(),
        list: async function* () {
          yield* [];
        },
      };
      const fakeGraph = {
        checkpointer: fakeSaver,
        getState: () =>
          Promise.resolve({
            values: {
              start: "OrderWorkflowStart",
              startInput: { text: "hi" },
              usage: [earlierRecord],
              budgetUsd: 1,
              budgets: [budgetRecord],
              startedAt: "",
              steps: 0,
            },
            next: ["OrderWorkflowStart"],
            tasks: [{ id: "t1", name: "OrderWorkflowStart", interrupts: [] }],
          }),
        updateState: () => Promise.resolve({}),
        stream: () => Promise.reject(new Error("stop-after-memory")),
      };
      class EmptyWorkflow {
        readonly name = "empty";
      }
      const deps = {
        config: { name: "lease", version: "1.0.0" },
        graph: { type: EmptyWorkflow, nodes: new Map() },
        memories: { memories: [] },
        budgets: { ledger, clock, applicationName: "lease-app", resolve: () => ({}) },
        turns: {
          complete: () => Promise.resolve(),
        },
        clock,
      };
      const buildMod = await import("../../src/flow/runtime/build.js");
      const versionsMod = await import("../../src/run/versions.js");
      const spyGraph = vi.spyOn(buildMod, "executionGraphOf").mockReturnValue(fakeGraph as never);
      const spyVersions = vi.spyOn(versionsMod, "executionVersions").mockReturnValue({
        promptVersion: "1",
        modelVersion: "1",
        configVersion: "1",
        configHash: "1",
      });

      try {
        const err = await continueAgent(
          {
            runId,
            threadId: "t-budget-left",
            tenantId: DEFAULT_TENANT_ID,
            turnId: "turn-1",
            start: "OrderWorkflowStart",
            startInput: { text: "hi" },
            budgetUsd: 1,
            budgets: [budgetRecord],
            spent: [earlierRecord],
            startedVersion: "1.0.0",
          } as never,
          deps as never,
        ).catch((e: unknown) => e);
        expect(spyMem, `continueAgent threw: ${String(err)}`).toHaveBeenCalledTimes(1);
        expect(spyMem.mock.calls[0]?.[1].budgetUsd).toBeCloseTo(0.6, 10);
      } finally {
        spyVersions.mockRestore();
        spyGraph.mockRestore();
        spyMem.mockRestore();
      }
    },
  );
});

describe("Third look item 4: cross-process parent wakes on next 1 s look after child parks AfterStep", () => {
  farChildTest(
    "parent in separate process (no remoteChildSignals.ended) waits for in-flight pay, then parks on next 1 s look without unpause",
    async ({ apps, clock }) => {
      const thread = "t-far-child-cross-proc";
      const [first, second] = pair(apps);
      await second.ready();
      await first.ready();

      const spyEnded = vi.spyOn(remoteChildSignals, "ended").mockImplementation(() => undefined);
      let open = (): void => undefined;
      const opened = new Promise<void>((resolve) => {
        open = resolve;
      });
      tree.during.set("pay", () => {
        tree.during.delete("pay");
        return opened;
      });

      const call = execute(first, RemoteStart, { note: "go" }, { threadId: thread });
      let isSettled = false;
      const settleState = { isDone: false };
      call.then(
        () => {
          isSettled = true;
        },
        () => {
          isSettled = true;
        },
      );
      try {
        await until(() => tree.ran.includes("pay"), "the child pays");

        await second.pause(thread, { mode: InterruptMode.AfterStep });
        // Let both parent and child watches observe the AfterStep pause while `pay` is still blocked.
        await clock.advance(seconds(20));
        await settle();
        await clock.advance(seconds(2));
        await settle();
        expect(isSettled).toBe(false);

        // Now let `pay` finish; child parks after `pay` without starting `last`.
        open();
        await settle();
        // Next regular 1 s look in the parent detects the parked child and parks cleanly.
        await clock.advance(seconds(1));
        await settle();
        await clock.advance(seconds(1));
        await settle();

        expect(isSettled).toBe(true);
        expect(await call).toMatchObject({
          status: ExecutionStatus.Paused,
          isExternallyPaused: true,
        });
        expect(tree.ran).toEqual(["first", "pay"]);
        expect(tree.errors).toEqual([]);

        // Unpause finishes cleanly with `pay` run once.
        spyEnded.mockRestore();
        const resumed = first.unpause(thread);
        resumed.then(
          () => {
            settleState.isDone = true;
          },
          () => {
            settleState.isDone = true;
          },
        );
        for (let i = 0; i < 12 && !settleState.isDone; i += 1) {
          await clock.advance(seconds(10));
          await settle();
        }
        expect(await resumed).toMatchObject({ status: ExecutionStatus.Finished });
        expect(tree.ran).toEqual(["first", "pay", "last", "received"]);
        expect(tree.errors).toEqual([]);
      } finally {
        spyEnded.mockRestore();
        open();
        const checkDone = (): boolean => isSettled;
        if (!checkDone()) {
          const cleanup = first.unpause(thread);
          cleanup.catch(() => undefined);
          for (let i = 0; i < 12 && !checkDone(); i += 1) {
            await clock.advance(seconds(10));
            await settle();
          }
          await cleanup.catch(() => undefined);
        }
      }
    },
  );
});
