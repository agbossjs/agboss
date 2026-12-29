import type { ApplicationContext } from "../../../src/flow/context/application-context.js";
import { ChildPlacement } from "../../../src/flow/child-placement.js";
import type { ChildClaimEligibility } from "../../../src/infrastructure/child-claim.js";
import { InMemoryChildExecutionQueueRepository } from "../../../src/infrastructure/in-memory-child-execution-queue.repository.js";
import type { ChildExecutionEnd } from "../../../src/infrastructure/child-queue-results.js";
import type { Clock, StoreClock } from "../../../src/infrastructure/clock.js";
import { ExecutionRecordStatus } from "../../../src/infrastructure/execution-record.repository.js";
import {
  treeKeyOf,
  type InMemoryDatabase,
} from "../../../src/infrastructure/in-memory-database.js";
import { InMemoryRootExecutionQueueRepository } from "../../../src/infrastructure/in-memory-root-execution-queue.repository.js";
import type { QueuedChildExecution } from "../../../src/infrastructure/queued-child-execution.js";
import type {
  RefusedRoot,
  RootClaimCodecs,
  RootClaimEligibility,
} from "../../../src/infrastructure/root-claim.js";
import type { QueuedRootExecution } from "../../../src/infrastructure/root-execution-queue.repository.js";
import {
  CLAIM_CHARGE,
  type QueueClaimFairness,
  type QueueKind,
} from "../../../src/infrastructure/tenant-fairness.js";
import { queueOf, type WrongPair } from "./wrong-shares.js";

/**
 * Pairs of queues that are wrong in a mark, in what they count or in the retention (#1616, third review): what a store gets right for its
 * roots and wrong for its children, above all. Fixtures of `wrong-pairs.test.ts`.
 */

/** One step of a queue that a wrong one changes; `run` is the right one's. */
interface Changed {
  readonly mark?: (
    row: RowAt,
    mark: { readonly isWaiting: boolean; readonly leaseToken: number },
    run: () => Promise<boolean>,
  ) => Promise<boolean>;
  readonly end?: (row: RowAt, run: () => Promise<boolean>) => Promise<boolean>;
  readonly claim?: <T>(rows: InMemoryDatabase, run: () => Promise<T>) => Promise<T>;
  readonly hasRoom?: (
    rows: InMemoryDatabase,
    queue: QueueKind,
    fairness: QueueClaimFairness,
  ) => boolean;
  /** `levels` are those kept before the retention. */
  readonly retention?: (
    rows: InMemoryDatabase,
    cutoff: Date,
    levels: InMemoryDatabase["queueLevels"],
  ) => void;
}

/** A row of one of the queues, read again at each use. */
interface RowAt {
  readonly rows: InMemoryDatabase;
  readonly queue: QueueKind;
  readonly key: string;
}

const rowAt = ({ rows, queue, key }: RowAt) => queueOf(rows, queue).get(key);

/** Writes the fields of a row the marks are kept in. */
function remark(
  { rows, queue, key }: RowAt,
  to: { readonly isWaiting?: boolean | undefined; readonly waitingToken?: number | undefined },
): void {
  const [root, child] = [rows.rootQueue.get(key), rows.childQueue.get(key)];
  if (queue === "root" && root !== undefined) rows.rootQueue.set(key, { ...root, ...to });
  if (queue === "child" && child !== undefined) rows.childQueue.set(key, { ...child, ...to });
}

