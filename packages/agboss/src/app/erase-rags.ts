import { RagScope } from "../rag/types.js";
import { canDeleteScope, deleteScopeOf } from "../rag/rag-source.js";
import {
  ErasureKind,
  type ErasureScope,
  type StoreErasure,
} from "../infrastructure/execution-erasure.js";
import { ErasureError } from "./erase-scope.js";

/**
 * What an erasure does to the knowledge bases (`@Rag`, #1471, ADR-0037): a `Tenant` source's passages go with
 * the tenant, an `Owner` source's with the owner or the tenant, a `Custom` source's with the tenant; a thread
 * reaches none, and `Shared` is never touched. A source that keeps passages for the selector and cannot delete
 * them refuses the request before anything changes.
 */

/** A knowledge base of the application, by its `@Rag` name. */
export interface RagTarget {
  readonly name: string;
  readonly scope: RagScope;
  readonly source: object;
}

/** The scope key to delete: `undefined` for a source the selector does not reach, `{}` for every scope of the tenant, `{ scopeId }` for one. */
function planOf(rag: RagTarget, scope: ErasureScope): { readonly scopeId?: string } | undefined {
  if (rag.scope === RagScope.Shared) return undefined;
  if (scope.kind === ErasureKind.Tenant)
    return rag.scope === RagScope.Tenant ? { scopeId: scope.tenantId } : {};
  if (scope.kind === ErasureKind.Owner && rag.scope === RagScope.Owner)
    return { scopeId: scope.ownerId };
  return undefined;
}

/** The sources the selector reaches; one that cannot delete fails the request. */
export function reachedRags(rags: readonly RagTarget[], scope: ErasureScope): readonly RagTarget[] {
  const reached = rags.filter((rag) => planOf(rag, scope) !== undefined);
  for (const rag of reached)
    if (!canDeleteScope(rag.source))
      throw new ErasureError(
        `the knowledge base ${rag.name} (${rag.source.constructor.name}) holds passages for this selector and cannot delete them: it has no deleteScope`,
      );
  return reached;
}

/** The sources whose passages a selector cannot reach by its key (a `Custom` scope for an owner or a thread): named in the report. */
export const notReachedRags = (
  rags: readonly RagTarget[],
  scope: ErasureScope,
): readonly string[] =>
  rags
    .filter(
      (rag) =>
        scope.kind !== ErasureKind.Tenant &&
        (rag.scope === RagScope.Custom ||
          (rag.scope === RagScope.Owner && scope.kind === ErasureKind.Thread)),
    )
    .map((rag) => rag.name);

/** One source's passages deleted for the selector. */
export async function erasedRag(rag: RagTarget, scope: ErasureScope): Promise<StoreErasure> {
  const plan = planOf(rag, scope);
  const removed =
    plan === undefined
      ? 0
      : await deleteScopeOf(rag.source, { tenantId: scope.tenantId, scope: rag.scope, ...plan });
  return { erased: { [rag.name]: removed }, tombstoned: {}, cleared: {}, notSelected: [] };
}
