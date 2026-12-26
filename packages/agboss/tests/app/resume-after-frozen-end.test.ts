/**
 * #1609 (fault s30 on Redis leases): a resume that waited for the lease while its tree was paused from
 * outside and then cancelled or stopped. The mark of the pause stays on the lease row after the tree's
 * end, the request goes with the tree's keys: the late resume must read the end of the tree first and is
 * refused with `PauseError.Closed`, as it is for a tree that no pause froze (#901) — never with the
 * `NotPausedError` of a frozen tree that has no paused run.
 */
import { beforeEach, describe, expect } from "vitest";
import { CANCEL_REQUEST_KEY } from "../../src/app/interrupt-requests.js";
import { InterruptMode } from "../../src/app/interrupt-types.js";
import { ExecutionStatus } from "../../src/app/types.js";
import { PauseError } from "../../src/core/error-families/pause-errors.js";
import { DEFAULT_TENANT_ID } from "../../src/flow/context/tenant-context.js";
import {
  ExecutionLeaseRepository,
  ExecutionTreeRepository,
  PauseStatus,
  type ExecutionOutput,
  type ExecutionRecordRepository,
} from "../../src/index.js";
import { callTool, testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { seconds } from "../../src/units/index.js";
import { execute } from "../helpers/flow.js";
import {
  Charge,
  Clerk,
  hooks,
  LeaseApplication,
  OrderWorkflowStart,
  resetLease,
  seen,
} from "../infrastructure/fixtures/lease.workflow.js";

const THREAD = "t-1609";
const test = testWith(LeaseApplication, { storage: "listed", instances: 2 });

beforeEach(resetLease);

const pair = (apps: readonly TestApp[]): readonly [TestApp, TestApp] => {
  const [first, other] = apps;
  if (first === undefined || other === undefined) throw new Error("the test runs two instances");
  return [first, other];
};

/** The root execution of the thread's one record. */
const rootOf = async (records: ExecutionRecordRepository): Promise<string | undefined> =>
  (await records.lastTurns(DEFAULT_TENANT_ID, THREAD, 1))[0]?.runId ?? undefined;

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

/** `other` answers the pause `first` just saved, while `first` still holds the lease: its call waits. */
function answeredWhileHeld(other: TestApp): { call: Promise<ExecutionOutput> | undefined } {
  const resumed: { call: Promise<ExecutionOutput> | undefined } = { call: undefined };
  hooks.afterSave = async (paused, repository) => {
    const [pending] = paused.run.pending;
    if (resumed.call !== undefined || pending === undefined) return;
    const { pauseId } = pending;
    resumed.call = other.resume({ pauseId, decision: { approved: true } });
    resumed.call.catch(() => undefined);
    await until(async () => {
      const stored = await repository.findByTenantIdAndPauseId(paused.run.tenantId, pauseId);
      return stored?.status === PauseStatus.Resolved;
    }, "the other instance recorded its answer");
  };
  return resumed;
}

/**
 * The thread paused from outside on `app`, then ended by `end`, each until its request is durable: the
 * calls themselves return once the holder, which waits in the test's hook, has read them.
 */
async function frozenThenEnded(app: TestApp, end: (app: TestApp) => Promise<unknown>) {
  const rootExecutionId = seen.records[0] && (await rootOf(seen.records[0]));
  if (rootExecutionId === undefined) throw new Error("the thread has no root");
  const tree = { tenantId: DEFAULT_TENANT_ID, rootExecutionId };
  const leases = app.resolve(ExecutionLeaseRepository);
  const trees = app.resolve(ExecutionTreeRepository);
  app.pause(THREAD, { mode: InterruptMode.AfterStep }).catch(() => undefined);
  await until(async () => (await leases.pauseOf(tree)).pause !== undefined, "the pause's mark");
  end(app).catch(() => undefined);
  await until(
    async () => (await trees.findByIdInTree(tree, CANCEL_REQUEST_KEY)) !== undefined,
    "the request's key",
  );
}

describe("#1609: a resume whose tree was paused from outside and ended while it waited", () => {
  for (const { ending, end, status } of [
    {
      ending: "cancelled",
      end: (app: TestApp) => app.cancel(THREAD),
      status: ExecutionStatus.Cancelled,
    },
    {
      ending: "stopped",
      end: (app: TestApp) => app.stop(THREAD, { mode: InterruptMode.Immediate }),
      status: ExecutionStatus.Stopped,
    },
  ])
    test(`${ending}: the late resume -> PauseError.Closed, nothing charged, the record stays ${ending}`, async ({
      apps,
      clock,
      mockModel,
    }) => {
      mockModel(Clerk).thenReturn(callTool(Charge, { text: "10 USD" }));
      const [first, other] = pair(apps);
      const resumed = answeredWhileHeld(other);
      // the holder's drain took the answer: before its pass moves, the thread is paused, then ended
      hooks.onResume = async () => {
        delete hooks.onResume;
        await frozenThenEnded(other, end);
      };

      const moved = execute(first, OrderWorkflowStart, { text: "charge" }, { threadId: THREAD });

      await expect(moved).resolves.toMatchObject({ status });
      await expect(resumed.call).rejects.toBeInstanceOf(PauseError.Closed);
      await clock.advance(seconds(31));
      expect(seen.charges).toEqual([]);
      const [record] = (await seen.records[0]?.lastTurns(DEFAULT_TENANT_ID, THREAD, 1)) ?? [];
      expect(record?.status).toBe(ending);
    });
});