/** The root queue with the steps `changed`. */
const rootsWith = (changed: Changed): WrongPair["Roots"] =>
  class extends InMemoryRootExecutionQueueRepository {
    constructor(
      clock: Pick<StoreClock, "now">,
      application: ApplicationContext,
      private readonly rows: InMemoryDatabase,
    ) {
      super(clock, application, rows);
    }

    override markWaitingForChildren(
      ...[tenantId, id, isWaiting, leaseToken]: [string, string, boolean, number]
    ): Promise<boolean> {
      const run = () => super.markWaitingForChildren(tenantId, id, isWaiting, leaseToken);
      const row: RowAt = { rows: this.rows, queue: "root", key: treeKeyOf(tenantId, id) };
      return changed.mark?.(row, { isWaiting, leaseToken }, run) ?? run();
    }

    override completeByTenantIdAndExecutionId(
      ...[tenantId, id, status]: [string, string, ExecutionRecordStatus]
    ): Promise<boolean> {
      const run = () => super.completeByTenantIdAndExecutionId(tenantId, id, status);
      const row: RowAt = { rows: this.rows, queue: "root", key: treeKeyOf(tenantId, id) };
      return changed.end?.(row, run) ?? run();
    }

    override claimNextQueued(
      eligibility?: RootClaimEligibility,
      codecs?: RootClaimCodecs,
      fairness?: QueueClaimFairness,
      refused?: readonly RefusedRoot[],
    ): Promise<QueuedRootExecution | undefined> {
      const run = () => super.claimNextQueued(eligibility, codecs, fairness, refused);
      return changed.claim?.(this.rows, run) ?? run();
    }

    override hasQueuedUnderCap(fairness: QueueClaimFairness): Promise<boolean> {
      const hasRoom = changed.hasRoom?.(this.rows, "root", fairness);
      return hasRoom === undefined ? super.hasQueuedUnderCap(fairness) : Promise.resolve(hasRoom);
    }

    override async deleteExpiredBefore(cutoff: Date): Promise<number> {
      const levels = new Map(this.rows.queueLevels);
      const count = await super.deleteExpiredBefore(cutoff);
      changed.retention?.(this.rows, cutoff, levels);
      return count;
    }
  };

/** The child queue with the steps `changed`. */
const childrenWith = (changed: Changed): WrongPair["Children"] =>
  class extends InMemoryChildExecutionQueueRepository {
    constructor(
      clock: Clock,
      application: ApplicationContext,
      private readonly rows: InMemoryDatabase,
    ) {
      super(clock, application, rows);
    }

    override markWaitingForChildren(
      ...[tenantId, id, isWaiting, leaseToken]: [string, string, boolean, number]
    ): Promise<boolean> {
      const run = () => super.markWaitingForChildren(tenantId, id, isWaiting, leaseToken);
      const row: RowAt = { rows: this.rows, queue: "child", key: treeKeyOf(tenantId, id) };
      return changed.mark?.(row, { isWaiting, leaseToken }, run) ?? run();
    }

    override completeByTenantIdAndExecutionId(
      ...[tenantId, id, end]: [string, string, ChildExecutionEnd]
    ): Promise<boolean> {
      const run = () => super.completeByTenantIdAndExecutionId(tenantId, id, end);
      const row: RowAt = { rows: this.rows, queue: "child", key: treeKeyOf(tenantId, id) };
      return changed.end?.(row, run) ?? run();
    }

    override claimFirstByStatusQueuedOrderByDepthDesc(
      eligibility?: ChildClaimEligibility,
      fairness?: QueueClaimFairness,
    ): Promise<QueuedChildExecution | undefined> {
      const run = () => super.claimFirstByStatusQueuedOrderByDepthDesc(eligibility, fairness);
      return changed.claim?.(this.rows, run) ?? run();
    }

    override hasQueuedUnderCap(fairness: QueueClaimFairness): Promise<boolean> {
      const hasRoom = changed.hasRoom?.(this.rows, "child", fairness);
      return hasRoom === undefined ? super.hasQueuedUnderCap(fairness) : Promise.resolve(hasRoom);
    }
  };

const both = (changed: Changed): WrongPair => ({
  Roots: rootsWith(changed),
  Children: childrenWith(changed),
});

/** Right for the roots: what a store that tested its root queue alone has. */
const childrenAlone = (changed: Changed): WrongPair => ({
  Roots: InMemoryRootExecutionQueueRepository,
  Children: childrenWith(changed),
});

