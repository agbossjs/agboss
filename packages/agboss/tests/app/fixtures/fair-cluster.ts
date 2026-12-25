import { vi, type MockInstance } from "vitest";
import type { QueuedRootEnd } from "../../../src/app/queued-root-end.js";
import {
  startRootWorkers,
  type RootWorkerParts,
  type RootWorkers,
} from "../../../src/app/remote/root-workers.js";
import {
  QueueFairnessWiring,
  type QuotaSkip,
} from "../../../src/app/remote/queue-fairness-wiring.js";
import { scopeKeyOf } from "../../../src/app/lease-lost.js";
import type { QueueFairness } from "../../../src/application/queue-fairness.js";
import { applicationContextOf } from "../../../src/flow/context/application-context.js";
import { InMemoryChildExecutionQueueRepository } from "../../../src/infrastructure/in-memory-child-execution-queue.repository.js";
import { ExecutionRecordStatus } from "../../../src/infrastructure/execution-record.repository.js";
import { InMemoryDatabase } from "../../../src/infrastructure/in-memory-database.js";
import { InMemoryRootExecutionQueueRepository } from "../../../src/infrastructure/in-memory-root-execution-queue.repository.js";
import { VirtualClock } from "../../../src/testing/clock.js";
import { queuedRoot } from "../../../src/testing/contracts/queued-root.js";
import { storeClockOf } from "../../helpers/store-clock.js";

/**
 * #1616: a cluster of root workers on one in-memory queue, a fake clock and runners the test ends by hand. Two test files share it.
 */
export const START = Date.parse("2026-01-05T09:00:00Z");

/** Lets every promise a look began settle: a few turns of the event loop. */
export const flush = async (): Promise<void> => {
  for (let turn = 0; turn < 8; turn += 1) await new Promise((resolve) => setImmediate(resolve));
};

/** What a test sets besides the settings: the roots' records, the build's allowlist, and the roots whose run ends at once. */
export interface ClusterParts {
  readonly records?: Partial<RootWorkerParts["records"]>;
  readonly eligibility?: RootWorkerParts["eligibility"];
  readonly endAtOnce?: (executionId: string) => QueuedRootEnd | undefined;
}

/** The spy on one worker's claims. */
type ClaimSpy = MockInstance<InMemoryRootExecutionQueueRepository["claimNextQueued"]>;

/** The cluster, as a test drives and reads it. */
export interface FairCluster {
  readonly clock: VirtualClock;
  readonly database: InMemoryDatabase;
  /** The roots started, in order. */
  readonly started: readonly string[];
  readonly skips: readonly QuotaSkip[];
  readonly claimCalls: readonly ClaimSpy[];
  /** Each worker's share of the caps, as its instance's child workers have it too. */
  readonly wirings: readonly QueueFairnessWiring[];
  readonly children: InMemoryChildExecutionQueueRepository;
  runningOf(tenantId: string): number;
  queueOf(instanceId: string): InMemoryRootExecutionQueueRepository;
  startWorker(index: number): void;
  queue(tenantId: string, id: string, seconds_: number): Promise<void>;
  end(id: string): Promise<void>;
  stop(): Promise<void>;
}

/** A cluster of root workers on one queue, each with `steps` step slots; a run ends when the test says so. */
export function cluster(
  settings: QueueFairness,
  workerCount: number,
  steps: number,
  { records, eligibility, endAtOnce }: ClusterParts = {},
): FairCluster {
  const clock = new VirtualClock();
  const database = new InMemoryDatabase();
  const contexts = (instanceId: string) =>
    applicationContextOf({
      name: "fair",
      version: "1.0.0",
      instanceId,
      startedAt: new Date(0),
      profiles: ["test"],
    });
  const queueOf = (instanceId: string) =>
    new InMemoryRootExecutionQueueRepository(storeClockOf(clock), contexts(instanceId), database);
  const started: string[] = [];
  const ends = new Map<string, () => void>();
  const skips: QuotaSkip[] = [];
  const log = { info: () => undefined, warn: () => undefined, error: () => undefined };
  const stopped = new AbortController();
  const workers: RootWorkers[] = [];
  const wirings: QueueFairnessWiring[] = [];
  const claimCalls: ClaimSpy[] = [];
  const startWorker = (index: number): void => {
    const queue = queueOf(`w-${String(index)}`);
    claimCalls.push(vi.spyOn(queue, "claimNextQueued"));
    const holders = new Set<string>();
    const wiring = new QueueFairnessWiring(settings, {
      onSkip: (skip) => skips.push(skip),
      clock,
    });
    wirings.push(wiring);
    workers.push(
      startRootWorkers({
        queue,
        childQueue: new InMemoryChildExecutionQueueRepository(
          clock,
          contexts(`w-${String(index)}`),
          database,
        ),
        records: {
          findByStatus: () => Promise.resolve({ items: [] }),
          completeIfStatus: () => Promise.resolve(false),
          findByTenantIdAndRunId: () => Promise.resolve(undefined),
          ...records,
        },
        leases: {
          markedOf: () => Promise.resolve({ isCancelRequested: false }),
          tryHold: () => Promise.resolve(undefined),
        },
        eligibility,
        clock,
        log,
        capacity: {
          maxConcurrentSteps: steps,
          busySlots: () => holders.size,
          waitingSteps: () => 0,
          freeSlots: () => steps - holders.size,
          holdsSlot: (holder) => holders.has(holder),
        },
        interruption: stopped.signal,
        runners: new Map([
          [
            "items-workflow",
            (row) => {
              started.push(row.executionId);
              const end = endAtOnce?.(row.executionId);
              if (end !== undefined) return Promise.resolve(end);
              const holder = scopeKeyOf(row.tenantId, row.executionId);
              holders.add(holder);
              return new Promise((resolve) => {
                ends.set(row.executionId, () => {
                  holders.delete(holder);
                  resolve({ kind: "ended", status: ExecutionRecordStatus.Answered });
                });
              });
            },
          ],
        ]),
        fairness: wiring,
      }),
    );
  };
  for (let index = 1; index <= workerCount; index += 1) startWorker(index);
  const runningOf = (tenantId: string): number =>
    [...database.rootQueue.values()].filter(
      (row) => row.tenantId === tenantId && row.status === ExecutionRecordStatus.Running,
    ).length;
  return {
    clock,
    database,
    started,
    skips,
    claimCalls,
    wirings,
    children: new InMemoryChildExecutionQueueRepository(clock, contexts("elsewhere"), database),
    runningOf,
    queueOf,
    startWorker,
    async queue(tenantId: string, id: string, seconds_: number): Promise<void> {
      await queueOf("ingress").enqueue(
        queuedRoot(id, { tenantId, queuedAt: new Date(START + seconds_ * 1000) }),
      );
      await flush();
    },
    async end(id: string): Promise<void> {
      ends.get(id)?.();
      await flush();
    },
    async stop(): Promise<void> {
      stopped.abort();
      for (const id of [...ends.keys()]) ends.get(id)?.();
      await Promise.all(workers.map((worker) => worker.stop()));
    },
  };
}
