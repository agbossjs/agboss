import { BudgetScope } from "./budget.js";
import { counterKeyOf, type CostCounter } from "../infrastructure/cost-ledger.repository.js";
import {
  MAX_OUTBOUND_CALL_PAGE,
  OutboundCallStatus,
  type OutboundCallCost,
  type OutboundCallRecord,
  type OutboundCallRepository,
} from "../infrastructure/outbound-call.repository.js";
import { counterOf, type ExecutionBudgetRecord } from "./budget-check.js";

/** The store reads needed to compute pending outbound-call price reservations (#1843). */
export type OutboundReservationStore = Pick<
  OutboundCallRepository,
  "findAllByTenantIdAndRootExecutionId" | "findAllByTenantIdAndStatus" | "findAllPendingByCounters"
>;

/** One pending outbound call's declared price reservation (#1843). */
export interface ReservedCall {
  readonly usd: number;
  readonly counters: ReadonlySet<string>;
}

/** Current tenant keeps raw `idempotencyKey` (matches local holds); other tenants are tagged so identical keys never collide. */
const entryKeyOf = (currentTenantId: string, tenantId: string, idempotencyKey: string): string =>
  tenantId === currentTenantId
    ? idempotencyKey
    : `\u0000${JSON.stringify([tenantId, idempotencyKey])}`;

/** Records a call's declared price if finite and positive; deduplicates by tenant + idempotencyKey. */
function addCost(
  into: Map<string, ReservedCall>,
  currentTenantId: string,
  call: {
    readonly tenantId: string;
    readonly idempotencyKey: string;
    readonly cost?: OutboundCallCost | undefined;
  },
): void {
  const cost = call.cost;
  if (cost === undefined || !Number.isFinite(cost.usd) || cost.usd <= 0) return;
  const key = entryKeyOf(currentTenantId, call.tenantId, call.idempotencyKey);
  if (into.has(key)) return;
  into.set(key, {
    usd: cost.usd,
    counters: new Set(cost.counters.map(counterKeyOf)),
  });
}

function addPending(
  into: Map<string, ReservedCall>,
  currentTenantId: string,
  call: OutboundCallRecord,
): void {
  if (call.status !== OutboundCallStatus.Pending) return;
  addCost(into, currentTenantId, call);
}

/** Reads every pending call of `tenantId` using keyset paging. */
async function tenantPendingCallsOf(
  store: OutboundReservationStore,
  tenantId: string,
): Promise<readonly OutboundCallRecord[]> {
  // Stryker disable next-line ArrayDeclaration: a stray string has no status matching OutboundCallStatus.Pending, so addPending ignores it
  const calls: OutboundCallRecord[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await store.findAllByTenantIdAndStatus({
      tenantId,
      status: OutboundCallStatus.Pending,
      limit: MAX_OUTBOUND_CALL_PAGE,
      ...(cursor === undefined ? {} : { cursor }),
    });
    calls.push(...page.items);
    if (page.nextCursor === undefined || page.items.length === 0) break;
    cursor = page.nextCursor;
  }
  return calls;
}

const keyOfScope = (
  records: readonly ExecutionBudgetRecord[],
  scope: BudgetScope,
): string | undefined => records.find((record) => record.scope === scope)?.key;

const hasDollarCap = (records: readonly ExecutionBudgetRecord[], scope: BudgetScope): boolean =>
  records.some((record) => record.scope === scope && record.maxSpend !== undefined);

const executionRootToScan = (records: readonly ExecutionBudgetRecord[]): string | undefined =>
  hasDollarCap(records, BudgetScope.Execution)
    ? keyOfScope(records, BudgetScope.Execution)
    : undefined;

function applicationCountersOf(
  records: readonly ExecutionBudgetRecord[],
  now: Date,
): readonly CostCounter[] {
  const byKey = new Map<string, CostCounter>();
  for (const record of records) {
    if (record.scope !== BudgetScope.Application || record.maxSpend === undefined) continue;
    const counter = counterOf(record, now);
    byKey.set(counterKeyOf(counter), counter);
  }
  return [...byKey.values()];
}

