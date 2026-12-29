import type { ApplicationContext } from "../../../src/flow/context/application-context.js";
import { InMemoryChildExecutionQueueRepository } from "../../../src/infrastructure/in-memory-child-execution-queue.repository.js";
import type { ChildClaimEligibility } from "../../../src/infrastructure/child-claim.js";
import type { Clock, StoreClock } from "../../../src/infrastructure/clock.js";
import { ExecutionRecordStatus } from "../../../src/infrastructure/execution-record.repository.js";
import {
  treeKeyOf,
  type InMemoryDatabase,
} from "../../../src/infrastructure/in-memory-database.js";
import { InMemoryRootExecutionQueueRepository } from "../../../src/infrastructure/in-memory-root-execution-queue.repository.js";
import { activeRowsIn } from "../../../src/infrastructure/in-memory-tenant-queue.js";
import { levelKeyOf, levelOfRow } from "../../../src/infrastructure/in-memory-queue-levels.js";
import type { QueuedChildExecution } from "../../../src/infrastructure/queued-child-execution.js";
import type {
  RefusedRoot,
  RootClaimCodecs,
  RootClaimEligibility,
} from "../../../src/infrastructure/root-claim.js";
import type { QueuedRootExecution } from "../../../src/infrastructure/root-execution-queue.repository.js";
import {
  advancedTime,
  shareOf,
  virtualStartOf,
  type QueueClaimFairness,
  type QueueKind,
  type QueueLevelState,
  type TenantQueueState,
} from "../../../src/infrastructure/tenant-fairness.js";
import { QueueBalancingStrategy } from "../../../src/models/policies/rate-limit-policy.js";

/**
 * Pairs of queues that are wrong in what a claim shares: `W`, `V`, the level they belong to, or what a claim put back returns (#1616, third
 * review). Each is the right pair with one step changed around its claim. Fixtures of `wrong-pairs.test.ts`.
 */

/** A root queue and a child queue of one kind. */
export interface WrongPair {
  readonly Roots: new (
    clock: Pick<StoreClock, "now">,
    application: ApplicationContext,
    database: InMemoryDatabase,
  ) => InMemoryRootExecutionQueueRepository;
  readonly Children: new (
    clock: Clock,
    application: ApplicationContext,
    database: InMemoryDatabase,
  ) => InMemoryChildExecutionQueueRepository;
}

/** A row of either queue. */
type Row =
  | (QueuedRootExecution & { readonly depth?: undefined })
  | (QueuedChildExecution & { readonly erased?: undefined });

/** A fair claim about to be made: of which rows, how, and when. */
interface Claim {
  readonly rows: InMemoryDatabase;
  readonly queue: QueueKind;
  readonly fairness: QueueClaimFairness;
  readonly now: Date;
}

/** Runs the right claim with something changed before or after it. */
type Around = <TRow extends Row>(
  claim: Claim,
  run: () => Promise<TRow | undefined>,
) => Promise<TRow | undefined>;

export const queueOf = (rows: InMemoryDatabase, queue: QueueKind): ReadonlyMap<string, Row> =>
  queue === "root" ? rows.rootQueue : rows.childQueue;

const queuedIn = ({ rows, queue }: Pick<Claim, "rows" | "queue">): Row[] =>
  [...queueOf(rows, queue).values()].filter(
    ({ status }) => status === ExecutionRecordStatus.Queued,
  );

const keyOf = (queue: QueueKind, row: Row): string => levelKeyOf(levelOfRow(queue, row));

/** The pair whose fair claims `around` changes. */
function claiming(around: Around): WrongPair {
  return {
    Roots: class extends InMemoryRootExecutionQueueRepository {
      constructor(
        private readonly time: Pick<StoreClock, "now">,
        application: ApplicationContext,
        private readonly rows: InMemoryDatabase,
      ) {
        super(time, application, rows);
      }

      override claimNextQueued(
        eligibility?: RootClaimEligibility,
        codecs?: RootClaimCodecs,
        fairness?: QueueClaimFairness,
        refused?: readonly RefusedRoot[],
      ): Promise<QueuedRootExecution | undefined> {
        const run = () => super.claimNextQueued(eligibility, codecs, fairness, refused);
        if (fairness === undefined) return run();
        return around({ rows: this.rows, queue: "root", fairness, now: this.time.now() }, run);
      }
    },
    Children: class extends InMemoryChildExecutionQueueRepository {
      constructor(
        private readonly time: Clock,
        application: ApplicationContext,
        private readonly rows: InMemoryDatabase,
      ) {
        super(time, application, rows);
      }

      override claimFirstByStatusQueuedOrderByDepthDesc(
        eligibility?: ChildClaimEligibility,
        fairness?: QueueClaimFairness,
      ): Promise<QueuedChildExecution | undefined> {
        const run = () => super.claimFirstByStatusQueuedOrderByDepthDesc(eligibility, fairness);
        if (fairness === undefined) return run();
        return around({ rows: this.rows, queue: "child", fairness, now: this.time.now() }, run);
      }
    },
  };
}

