/**
 * #1615, #1614: the root of a slot names the snapshot of the build that queued it, and another build reads that snapshot to start
 * it. A worker whose liveness row was not renewed for long may have lost its snapshot to a sweep: whoever fires the slot, or finds
 * it queued, stores it again, so that the next build runs the slot though nothing is left of the first one.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ExecutionRole } from "../../src/app/execution-role.js";
import type { Class } from "../../src/components/injection.js";
import { StoreError } from "../../src/core/error-families/store-errors.js";
import { ExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { RootExecutionQueueRepository } from "../../src/infrastructure/root-execution-queue.repository.js";
import { StoreOutcomeSource } from "../../src/infrastructure/store-call-timeout.js";
import { TestEnvironment } from "../../src/testing/environment.js";
import { createTestApp } from "../../src/testing/test-app.js";
import { minutes, seconds } from "../../src/units/index.js";
import { logged, resetLogged } from "../helpers/log.js";
import { twoVersions } from "./fixtures/two-versions.application.js";
import { pass, ranSlots, resetRuns, runs } from "./fixtures/firing.application.js";

const open: TestEnvironment[] = [];

beforeEach(() => {
  resetRuns();
  resetLogged();
});
afterEach(async () => {
  for (const environment of open.splice(0).reverse()) await environment.close();
  vi.restoreAllMocks();
});

const APPLICATION = "scheduled-application";

async function worker(application: Class, startAt?: Date) {
  const environment = await TestEnvironment.of(application, {
    storage: "listed",
    instances: [{ role: ExecutionRole.Worker }],
    ...(startAt === undefined ? {} : { startAt }),
  });
  // each build's test ids begin anew, and the two share a database
  for (let used = 0; used < 100 * open.length; used += 1) {
    environment.idGenerator.newExecutionId();
    environment.idGenerator.newThreadId();
  }
  open.push(environment);
  const app = createTestApp(environment);
  await app.ready();
  return { app, clock: environment.clock };
}

type Save = RootExecutionQueueRepository["enqueue"];

/** What happens to the save of the slot's root. */
const SAVES: readonly (readonly [string, (real: Save) => Save])[] = [
  ["is saved", (real) => real],
  [
    "is saved, the answer lost and asked again",
    (real) => async (root) => {
      await real(root);
      throw new StoreError.OutcomeUnknown({
        ...{ store: "TestStore", operation: "enqueue", source: StoreOutcomeSource.Transport },
        cause: new Error("connection reset"),
      });
    },
  ],
  [
    "is saved by an instance that dies right after, and found by the next look",
    (real) => async (root) => {
      await real(root);
      throw new Error("the process is gone");
    },
  ],
];

describe("#1615: a slot whose root another build starts", () => {
  it.each(SAVES)("the root %s: the next build runs it", async (_how, saving) => {
    const { former, next } = twoVersions();
    const { app, clock } = await worker(former);
    await pass(clock, seconds(10));
    const { builds } = app.resolve(ExecutionRecordRepository);
    const queue = app.resolve(RootExecutionQueueRepository);
    // the worker does not reach the store with its beats, a sweep takes it for gone, and it claims no root any more
    vi.spyOn(builds, "heartbeatBuild").mockRejectedValue(new Error("no beat"));
    vi.spyOn(queue, "claimNextQueued").mockResolvedValue(undefined);
    await pass(clock, minutes(4));
    await builds.sweepSnapshots(APPLICATION, clock.now().getTime() + 1);
    expect(await builds.listSnapshots(APPLICATION)).toEqual([]);
    const real = queue.enqueue.bind(queue);
    const enqueue = vi.spyOn(queue, "enqueue").mockImplementationOnce(saving(real));

    await pass(clock, minutes(3));

    const [root] = enqueue.mock.calls[0] ?? [];
    expect(root).toBeDefined();
    expect(
      await queue.findByTenantIdAndExecutionId("default", root?.executionId ?? ""),
    ).toMatchObject({
      status: "queued",
      snapshotHash: root?.snapshotHash,
    });
    const stored = async () =>
      (await builds.listSnapshots(APPLICATION)).map((one) => one.snapshotHash);
    const kept = await stored();
    await app.close();
    vi.restoreAllMocks();

    const second = await worker(next, clock.now());
    await pass(second.clock, seconds(30));

    expect(runs.began.map(({ executionId }) => executionId)).toEqual([root?.executionId]);
    expect(ranSlots()).toEqual(["2026-01-05T09:05:00.000Z"]);
    expect(kept).toEqual([root?.snapshotHash]);
  });

  it("a root no build can start holds up a schedule that skips overlaps, until an operator cancels it", async () => {
    const { former, next } = twoVersions();
    const { app, clock } = await worker(former);
    await pass(clock, seconds(10));
    const { builds } = app.resolve(ExecutionRecordRepository);
    vi.spyOn(builds, "heartbeatBuild").mockRejectedValue(new Error("no beat"));
    vi.spyOn(builds, "ensureSnapshot").mockRejectedValue(new Error("the store is away"));
    vi.spyOn(app.resolve(RootExecutionQueueRepository), "claimNextQueued").mockResolvedValue(
      undefined,
    );
    await pass(clock, minutes(4));
    await builds.sweepSnapshots(APPLICATION, clock.now().getTime() + 1);
    await pass(clock, minutes(2));
    await app.close();
    vi.restoreAllMocks();
    resetLogged();

    const second = await worker(next, clock.now());
    await pass(second.clock, minutes(16));

    expect(ranSlots()).toEqual([]);
    const codes = logged.map(({ code }) => code);
    expect(codes).toContain("root-queue.build-blocked");
    expect(codes.filter((code) => code === "schedule.slots-skipped")).toHaveLength(3);
    const waiting = logged.find(({ code }) => code === "wake.work-refused");
    const root = await second.app
      .resolve(RootExecutionQueueRepository)
      .findByTenantIdAndExecutionId("default", waiting?.executionId ?? "");
    expect(root?.status).toBe("queued");
    const told = logged.filter(({ code }) => code === "schedule.run-not-started");
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({
      level: "warn",
      executionId: root?.executionId,
      attributes: { schedule: "five-schedule", threadId: root?.threadId, workflow: root?.workflow },
    });

    expect(await second.app.cancel(root?.threadId ?? "")).toMatchObject({ cancelled: true });
    await pass(second.clock, minutes(5));
    expect(ranSlots()).toEqual(["2026-01-05T09:25:00.000Z"]);
  });
});
