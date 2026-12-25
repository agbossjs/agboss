import type { ErasureScope, StoreErasure } from "./execution-erasure.js";
import type { InMemoryDatabase } from "./in-memory-database.js";
import { inScopeOf } from "./in-memory-erase.js";
import { erasedCallOf } from "./in-memory-outbound-call-rows.js";

/** The erasure of the two in-memory effect stores (#1471): the keys and the marks stay, what they carry goes. */

const tombstones = (collection: string, count: number): StoreErasure => ({
  erased: {},
  tombstoned: { [collection]: count },
  cleared: {},
  notSelected: [],
});

/** The fenced effects' results: the keys stay, the payload goes. */
export function tombstonedFencedEffects(
  database: InMemoryDatabase,
  scope: ErasureScope,
): StoreErasure {
  const isIn = inScopeOf(database, scope);
  let count = 0;
  for (const [key, row] of [...database.fencedEffectResults])
    if (isIn(row) && row.isErased !== true) {
      database.fencedEffectResults.set(key, {
        ...row,
        result: null,
        isErased: true,
        reliedBy: undefined,
      });
      count += 1;
    }
  return tombstones("fenced_effect_results", count);
}

/** The outbound calls: the key and the mark stay, the request, the result, the failure's text and a settlement's person go. */
export function tombstonedOutboundCalls(
  database: InMemoryDatabase,
  scope: ErasureScope,
): StoreErasure {
  const isIn = inScopeOf(database, scope);
  let count = 0;
  for (const [row, record] of [...database.outboundCalls]) {
    const scoped = database.outboundCallScopes.get(row);
    if (scoped?.isErased === true) continue;
    if (!isIn({ tenantId: record.tenantId, rootExecutionId: record.rootExecutionId, ...scoped }))
      continue;
    const erased = { ...erasedCallOf(record), reliedBy: undefined };
    Reflect.deleteProperty(erased, "cost");
    database.outboundCalls.set(row, erased);
    database.outboundCallScopes.set(row, { ...scoped, isErased: true });
    count += 1;
  }
  return tombstones("outbound_calls", count);
}