/** `W` as `sharesOf` has it, of the rows queued in the whole queue and those of the level the claimed row was of. */
const summing = (
  sharesOf: (claim: Claim, level: readonly Row[], all: readonly Row[]) => number,
): WrongPair =>
  claiming(async (claim, run) => {
    const all = queuedIn(claim);
    const before = new Map(
      [...claim.rows.queueLevels].map(([key, level]) => [
        key,
        { ...level, tenants: new Map(level.tenants) },
      ]),
    );
    const row = await run();
    if (row?.fairCharge === undefined) return row;
    const key = keyOf(claim.queue, row);
    const { systemTime = 0, tenants } = before.get(key) ?? {};
    const after = claim.rows.queueLevels.get(key);
    const level = all.filter((one) => keyOf(claim.queue, one) === key);
    const start = virtualStartOf(tenants?.get(row.tenantId), systemTime);
    if (after !== undefined)
      claim.rows.queueLevels.set(key, {
        ...after,
        systemTime: advancedTime(systemTime, start, Math.max(1, sharesOf(claim, level, all))),
      });
    return row;
  });

const oldest = (row: Row, than: Row): boolean => row.queuedAt.getTime() < than.queuedAt.getTime();

/** The tenants' shares, each one's by the row no other of its rows `isBefore`. */
function sumOf(
  { fairness }: Claim,
  rows: readonly Row[],
  isBefore: (row: Row, than: Row) => boolean = oldest,
): number {
  const firsts = new Map<string, Row>();
  for (const row of rows) {
    const first = firsts.get(row.tenantId);
    if (first === undefined || isBefore(row, first)) firsts.set(row.tenantId, row);
  }
  return [...firsts.values()].reduce(
    (sum, { tenantWeight }) => sum + shareOf(fairness.strategy, tenantWeight),
    0,
  );
}

/** Whether the claim passes the tenant over: excluded, or at its cap. */
function isPassedOver({ rows, fairness, now }: Claim, tenantId: string): boolean {
  const { excludeTenantIds, maxConcurrentPerTenant = Infinity } = fairness;
  const active = activeRowsIn(rows, now, fairness).get(tenantId) ?? 0;
  return excludeTenantIds?.includes(tenantId) === true || active >= maxConcurrentPerTenant;
}

/** The greatest sum of each level so far, per backing store. */
const greatest = new WeakMap<InMemoryDatabase, Map<string, number>>();

/** Every level with something queued, made when it was never claimed from. */
function levelsIn(rows: InMemoryDatabase): [string, QueueLevelState][] {
  for (const queue of ["root", "child"] as const)
    for (const row of queuedIn({ rows, queue })) {
      const key = keyOf(queue, row);
      if (!rows.queueLevels.has(key))
        rows.queueLevels.set(key, { systemTime: 0, updatedAt: new Date(0), tenants: new Map() });
    }
  return [...rows.queueLevels];
}

/** Changes the levels around a give-back, from what was there before it. */
type GiveBackChange = (
  rows: InMemoryDatabase,
  was: { readonly key: string; readonly row: Row; readonly state: TenantQueueState | undefined },
) => void;

/** A pair whose claim put back changes `change`'s way what the right one leaves; `lost`'s, for a caller that came too late. */
function givingBack(change: GiveBackChange, lost: GiveBackChange = () => undefined): WrongPair {
  /** The levels as they are before the give-back, and what is changed after it. */
  const around = async (
    rows: InMemoryDatabase,
    at: { readonly queue: QueueKind; readonly rowKey: string },
    run: () => Promise<boolean>,
  ): Promise<boolean> => {
    const row = queueOf(rows, at.queue).get(at.rowKey);
    if (row?.status !== ExecutionRecordStatus.Running) return run();
    const key = keyOf(at.queue, row);
    const state = rows.queueLevels.get(key)?.tenants.get(row.tenantId);
    // callers at once all look before the first of them puts the claim back
    await Promise.resolve();
    const isBack = await run();
    (isBack ? change : lost)(rows, { key, row, state });
    return isBack;
  };
  return {
    Roots: class extends InMemoryRootExecutionQueueRepository {
      constructor(
        clock: Pick<StoreClock, "now">,
        application: ApplicationContext,
        private readonly rows: InMemoryDatabase,
      ) {
        super(clock, application, rows);
      }

      override requeueIfClaimed(tenantId: string, id: string, claimedAt: Date): Promise<boolean> {
        const at = { queue: "root", rowKey: treeKeyOf(tenantId, id) } as const;
        return around(this.rows, at, () => super.requeueIfClaimed(tenantId, id, claimedAt));
      }
    },
    Children: class extends InMemoryChildExecutionQueueRepository {
      constructor(
        clock: Clock,
        application: ApplicationContext,
        private readonly rows: InMemoryDatabase,
      ) {
        super(clock, application, rows);
      }

      override requeueIfClaimed(
        tenantId: string,
        id: string,
        ...claim: readonly [claimedAt: Date, queuedAt: Date]
      ): Promise<boolean> {
        const at = { queue: "child", rowKey: treeKeyOf(tenantId, id) } as const;
        return around(this.rows, at, () => super.requeueIfClaimed(tenantId, id, ...claim));
      }

      override saveIfAbsent(child: QueuedChildExecution): Promise<boolean> {
        const at = {
          queue: "child",
          rowKey: treeKeyOf(child.tenantId, child.executionId),
        } as const;
        return around(this.rows, at, () => super.saveIfAbsent(child));
      }
    },
  };
}

