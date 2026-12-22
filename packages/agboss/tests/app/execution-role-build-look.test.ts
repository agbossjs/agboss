/**
 * #1614 AC1 (#1465): the background duties are a Worker's. An `Api` instance beats its liveness row — and does nothing
 * else of the build look: it never reads the live builds, never scans for stranded roots, never sweeps the snapshots — and
 * never looks for a queued root or child to claim. A `Worker` instance on the same application does all of it, so what the
 * `Api` one must not do is there to be missed.
 */
import { describe, expect, vi } from "vitest";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { ChildExecutionQueueRepository } from "../../src/infrastructure/child-execution-queue.repository.js";
import { ExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { RootExecutionQueueRepository } from "../../src/infrastructure/root-execution-queue.repository.js";
import { testWith } from "../../src/testing/index.js";
import { minutes, seconds } from "../../src/units/index.js";
import type { WorkflowFixtures } from "../../src/testing/index.js";
import { ChildPlacementApplication } from "./fixtures/role-app.js";

/** The build store's and the queues' calls of one instance over two minutes of its loops (four heartbeats, 24 timer ticks, four child sweeps). */
async function backgroundCallsOf({
  app,
  clock,
}: Pick<WorkflowFixtures, "app" | "clock">): Promise<Record<string, number>> {
  await app.ready();
  const { builds } = app.resolve(ExecutionRecordRepository);
  const spies = {
    heartbeatBuild: vi.spyOn(builds, "heartbeatBuild"),
    liveBuilds: vi.spyOn(builds, "liveBuilds"),
    strandedRoots: vi.spyOn(builds, "strandedRoots"),
    sweepSnapshots: vi.spyOn(builds, "sweepSnapshots"),
    claimNextQueued: vi.spyOn(app.resolve(RootExecutionQueueRepository), "claimNextQueued"),
    claimFirstByStatusQueuedOrderByDepthDesc: vi.spyOn(
      app.resolve(ChildExecutionQueueRepository),
      "claimFirstByStatusQueuedOrderByDepthDesc",
    ),
  };
  for (let elapsed = 0; elapsed < minutes(2); elapsed += seconds(5))
    await clock.advance(seconds(5));
  return Object.fromEntries(
    Object.entries(spies).map(([name, spy]) => [name, spy.mock.calls.length]),
  );
}

const api = testWith(ChildPlacementApplication, { instances: [{ role: ExecutionRole.Api }] });
const worker = testWith(ChildPlacementApplication, { instances: [{ role: ExecutionRole.Worker }] });

describe("#1614 AC1: the stranded-build sweep and the queue claims run on Worker instances only", () => {
  api(
    "AC1: an Api instance beats its liveness row, never runs the stranded-build sweep, never claims",
    async ({ app, clock }) => {
      const calls = await backgroundCallsOf({ app, clock });

      expect(calls.heartbeatBuild).toBeGreaterThan(0);
      expect(calls).toMatchObject({
        liveBuilds: 0,
        strandedRoots: 0,
        sweepSnapshots: 0,
        claimNextQueued: 0,
        claimFirstByStatusQueuedOrderByDepthDesc: 0,
      });
    },
  );

  worker(
    "AC1: a Worker instance runs them: the live builds read, the stranded roots scanned, both queues looked at",
    async ({ app, clock }) => {
      const calls = await backgroundCallsOf({ app, clock });

      expect(calls.heartbeatBuild).toBeGreaterThan(0);
      expect(calls.liveBuilds).toBeGreaterThan(0);
      expect(calls.strandedRoots).toBeGreaterThan(0);
      expect(calls.claimNextQueued).toBeGreaterThan(0);
      expect(calls.claimFirstByStatusQueuedOrderByDepthDesc).toBeGreaterThan(0);
    },
  );
});
