import { EXECUTION_LEASE } from "../app/lease-fence.js";
import { ExecutionRecordStatus } from "./execution-record-status.js";
import { treeKeyOf, type InMemoryDatabase } from "./in-memory-database.js";
import { compareText } from "./in-memory-erase.js";
import { byBytes } from "./text-order.js";
import type { ActiveTenantsPage } from "./wake-demand.js";
import { chargedIn, levelOfRow, startIn } from "./in-memory-queue-levels.js";
import { isParkedRoot } from "./root-queue-results.js";
import {
  ROOT_LEVEL,
  fairlyFirst,
  isLiveRow,
  fairlyRanked,
  keepsVirtualTime,
  mayClaimFairly,
  shareOf,
  type FairView,
  type QueueClaimFairness,
  type QueueKind,
} from "./tenant-fairness.js";

/** The in-memory queues' fair claim (#1616): the row it takes, the counts the cap reads and the shares of the tenants that wait. Synchronous, so atomic. */

/** What the count reads of a row of either queue. */
interface CountedRow {
  readonly tenantId: string;
  readonly executionId: string;
  readonly rootExecutionId?: string | undefined;
  readonly status: ExecutionRecordStatus;
  readonly claimedAt?: Date | undefined;
  readonly endedAt?: Date | undefined;
  readonly isWaiting?: boolean | undefined;
  readonly isShadowDryRun?: boolean | undefined;
}

/** Whether the lease of the row says someone moves it now; `undefined` when no lease row speaks of it. */
function isLeased(database: InMemoryDatabase, row: CountedRow, now: number): boolean | undefined {
  const stored = database.executionLeases.get(treeKeyOf(row.tenantId, row.executionId));
  return stored && !stored.released && stored.lease.expiresAt.getTime() > now;
}

/** Whether the row's tree is frozen by the framework's hold (#1458). */
const isHeld = (database: InMemoryDatabase, row: CountedRow): boolean =>
  database.treeFences.get(treeKeyOf(row.tenantId, row.rootExecutionId ?? row.executionId))?.hold !==
  undefined;

/** Whether nothing of the row runs, whoever holds its lease: it waits for its remote children, or is a parked root (#1890). */
const isResting = (row: CountedRow): boolean => row.isWaiting === true || isParkedRoot(row);

/**
 * Whether a row is at work now: moved under a live lease — a claimed one, or a paused one an answer resumed — and neither waiting for
 * its remote children nor in a held tree. A claim is at work before its worker took the lease, for a lease's length: one with no
 * lease after that is a dead worker's. `areLeasesElsewhere`: no lease row will ever say so, and a claimed row counts until it ends.
 */
function isAtWork(
  database: InMemoryDatabase,
  row: CountedRow,
  { now, areLeasesElsewhere }: { readonly now: number; readonly areLeasesElsewhere: boolean },
): boolean {
  if (isResting(row) || isHeld(database, row)) return false;
  const leased = isLeased(database, row, now);
  if (row.status === ExecutionRecordStatus.Paused) return leased === true;
  if (row.status !== ExecutionRecordStatus.Running) return false;
  if (leased === true || (leased === undefined && areLeasesElsewhere)) return true;
  return (row.claimedAt?.getTime() ?? 0) + EXECUTION_LEASE > now;
}

/** How many live rows (#1665: no shadow) of each tenant are at work in a single queue: returns non-zero counts only. */
export function activeRowsOfQueueIn(
  database: InMemoryDatabase,
  queue: ReadonlyMap<string, CountedRow>,
  now: Date,
  { areLeasesElsewhere = false }: Pick<QueueClaimFairness, "areLeasesElsewhere"> = {},
): Map<string, number> {
  const active = new Map<string, number>();
  const at = { now: now.getTime(), areLeasesElsewhere };
  for (const row of queue.values())
    if (isLiveRow(row) && isAtWork(database, row, at))
      active.set(row.tenantId, (active.get(row.tenantId) ?? 0) + 1);
  return active;
}

/** How many live rows (#1665: no shadow) of each tenant are at work in the root queue and the child queue together: read once per claim, never a counter. */
export function activeRowsIn(
  database: InMemoryDatabase,
  now: Date,
  options: Pick<QueueClaimFairness, "areLeasesElsewhere"> = {},
): ReadonlyMap<string, number> {
  const active = activeRowsOfQueueIn(database, database.rootQueue, now, options);
  const children = activeRowsOfQueueIn(database, database.childQueue, now, options);
  for (const [tenantId, count] of children)
    active.set(tenantId, (active.get(tenantId) ?? 0) + count);
  return active;
}

/** A queued row as the sum of the waiting tenants' shares reads it: the first of each tenant in the queue's own order gives its weight. */
interface WaitingRow {
  readonly tenantId: string;
  readonly tenantWeight?: number | undefined;
  readonly queuedAt: Date;
  readonly executionId: string;
  readonly isShadowDryRun?: boolean | undefined;
}

const baseOrder = (left: WaitingRow, right: WaitingRow): number =>
  left.queuedAt.getTime() - right.queuedAt.getTime() ||
  compareText(left.executionId, right.executionId);

/**
 * `W`: the shares of the tenants with a row of `rows`, a level's, queued, one each — also those the claim passes over (a cap, another
 * build's row).
 */
export function waitingShares(
  rows: Iterable<
    WaitingRow & { readonly status: ExecutionRecordStatus; readonly erased?: boolean | undefined }
  >,
  strategy: QueueClaimFairness["strategy"],
): number {
  const firsts = new Map<string, WaitingRow>();
  for (const row of rows) {
    if (row.status !== ExecutionRecordStatus.Queued || row.erased === true || !isLiveRow(row))
      continue;
    const first = firsts.get(row.tenantId);
    if (first === undefined || baseOrder(row, first) < 0) firsts.set(row.tenantId, row);
  }
  let sum = 0;
  for (const { tenantWeight } of firsts.values()) sum += shareOf(strategy, tenantWeight);
  return sum;
}

