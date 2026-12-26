/**
 * Deterministic proof for a stop, cancel or durable pause (`AfterStep`) arriving between two
 * passes of a drain (inside `onExecutionResume`, before the next pass starts), on both in-memory
 * and SQLite stores: no step is entered, no pause is marked `Taken`, and nothing is charged.
 * Also gates `cancelWatchOf`'s store read to prove `watch.check()` does not share an in-flight
 * check and documents how swallowed store errors behave.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Application } from "../../src/application/application.js";
import { cancelWatchOf } from "../../src/app/cancel-watch.js";
import { HeldLease } from "../../src/app/held-lease.js";
import { CANCEL_REQUEST_KEY, InterruptKind } from "../../src/app/interrupt-requests.js";
import { InterruptMode } from "../../src/app/interrupt-types.js";
import { LeasedCheckpointSaver } from "../../src/app/leased-checkpointer.js";
import { ExecutionStatus } from "../../src/app/types.js";
import { PauseError } from "../../src/core/error-families/pause-errors.js";
import { DEFAULT_TENANT_ID } from "../../src/flow/context/tenant-context.js";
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
import { seconds } from "../../src/units/index.js";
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

/**
 * Lets the event loop run until `isDone`. A count of ticks is no measure of a loaded machine, and a
 * throw inside an observer's hook is only logged: the test would go on without the state it waits for.
 */
