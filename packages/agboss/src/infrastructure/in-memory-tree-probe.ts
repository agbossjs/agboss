import type { RowKeys } from "./in-memory-erase.js";
import { threadOfStatusKey, treeOfKey, type InMemoryDatabase } from "./in-memory-database.js";
import { isCallEmptied } from "./in-memory-outbound-call-rows.js";
import type { OutboundCallRecord } from "./outbound-call-record.js";
import type { ProbedTree } from "./tree-data-probe.js";

/**
 * The tree-data probe of the in-memory stores (#1689): the rows each store's erasure acts on, by the same keys it selects
 * them by (`RowKeys`, the in-memory form of its data map's `Tenant`, `Root`, `Execution` and `Thread` keys). A row is data of
 * the tree when it is of the tree's tenant and its root is the tree's, its execution one of the tree's, or (asked with a
 * thread) its thread the one asked.
 */

/** What a store's row is selected by: its erasure's keys, and the execution it belongs to when it names one. */
export interface ProbedRow extends RowKeys {
  readonly executionId?: string | undefined;
}

/** Whether `row` is data of `tree`. */
export function isRowOf(row: ProbedRow, tree: ProbedTree): boolean {
  if (row.tenantId !== tree.tenantId) return false;
  const executions = [tree.rootExecutionId, ...tree.executionIds];
  return (
    row.rootExecutionId === tree.rootExecutionId ||
    executions.some((id) => id === row.executionId) ||
    (tree.threadId !== undefined && row.threadId === tree.threadId)
  );
}

/** A store's `holdsDataOf` over the instance's database: whether any row `rowsOf` lists is data of the tree. */
export const inMemoryProbing =
  (database: () => InMemoryDatabase, rowsOf: (database: InMemoryDatabase) => Iterable<ProbedRow>) =>
  (tree: ProbedTree): Promise<boolean> => {
    for (const row of rowsOf(database())) if (isRowOf(row, tree)) return Promise.resolve(true);
    return Promise.resolve(false);
  };

/** The answer of a store whose rows an erasure keeps as they are (`ErasureAction.Keep`, the audit log): no tree's data. */
export const holdsNoTreeData = (): Promise<boolean> => Promise.resolve(false);

/** The tree keys (`execution_tree_keys`). */
export const executionTreeRows = (database: InMemoryDatabase): Iterable<ProbedRow> =>
  [...database.executionTrees.keys()].map((key) => treeOfKey(key));

/** The kept executions (`execution_history`): by their thread and their execution. */
export const historyRows = (database: InMemoryDatabase): Iterable<ProbedRow> =>
  [...database.executionHistory.values()].map((row) => ({
    tenantId: row.tenantId,
    threadId: row.threadId,
    rootExecutionId: row.rootExecutionId,
    executionId: row.executionId,
  }));

/** The execution streams (#1613): by their tree. */
export const streamRows = (database: InMemoryDatabase): Iterable<ProbedRow> =>
  [...database.executionStreams.values()].map((stream) => stream.key);

/** The queued children: by their tree. */
export const childQueueRows = (database: InMemoryDatabase): Iterable<ProbedRow> => [
  ...database.childQueue.values(),
];

/** The A2A tasks (the task's id is its tree's root, its context its thread); their messages hang on them or on an owner. */
export const a2aTaskRows = (database: InMemoryDatabase): Iterable<ProbedRow> =>
  [...database.a2aTasks.values()].map((row) => ({
    tenantId: row.tenantId,
    ownerId: row.ownerId,
    threadId: row.contextId,
    rootExecutionId: row.taskId,
  }));

/** The direct A2A messages: by their owner and their thread (the context). */
export const directMessageRows = (database: InMemoryDatabase): Iterable<ProbedRow> =>
  [...database.a2aDirectMessages.values()].map((row) => ({
    tenantId: row.tenantId,
    ownerId: row.ownerId,
    threadId: row.contextId,
  }));

/** The fenced effects' results, tombstoned ones included: the key stays until its expiry. */
export const fencedEffectRows = (database: InMemoryDatabase): Iterable<ProbedRow> => [
  ...database.fencedEffectResults.values(),
];

/** Whether a call is an emptied marked row kept only for its undo mark (#1621), not erased data left behind. */
const isEmptiedMarkedCall = (
  database: InMemoryDatabase,
  row: string,
  record: OutboundCallRecord,
): boolean =>
  database.outboundCallScopes.get(row)?.isErased !== true &&
  record.undoState !== undefined &&
  !database.outboundCallExpiries.has(row) &&
  isCallEmptied(record);

/** The outbound calls, tombstoned ones included (emptied marked calls hold no data): by their tree and the owner and thread their scope names. */
export const outboundCallRows = (database: InMemoryDatabase): Iterable<ProbedRow> =>
  [...database.outboundCalls].flatMap(([row, record]) =>
    isEmptiedMarkedCall(database, row, record)
      ? []
      : [
          {
            tenantId: record.tenantId,
            rootExecutionId: record.rootExecutionId,
            ...database.outboundCallScopes.get(row),
          },
        ],
  );

/** The thread status history (`thread_status_transitions`): by its thread. */
export const statusHistoryRows = (database: InMemoryDatabase): Iterable<ProbedRow> =>
  [...database.statusTransitions.keys()].map((key) => threadOfStatusKey(key));

/** The queued roots (#1614), tombstoned ones included: the row's execution is its tree's root. */
export const rootQueueRows = (database: InMemoryDatabase): Iterable<ProbedRow> =>
  [...database.rootQueue.values()].map((row) => ({ ...row, rootExecutionId: row.executionId }));

/** The sticky pins of the experiments (#1665): by their owner and their thread. */
export const experimentPinRows = (database: InMemoryDatabase): Iterable<ProbedRow> => [
  ...database.experimentPins.values(),
];

/** The reflection store's rows of a tree (#1664): the samples, the scores and the runs it counted; its buckets name no tree. */
export const reflectionRows = (database: InMemoryDatabase): Iterable<ProbedRow> => [
  ...[...database.reflectionAnomalies.values()].map((row) => ({
    tenantId: row.tenantId,
    threadId: row.threadId,
    rootExecutionId: row.executionId,
  })),
  ...database.reflectionScores.values(),
  ...database.reflectionCountedRuns.values(),
];

/** The slots that fired (#1615): by the tree each one started. */
export const scheduleFireRows = (database: InMemoryDatabase): Iterable<ProbedRow> =>
  [...database.scheduleFires.values()].map((fire) => ({
    tenantId: fire.tenantId,
    rootExecutionId: fire.executionId,
  }));

/** The child queue's probe over the instance's database. */
export const childQueueProbe = (
  database: () => InMemoryDatabase,
): ReturnType<typeof inMemoryProbing> => inMemoryProbing(database, childQueueRows);

/** The direct A2A messages' probe over the instance's database. */
export const directMessageProbe = (
  database: () => InMemoryDatabase,
): ReturnType<typeof inMemoryProbing> => inMemoryProbing(database, directMessageRows);
