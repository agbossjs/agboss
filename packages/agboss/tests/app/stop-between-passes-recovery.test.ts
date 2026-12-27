/**
 * Further cases of a stop between two passes and a handover:
 * - Decision 1 & 6: every pre-pass read error is a hand-over (`ExecutionLeaseLostError`), leaving
 *   checkpoints, keys, Turn (`running`), and `Resolved` pause intact so a second instance finishes
 *   the run and charges once.
 * - Decision 2 (P2-4): `currentOutputOf` runs BEFORE `lease.release()` when parking between passes.
 * - Decision 3 (P2-6): a first-pass pause on a multi-turn thread with memory preserves history &
 *   memory without running `memoryBeforeRun` while parked, reads memory once on unpause (same OR
 *   second instance), and a failure writing the first checkpoint leaves no orphan `running` Turn.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Application } from "../../src/application/application.js";
import { isHandedOver } from "../../src/app/handed-over.js";
import { CANCEL_REQUEST_KEY } from "../../src/app/interrupt-requests.js";
import { InterruptMode } from "../../src/app/interrupt-types.js";
import { ExecutionLeaseLostError } from "../../src/app/lease-lost.js";
import { frozenOutputOf } from "../../src/app/external-pause.js";
import { ExecutionStatus } from "../../src/app/types.js";
import { ExecutionObserverManager } from "../../src/core/observer-manager.js";
import { DEFAULT_TENANT_ID } from "../../src/flow/context/tenant-context.js";
import { UNWINDING_KEY } from "../../src/flow/runtime/compensation/unwinding-marks.js";
import {
  ExecutionLeaseRepository,
  ExecutionRecordRepository,
  ExecutionTreeRepository,
  PausedExecutionRepository,
  PauseStatus,
  type ExecutionOutput,
} from "../../src/index.js";
import { LeasedCheckpointSaver } from "../../src/app/leased-checkpointer.js";
import { callTool, replyWith, testWith } from "../../src/testing/index.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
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
import * as compactBeforeRun from "../../src/run/compact-before-run.js";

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

sqliteFilePerTest();
beforeEach(resetLease);

async function until(isDone: () => Promise<boolean>, what: string): Promise<void> {
  for (let tick = 0; tick < 1_000_000; tick += 1) {
    if (await isDone()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error(`never: ${what}`);
}

const pair = (apps: readonly TestApp[]): readonly [TestApp, TestApp] => {
  const [first, other] = apps;
  if (first === undefined || other === undefined) throw new Error("the test runs two instances");
  return [first, other];
};

type FaultKey = "cancel-key" | "unwinding-key" | "marked-of" | "pause-of";

function injectOnce(
  fault: FaultKey,
  firstTrees: ExecutionTreeRepository,
  firstLeases: ExecutionLeaseRepository,
  origFind: ExecutionTreeRepository["findByIdInTree"],
  origMarked: ExecutionLeaseRepository["markedOf"],
  origPause: ExecutionLeaseRepository["pauseOf"],
): () => void {
  let fired = false;
  const once = (fn: () => boolean): boolean => {
    if (fired || !fn()) return false;
    fired = true;
    return true;
  };
  if (fault === "cancel-key" || fault === "unwinding-key") {
    const target = fault === "cancel-key" ? CANCEL_REQUEST_KEY : UNWINDING_KEY;
    firstTrees.findByIdInTree = async (at, key) => {
      if (once(() => key === target)) throw new Error(`${fault} down`);
      return origFind(at, key);
    };
  } else if (fault === "marked-of") {
    firstLeases.markedOf = async (at) => {
      if (once(() => true)) throw new Error("markedOf down");
      return origMarked(at);
    };
  } else {
    firstLeases.pauseOf = async (at) => {
      if (once(() => true)) throw new Error("pauseOf down");
      return origPause(at);
    };
  }
  return () => {
    firstTrees.findByIdInTree = origFind;
    firstLeases.markedOf = origMarked;
    firstLeases.pauseOf = origPause;
  };
}

describe("Decision 2 (P2-4): frozenOutputOf reads output before releasing lease", () => {
  it("calls currentOutputOf before lease.release() when isBeforePass is true", async () => {
    const order: string[] = [];
    const lease = {
      token: "tok-1",
      assertHeld: () => {
        order.push("assertHeld");
      },
      release: () => {
        order.push("release");
        return Promise.resolve();
      },
    };
    const parts = {
      leases: {
        pauseOf: () => Promise.resolve({ pause: { mode: InterruptMode.AfterStep, reason: "r" } }),
      },
      deps: {
        turns: {
          findByTenantIdAndRunId: () =>
            Promise.resolve({ id: "t-1", threadId: "th-1", status: "running" }),
          completeIfStatus: () => Promise.resolve(true),
        },
        pause: {
          pauses: {
            findAllByTenantIdAndRootExecutionId: () => Promise.resolve([]),
          },
        },
      },
      paused: {
        find: () => {
          order.push("readOutput");
          return Promise.resolve({
            run: {
              status: ExecutionStatus.Paused,
              runId: "root-1",
              threadId: "th-1",
              tenantId: DEFAULT_TENANT_ID,
              path: [],
              usage: [],
              data: {
                launches: [],
                children: [],
                handledErrors: [],
                compensations: [],
                toolCalls: [],
                retrievals: [],
              },
              pending: [],
            },
          });
        },
      },
    };
    const state = {
      tenantId: DEFAULT_TENANT_ID,
      runId: "root-1",
      threadId: "th-1",
      startedVersion: "1.0.0",
    };

    const output = await frozenOutputOf(parts as never, state, lease as never, {
      isBeforePass: true,
    });
    expect(output).toMatchObject({ status: ExecutionStatus.Paused, isExternallyPaused: true });
    expect(order.indexOf("readOutput")).toBeGreaterThan(-1);
    expect(order.indexOf("readOutput")).toBeLessThan(order.indexOf("release"));
  });
});

for (const [label, appClass] of [
  ["memory", LeaseApplication],
  ["sqlite", SqliteLeaseApplication],
] as const) {
  const test = testWith(appClass, { storage: "listed", instances: 2 });

  describe(`Second look recovery and first-pass memory (${label})`, () => {
    for (const fault of ["cancel-key", "unwinding-key", "marked-of", "pause-of"] as const) {
      test(`transient ${fault} error hands over, leaves store intact, second instance finishes once`, async ({
        apps,
        mockModel,
      }) => {
        const thread = `t-handover-${label}-${fault}`;
        mockModel(Clerk)
          .thenReturn(callTool(Charge, { text: "10 USD" }))
          .thenReturn(replyWith(ReceiptDto, { text: "charged" }));
        const [first, other] = pair(apps);
        await first.ready();
        await other.ready();

        const firstPauses = first.resolve(PausedExecutionRepository);
        const firstTrees = first.resolve(ExecutionTreeRepository);
        const firstRecords = first.resolve(ExecutionRecordRepository);
        const firstLeases = first.resolve(ExecutionLeaseRepository);
        const origSave = firstPauses.save.bind(firstPauses);
        const origFind = firstTrees.findByIdInTree.bind(firstTrees);
        const origMarked = firstLeases.markedOf.bind(firstLeases);
        const origPause = firstLeases.pauseOf.bind(firstLeases);
        let pauseId = "";
        let rootId = "";
        let restore: () => void = () => undefined;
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
            const stored = await firstPauses.findByTenantIdAndPauseId(paused.run.tenantId, pauseId);
            return stored?.status === PauseStatus.Resolved;
          }, "answer recorded");
        };

        hooks.onResume = async () => {
          delete hooks.onResume;
          await firstTrees.saveIfAbsentInTree(
            { tenantId: DEFAULT_TENANT_ID, rootExecutionId: rootId },
            "sentinel",
            true,
          );
          restore = injectOnce(fault, firstTrees, firstLeases, origFind, origMarked, origPause);
        };

        try {
          const moved = execute(
            first,
            OrderWorkflowStart,
            { text: "charge" },
            { threadId: thread },
          );
          const err = await moved.catch((e: unknown) => e);
          expect(err).toBeInstanceOf(ExecutionLeaseLostError);
          expect(isHandedOver(err)).toBe(true);
          // Store stayed intact (not wiped by forgetTree)
          const tree = { tenantId: DEFAULT_TENANT_ID, rootExecutionId: rootId };
          expect(await firstTrees.findByIdInTree(tree, "sentinel")).toBe(true);
          // Wait for the second instance to recover/finish with the preserved answer, charging once
          await expect(resumed.call).resolves.toMatchObject({ status: ExecutionStatus.Finished });
          expect(seen.charges).toEqual(["10 USD"]);
          const [record] = await firstRecords.lastTurns(DEFAULT_TENANT_ID, thread, 1);
          expect(record?.status).toBe("answered");
          expect(record?.runId).toBe(rootId);
          expect(
            (await firstPauses.findByTenantIdAndPauseId(DEFAULT_TENANT_ID, pauseId))?.status,
          ).toBe(PauseStatus.Taken);
        } finally {
          restore();
          firstPauses.save = origSave;
        }
      });
    }

    for (const unpauser of ["same", "other"] as const) {
      test(`first-pass pause on multi-turn thread preserves history/memory and reads memory once on unpause (${unpauser})`, async ({
        apps,
        mockModel,
      }) => {
        const thread = `t-mem-${label}-${unpauser}`;
        mockModel(Clerk)
          .thenReturn(replyWith(ReceiptDto, { text: "turn-1-ok" }))
          .thenReturn(replyWith(ReceiptDto, { text: "turn-2-ok" }))
          .thenReturn(replyWith(ReceiptDto, { text: "turn-3-ok" }));
        const [first, other] = pair(apps);
        await first.ready();
        await other.ready();

        await execute(first, OrderWorkflowStart, { text: "first turn" }, { threadId: thread });
        await execute(first, OrderWorkflowStart, { text: "second turn" }, { threadId: thread });

        const spyMem = vi.spyOn(compactBeforeRun, "memoryBeforeRun");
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
              await firstLeases.requestPause(
                { tenantId: event.tenantId, rootExecutionId: event.rootExecutionId },
                { mode: InterruptMode.AfterStep, reason: "mem-pause" },
              );
            }
            return origOnStart.call(this, event);
          });

        try {
          const parked = await execute(
            first,
            OrderWorkflowStart,
            { text: "third turn" },
            { threadId: thread },
          );
          expect(parked).toMatchObject({
            status: ExecutionStatus.Paused,
            isExternallyPaused: true,
          });
          // No paid compaction or memory read while parking before the first pass
          expect(spyMem).toHaveBeenCalledTimes(0);

          const lifter = unpauser === "same" ? first : other;
          const finished = await lifter.unpause(thread);
          expect(finished.status).toBe(ExecutionStatus.Finished);
          expect(spyMem).toHaveBeenCalledTimes(1);
          const returned = await spyMem.mock.results[0]?.value;
          // `Window1Memory` keeps the most recent finished turn (non-empty history loaded on unpause)
          expect(returned?.history).toHaveLength(1);
          expect(returned?.history[0]?.finish).toContain("turn-2-ok");
        } finally {
          spyStart.mockRestore();
          spyMem.mockRestore();
        }
      });
    }

    test("failure writing first checkpoint in parkFirst hands over and leaves no orphan running Turn", async ({
      apps,
    }) => {
      const thread = `t-park-fail-${label}`;
      const [first] = pair(apps);
      await first.ready();
      const firstLeases = first.resolve(ExecutionLeaseRepository);
      const firstRecords = first.resolve(ExecutionRecordRepository);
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
              { mode: InterruptMode.AfterStep, reason: "park-fail" },
            );
          }
          return origOnStart.call(this, event);
        });
      const spyPut = vi
        .spyOn(LeasedCheckpointSaver.prototype, "put")
        .mockRejectedValueOnce(new Error("checkpointer down"));

      try {
        const err = await execute(
          first,
          OrderWorkflowStart,
          { text: "nope" },
          { threadId: thread },
        ).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(ExecutionLeaseLostError);
        expect(isHandedOver(err)).toBe(true);
        const turns = await firstRecords.lastTurns(DEFAULT_TENANT_ID, thread, 5);
        expect(turns).toEqual([]);
      } finally {
        spyStart.mockRestore();
        spyPut.mockRestore();
      }
    });
  });
}
