import { describe, expect, it } from "vitest";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { OwnBuild } from "../../src/app/own-build.js";
import { rootEligibilityOf } from "../../src/app/remote/root-eligibility.js";
import { randomIdGenerator } from "../../src/infrastructure/clock.js";
import type { QueuedRootExecution } from "../../src/infrastructure/root-execution-queue.repository.js";
import { SqliteExecutionRecordRepository } from "../../src/infrastructure/sqlite/sqlite-execution-record.repository.js";
import { SqliteRootExecutionQueueRepository } from "../../src/infrastructure/sqlite/sqlite-root-execution-queue.repository.js";
import { SNAPSHOT_FORMAT_VERSION, type ResumeSnapshot } from "../../src/resume/resume-snapshot.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { queuedRoot } from "../../src/testing/contracts/queued-root.js";
import { seconds } from "../../src/units/index.js";
import {
  applicationOn,
  connectionTo,
  temporarySqlitePath,
} from "../infrastructure/contracts/store-kinds.js";
import { storeClockOf } from "../helpers/store-clock.js";

/**
 * A root accepted by one build waits in the queue under that build's snapshot. When every instance of the build is gone, a
 * later build decides whether it may start the root by reading that snapshot, so the sweep keeps it while the root waits.
 */

const APP = "store-test-application";

/** A snapshot whose workflow may take `maxSteps` steps: another number is another shape, and one build can start the other's roots. */
const snapshot = (maxSteps: number): ResumeSnapshot => ({
  snapshotFormatVersion: SNAPSHOT_FORMAT_VERSION,
  application: APP,
  workflows: {
    "items-workflow": {
      starts: ["items-start"],
      nodes: { "items-start": { kind: "step", reads: [], scopes: [] } },
      edges: [],
      schemas: {},
      launches: [],
      errorHandlers: [],
      contexts: { tenant: {}, execution: {} },
      limits: { maxSteps },
      piiHandedDown: "",
      fileProcessors: {},
    },
  },
});

/** One file and the instances of its application on it. */
function deployment() {
  const clock = new VirtualClock();
  const path = temporarySqlitePath();
  const instance = async (name: string, maxSteps: number, role = ExecutionRole.All) => {
    const connection = connectionTo(path);
    const application = applicationOn(path, name);
    const records = new SqliteExecutionRecordRepository(
      connection,
      clock,
      application,
      randomIdGenerator,
    );
    const queue = new SqliteRootExecutionQueueRepository(
      connection,
      storeClockOf(clock),
      application,
    );
    const own = new OwnBuild({
      application: APP,
      instanceId: name,
      buildId: `build-${String(maxSteps)}`,
      snapshot: snapshot(maxSteps),
      snapshotHash: `snapshot-${String(maxSteps)}`,
      records: records.builds,
      clock,
      log: { info: () => undefined, warn: () => undefined, error: () => undefined },
      role,
    });
    await own.register({});
    const enqueue = (executionId: string) =>
      queue.enqueue(queuedRoot(executionId, { queuedAt: clock.now(), ...own.ref }));
    const claim = async (): Promise<QueuedRootExecution | undefined> =>
      queue.claimNextQueued(await rootEligibilityOf(own)?.());
    const sweep = (): Promise<number> => own.records.sweepSnapshots(APP, own.aliveSince());
    return { own, enqueue, claim, sweep };
  };
  return { clock, instance };
}

describe("the sweep of the snapshots and the roots that wait", () => {
  it("a root of a build that is gone is claimed by an instance that starts after the sweep", async () => {
    const { clock, instance } = deployment();
    const old = await instance("old", 10);
    await old.enqueue("root-1");
    await old.own.retire();
    await clock.advance(seconds(151));
    await (await instance("new-1", 20)).sweep();

    const claimed = await (await instance("new-2", 20)).claim();

    expect(claimed?.executionId).toBe("root-1");
  });

  it("control: with no sweep the same root is claimed", async () => {
    const { clock, instance } = deployment();
    const old = await instance("old", 10);
    await old.enqueue("root-1");
    await old.own.retire();
    await clock.advance(seconds(151));

    expect((await (await instance("new-2", 20)).claim())?.executionId).toBe("root-1");
  });

  it("a root an ingress queues after a sweep is claimed by another build, and the next sweep keeps its snapshot", async () => {
    const { clock, instance } = deployment();
    const ingress = await instance("front", 10, ExecutionRole.Ingress);
    await clock.advance(seconds(151));
    expect(await (await instance("new-1", 20)).sweep()).toBe(1);

    await ingress.enqueue("root-1");
    await ingress.own.keepSnapshot();
    expect(await (await instance("new-1", 20)).sweep()).toBe(0);

    expect((await (await instance("new-2", 20)).claim())?.executionId).toBe("root-1");
  });

  it("a worker that stalled past its time to live has its snapshot again at its first beat, for what it queues after", async () => {
    const { clock, instance } = deployment();
    const stalled = await instance("stalled", 10);
    await clock.advance(seconds(151));
    expect(await (await instance("new-1", 20)).sweep()).toBe(1);

    await stalled.own.beat();
    await stalled.enqueue("root-1");
    await stalled.own.retire();
    await clock.advance(seconds(151));
    await (await instance("new-1", 20)).sweep();

    expect((await (await instance("new-2", 20)).claim())?.executionId).toBe("root-1");
  });

  it("an ingress that died between a root's row and its snapshot leaves the root waiting: its next start, or the next root of its build, frees it", async () => {
    const { clock, instance } = deployment();
    const ingress = await instance("front", 10, ExecutionRole.Ingress);
    await clock.advance(seconds(151));
    await (await instance("new-1", 20)).sweep();
    await ingress.enqueue("root-1");
    const other = await instance("new-2", 20);
    expect(await other.claim()).toBeUndefined();

    // a start registers the build again; the claimer reads the builds at most every five seconds
    await instance("front-again", 10, ExecutionRole.Ingress);
    await clock.advance(seconds(5));

    expect((await other.claim())?.executionId).toBe("root-1");
  });
});