/** A look that counts the running rows of `queues`, and of those the ones `isCounted`. */
const countingRoom =
  (
    queuesOf: (own: QueueKind) => readonly QueueKind[],
    isCounted: (row: { readonly isWaiting?: boolean | undefined }) => boolean,
  ): NonNullable<Changed["hasRoom"]> =>
  (rows, queue, { excludeTenantIds, maxConcurrentPerTenant = Infinity }) => {
    const running = queuesOf(queue)
      .flatMap((kind) => [...queueOf(rows, kind).values()])
      .filter((row) => row.status === ExecutionRecordStatus.Running && isCounted(row));
    const isIsolated = (key: string): boolean =>
      queue === "child" && rows.childQueue.get(key)?.placement === ChildPlacement.IsolatedWorker;
    return [...queueOf(rows, queue)].some(
      ([key, { tenantId, status }]) =>
        status === ExecutionRecordStatus.Queued &&
        (isIsolated(key) ||
          (excludeTenantIds?.includes(tenantId) !== true &&
            running.filter((row) => row.tenantId === tenantId).length < maxConcurrentPerTenant)),
    );
  };

/** The wrong pairs, by what is wrong with each. */
export const WRONG_PAIRS = {
  "refuses a second mark under the row's own token": both({
    mark: (at, { isWaiting, leaseToken }, run) => {
      const row = rowAt(at);
      const isChange = (row?.isWaiting === true) !== isWaiting;
      return row?.waitingToken === leaseToken && isChange ? Promise.resolve(false) : run();
    },
  }),
  "marks a running child alone": childrenAlone({
    mark: (at, _mark, run) =>
      rowAt(at)?.status === ExecutionRecordStatus.Running ? run() : Promise.resolve(false),
  }),
  "takes a child's mark whatever its lease row says": childrenAlone({
    mark: async ({ rows, key }, _mark, run) => {
      const lease = rows.executionLeases.get(key);
      rows.executionLeases.delete(key);
      const isMarked = await run();
      if (lease !== undefined) rows.executionLeases.set(key, lease);
      return isMarked;
    },
  }),
  "leaves the mark on a child that paused": childrenAlone({
    end: async (at, run) => {
      const isWaiting = rowAt(at)?.isWaiting;
      const isEnded = await run();
      if (isEnded) remark(at, { isWaiting });
      return isEnded;
    },
  }),
  "forgets the last mark's token when a run pauses": both({
    end: async (at, run) => {
      const isEnded = await run();
      if (isEnded) remark(at, { waitingToken: undefined });
      return isEnded;
    },
  }),
  "does not count a child an answer resumed": both({
    claim: async (rows, run) => {
      const paused = [...rows.childQueue].filter(
        ([, { status }]) => status === ExecutionRecordStatus.Paused,
      );
      for (const [key] of paused) rows.childQueue.delete(key);
      const claimed = await run();
      for (const [key, row] of paused) rows.childQueue.set(key, row);
      return claimed;
    },
  }),
  "says there is no room beside a running row that waits or whose worker died": both({
    hasRoom: countingRoom(
      () => ["root", "child"],
      () => true,
    ),
  }),
  "looks for room in its own queue alone": both({
    hasRoom: countingRoom(
      (own) => [own],
      ({ isWaiting }) => isWaiting !== true,
    ),
  }),
  "forgets in its retention a tenant ahead by less than a turn": both({
    retention: (rows, cutoff) => {
      for (const { systemTime, tenants } of rows.queueLevels.values())
        for (const [tenantId, { updatedAt, virtualTime }] of [...tenants])
          if (updatedAt < cutoff && virtualTime < systemTime + CLAIM_CHARGE)
            tenants.delete(tenantId);
    },
  }),
  "forgets in its retention the virtual time of an idle level, not its tenants'": both({
    retention: (rows, _cutoff, levels) => {
      for (const [key, level] of levels)
        if (!rows.queueLevels.has(key)) rows.queueLevels.set(key, { ...level, systemTime: 0 });
    },
  }),
  "forgets in its retention a level something waits at": both({
    retention: (rows) => {
      rows.queueLevels.clear();
    },
  }),
} as const satisfies Record<string, WrongPair>;
