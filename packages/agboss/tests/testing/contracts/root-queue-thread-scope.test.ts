/**
 * #1609, the scan of PR #1760: the queue contract holds a store to the owner and the workflow of `withdrawQueuedByThread` and
 * `findOpenByThread`. A store that ignores a part of the filter, or that filters what it already withdrew, fails.
 */
import { describe, expect, it } from "vitest";
import { StoreClock, StoreTimeSource } from "../../../src/infrastructure/clock.js";
import { VirtualClock } from "../../../src/testing/clock.js";
import { InMemoryDatabase } from "../../../src/infrastructure/in-memory-database.js";
import { InMemoryRootExecutionQueueRepository } from "../../../src/infrastructure/in-memory-root-execution-queue.repository.js";
import type {
  QueuedRootExecution,
  QueuedRootsOfThread,
} from "../../../src/infrastructure/root-execution-queue.repository.js";
import { instanceContextOf } from "../../../src/testing/contracts/instance-context.js";
import { rootQueueThreadCases } from "../../../src/testing/contracts/root-execution-queue-thread.cases.js";

type Queue = typeof InMemoryRootExecutionQueueRepository;

/** Every workflow the cases queue for. */
const WORKFLOWS = ["items-workflow", "other-workflow"];

/** A store that asks the real one for more than it was asked for: `widened`, one after the other. */
const widening = (widened: (roots: QueuedRootsOfThread) => readonly QueuedRootsOfThread[]): Queue =>
  class extends InMemoryRootExecutionQueueRepository {
    override async withdrawQueuedByThread(roots: QueuedRootsOfThread) {
      const found: QueuedRootExecution[] = [];
      for (const one of widened(roots)) found.push(...(await super.withdrawQueuedByThread(one)));
      return found;
    }
    override async findOpenByThread(roots: QueuedRootsOfThread) {
      const found: QueuedRootExecution[] = [];
      for (const one of widened(roots)) found.push(...(await super.findOpenByThread(one)));
      return found;
    }
  };

/** Withdraws the whole thread and answers only the rows it was asked for: its answers are right, its rows are gone. */
class FilteringAfterwards extends InMemoryRootExecutionQueueRepository {
  override async withdrawQueuedByThread(roots: QueuedRootsOfThread) {
    const found: QueuedRootExecution[] = [];
    for (const workflow of WORKFLOWS)
      found.push(...(await super.withdrawQueuedByThread({ ...roots, workflow, anyOwner: true })));
    return found.filter(
      (row) =>
        row.workflow === roots.workflow &&
        (roots.anyOwner === true || row.ownerId === roots.ownerId),
    );
  }
}

/** The names of the thread cases a store fails. */
async function failedBy(Store: Queue): Promise<readonly string[]> {
  const failed: string[] = [];
  for (const one of rootQueueThreadCases()) {
    const clock = new VirtualClock();
    const storeClock = new StoreClock(StoreTimeSource.Test, clock);
    const database = new InMemoryDatabase();
    const storeOf = (instanceId: string) =>
      new Store(storeClock, instanceContextOf(clock, instanceId).application, database);
    await one
      .run({ clock, first: storeOf("instance-1"), second: storeOf("instance-2") })
      .catch(() => failed.push(one.name));
  }
  return failed;
}

describe("#1609: the queue contract holds a thread's calls to their owner and workflow", () => {
  it("the store of the core passes every case", async () => {
    expect(rootQueueThreadCases().length).toBeGreaterThan(10);
    expect(await failedBy(InMemoryRootExecutionQueueRepository)).toEqual([]);
  });

  it.each<readonly [string, Queue, string]>([
    [
      "ignores the owner",
      widening((roots) => [{ ...roots, anyOwner: true }]),
      ": an owner's are found",
    ],
    [
      "ignores the workflow",
      widening((roots) => WORKFLOWS.map((workflow) => ({ ...roots, workflow }))),
      ": an owner's are found",
    ],
    [
      "reads no owner as every owner",
      widening((roots) => [roots.ownerId === undefined ? { ...roots, anyOwner: true } : roots]),
      ": those of no owner are found",
    ],
    ["filters what it already withdrew", FilteringAfterwards, ": an owner's are found"],
  ])("a store that %s fails", async (_what, Store, named) => {
    const failed = await failedBy(Store);

    expect(failed.filter((name) => name.includes(named))).toHaveLength(2);
  });
});
