import { anonymisingMap } from "../core/actors/actor-guard.js";
import { ActorShape, actorIdsOf, rewrittenActors } from "../core/actors/actor-shapes.js";
import { counterKeyOf, type CostCounter } from "./cost-ledger.repository.js";
import type { ActorAnonymisation } from "./execution-erasure.js";
import type { InMemoryDatabase } from "./in-memory-database.js";
import { pendingFrom, settledOf } from "./outbound-call-changes.js";
import type {
  OutboundCallRecord,
  OutboundCallSettling,
  PendingCallCost,
  StalePendingCalls,
} from "./outbound-call-record.js";
import { OutboundCallStatus } from "./outbound-call-status.js";

/** What reads and ends a call outside its lease, in an in-memory database: each one synchronous step. */

/** The calls whose data was not erased, with their rows. */
const kept = (database: InMemoryDatabase) =>
  [...database.outboundCalls]
    .filter(([row]) => database.outboundCallScopes.get(row)?.isErased !== true)
    .map(([row, record]) => ({ row, record }));

/** The tenant's calls sent with `idempotencyKey`, and their rows: a pending one first, then the last. */
export const inMemorySentWith = (
  database: InMemoryDatabase,
  tenantId: string,
  idempotencyKey: string,
): readonly { readonly row: string; readonly record: OutboundCallRecord }[] => {
  const sent = kept(database)
    .filter(
      ({ record }) => record.tenantId === tenantId && record.idempotencyKey === idempotencyKey,
    )
    .reverse();
  const isPending = ({ record }: { readonly record: OutboundCallRecord }) =>
    record.status === OutboundCallStatus.Pending;
  return [...sent.filter(isPending), ...sent.filter((call) => !isPending(call))];
};

/** The call ended as `settling` says, while it is as its caller read it. */
export function inMemorySettled(
  database: InMemoryDatabase,
  settling: OutboundCallSettling,
  endedAt: string,
): boolean {
  const [found] = inMemorySentWith(database, settling.tenantId, settling.idempotencyKey).flatMap(
    ({ row, record }) => {
      const settled = settledOf(record, settling, endedAt);
      return settled === undefined ? [] : [{ row, settled }];
    },
  );
  if (found === undefined) return false;
  // an operator who was anonymised never comes back under their id (#1471)
  const record = database.actors.guard.value(
    settling.tenantId,
    ActorShape.OutboundCall,
    found.settled,
  );
  database.outboundCalls.set(found.row, structuredClone(record));
  database.outboundCallExpiries.set(found.row, settling.expiresAt?.getTime() ?? null);
  return true;
}

/** The pending calls whose current attempt started before `before`: how many, and the oldest. */
export function inMemoryPendingSince(database: InMemoryDatabase, before: Date): StalePendingCalls {
  const from = before.toISOString();
  const stale = kept(database)
    .map(({ record }) => record)
    .filter((call) => call.status === OutboundCallStatus.Pending && pendingFrom(call) < from)
    .sort((left, right) => pendingFrom(left).localeCompare(pendingFrom(right)));
  const [oldest] = stale;
  return {
    count: stale.length,
    ...(oldest === undefined ? {} : { oldest: structuredClone(oldest) }),
  };
}

/** Every pending, not erased call of every tenant matching at least one counter in `counters` (#1843). */
export function inMemoryPendingByCounters(
  database: InMemoryDatabase,
  counters: readonly CostCounter[],
): readonly PendingCallCost[] {
  if (counters.length === 0) return [];
  const wanted = new Set(counters.map(counterKeyOf));
  const matches: PendingCallCost[] = [];
  for (const { record } of kept(database)) {
    if (record.status !== OutboundCallStatus.Pending || record.cost === undefined) continue;
    if (!record.cost.counters.some((counter) => wanted.has(counterKeyOf(counter)))) continue;
    matches.push({
      tenantId: record.tenantId,
      idempotencyKey: record.idempotencyKey,
      cost: structuredClone(record.cost),
    });
  }
  return matches;
}

/** Replaces an operator in the settlements of the tenant's calls (#1471): scanned, nothing indexes them. */
export function inMemoryCallsAnonymised(
  database: InMemoryDatabase,
  { tenantId, actorId, keyring, rewrite }: ActorAnonymisation,
): Readonly<Record<string, number>> {
  database.actors.record(tenantId, keyring.rewritesOf(tenantId, actorId, rewrite));
  const map = anonymisingMap(keyring, tenantId, { id: actorId, ...rewrite });
  let changed = 0;
  for (const [row, call] of database.outboundCalls) {
    // Stryker disable next-line ArrayDeclaration: equivalent: no operator is named by the text the mutant puts there, nor by any other that no actor has
    const named = call.tenantId === tenantId ? actorIdsOf(ActorShape.OutboundCall, call) : [];
    if (!named.includes(actorId) && !named.includes(rewrite.pseudonym)) continue;
    const next = rewrittenActors(ActorShape.OutboundCall, call, map) as OutboundCallRecord;
    database.outboundCalls.set(row, next);
    if (named.includes(actorId)) changed += 1;
  }
  return { outbound_calls: changed };
}
