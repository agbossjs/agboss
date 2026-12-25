import { BudgetScope } from "./budget.js";
import { counterKeyOf, type CostCounter } from "../infrastructure/cost-ledger.repository.js";
import {
  MAX_OUTBOUND_CALL_PAGE,
  OutboundCallStatus,
  type OutboundCallRecord,
  type OutboundCallRepository,
} from "../infrastructure/outbound-call.repository.js";
import type { ExecutionBudgetRecord } from "./budget-check.js";

/** The store reads needed to compute pending outbound-call price reservations (#1843). */
export type OutboundReservationStore = Pick<
  OutboundCallRepository,
  "findAllByTenantIdAndRootExecutionId" | "findAllByTenantIdAndStatus"
>;

/** One pending outbound call's declared price reservation (#1843). */
export interface ReservedCall {
  readonly usd: number;
  readonly counters: ReadonlySet<string>;
}

/** Records a pending call's declared price if finite and positive; ignores invalid/non-positive values. */
function addPending(into: Map<string, ReservedCall>, call: OutboundCallRecord): void {
  if (call.status !== OutboundCallStatus.Pending) return;
  const cost = call.cost;
  if (cost === undefined || !Number.isFinite(cost.usd) || cost.usd <= 0) return;
  if (into.has(call.idempotencyKey)) return;
  into.set(call.idempotencyKey, {
    usd: cost.usd,
    counters: new Set(cost.counters.map(counterKeyOf)),
  });
}

/** Reads every pending call of `tenantId` using keyset paging. */
async function tenantPendingCallsOf(
  store: OutboundReservationStore,
  tenantId: string,
): Promise<readonly OutboundCallRecord[]> {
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

const needsTenantScan = (records: readonly ExecutionBudgetRecord[]): boolean =>
  hasDollarCap(records, BudgetScope.Tenant) || hasDollarCap(records, BudgetScope.Application);

const executionRootToScan = (records: readonly ExecutionBudgetRecord[]): string | undefined =>
  hasDollarCap(records, BudgetScope.Execution)
    ? keyOfScope(records, BudgetScope.Execution)
    : undefined;

/**
 * Loads all stored pending outbound-call price reservations relevant to `records` (#1843):
 * deduplicated by `idempotencyKey`, never negative. What is stored decides, not memory.
 * Skips store reads for token-only budgets; scans the tenant's pending calls for both
 * `Tenant` and `Application` dollar caps (cross-tenant aggregation needs a new store method).
 */
export async function storedReservationsOf(
  store: OutboundReservationStore | undefined,
  records: readonly ExecutionBudgetRecord[],
  knownTenantId?: string,
): Promise<Map<string, ReservedCall>> {
  const reserved = new Map<string, ReservedCall>();
  const tenantId = knownTenantId ?? keyOfScope(records, BudgetScope.Tenant);
  if (store === undefined || records.length === 0 || tenantId === undefined) return reserved;
  if (needsTenantScan(records)) {
    for (const call of await tenantPendingCallsOf(store, tenantId)) addPending(reserved, call);
  } else {
    const rootId = executionRootToScan(records);
    if (rootId !== undefined) {
      for (const call of await store.findAllByTenantIdAndRootExecutionId(tenantId, rootId))
        addPending(reserved, call);
    }
  }
  return reserved;
}

/**
 * Sums the reserved USD for `counterKey` across stored and local reservations (#1843),
 * deduplicated by `idempotencyKey`, skipping `released`, and never negative.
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

/**
 * Holds a `BudgetMeter`'s stored, local, and released outbound-call price reservations (#1843).
 */
export class ReservationHold {
  #stored = new Map<string, ReservedCall>();
  readonly #local = new Map<string, ReservedCall>();
  readonly #released = new Set<string>();

  async load(
    store: OutboundReservationStore | undefined,
    records: readonly ExecutionBudgetRecord[],
    knownTenantId?: string,
  ): Promise<void> {
    this.#stored = await storedReservationsOf(store, records, knownTenantId);
    this.#released.clear();
  }

  hasActive(idempotencyKey: string): boolean {
    return (
      !this.#released.has(idempotencyKey) &&
      (this.#local.has(idempotencyKey) || this.#stored.has(idempotencyKey))
    );
  }

  holdLocal(idempotencyKey: string, costUsd: number, counters: readonly CostCounter[]): void {
    this.#released.delete(idempotencyKey);
    this.#local.set(idempotencyKey, {
      usd: costUsd,
      counters: new Set(counters.map(counterKeyOf)),
    });
  }

  release(idempotencyKey: string): void {
    this.#local.delete(idempotencyKey);
    this.#stored.delete(idempotencyKey);
    this.#released.add(idempotencyKey);
  }

  forCounter(counterKey: string): number {
    return reservedUsdFor(counterKey, this.#stored, this.#local, this.#released);
  }
}
