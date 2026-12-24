/**
 * #1609, F11 (review r4): a lease just taken, then a read of what ends the tree at the take fails (the undo mark, the pause mark).
 * The lease goes back and the caller gets the read's error: the tree is moved by the next take. Kept, it would be renewed for as
 * long as the process lives — the root `running`, every other instance finding it busy, a cancel answered `true` with no effect.
 * On both built-in store sets; a release that fails too stops the renewals all the same, so the lease runs out.
 */
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import { UNWINDING_KEY } from "../../src/flow/runtime/compensation/unwinding-marks.js";
import {
  ExecutionLeaseRepository,
  ExecutionRecordRepository,
  ExecutionStatus,
  ExecutionTreeRepository,
} from "../../src/index.js";
import { callTool, replyWith, testWith, type VirtualClock } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { seconds } from "../../src/units/index.js";
import { execute } from "../helpers/flow.js";
import {
  Charge,
  Clerk,
  OrderWorkflowStart,
  ReceiptDto,
  resetLease,
  seen,
} from "../infrastructure/fixtures/lease.workflow.js";
import { leaseApplicationOn } from "./fixtures/lease-stores.fixture.js";

const THREAD = "t-f11";
const APPROVE = { approved: true };

/** The read that fails, once, after the next lease taken. */
enum FailedRead {
  UndoMark = "undo mark",
  PauseMark = "pause mark",
}

beforeEach(resetLease);
afterEach(() => {
  vi.restoreAllMocks();
});

/** One case: the read that fails, and whether the release after it fails too. */
interface Case {
  readonly read: FailedRead;
  readonly isReleaseLost: boolean;
}

/** Whether the armed failure was met. */
interface Met {
  failed: boolean;
}

/** On `app`: the first `read` after its next take of the lease of `executionId` fails; with `isReleaseLost`, the release after it too. */
function failingAfterTake(
  app: TestApp,
  executionId: string,
  { read, isReleaseLost }: Case,
  met: Met,
): void {
  const leases = app.resolve(ExecutionLeaseRepository);
  const trees = app.resolve(ExecutionTreeRepository);
  const at = { isTaken: false, isReleaseLost };
  const refused = (which: FailedRead): boolean => {
    if (which !== read || !at.isTaken || met.failed) return false;
    met.failed = true;
    return true;
  };
  const real = {
    acquire: leases.acquire.bind(leases),
    release: leases.release.bind(leases),
    pauseOf: leases.pauseOf.bind(leases),
    find: trees.findByIdInTree.bind(trees),
  };
  vi.spyOn(leases, "acquire").mockImplementation(async (...args) => {
    const lease = await real.acquire(...args);
    at.isTaken ||= lease !== undefined && args[1] === executionId;
    return lease;
  });
  vi.spyOn(leases, "release").mockImplementation((...args) => {
    if (!met.failed || !at.isReleaseLost) return real.release(...args);
    at.isReleaseLost = false;
    return Promise.reject(new Error("the release failed"));
  });
  vi.spyOn(leases, "pauseOf").mockImplementation((...args) =>
    refused(FailedRead.PauseMark)
      ? Promise.reject(new Error("the read failed"))
      : real.pauseOf(...args),
  );
  vi.spyOn(trees, "findByIdInTree").mockImplementation((...args) =>
    args[1] === UNWINDING_KEY && refused(FailedRead.UndoMark)
      ? Promise.reject(new Error("the read failed"))
      : real.find(...args),
  );
}

/** Two minutes, a third of a lease at a time and the stores' answers in between: a lease somebody still renews never runs out. */
async function passed(clock: Pick<VirtualClock, "advance">): Promise<void> {
  for (let step = 0; step < 24; step += 1) {
    await clock.advance(seconds(5));
    for (let turn = 0; turn < 20; turn += 1)
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
  }
}

const pair = (apps: readonly TestApp[]): readonly [TestApp, TestApp] => {
  const [first, other] = apps;
  if (first === undefined || other === undefined) throw new Error("the test runs two instances");
  return [first, other];
};

for (const on of ["memory", "sqlite"] as const)
  describe(`F11 on ${on}: a read that fails right after a take gives the lease back`, () => {
    const cases: readonly Case[] = [
      { read: FailedRead.UndoMark, isReleaseLost: false },
      { read: FailedRead.PauseMark, isReleaseLost: false },
      { read: FailedRead.PauseMark, isReleaseLost: true },
    ];
    for (const one of cases) {
      const { read, isReleaseLost } = one;
      const how = `the ${read}${isReleaseLost ? ", then the release" : ""}`;
      // a store set per test: no row or id of another test in it
      const resumed = testWith(leaseApplicationOn(on), { storage: "listed", instances: 2 });
      const swept = testWith(leaseApplicationOn(on), { storage: "listed", instances: 2 });

      resumed(
        `app.resume: ${how} -> the read's error, the approval taken once by the next take`,
        async ({ apps, clock, mockModel }) => {
          mockModel(Clerk)
            .thenReturn(callTool(Charge, { text: "10 USD" }))
            .thenReturn(replyWith(ReceiptDto, { text: "charged" }));
          const [first, other] = pair(apps);
          const paused = await execute(
            first,
            OrderWorkflowStart,
            { text: "charge" },
            { threadId: THREAD },
          );
          const met: Met = { failed: false };
          await other.ready();
          failingAfterTake(other, paused.executionId, one, met);
          const pauseId = paused.pending[0]?.pauseId ?? "";

          await expect(other.resume({ pauseId, decision: APPROVE })).rejects.toThrow(
            "the read failed",
          );
          await passed(clock);

          await expectFinishedOnce(first, paused.executionId, met);
        },
      );

      swept(
        `recovery: ${how} -> the next sweep of any instance continues the tree`,
        async ({ apps, clock, mockModel }) => {
          mockModel(Clerk)
            .thenReturn(callTool(Charge, { text: "10 USD" }))
            .thenReturn(replyWith(ReceiptDto, { text: "charged" }));
          const [first, other] = pair(apps);
          const paused = await execute(
            first,
            OrderWorkflowStart,
            { text: "charge" },
            { threadId: THREAD },
          );
          expect(paused.status).toBe(ExecutionStatus.Paused);
          const met: Met = { failed: false };
          await other.ready();
          for (const app of [first, other]) failingAfterTake(app, paused.executionId, one, met);
          await first.enqueueResume({
            pauseId: paused.pending[0]?.pauseId ?? "",
            decision: APPROVE,
          });

          await passed(clock);

          await expectFinishedOnce(first, paused.executionId, met);
        },
      );
    }
  });

/** The failed read was met, and the tree finished all the same: charged once. */
async function expectFinishedOnce(app: TestApp, executionId: string, met: Met): Promise<void> {
  expect(met.failed).toBe(true);
  const record = await app
    .resolve(ExecutionRecordRepository)
    .findByTenantIdAndRunId("default", executionId);
  expect(record?.status).toBe("answered");
  expect(seen.charges).toEqual(["10 USD"]);
}