async function until(isDone: () => Promise<boolean>, what: string): Promise<void> {
  for (let tick = 0; tick < 1_000_000; tick += 1) {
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

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

for (const [label, appClass] of [
  ["memory", LeaseApplication],
  ["sqlite", SqliteLeaseApplication],
] as const) {
  const test = testWith(appClass, { storage: "listed", instances: 2 });

  describe(`stop, cancel or pause between passes (${label})`, () => {
    for (const kind of ["stopped", "cancelled", "paused"] as const) {
      test(`${kind}: no step is entered, no pause is marked Taken, nothing is charged`, async ({
        apps,
        clock,
        mockModel,
      }) => {
        const thread = `t-between-${label}-${kind}`;
        const clerk = mockModel(Clerk).thenReturn(callTool(Charge, { text: "10 USD" }));
        if (kind === "paused") clerk.thenReturn(replyWith(ReceiptDto, { text: "charged" }));
        const [first, other] = pair(apps);
        await first.ready();
        await other.ready();

        const firstPauses = first.resolve(PausedExecutionRepository);
        const firstTrees = first.resolve(ExecutionTreeRepository);
        const firstRecords = first.resolve(ExecutionRecordRepository);
        const otherLeases = other.resolve(ExecutionLeaseRepository);
        const otherTrees = other.resolve(ExecutionTreeRepository);

        const origSave = firstPauses.save.bind(firstPauses);
        const origMarkTaken = firstPauses.markTakenByTenantIdAndPauseId.bind(firstPauses);
        const origFind = firstTrees.findByIdInTree.bind(firstTrees);

        let pauseId = "";
        let afterDurableRequest = false;
        let sawPutWrites = false;
        let takenAfterRequest = 0;
        let stepEnteredAfterRequest = 0;
        const findGate = deferred();
        const resumed: { call: Promise<ExecutionOutput> | undefined } = { call: undefined };

        const realPutWrites = Reflect.get<LeasedCheckpointSaver, "putWrites">(
          LeasedCheckpointSaver.prototype,
          "putWrites",
        );
        const realEnterStep = Reflect.get<HeldLease, "enterStep">(HeldLease.prototype, "enterStep");
        const spyPutWrites = vi
          .spyOn(LeasedCheckpointSaver.prototype, "putWrites")
          .mockImplementation(function (this: LeasedCheckpointSaver, ...args) {
            if (afterDurableRequest) sawPutWrites = true;
            return realPutWrites.apply(this, args);
          });
        const spyEnterStep = vi
          .spyOn(HeldLease.prototype, "enterStep")
          .mockImplementation(function (this: HeldLease, ...args) {
            if (afterDurableRequest && args[0]?.isUndo !== true) {
              stepEnteredAfterRequest += 1;
              findGate.resolve();
            }
            return realEnterStep.apply(this, args);
          });

        firstPauses.save = async (paused) => {
          await origSave(paused);
          const [pending] = paused.run.pending;
          if (resumed.call !== undefined || pending === undefined) return;
          pauseId = pending.pauseId;
          resumed.call = other.resume({ pauseId, decision: { approved: true } });
          resumed.call.catch(() => undefined);
          await until(async () => {
            const stored = await firstPauses.findByTenantIdAndPauseId(paused.run.tenantId, pauseId);
            return stored?.status === PauseStatus.Resolved;
          }, "the other instance recorded its answer");
        };

        firstPauses.markTakenByTenantIdAndPauseId = async (tenantId, id) => {
          if (afterDurableRequest) {
            takenAfterRequest += 1;
            findGate.resolve();
          }
          return origMarkTaken(tenantId, id);
        };

        firstTrees.findByIdInTree = async (tree, key) => {
          if (afterDurableRequest && sawPutWrites && key === CANCEL_REQUEST_KEY) {
            await findGate.promise;
          }
          return origFind(tree, key);
        };

        hooks.onResume = async () => {
          delete hooks.onResume;
          const rootExecutionId = await rootOf(firstRecords, thread);
          if (rootExecutionId === undefined) throw new Error("the thread has no root");
          const tree = { tenantId: DEFAULT_TENANT_ID, rootExecutionId };
          other.pause(thread, { mode: InterruptMode.AfterStep }).catch(() => undefined);
          await until(
            async () => (await otherLeases.pauseOf(tree)).pause !== undefined,
            "the pause mark",
          );
          if (kind === "stopped") {
            other.stop(thread, { mode: InterruptMode.Immediate }).catch(() => undefined);
            await until(
              async () => (await otherTrees.findByIdInTree(tree, CANCEL_REQUEST_KEY)) !== undefined,
              "the stop request key",
            );
          } else if (kind === "cancelled") {
            other.cancel(thread).catch(() => undefined);
            await until(
              async () => (await otherTrees.findByIdInTree(tree, CANCEL_REQUEST_KEY)) !== undefined,
              "the cancel request key",
            );
          }
          afterDurableRequest = true;
        };

        try {
          const moved = execute(
            first,
            OrderWorkflowStart,
            { text: "charge" },
            { threadId: thread },
          );

          if (kind === "paused") {
            await expect(moved).resolves.toMatchObject({
              status: ExecutionStatus.Paused,
              isExternallyPaused: true,
            });
            expect(seen.charges).toEqual([]);
            expect(takenAfterRequest).toBe(0);
            expect(stepEnteredAfterRequest).toBe(0);
            const stored = await firstPauses.findByTenantIdAndPauseId(DEFAULT_TENANT_ID, pauseId);
            expect(stored?.status).toBe(PauseStatus.Resolved);

            // `resumed.call` settles before unpause so scheduling order cannot mask its status (P3-9)
            await expect(resumed.call).resolves.toMatchObject({
              status: ExecutionStatus.Paused,
            });
            // unpausing continues with the preserved answer and charges once
            afterDurableRequest = false;
            const continued = await other.unpause(thread);
            expect(continued.status).toBe(ExecutionStatus.Finished);
            expect(seen.charges).toEqual(["10 USD"]);
          } else {
            const status = kind === "stopped" ? ExecutionStatus.Stopped : ExecutionStatus.Cancelled;
            await expect(moved).resolves.toMatchObject({ status });
            await expect(resumed.call).rejects.toBeInstanceOf(PauseError.Closed);
            await clock.advance(seconds(31));
            expect(seen.charges).toEqual([]);
            expect(takenAfterRequest).toBe(0);
            expect(stepEnteredAfterRequest).toBe(0);
            const [record] = await firstRecords.lastTurns(DEFAULT_TENANT_ID, thread, 1);
            expect(record?.status).toBe(kind);
          }
        } finally {
          findGate.resolve();
          firstPauses.save = origSave;
          firstPauses.markTakenByTenantIdAndPauseId = origMarkTaken;
          firstTrees.findByIdInTree = origFind;
          spyPutWrites.mockRestore();
          spyEnterStep.mockRestore();
        }
      });
    }
  });
}

describe("cancelWatchOf check freshness and swallowed read errors", () => {
  const state = {
    tenantId: DEFAULT_TENANT_ID,
    runId: "root-watch",
    threadId: "t-watch",
    startedVersion: "1.0.0",
  };

  it("does not share an in-flight check: a second caller sees a request written while the first is gated", async () => {
    const firstEntered = deferred();
    const releaseFirst = deferred();
    let calls = 0;
    let stored: unknown = undefined;

    const trees = {
      findByIdInTree: async () => {
        calls += 1;
        if (calls === 1) {
          firstEntered.resolve();
          await releaseFirst.promise;
          return undefined;
        }
        return stored;
      },
    } as never;
    const leases = {
      isCancelRequested: () => Promise.resolve(false),
      stopOf: () => Promise.resolve({ mode: InterruptMode.Immediate }),
      pauseOf: () => Promise.resolve({}),
      markedOf: () =>
        Promise.resolve({ isCancelRequested: false, stop: { mode: InterruptMode.Immediate } }),
    };

    const watch = cancelWatchOf(trees, state, leases);

    const first = watch.check();
    await firstEntered.promise;
    stored = {
      kind: InterruptKind.Stop,
      requestedAt: "2026-01-01T00:00:00.000Z",
      ownerId: null,
      mode: InterruptMode.Immediate,
    };

    // second caller gets its own fresh read and aborts immediately while first is still held
    await watch.check();
    expect(calls).toBe(2);
    expect(watch.signal.aborted).toBe(true);

    releaseFirst.resolve();
    await first;
    expect(watch.signal.aborted).toBe(true);
  });

  it("interruptStrictOf (used by the pre-pass check) fails closed on findByIdInTree and isCancelRequested errors", async () => {
    const { interruptStrictOf } = await import("../../src/app/interrupt-requests.js");
    const tree = { tenantId: DEFAULT_TENANT_ID, rootExecutionId: "root-watch" };
    const failingTrees = {
      findByIdInTree: () => Promise.reject(new Error("transient tree read failure")),
    } as never;
    await expect(interruptStrictOf(failingTrees, tree)).rejects.toThrow(
      "transient tree read failure",
    );

    const stopTrees = {
      findByIdInTree: () =>
        Promise.resolve({
          kind: InterruptKind.Stop,
          requestedAt: "2026-01-01T00:00:00.000Z",
          ownerId: null,
          mode: InterruptMode.Immediate,
        }),
    } as never;
    const failingLeases = {
      isCancelRequested: () => Promise.reject(new Error("transient lease read failure")),
    };
    await expect(interruptStrictOf(stopTrees, tree, failingLeases)).rejects.toThrow(
      "transient lease read failure",
    );
  });
});