/** The wrong pairs, by what is wrong with each. */
export const WRONG_SHARES = {
  "leaves the tenants a claim passes over out of W": summing((claim, level) =>
    sumOf(
      claim,
      level.filter(({ tenantId }) => !isPassedOver(claim, tenantId)),
    ),
  ),
  "counts every depth in W": summing((claim, _level, all) => sumOf(claim, all)),
  "counts the tenants of both queues in W": summing((claim, level) =>
    sumOf(claim, [
      ...level,
      ...queuedIn({ rows: claim.rows, queue: claim.queue === "root" ? "child" : "root" }),
    ]),
  ),
  "counts rows in W, not tenants": summing(({ fairness }, level) =>
    level.reduce((sum, { tenantWeight }) => sum + shareOf(fairness.strategy, tenantWeight), 0),
  ),
  "counts tenants in W, not their weights": summing(
    (_claim, level) => new Set(level.map(({ tenantId }) => tenantId)).size,
  ),
  "takes the weight of a tenant's newest row for W": summing((claim, level) =>
    sumOf(claim, level, (row, than) => !oldest(row, than)),
  ),
  "leaves the claimed tenant out of W": summing((claim, level) => sumOf(claim, level) - 1),
  "keeps a sum W that a tenant never leaves": summing((claim, level) => {
    const sums = greatest.get(claim.rows) ?? new Map<string, number>();
    greatest.set(claim.rows, sums);
    const [row] = level;
    const key = row === undefined ? "" : keyOf(claim.queue, row);
    const sum = Math.max(sums.get(key) ?? 0, sumOf(claim, level));
    sums.set(key, sum);
    return sum;
  }),
  "keeps no virtual time for least-in-flight": claiming(async ({ rows, fairness }, run) => {
    const levels = [...rows.queueLevels].map(
      ([key, level]) => [key, { ...level, tenants: new Map(level.tenants) }] as const,
    );
    const row = await run();
    if (fairness.strategy !== QueueBalancingStrategy.TenantLeastInFlight) return row;
    rows.queueLevels.clear();
    for (const [key, level] of levels) rows.queueLevels.set(key, level);
    return row;
  }),
  "keeps one V for every level": claiming(({ rows }, run) => {
    const levels = levelsIn(rows);
    const systemTime = Math.max(0, ...levels.map(([, level]) => level.systemTime));
    for (const [key, level] of levels) rows.queueLevels.set(key, { ...level, systemTime });
    return run();
  }),
  "keeps one virtual time of a tenant for every level": claiming(({ rows }, run) => {
    const levels = levelsIn(rows).map(([, { tenants }]) => tenants);
    const latest = new Map<string, TenantQueueState>();
    for (const [tenantId, state] of levels.flatMap((tenants) => [...tenants]))
      if (state.virtualTime > (latest.get(tenantId)?.virtualTime ?? -1))
        latest.set(tenantId, state);
    for (const tenants of levels) for (const [id, state] of latest) tenants.set(id, state);
    return run();
  }),
  "moves V back with a claim put back": givingBack((rows, { key, row }) => {
    const level = rows.queueLevels.get(key);
    if (level !== undefined)
      rows.queueLevels.set(key, {
        ...level,
        systemTime: Math.max(0, level.systemTime - (row.fairCharge ?? 0)),
      });
  }),
  "gives nothing back for a claim put back": givingBack((rows, { key, row, state }) => {
    if (state !== undefined) rows.queueLevels.get(key)?.tenants.set(row.tenantId, state);
  }),
  "gives a claim back for a caller that lost it to another at once": givingBack(
    () => undefined,
    (rows, { key, row }) => {
      const tenants = rows.queueLevels.get(key)?.tenants;
      const state = tenants?.get(row.tenantId);
      if (state !== undefined)
        tenants?.set(row.tenantId, {
          ...state,
          virtualTime: state.virtualTime - (row.fairCharge ?? 0),
        });
    },
  ),
} as const satisfies Record<string, WrongPair>;
