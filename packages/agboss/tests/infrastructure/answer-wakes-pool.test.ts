/**
 * #1614: what a burst of answers costs a pool. The store tells all 20 workers of each of 100 answers, and one worker can
 * continue each tree: how many records are read and how many leases are tried for is counted here, with a step limit and without one.
 */
import { describe, expect, it } from "vitest";
import { startAnsweredWatch } from "../../src/application/answered-watch.js";
import { scopeKeyOf } from "../../src/app/lease-lost.js";
import type { RecoverRoot } from "../../src/app/recover-root.js";
import { InMemoryPausedExecutionRepository } from "../../src/infrastructure/in-memory-paused-execution.repository.js";
import { NO_RECIPIENTS } from "../../src/infrastructure/pause-notices.js";
import { startRecoverySweep } from "../../src/infrastructure/recovery.js";
import { TEST_START, VirtualClock } from "../../src/testing/clock.js";
import {
  APPROVED_BY_MANAGER,
  NINE,
  pauseOf,
} from "../../src/testing/contracts/paused-execution-data.js";
import { FuzzRng } from "../../src/testing/fuzz/fuzz-rng.js";
import { hours, ms, seconds } from "../../src/units/index.js";
import { recordingLog } from "../helpers/log.js";

const TENANT = "default";
const WORKERS = 20;
const ANSWERS = 100;
/** How long a continuation takes: longer than the second look of the workers that lost its lease. */
const CONTINUATION = seconds(2);

const settle = async (turns = 6): Promise<void> => {
  for (let turn = 0; turn < turns; turn += 1) await new Promise((next) => setImmediate(next));
};

/** The store of the pool, which counts what it is asked. */
class Pool {
  readonly pauses = new InMemoryPausedExecutionRepository();
  readonly clock = new VirtualClock(new Date(TEST_START));
  readonly held = new Set<string>();
  readonly ended = new Set<string>();
  readonly counts = { recordReads: 0, leaseTries: 0, mostTriesAtOnce: 0, listings: 0 };
  readonly random = new FuzzRng(1614);

  readonly records = {
    findByStatus: () => {
      this.counts.listings += 1;
      return Promise.resolve({ items: [] });
    },
    findByTenantIdAndRunId: (tenantId: string, runId: string) => {
      this.counts.recordReads += 1;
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

function workerOn(pool: Pool, slots: number | undefined) {
  const atWork = new Set<string>();
  let trying = 0;
  const { log } = recordingLog();
  const recover: RecoverRoot = async ({ id }, _signal, onTaken) => {
    pool.counts.leaseTries += 1;
    trying += 1;
    pool.counts.mostTriesAtOnce = Math.max(pool.counts.mostTriesAtOnce, trying);
    // the lease's answer takes a moment, in which the other workers ask too
    await new Promise((next) => setImmediate(next));
    trying -= 1;
    if (pool.held.has(id)) return;
    pool.held.add(id);
    atWork.add(scopeKeyOf(TENANT, id));
    onTaken?.();
    await pool.clock.sleep(CONTINUATION);
    pool.ended.add(id);
    atWork.delete(scopeKeyOf(TENANT, id));
  };
  const sweep = startRecoverySweep({
    records: pool.records as never,
    workflows: new Map([["w", recover]]),
    clock: pool.clock,
    log,
    signal: new AbortController().signal,
    random: () => pool.random.next(),
    pauses: pool.pauses,
    pauseRecordRetention: hours(24),
    ...(slots === undefined
      ? {}
      : {
          capacity: {
            maxConcurrentSteps: slots,
            busySlots: () => atWork.size,
            waitingSteps: () => 0,
            freeSlots: () => slots - atWork.size,
            holdsSlot: (holder: string) => atWork.has(holder),
          },
        }),
  });
  const watch = startAnsweredWatch({
    pauses: pool.pauses,
    hear: (root) => {
      sweep.hear(root);
    },
    clock: pool.clock,
    log,
  });
  return { stop: () => Promise.all([sweep.stop(), watch.stop()]) };
}

/** The burst, until every answer is continued: what it cost, and how long it took. */
async function burstOn(slots: number | undefined) {
  const pool = new Pool();
  const workers = Array.from({ length: WORKERS }, () => workerOn(pool, slots));
  await settle();
  const swept = pool.counts.listings;
  const start = pool.clock.now().getTime();
  await Promise.all(Array.from({ length: ANSWERS }, (_, at) => pool.answer(`r-${String(at)}`)));
  while (pool.ended.size < ANSWERS && pool.clock.now().getTime() - start < seconds(29)) {
    await pool.clock.advance(ms(10));
    await settle(2);
  }
  const took = pool.clock.now().getTime() - start;
  const { listings, ...counts } = pool.counts;
  for (const worker of workers) await worker.stop();
  return { ...counts, took, ended: pool.ended.size, sweeps: listings - swept };
}

describe("20 workers told of 100 answers", () => {
  it("with 3 step slots each: a worker with none free reads nothing, and the pool is full at once", async () => {
    const burst = await burstOn(3);

    expect(burst).toMatchObject({ ended: ANSWERS, sweeps: 0 });
    // 60 at once, then 40: two continuations and the random moments between them
    expect(burst.took).toBeLessThan(seconds(5));
    // the workers left idle by the last 40 answers try for those too: a store tells nobody who won
    expect(burst.leaseTries).toBeLessThanOrEqual(1500);
    expect(burst.recordReads).toBeLessThanOrEqual(3000);
    expect(burst.mostTriesAtOnce).toBeLessThanOrEqual(3);
  });

  it("with no step limit: every tree is continued at once, and no worker tries for more than 10 at a time", async () => {
    const burst = await burstOn(undefined);

    expect(burst).toMatchObject({ ended: ANSWERS, sweeps: 0 });
    expect(burst.took).toBeLessThan(seconds(3));
    expect(burst.mostTriesAtOnce).toBeLessThanOrEqual(10);
    expect(burst.leaseTries).toBeLessThanOrEqual(ANSWERS * WORKERS * 2);
  });
});