/** What a fair claim from `queue` at `now` reads of the database. */
function fairViewOf(
  database: InMemoryDatabase,
  queue: QueueKind,
  { fairness, now }: { readonly fairness: QueueClaimFairness; readonly now: Date },
): FairView {
  const active = activeRowsIn(database, now, fairness);
  const external = fairness.externalActiveByTenant;
  return {
    fairness,
    startOf: (tenantId, depth) => startIn(database, { queue, depth }, tenantId),
    activeOf: (tenantId) => {
      const ext = external?.get(tenantId) ?? 0;
      return (active.get(tenantId) ?? 0) + (Number.isFinite(ext) && ext > 0 ? ext : 0);
    },
  };
}

/** Whether a live row of `queued` belongs to a tenant with room under `fairness`: what a look yields to, or finds held back by a cap. */
export function anyUnderCap(
  database: InMemoryDatabase,
  queued: Iterable<{
    readonly tenantId: string;
    readonly isShadowDryRun?: boolean | undefined;
  }>,
  claim: { readonly fairness: QueueClaimFairness; readonly now: Date },
): boolean {
  // the order is not asked for, so either queue's view says it
  const view = fairViewOf(database, ROOT_LEVEL.queue, claim);
  for (const row of queued) if (isLiveRow(row) && mayClaimFairly(view, row.tenantId)) return true;
  return false;
}

/** A row of either queue as the fair claim reads it. */
type FairRow =
  Parameters<typeof waitingShares>[0] extends Iterable<infer TRow>
    ? TRow & { readonly depth?: number }
    : never;

/**
 * The row of `queued` — in the base order — a claim takes, with what its tenant was charged for it (`fairCharge`, given back when the
 * claim is): the first of them without a `fairness`, the one the strategy serves (and the cap and the exclusion allow) with one.
 * `undefined` when none may be claimed. A shadow (#1665) is what is left when no live row is: the first of them, free of charge.
 */
export function fairlyClaimed<T extends FairRow>(
  database: InMemoryDatabase,
  queued: readonly T[],
  claim: {
    readonly fairness: QueueClaimFairness | undefined;
    readonly now: Date;
    readonly queue: QueueKind;
    /** Every row of the queue claimed from. */
    readonly rows: Iterable<FairRow>;
  },
): (T & { readonly fairCharge?: number | undefined }) | undefined {
  const { fairness, now, queue, rows } = claim;
  const live = queued.filter(isLiveRow);
  const shadow = queued.find((row) => !isLiveRow(row));
  if (fairness === undefined) return live[0] ?? shadow;
  const depthOf = (row: FairRow): number => levelOfRow(queue, row).depth;
  const first = fairlyFirst(live, depthOf, fairViewOf(database, queue, { fairness, now }));
  if (first === undefined) return shadow;
  if (!keepsVirtualTime(fairness)) return first;
  const level = levelOfRow(queue, first);
  const waiting = waitingShares(
    [...rows].filter((row) => depthOf(row) === level.depth),
    fairness.strategy,
  );
  return { ...first, fairCharge: chargedIn(database, first, level, { fairness, now, waiting }) };
}

/** The children of `queued` — in the base order, the deepest first — that may run now, in their turns, at most `limit`: a read. */
export function fairlyListed<T extends FairRow & { readonly depth: number }>(
  database: InMemoryDatabase,
  queued: readonly T[],
  read: { readonly fairness: QueueClaimFairness; readonly now: Date; readonly limit: number },
): T[] {
  const view = fairViewOf(database, "child", read);
  return fairlyRanked(queued, (row) => row.depth, view, read.limit);
}

/** How many tenants have a live `Queued` or `Running` row in either queue: `agboss.cluster.queue.tenants_active`. */
export function activeTenantsIn(database: InMemoryDatabase): number {
  const tenants = new Set<string>();
  for (const queue of [database.rootQueue, database.childQueue])
    for (const row of queue.values())
      if (
        isLiveRow(row) &&
        (row.status === ExecutionRecordStatus.Queued ||
          row.status === ExecutionRecordStatus.Running)
      )
        tenants.add(row.tenantId);
  return tenants.size;
}

const isOpenLiveTenant = (row: CountedRow, after: string | undefined): boolean =>
  isLiveRow(row) &&
  (row.status === ExecutionRecordStatus.Queued || row.status === ExecutionRecordStatus.Running) &&
  (after === undefined || byBytes(row.tenantId, after) > 0);

/** Distinct tenants with a `Queued` or `Running` row in one queue, sorted deterministically and paged by cursor (#1616). */
export function activeTenantsPageIn(
  queue: ReadonlyMap<string, CountedRow>,
  page: { readonly limit: number; readonly after?: string | undefined },
): ActiveTenantsPage {
  if (!Number.isInteger(page.limit) || page.limit < 1) return { items: [] };
  const tenants = new Set<string>();
  for (const row of queue.values())
    if (isOpenLiveTenant(row, page.after)) tenants.add(row.tenantId);
  const sorted = [...tenants].sort(byBytes);
  const items = sorted.slice(0, page.limit);
  const last = items.at(-1);
  return sorted.length > page.limit &&
    // Stryker disable next-line ConditionalExpression: sorted.length > page.limit implies items is non-empty so last is defined
    last !== undefined
    ? { items, nextCursor: last }
    : { items };
}
