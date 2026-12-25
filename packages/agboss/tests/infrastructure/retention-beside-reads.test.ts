/**
 * #1400, #1689: old rows are removed store by store, beside everything else. A cancel or a read of a tree that ended long
 * ago may land between two of those steps: the tree has ended or is not there, never something else, and nothing of it
 * comes back.
 */
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import { DEFAULT_TENANT_ID } from "../../src/flow/context/tenant-context.js";
import { ExecutionHistoryRepository } from "../../src/infrastructure/execution-history.repository.js";
import { ExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { ExecutionRecordRepository } from "../../src/index.js";
import { replyWith, testWith } from "../../src/testing/index.js";
import type { Clock } from "../../src/infrastructure/clock.js";
import { MIN_TREE_METADATA_HORIZON } from "../../src/infrastructure/ended-tree-gc.js";
import { hours } from "../../src/units/index.js";
import { execute } from "../helpers/flow.js";
import { IN_MEMORY_STORES } from "../helpers/in-memory-stores.js";
import {
  Clerk,
  KeptRecoveryApplication,
  KeptRecoverySqliteApplication,
  OrderWorkflowStart,
  ReceiptDto,
  resetRecovery,
} from "./fixtures/recovery.workflow.js";

let release: () => void = () => undefined;

beforeEach(resetRecovery);
afterEach(() => {
  release();
  vi.restoreAllMocks();
});

/** A removal that, once it removed something, does not come back before `release`; `isAt` tells it got there. */
function heldOnce() {
  let isThere = false;
  const opened = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    isAt: () => isThere,
    after: async (count: number): Promise<void> => {
      if (count === 0) return;
      isThere = true;
      await opened;
    },
  };
}

/** The stores of one application: whose methods the test holds. */
interface Stores {
  readonly history: Pick<ExecutionHistoryRepository, "deleteExpired">;
  readonly leases: Pick<
    ExecutionLeaseRepository,
    "deleteEndedTreeMetadataBefore" | "deleteCollectableFencesBefore"
  >;
}

/** The history's removal, held after it removed the record. */
function heldHistory({ history }: Stores) {
  const point = heldOnce();
  const remove = history.deleteExpired.bind(history);
  vi.spyOn(history, "deleteExpired").mockImplementation(async (cutoff) => {
    const count = await remove(cutoff);
    await point.after(count);
    return count;
  });
  return point;
}

const earlyOf = (clock: Pick<Clock, "now">) =>
  new Date(clock.now().getTime() - MIN_TREE_METADATA_HORIZON);

/**
 * The removal of lease rows, held after it removed one: at the shortest horizon, and of a workflow that keeps its runs for
 * ever too, so that the record the reads look for is still there when the lease row is not. So it shows that a read and a
 * cancel need no lease row, not that the sweep keeps the right ones: that is `ended-tree-gc.test.ts`.
 */
function heldLeases({ leases }: Stores, clock: Pick<Clock, "now">) {
  const point = heldOnce();
  const remove = leases.deleteEndedTreeMetadataBefore.bind(leases);
  vi.spyOn(leases, "deleteEndedTreeMetadataBefore").mockImplementation(async (_cutoff, limit) => {
    const gone = await remove(earlyOf(clock), limit, () => Promise.resolve(true));
    await point.after(gone.length);
    return gone;
  });
  return point;
}

/** The removal of fence rows, held after it removed one, though the stores still hold data of the tree: for the same reads. */
function heldFences(stores: Stores, clock: Pick<Clock, "now">) {
  heldLeases(stores, clock);
  release();
  const { leases } = stores;
  const point = heldOnce();
  const remove = leases.deleteCollectableFencesBefore?.bind(leases);
  if (remove === undefined) throw new Error("the store collects no fence row");
  const collecting = leases as Required<Stores["leases"]>;
  vi.spyOn(collecting, "deleteCollectableFencesBefore").mockImplementation(
    async (_cutoff, limit) => {
      const gone = await remove(earlyOf(clock), limit, (trees) =>
        Promise.resolve(trees.map(() => false)),
      );
      await point.after(gone.length);
      return gone;
    },
  );
  return point;
}

const POINTS = [
  ["its kept record", heldHistory],
  ["its lease row", heldLeases],
  ["its fence row", heldFences],
] as const;

const STORES = [
  ["in memory", testWith(KeptRecoveryApplication, { ...IN_MEMORY_STORES })],
  ["SQLite", testWith(KeptRecoverySqliteApplication, { storage: "listed" })],
] as const;

describe.each(STORES)(
  "#1400: a tree that ended long ago, met in the middle of the removal of its rows, %s",
  (_store, test) => {
    for (const [what, hold] of POINTS)
      test(`after ${what} went: a cancel cancels nothing, a read finds the end or nothing`, async ({
        app,
        clock,
        mockModel,
      }) => {
        await app.ready();
        const history = app.resolve(ExecutionHistoryRepository);
        const point = hold({ history, leases: app.resolve(ExecutionLeaseRepository) }, clock);
        mockModel(Clerk).thenReturn(replyWith(ReceiptDto, { text: "Done." }));
        const output = await execute(app, OrderWorkflowStart, { text: "go" });
        const { executionId, threadId } = output;
        const kept = () => history.findByTenantIdAndExecutionId(DEFAULT_TENANT_ID, executionId);
        const before = await kept();
        expect(before?.executionId).toBe(executionId);
        const records = app.resolve(ExecutionRecordRepository);
        const lastOf = async () => (await records.lastTurns(DEFAULT_TENANT_ID, threadId, 1))[0];
        const ended = await lastOf();

        for (let hour = 0; hour < 60 && !point.isAt(); hour += 1) await clock.advance(hours(1));
        expect(point.isAt()).toBe(true);

        expect(await app.cancel(threadId)).toEqual({ cancelled: false, isUndoPending: false });
        // as it was, or gone
        const during = await kept();
        expect(during ?? before).toEqual(before);
        expect(await lastOf()).toEqual(ended);

        release();
        await clock.advance(hours(26));
        expect(await kept()).toBeUndefined();
        expect(await app.cancel(threadId)).toEqual({ cancelled: false, isUndoPending: false });
        expect(await lastOf()).toEqual(ended);
      });
  },
);
