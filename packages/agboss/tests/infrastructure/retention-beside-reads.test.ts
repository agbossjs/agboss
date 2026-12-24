/**
 * #1400, #1689: old rows are removed store by store, beside everything else. A cancel or a read of a tree that ended long
 * ago may land between two of those steps: the tree has ended or is not there, never something else, and nothing of it
 * comes back.
 */
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import { DEFAULT_TENANT_ID } from "../../src/flow/context/tenant-context.js";
import {
  ExecutionHistoryRepository,
  InMemoryExecutionHistoryRepository,
} from "../../src/infrastructure/execution-history.repository.js";
import { InMemoryExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { ExecutionRecordRepository } from "../../src/index.js";
import { replyWith, testWith } from "../../src/testing/index.js";
import type { Clock } from "../../src/infrastructure/clock.js";
import { MIN_TREE_METADATA_HORIZON } from "../../src/infrastructure/ended-tree-gc.js";
import { hours } from "../../src/units/index.js";
import { execute } from "../helpers/flow.js";
import {
  Clerk,
  KeptRecoveryApplication,
  OrderWorkflowStart,
  ReceiptDto,
  resetRecovery,
} from "./fixtures/recovery.workflow.js";

const test = testWith(KeptRecoveryApplication);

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

/** The removals as functions of their store: the spies call the real ones. */
type RemoveRecords = (this: InMemoryExecutionHistoryRepository, cutoff: Date) => Promise<number>;
type RemoveLeases = (
  this: InMemoryExecutionLeaseRepository,
  ...args: Parameters<InMemoryExecutionLeaseRepository["deleteEndedTreeMetadataBefore"]>
) => ReturnType<InMemoryExecutionLeaseRepository["deleteEndedTreeMetadataBefore"]>;

/** The history's removal, held after it removed the record. */
function heldHistory() {
  const point = heldOnce();
  const { prototype } = InMemoryExecutionHistoryRepository;
  const remove = Reflect.get(prototype, "deleteExpired") as RemoveRecords;
  vi.spyOn(prototype, "deleteExpired").mockImplementation(async function (
    this: InMemoryExecutionHistoryRepository,
    cutoff,
  ) {
    const count = await remove.call(this, cutoff);
    await point.after(count);
    return count;
  });
  return point;
}

/**
 * The removal of lease rows, held after it removed one: at the shortest horizon, and of a workflow that keeps its runs for
 * ever too, so that the record the reads look for is still there when the lease row is not.
 */
function heldLeases(clock: Pick<Clock, "now">) {
  const point = heldOnce();
  const { prototype } = InMemoryExecutionLeaseRepository;
  const remove = Reflect.get(prototype, "deleteEndedTreeMetadataBefore") as RemoveLeases;
  vi.spyOn(prototype, "deleteEndedTreeMetadataBefore").mockImplementation(async function (
    this: InMemoryExecutionLeaseRepository,
    _cutoff,
    limit,
  ) {
    const early = new Date(clock.now().getTime() - MIN_TREE_METADATA_HORIZON);
    const gone = await remove.call(this, early, limit, () => Promise.resolve(true));
    await point.after(gone.length);
    return gone;
  });
  return point;
}

// the fence row goes last, once no store holds anything of the tree (#1689): there is nothing left to read by then
const POINTS = [
  ["its kept record", heldHistory],
  ["its lease row", heldLeases],
] as const;

describe("#1400: a tree that ended long ago, met in the middle of the removal of its rows", () => {
  for (const [what, hold] of POINTS)
    test(`after ${what} went: a cancel cancels nothing, a read finds the end or nothing`, async ({
      app,
      clock,
      mockModel,
    }) => {
      const point = hold(clock);
      mockModel(Clerk).thenReturn(replyWith(ReceiptDto, { text: "Done." }));
      const output = await execute(app, OrderWorkflowStart, { text: "go" });
      const { executionId, threadId } = output;
      const kept = () =>
        app
          .resolve(ExecutionHistoryRepository)
          .findByTenantIdAndExecutionId(DEFAULT_TENANT_ID, executionId);
      const before = await kept();
      expect(before?.executionId).toBe(executionId);
      const lastOf = async () =>
        (await app.resolve(ExecutionRecordRepository).lastTurns(DEFAULT_TENANT_ID, threadId, 1))[0];
      const ended = await lastOf();

      for (let hour = 0; hour < 60 && !point.isAt(); hour += 1) await clock.advance(hours(1));
      expect(point.isAt()).toBe(true);

      expect(await app.cancel(threadId)).toEqual({ cancelled: false });
      // as it was, or gone
      const during = await kept();
      expect(during ?? before).toEqual(before);
      expect(await lastOf()).toEqual(ended);

      release();
      await clock.advance(hours(26));
      expect(await kept()).toBeUndefined();
      expect(await app.cancel(threadId)).toEqual({ cancelled: false });
      expect(await lastOf()).toEqual(ended);
    });
});
