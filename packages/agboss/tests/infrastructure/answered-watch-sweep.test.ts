/**
 * #1614: the answers a store tells of, at the sweeps of two workers: a burst starts no more executions than slots are free, on
 * each of them; a tree one build may not continue is left to the build that may, said once.
 */
import { describe, expect, it } from "vitest";
import { startAnsweredWatch } from "../../src/application/answered-watch.js";
import { scopeKeyOf } from "../../src/app/lease-lost.js";
import type { RecoverRoot } from "../../src/app/recover-root.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { InMemoryPausedExecutionRepository } from "../../src/infrastructure/in-memory-paused-execution.repository.js";
import { NO_RECIPIENTS } from "../../src/infrastructure/pause-notices.js";
import { WAKE_SPREAD } from "../../src/infrastructure/root-wakes.js";
import { startRecoverySweep } from "../../src/infrastructure/recovery.js";
import { TEST_START, VirtualClock } from "../../src/testing/clock.js";
import {
  APPROVED_BY_MANAGER,
  NINE,
  pauseOf,
} from "../../src/testing/contracts/paused-execution-data.js";
import { hours, seconds } from "../../src/units/index.js";
import { recordingLog } from "../helpers/log.js";

const TENANT = "default";
const SLOTS = 3;

/** The records and the leases both workers read: who holds each tree, and which have ended. */
class Cluster {
  readonly pauses = new InMemoryPausedExecutionRepository();
  readonly clock = new VirtualClock(new Date(TEST_START));
  readonly holders = new Map<string, string>();
  readonly ended = new Set<string>();

  readonly records = {
    findByStatus: () => Promise.resolve({ items: [] }),
    findByTenantIdAndRunId: (tenantId: string, runId: string) => {
      const status = this.ended.has(runId) ? "answered" : "running";
      return Promise.resolve({ id: runId, runId, tenantId, workflow: "w", status });
    },
  };

  async answer(rootExecutionId: string): Promise<void> {
    const pauseId = `pause-${rootExecutionId}`;
    const pause = {
      ...pauseOf(pauseId, `${rootExecutionId}:clerk-agent:1:call-1`),
      rootExecutionId,
    };
    await this.pauses.findOrCreateByStepKey(pause);
    await this.pauses.resolveByTenantIdAndPauseId(
      ...([TENANT, pauseId, APPROVED_BY_MANAGER, NINE, NO_RECIPIENTS, undefined, true] as const),
    );
  }
}

/** One worker of the cluster; `recover` absent: it holds the tree's lease and a slot until `finish`. */
function workerOn(cluster: Cluster, name: string, recover?: RecoverRoot) {
  const held = new Set<string>();
  const ends = new Map<string, () => void>();
  const { log, entries } = recordingLog();
  let most = 0;
  const holding: RecoverRoot = ({ id }, _signal, onTaken) => {
    most = Math.max(most, ends.size + 1);
    if (cluster.holders.has(id)) return Promise.resolve();
    cluster.holders.set(id, name);
    onTaken?.();
    return new Promise((end) => {
      ends.set(id, () => {
        ends.delete(id);
        held.delete(scopeKeyOf(TENANT, id));
        cluster.ended.add(id);
        end();
      });
    });
  };
  const sweep = startRecoverySweep({
    records: cluster.records as never,
    workflows: new Map([["w", recover ?? holding]]),
    clock: cluster.clock,
    log,
    signal: new AbortController().signal,
    capacity: {
      maxConcurrentSteps: SLOTS,
      busySlots: () => held.size,
      waitingSteps: () => 0,
      freeSlots: () => SLOTS - held.size,
      holdsSlot: (holder: string) => held.has(holder),
    },
    pauses: cluster.pauses,
    pauseRecordRetention: hours(24),
  });
  const watch = startAnsweredWatch({
    pauses: cluster.pauses,
    hear: (root) => {
      sweep.hear(root);
    },
    clock: cluster.clock,
    log,
  });
  const finish = () => {
    for (const end of [...ends.values()]) end();
  };
  return {
    entries,
    mine: () => [...cluster.holders].filter(([, holder]) => holder === name).map(([id]) => id),
    most: () => most,
    finish,
    stop: async () => {
      const stopped = Promise.all([sweep.stop(), watch.stop()]);
      finish();
      await stopped;
    },
  };
}

const settle = async (): Promise<void> => {
  for (let turn = 0; turn < 20; turn += 1) await new Promise((next) => setImmediate(next));
};

/** Past the random moment a worker waits after a signal. */
async function told(cluster: Cluster): Promise<void> {
  await settle();
  await cluster.clock.advance(WAKE_SPREAD);
  await settle();
}

describe("answers a store tells two workers of", () => {
  it("200 at once: each worker starts as many as it has slots, and nothing twice", async () => {
    const cluster = new Cluster();
    const [one, two] = [workerOn(cluster, "one"), workerOn(cluster, "two")];
    await settle();

    await Promise.all(Array.from({ length: 200 }, (_, at) => cluster.answer(`r-${String(at)}`)));
    await told(cluster);

    // the workers draw their trees each for itself: losing one leaves its room to the next, so both are full
    expect([one.mine().length, two.mine().length]).toEqual([SLOTS, SLOTS]);

    // the rest follows as the slots come free, within the same bound
    one.finish();
    two.finish();
    await settle();
    expect([one.mine().length, two.mine().length]).toEqual([2 * SLOTS, 2 * SLOTS]);
    expect([one.most(), two.most()]).toEqual([SLOTS, SLOTS]);
    await Promise.all([one.stop(), two.stop()]);
  });

  it("a tree one build may not continue is continued by the other, and said once", async () => {
    const cluster = new Cluster();
    const versions = { workflowVersion: "1.0.0", configHash: "a" };
    const refusing = workerOn(cluster, "older", () =>
      Promise.reject(
        new ExecutionError.IncompatibleResume({
          threadId: "thread-1",
          executionId: "r-1",
          paused: versions,
          current: { ...versions, configHash: "b" },
          problems: [],
        }),
      ),
    );
    const newer = workerOn(cluster, "newer");
    await settle();

    await cluster.answer("r-1");
    await told(cluster);
    // the second look of the one that may not
    await cluster.clock.advance(seconds(2));
    await settle();

    expect(newer.mine()).toEqual(["r-1"]);
    expect(refusing.entries.map(({ level, code }) => [level, code])).toEqual([
      ["warn", "recovery.incompatible"],
    ]);
    await Promise.all([refusing.stop(), newer.stop()]);
  });

  it("a worker that stops takes no more: an answer recorded meanwhile goes to the other", async () => {
    const cluster = new Cluster();
    const [leaving, staying] = [workerOn(cluster, "leaving"), workerOn(cluster, "staying")];
    await settle();

    const left = leaving.stop();
    await cluster.answer("r-1");
    await told(cluster);
    await left;

    expect(staying.mine()).toEqual(["r-1"]);
    expect(leaving.mine()).toEqual([]);
    await staying.stop();
  });
});
