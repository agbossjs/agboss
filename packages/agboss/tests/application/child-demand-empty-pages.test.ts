/** #786: a store looks at a bounded number of roots per page, so a page may be empty while more follow. */
import { describe, expect, it, vi } from "vitest";
import {
  childDemandByRoot,
  type PagedChildDemandStores,
} from "../../src/application/child-demand-paged.js";
import { applicationContextOf } from "../../src/flow/context/application-context.js";
import { randomIdGenerator } from "../../src/infrastructure/clock.js";
import { InMemoryExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { InMemoryExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { InMemoryChildExecutionQueueRepository } from "../../src/infrastructure/in-memory-child-execution-queue.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import type { ChildDemandByRootPage } from "../../src/infrastructure/wake-demand.js";
import { TEST_START, VirtualClock } from "../../src/testing/clock.js";
import { storeClockOf } from "../helpers/store-clock.js";

const root = (rootExecutionId: string) => ({
  tenantId: "t",
  rootExecutionId,
  queued: 2,
  runningExecutionIds: [],
});

function storesOf(pageAt: (after: string | undefined) => ChildDemandByRootPage) {
  const clock = new VirtualClock(new Date(TEST_START));
  const storeClock = storeClockOf(clock);
  const app = applicationContextOf({
    name: "app",
    version: "1.0.0",
    instanceId: "inst-1",
    startedAt: clock.now(),
    profiles: ["test"],
  });
  const db = new InMemoryDatabase();
  const childQueue = new InMemoryChildExecutionQueueRepository(clock, app, db);
  const records = new InMemoryExecutionRecordRepository(clock, randomIdGenerator, db);
  const executionLeases = new InMemoryExecutionLeaseRepository(storeClock, app, db);
  const listDemandByRoot = vi
    .spyOn(childQueue, "listDemandByRoot")
    .mockImplementation((_, { after }) => Promise.resolve(pageAt(after)));
  vi.spyOn(records, "filterChildDemandRoots").mockImplementation((trees) =>
    Promise.resolve(
      trees.map((tree) => ({ ...tree, acceptsQueuedChildren: true, isRunning: true })),
    ),
  );
  vi.spyOn(executionLeases, "filterLiveLeases").mockResolvedValue(new Set());
  const stores: PagedChildDemandStores = { childQueue, records, executionLeases };
  return { stores, listDemandByRoot };
}

describe("#786: the children's demand over empty pages", () => {
  it("counts the roots behind an empty page that has a cursor", async () => {
    const { stores } = storesOf((after) =>
      after === undefined ? { items: [], nextCursor: "a" } : { items: [root("r")] },
    );

    const demand = await childDemandByRoot(
      stores,
      {},
      { childDemandPageSize: 2, childDemandMaxRoots: 10 },
    );

    expect(demand).toEqual({ queued: 2, unleasedRunning: 0, isTruncated: false });
  });

  it("an empty page without a cursor is the last", async () => {
    const { stores, listDemandByRoot } = storesOf(() => ({ items: [] }));

    const demand = await childDemandByRoot(
      stores,
      {},
      { childDemandPageSize: 2, childDemandMaxRoots: 10 },
    );

    expect(demand).toEqual({ queued: 0, unleasedRunning: 0, isTruncated: false });
    expect(listDemandByRoot).toHaveBeenCalledTimes(1);
  });

  it("empty pages without end stop at the bound on roots, and the count says it is cut", async () => {
    const { stores, listDemandByRoot } = storesOf((after) => ({
      items: [],
      nextCursor: `${after ?? ""}a`,
    }));

    const demand = await childDemandByRoot(
      stores,
      {},
      { childDemandPageSize: 2, childDemandMaxRoots: 10 },
    );

    expect(demand).toEqual({ queued: 0, unleasedRunning: 0, isTruncated: true });
    expect(listDemandByRoot).toHaveBeenCalledTimes(5);
  });
});
