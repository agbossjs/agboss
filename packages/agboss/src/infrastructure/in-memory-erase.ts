import {
  ErasureKind,
  type ErasureScope,
  type ErasureTarget,
  type StoreErasure,
} from "./execution-erasure.js";
import type { A2ATaskRecord } from "./a2a-task.repository.js";
import type { OutboundCallRecord } from "./outbound-call-record.js";
import { treeOfKey, type InMemoryDatabase } from "./in-memory-database.js";

/**
 * The erasure of the in-memory stores that keep their rows in the instance's `InMemoryDatabase` (#1471,
 * ADR-0037): one synchronous step each, so each is atomic. The trees and threads an owner or a thread
 * reaches are the keys of the tree-fence rows, which an erasure keeps.
 */

/** What identifies a row for a scope. */
export interface RowKeys {
  readonly tenantId: string;
  readonly ownerId?: string | undefined;
  readonly threadId?: string | undefined;
  readonly rootExecutionId?: string | undefined;
}

/** A way to ask whether a row is in the scope, by the finest key the row has. */
export type InScope = (row: RowKeys) => boolean;

/** Orders two texts by their code units, as a SQL `ORDER BY` does: the order the stores page by. */
export const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** The roots and threads of the scope's trees. */
function reachedBy(database: InMemoryDatabase, scope: ErasureScope) {
  const roots = new Set<string>();
  const threads = new Set<string>();
  if (scope.kind === ErasureKind.Tenant) return { roots, threads };
  for (const [key, fence] of database.treeFences) {
    const { tenantId, rootExecutionId: root } = treeOfKey(key);
    const isIn =
      tenantId === scope.tenantId &&
      (scope.kind === ErasureKind.Owner
        ? fence.ownerId === scope.ownerId
        : fence.threadId === scope.threadId);
    if (!isIn) continue;
    roots.add(root);
    if (fence.threadId !== undefined) threads.add(fence.threadId);
  }
  return { roots, threads };
}

/** The roots, threads and executions of the scope's trees, as lists: what a store whose file has no fence rows selects by. */
export function scopeKeysOf(
  database: InMemoryDatabase,
  scope: ErasureScope,
): { readonly roots: string[]; readonly threads: string[]; readonly executions: string[] } {
  const { roots, threads } = reachedBy(database, scope);
  if (scope.kind === ErasureKind.Thread) threads.add(scope.threadId);
  const executions = [
    ...roots,
    ...[...database.executionIds].flatMap(([id, root]) => (roots.has(root) ? [id] : [])),
  ];
  return { roots: [...roots], threads: [...threads], executions: [...new Set(executions)] };
}

/** `row` is in the scope when its tenant is, and — below a tenant — one of its keys is the scope's or a tree's of it. */
export function inScopeOf(database: InMemoryDatabase, scope: ErasureScope): InScope {
  const { roots, threads } = reachedBy(database, scope);
  return (row) => {
    if (row.tenantId !== scope.tenantId) return false;
    if (scope.kind === ErasureKind.Tenant) return true;
    const isTreeOf = [...roots].some((root) => root === row.rootExecutionId);
    if (scope.kind === ErasureKind.Owner)
      return (
        row.ownerId === scope.ownerId ||
        isTreeOf ||
        [...threads].some((one) => one === row.threadId)
      );
    return row.threadId === scope.threadId || isTreeOf;
  };
}

const none = (): StoreErasure => ({ erased: {}, tombstoned: {}, cleared: {}, notSelected: [] });

/** Deletes the entries of `map` whose row `isGone` says goes; how many. */
function deletedWhere<K, V>(map: Map<K, V>, isGone: (key: K, row: V) => boolean): number {
  let count = 0;
  for (const [key, row] of [...map])
    if (isGone(key, row)) {
      map.delete(key);
      count += 1;
    }
  return count;
}

/** Deletes the entries of `map` whose row is in scope; how many. */
function deleted<K, V>(map: Map<K, V>, keysOf: (key: K, row: V) => RowKeys, isIn: InScope): number {
  return deletedWhere(map, (key, row) => isIn(keysOf(key, row)));
}

/** The tree keys. */
export function erasedExecutionTrees(
  database: InMemoryDatabase,
  scope: ErasureScope,
): StoreErasure {
  const isIn = inScopeOf(database, scope);
  const erased = deleted(database.executionTrees, (key) => treeOfKey(key), isIn);
  return { ...none(), erased: { execution_tree_keys: erased } };
}

/** The execution history. */
export function erasedHistory(database: InMemoryDatabase, scope: ErasureScope): StoreErasure {
  // a tenant's erasure takes the rewrites of its actors with it (an owner's or a thread's leaves them: they still protect)
  if (scope.kind === ErasureKind.Tenant) database.actors.forgetTenant(scope.tenantId);
  const isIn = inScopeOf(database, scope);
  const erased = deleted(database.executionHistory, (_key, row) => row, isIn);
  return { ...none(), erased: { execution_history: erased } };
}

