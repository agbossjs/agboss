/**
 * #786: `app.readClusterDemand()` — read by any instance, one that runs no work included; refused, never 0, when a store
 * cannot say; and the 0 → 1 decision an autoscaler takes from it.
 */
import { beforeEach, describe, expect, vi } from "vitest";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { clusterDemandOf, type DemandStores } from "../../src/application/cluster-demand.js";
import { StoreErrorKind } from "../../src/core/error-families/store-errors.js";
import { ExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { ExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { ChildExecutionQueueRepository } from "../../src/infrastructure/child-execution-queue.repository.js";
import type { InMemoryPausedExecutionRepository } from "../../src/infrastructure/in-memory-paused-execution.repository.js";
import { PausedExecutionRepository } from "../../src/infrastructure/paused-execution.repository.js";
import { RootExecutionQueueRepository } from "../../src/infrastructure/root-execution-queue.repository.js";
import { queuedRoot } from "../../src/testing/contracts/queued-root.js";
import { callTool, replyWith, testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { seconds } from "../../src/units/index.js";
import { answerOf, execute } from "../helpers/flow.js";
import {
  Apply,
  JobSearchApplication,
  resetSeen,
  SearchStart,
  Searcher,
  ShortlistDto,
} from "./fixtures/run-input.workflow.js";

const INPUT = { text: "apply", limit: 7 };
const APPLICATION = "job-search-application";
const NOTHING = {
  unleasedRunningRoots: 0,
  unfinishedMoves: 0,
  queuedRoots: 0,
  queuedChildren: 0,
  unleasedRunningChildren: 0,
  dueSchedules: 0,
  duePauseActions: 0,
  dueHoldActions: 0,
  unfinishedErasures: 0,
  totalWakeDemand: 0,
};

const test = testWith(JobSearchApplication, {
  instances: [
    { role: ExecutionRole.Api },
    { role: ExecutionRole.Ingress },
    { role: ExecutionRole.Worker },
  ],
});

beforeEach(resetSeen);

/** The three by their roles: the first two are started here, the worker by the test. */
async function three(apps: readonly TestApp[]) {
  const [api, ingress, worker] = apps;
  if (api === undefined || ingress === undefined || worker === undefined)
    throw new Error("the test runs three instances");
  await api.ready();
  await ingress.ready();
  return { api, ingress, worker };
}

/** The stores of a built application, as the read takes them. */
const storesOf = (app: TestApp, clock: DemandStores["clock"]) => ({
  records: app.resolve(ExecutionRecordRepository),
  pausedExecutions: app.resolve(PausedExecutionRepository),
  rootQueue: app.resolve(RootExecutionQueueRepository),
  childQueue: app.resolve(ChildExecutionQueueRepository),
  executionLeases: app.resolve(ExecutionLeaseRepository),
  clock,
});

describe("#786: app.readClusterDemand", () => {
  test("AC1: an answer recorded by enqueueResume is one unleased root before any sweep, and none once a worker took it to its end", async ({
    apps,
    clock,
    mockModel,
  }) => {
    const { api, ingress, worker } = await three(apps);
    mockModel(Searcher).thenReturn(
      callTool(Apply, { text: "job 1" }),
      replyWith(ShortlistDto, { text: "Applied." }),
    );
    const paused = await execute(api, SearchStart, INPUT);
    // it waits for a person: a pool may rest
    expect(await ingress.readClusterDemand()).toEqual(NOTHING);

    await ingress.enqueueResume(answerOf(paused, { approved: true }));

    const waiting = { ...NOTHING, unleasedRunningRoots: 1, totalWakeDemand: 1 };
    expect(await ingress.readClusterDemand()).toEqual(waiting);
    // every instance reads the same
    expect(await api.readClusterDemand()).toEqual(waiting);

    await worker.ready();
    expect(worker.role).toBe(ExecutionRole.Worker);
    await clock.advance(seconds(31));
    await expect.poll(async () => (await ingress.readClusterDemand()).totalWakeDemand).toBe(0);
  });

  test("AC2: an autoscaler at zero pods starts one worker for a queued root, and none after it is done", async ({
    apps,
    clock,
    mockModel,
  }) => {
    const { ingress, worker } = await three(apps);
    mockModel(Searcher).thenReturn(replyWith(ShortlistDto, { text: "done" }));
    const podsWanted = async (): Promise<number> =>
      (await ingress.readClusterDemand()).totalWakeDemand > 0 ? 1 : 0;
    expect(await podsWanted()).toBe(0);

    await ingress.enqueue(SearchStart, INPUT as never);
    expect(await podsWanted()).toBe(1);
    await clock.advance(seconds(600));
    expect(await podsWanted()).toBe(1);

    await worker.ready();
    expect(worker.role).toBe(ExecutionRole.Worker);
    await clock.advance(seconds(31));
    await expect.poll(podsWanted).toBe(0);
  });

  test("#1890: a paused queued root wants no worker however long it waits, and wants one again after the unpause", async ({
    apps,
    clock,
  }) => {
    const { api, ingress } = await three(apps);
    const { threadId } = await ingress.enqueue(SearchStart, INPUT as never);
    await ingress.pause(threadId);

    expect(await ingress.readClusterDemand()).toEqual(NOTHING);
    await clock.advance(seconds(600));
    expect(await ingress.readClusterDemand()).toEqual(NOTHING);

    await api.unpause(threadId);
    const waiting = { ...NOTHING, queuedRoots: 1, totalWakeDemand: 1 };
    expect(await ingress.readClusterDemand()).toEqual(waiting);
  });

  test("buildId: only what is pinned to that build; an empty id or an unknown field is refused", async ({
    apps,
  }) => {
    const { ingress } = await three(apps);
    await ingress.enqueue(SearchStart, INPUT as never);

    expect((await ingress.readClusterDemand()).queuedRoots).toBe(1);
    expect(await ingress.readClusterDemand({ buildId: "build-b" })).toEqual(NOTHING);
    await expect(ingress.readClusterDemand({ buildId: "" })).rejects.toMatchObject({
      code: "validation.dto-invalid",
    });
    await expect(ingress.readClusterDemand({ build: "b" } as never)).rejects.toMatchObject({
      code: "validation.dto-invalid",
    });
  });

  test("a queued root pinned to another build is not this pool's: it wakes that build's own, and nobody else", async ({
    apps,
    clock,
  }) => {
    const { ingress } = await three(apps);
    const queue = ingress.resolve(RootExecutionQueueRepository);
    const own = (await ingress.resolve(ExecutionRecordRepository).builds.listBuilds(APPLICATION))[0]
      ?.buildId;
    await queue.enqueue(queuedRoot("pinned-other", { targetBuildId: "build-b" }));
    expect(await ingress.readClusterDemand()).toEqual(NOTHING);
    expect((await ingress.readClusterDemand({ buildId: "build-b" })).queuedRoots).toBe(1);

    await queue.enqueue(queuedRoot("pinned-own", { targetBuildId: own }));
    await queue.enqueue(queuedRoot("unpinned"));
    expect((await ingress.readClusterDemand()).queuedRoots).toBe(2);
    // the stores' own whole, which no pool asks for
    expect((await clusterDemandOf(storesOf(ingress, clock))).queuedRoots).toBe(3);
  });

  test("a store that fails rejects the read: part of the demand is never given for the whole", async ({
    apps,
  }) => {
    const { ingress } = await three(apps);
    const pauses = ingress.resolve(PausedExecutionRepository) as InMemoryPausedExecutionRepository;
    vi.spyOn(pauses, "countDueActions").mockRejectedValue(new Error("db down"));

    await expect(ingress.readClusterDemand()).rejects.toThrow("db down");
  });

  test("a store without its count is refused by the method's name, never read as 0", async ({
    apps,
    clock,
  }) => {
    const { ingress } = await three(apps);
    const stores = storesOf(ingress, clock);
    const lacking = [
      ["records", "countUnleasedRunningRoots"],
      ["pausedExecutions", "countDueActions"],
      ["rootQueue", "countDemand"],
      ["childQueue", "countDemand"],
      ["executionLeases", "countUnfinishedErasures"],
      ["executionLeases", "countDueHoldActions"],
    ] as const;
    for (const [store, method] of lacking) {
      const without = new Proxy(stores[store], {
        get: (target, key): unknown =>
          key === method || (store === "childQueue" && key === "listDemandByRoot")
            ? undefined
            : Reflect.get(target, key),
      });
      await expect(clusterDemandOf({ ...stores, [store]: without })).rejects.toMatchObject({
        kind: StoreErrorKind.DeploymentUnsupported,
        message: expect.stringContaining(method) as string,
      });
    }
    const childWithoutCount = new Proxy(stores.childQueue, {
      get: (target, key): unknown => (key === "countDemand" ? undefined : Reflect.get(target, key)),
    });
    await expect(
      clusterDemandOf({ ...stores, childQueue: childWithoutCount }),
    ).resolves.toMatchObject({ queuedChildren: 0, unleasedRunningChildren: 0 });
  });

  test("the schedules of an application that has them (#1615) are part of the whole demand, not of one build's", async ({
    apps,
    clock,
  }) => {
    const { ingress } = await three(apps);
    const asked: Date[] = [];
    const stores = {
      ...storesOf(ingress, clock),
      dueSchedules: (now: Date) => Promise.resolve(asked.push(now) + 1),
    };

    expect(await clusterDemandOf(stores)).toMatchObject({ dueSchedules: 2, totalWakeDemand: 2 });
    expect(asked).toEqual([clock.now()]);
    expect(await clusterDemandOf(stores, { buildId: "build-a" })).toMatchObject({
      dueSchedules: 0,
      totalWakeDemand: 0,
    });
  });
});