async function loadOwnReservations(
  store: OutboundReservationStore,
  tenantId: string,
  records: readonly ExecutionBudgetRecord[],
  reserved: Map<string, ReservedCall>,
): Promise<void> {
  if (hasDollarCap(records, BudgetScope.Tenant)) {
    for (const call of await tenantPendingCallsOf(store, tenantId))
      addPending(reserved, tenantId, call);
    return;
  }
  const rootId = executionRootToScan(records);
  if (rootId === undefined) return;
  for (const call of await store.findAllByTenantIdAndRootExecutionId(tenantId, rootId))
    addPending(reserved, tenantId, call);
}

/**
 * Loads all stored pending outbound-call price reservations relevant to `records` (#1843).
 * Skips store reads for token-only budgets. For an `Application` dollar cap, reads
 * `findAllPendingByCounters` across all tenants and skips the tenant scan unless a `Tenant`
 * dollar cap also requires it. Current tenant entries keep raw `idempotencyKey` to dedupe with
 * local holds; other tenants' entries are tagged so identical keys never collide.
 */
export async function storedReservationsOf(
  store: OutboundReservationStore | undefined,
  records: readonly ExecutionBudgetRecord[],
  knownTenantId: string | undefined,
  now: Date,
): Promise<Map<string, ReservedCall>> {
  const reserved = new Map<string, ReservedCall>();
  const tenantId = knownTenantId ?? keyOfScope(records, BudgetScope.Tenant);
  if (store === undefined || tenantId === undefined) return reserved;
  await loadOwnReservations(store, tenantId, records, reserved);
  const appCounters = applicationCountersOf(records, now);
  if (appCounters.length > 0) {
    for (const call of await store.findAllPendingByCounters(appCounters))
      addCost(reserved, tenantId, call);
  }
  return reserved;
}

/**
 * Sums the reserved USD for `counterKey` across stored and local reservations (#1843),
 * deduplicated by key, skipping `released`, and never negative.
 */
export function reservedUsdFor(
  counterKey: string,
  stored: ReadonlyMap<string, ReservedCall>,
  local: ReadonlyMap<string, ReservedCall>,
  released: ReadonlySet<string>,
): number {
  let total = 0;
  const seen = new Set<string>();
  for (const map of [stored, local]) {
    for (const [id, entry] of map) {
      if (released.has(id) || seen.has(id) || !entry.counters.has(counterKey)) continue;
      if (!Number.isFinite(entry.usd) || entry.usd <= 0) continue;
      seen.add(id);
      total += entry.usd;
    }
  }
  return Math.max(0, total);
}

/** Sums reserved USD per counter key from a single stored map. */
export function reservedByCounterOf(
  reserved: ReadonlyMap<string, ReservedCall>,
): ReadonlyMap<string, number> {
  const totals = new Map<string, number>();
  for (const entry of reserved.values()) {
    for (const key of entry.counters) totals.set(key, (totals.get(key) ?? 0) + entry.usd);
  }
  return totals;
}

/** Helper to read one counter's key string without exposing the map details. */
export const reservationCounterKey = (counter: CostCounter): string => counterKeyOf(counter);

const EMPTY_RELEASED: ReadonlySet<string> = new Set();

/**
 * Holds a `BudgetMeter`'s stored and local outbound-call price reservations (#1843).
 */
export class ReservationHold {
  #stored = new Map<string, ReservedCall>();
  readonly #local = new Map<string, ReservedCall>();

  async load(
    store: OutboundReservationStore | undefined,
    records: readonly ExecutionBudgetRecord[],
    knownTenantId: string | undefined,
    now: Date,
  ): Promise<void> {
    this.#stored = await storedReservationsOf(store, records, knownTenantId, now);
  }

  hasActive(idempotencyKey: string): boolean {
    return this.#local.has(idempotencyKey) || this.#stored.has(idempotencyKey);
  }

  holdLocal(idempotencyKey: string, costUsd: number, counters: readonly CostCounter[]): void {
    this.#local.set(idempotencyKey, {
      usd: costUsd,
      counters: new Set(counters.map(counterKeyOf)),
    });
  }

  release(idempotencyKey: string): void {
    this.#local.delete(idempotencyKey);
    this.#stored.delete(idempotencyKey);
  }

  forCounter(counterKey: string): number {
    return reservedUsdFor(counterKey, this.#stored, this.#local, EMPTY_RELEASED);
  }
}