/** The execution streams (#1613): a head and its events go together, so the two counts are the one. */
export function erasedExecutionStreams(
  database: InMemoryDatabase,
  scope: ErasureScope,
): StoreErasure {
  const isIn = inScopeOf(database, scope);
  const gone = [...database.executionStreams].filter(([, stream]) => isIn(stream.key));
  for (const [key] of gone) {
    database.executionStreams.delete(key);
    // a reader waiting on the tree learns it was erased: its next read is refused
    for (const wake of database.executionStreamWatchers.get(key) ?? []) wake();
  }
  const events = gone.reduce((sum, [, stream]) => sum + stream.events.length, 0);
  return {
    ...none(),
    erased: { execution_stream_heads: gone.length, execution_stream_events: events },
  };
}

/** The queued children. */
export function erasedChildQueue(database: InMemoryDatabase, scope: ErasureScope): StoreErasure {
  const isIn = inScopeOf(database, scope);
  return {
    ...none(),
    erased: { child_execution_queue: deleted(database.childQueue, (_key, row) => row, isIn) },
  };
}

/** The mesh requests: tenant-keyed, so a tenant erasure reaches them and an owner's or a thread's does not. */
export function erasedMeshRequests(database: InMemoryDatabase, scope: ErasureScope): StoreErasure {
  if (scope.kind !== ErasureKind.Tenant) return { ...none(), notSelected: ["mesh_requests"] };
  const isIn = inScopeOf(database, scope);
  return {
    ...none(),
    erased: { mesh_requests: deleted(database.meshRequests, (_key, row) => row, isIn) },
  };
}

/** The A2A tasks and their messages: by owner, by the thread (the task's context) and the task's id; a message also with its task. */
export function erasedA2aTasks(database: InMemoryDatabase, scope: ErasureScope): StoreErasure {
  const isIn = inScopeOf(database, scope);
  const taskIsIn = (row: A2ATaskRecord): boolean =>
    isIn({
      tenantId: row.tenantId,
      ownerId: row.ownerId,
      threadId: row.contextId,
      rootExecutionId: row.taskId,
    });
  // read before the tasks go: a thread's erasure reaches a message only through its task
  const goneTasks = new Set(
    [...database.a2aTasks.values()]
      .filter(taskIsIn)
      .map((row) => JSON.stringify([row.tenantId, row.taskId])),
  );
  const messages = deletedWhere(
    database.a2aMessages,
    (_key, row) =>
      isIn({ tenantId: row.tenantId, ownerId: row.ownerId }) ||
      goneTasks.has(JSON.stringify([row.tenantId, row.taskId])),
  );
  const tasks = deletedWhere(database.a2aTasks, (_key, row) => taskIsIn(row));
  return { ...none(), erased: { a2a_tasks: tasks, a2a_messages: messages } };
}

/** The direct A2A messages. */
export function erasedA2aDirectMessages(
  database: InMemoryDatabase,
  scope: ErasureScope,
): StoreErasure {
  const isIn = inScopeOf(database, scope);
  const erased = deleted(
    database.a2aDirectMessages,
    (_key, row) => ({ tenantId: row.tenantId, ownerId: row.ownerId, threadId: row.contextId }),
    isIn,
  );
  return { ...none(), erased: { a2a_direct_messages: erased } };
}

/** The reflection rollups (by tenant) and their anomaly samples (by tenant, owner, thread and root). */
export function erasedReflection(database: InMemoryDatabase, scope: ErasureScope): StoreErasure {
  const isIn = inScopeOf(database, scope);
  const rollups = deleted(
    database.reflectionBuckets,
    (_key, row) => ({ tenantId: row.tenantId }),
    isIn,
  );
  const anomalies = deleted(
    database.reflectionAnomalies,
    (_key, row) => ({
      tenantId: row.tenantId,
      ownerId: row.ownerId,
      threadId: row.threadId,
      rootExecutionId: row.executionId,
    }),
    isIn,
  );
  return {
    ...none(),
    erased: { agboss_reflection_rollups: rollups, agboss_reflection_anomalies: anomalies },
  };
}

/** The fenced effects' results: the keys stay, the payload goes. */
export function tombstonedFencedEffects(
  database: InMemoryDatabase,
  scope: ErasureScope,
): StoreErasure {
  const isIn = inScopeOf(database, scope);
  let count = 0;
  for (const [key, row] of [...database.fencedEffectResults])
    if (isIn(row) && row.isErased !== true) {
      database.fencedEffectResults.set(key, { ...row, result: null, isErased: true });
      count += 1;
    }
  return { ...none(), tombstoned: { fenced_effect_results: count } };
}

/** The record without its result. */
const withoutResult = (record: OutboundCallRecord): OutboundCallRecord => {
  const copy = { ...record };
  Reflect.deleteProperty(copy, "result");
  return copy;
};

/** The outbound calls: the key and the mark stay, the request, the result and the failure's text go. */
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
    database.outboundCalls.set(row, {
      ...withoutResult(record),
      request: "",
      ...(record.failure === undefined ? {} : { failure: { ...record.failure, message: "" } }),
    });
    database.outboundCallScopes.set(row, { ...scoped, isErased: true });
    count += 1;
  }
  return { ...none(), tombstoned: { outbound_calls: count } };
}

/** A store's `eraseData` over the instance's database: `erase` for the target's scope, one synchronous step. */
export const erasing =
  (
    database: () => InMemoryDatabase,
    erase: (database: InMemoryDatabase, scope: ErasureScope) => StoreErasure,
  ) =>
  (target: ErasureTarget): Promise<StoreErasure> =>
    Promise.resolve(erase(database(), target.scope));
