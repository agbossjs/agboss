import { emptyCheckpoint } from "../../langchain-adapter/checkpoints.js";
import { childThreadOf } from "../../infrastructure/checkpoint-threads.js";
import type { ExecutionTree } from "../../infrastructure/execution-tree.repository.js";
import { PauseKind, PauseStatus } from "../../infrastructure/pause-record.js";
import type { ErasureStores } from "./erasure-data.js";
import { recordOf } from "./execution-history-data.js";
import { streamDelta } from "./execution-stream-data.js";
import { answerOf } from "./pause-answer-data.js";
import { pauseOf } from "./paused-execution-data.js";
import { queuedChild } from "./queued-child.js";
import { claimOf, deltaOf, recordFeedbackSample, sampleOf } from "./reflection-rollup-data.js";

/**
 * The rows the payload writers of a tree keep (#1689): a write of a tree that is erased, or marked as being collected, is
 * refused by each of them (`refusedIfGone`), so each is planted alone and written under the mark by the tree data probe contract.
 */

/** The keys of the row planted. */
export interface RowKeys {
  readonly tenantId: string;
  readonly ownerId: string;
  readonly threadId: string;
  readonly root: string;
  readonly child: string;
}

/** What finds a row of the collection: the tree's root, an execution id of the tree, or the thread asked. */
export type FoundBy = "root" | "execution" | "thread";

/** One collection's row. */
export interface PlantedRow {
  readonly store: keyof ErasureStores;
  /** The collection as the data map of the store calls it. */
  readonly collection: string;
  readonly foundBy: readonly FoundBy[];
  plant(stores: ErasureStores, keys: RowKeys): Promise<unknown>;
}

/** The tree of the row. */
export const treeOf = ({ tenantId, root }: RowKeys): ExecutionTree => ({
  tenantId,
  rootExecutionId: root,
});

/** The child's own checkpoint thread, under the tree's root. */
const checkpointConfig = (keys: RowKeys, checkpointId?: string) => ({
  configurable: {
    thread_id: childThreadOf(keys.root, keys.child),
    checkpoint_ns: "",
    tenant_id: keys.tenantId,
    root_execution_id: keys.root,
    ...(checkpointId === undefined ? {} : { checkpoint_id: checkpointId }),
  },
});

/** A reflection sample of the tree, brought by a feedback: a run's delta would leave its counted row beside it. */
function plantSample({ reflectionRollups }: ErasureStores, keys: RowKeys): Promise<void> {
  if (reflectionRollups === undefined) return Promise.resolve();
  const { tenantId, ownerId, threadId, root } = keys;
  const person = { tenantId, ownerId, threadId, executionId: root };
  return recordFeedbackSample(reflectionRollups, sampleOf("sample-1", 0, person));
}

/** The reflection store's writes of a tree (#1664). */
const REFLECTION_WRITES: readonly PlantedRow[] = [
  {
    ...{ store: "reflectionRollups", collection: "agboss_reflection_counted_runs" },
    foundBy: ["root"],
    plant: (stores, { tenantId, root }) =>
      stores.reflectionRollups?.recordRunDelta(deltaOf({ tenantId, rootExecutionId: root })) ??
      Promise.resolve(),
  },
  {
    ...{ store: "reflectionRollups", collection: "agboss_reflection_anomalies" },
    foundBy: ["root", "thread"],
    plant: (stores, keys) => plantSample(stores, keys),
  },
  {
    ...{ store: "reflectionRollups", collection: "agboss_reflection_scores" },
    foundBy: ["root", "thread"],
    plant: ({ reflectionRollups }, { tenantId, ownerId, threadId, root }) =>
      reflectionRollups?.claimScore(
        claimOf({ tenantId, ownerId, threadId, rootExecutionId: root }),
      ) ?? Promise.resolve(),
  },
];

/** The writes a tree marked as being collected refuses: the payload writers of a tree. */
export const MARKED_WRITES: readonly PlantedRow[] = [
  {
    ...{ store: "executionTrees", collection: "execution_tree_keys", foundBy: ["root"] },
    plant: (stores, keys) =>
      stores.executionTrees?.saveIfAbsentInTree(treeOf(keys), "state", "value") ??
      Promise.resolve(),
  },
  {
    ...{ store: "checkpointer", collection: "checkpoints", foundBy: ["root"] },
    plant: (stores, keys) =>
      stores.checkpointer?.put(
        checkpointConfig(keys),
        { ...emptyCheckpoint(), id: "checkpoint-1" },
        { source: "loop", step: 1, parents: {} },
        {},
      ) ?? Promise.resolve(),
  },
  {
    ...{ store: "checkpointer", collection: "checkpoint_writes", foundBy: ["root"] },
    plant: (stores, keys) =>
      stores.checkpointer?.putWrites(
        checkpointConfig(keys, "checkpoint-1"),
        [["messages", "written"]],
        "task-1",
      ) ?? Promise.resolve(),
  },
  {
    ...{ store: "childQueue", collection: "child_execution_queue", foundBy: ["root"] },
    plant: (stores, keys) =>
      stores.childQueue?.saveIfAbsent(
        queuedChild(keys.child, { ...treeOf(keys), parentExecutionId: keys.root }),
      ) ?? Promise.resolve(),
  },
  {
    ...{ store: "executionHistory", collection: "execution_history" },
    foundBy: ["execution", "thread"],
    plant: (stores, keys) =>
      stores.executionHistory?.save(
        recordOf(keys.child, { ...treeOf(keys), threadId: keys.threadId }),
      ) ?? Promise.resolve(),
  },
  {
    ...{ store: "executionStreams", collection: "execution_stream_events" },
    foundBy: ["root", "thread"],
    plant: (stores, keys) =>
      stores.executionStreams?.appendBatch(
        { ...treeOf(keys), threadId: keys.threadId, ownerId: keys.ownerId },
        [streamDelta(treeOf(keys), "said")],
        { maxEventsPerTree: 100 },
      ) ?? Promise.resolve(),
  },
  {
    ...{ store: "pausedExecutions", collection: "pauses", foundBy: ["root"] },
    plant: (stores, keys) =>
      stores.pausedExecutions?.findOrCreateByStepKey({
        ...pauseOf("pause-1", `${keys.child}:clerk-agent:1:call-1`),
        ...treeOf(keys),
        ...{ threadId: keys.threadId, executionId: keys.child },
        ...{ kind: PauseKind.Approval, status: PauseStatus.Pending },
      }) ?? Promise.resolve(),
  },
  {
    ...{ store: "reflectionRollups", collection: "agboss_reflection_counted_runs" },
    foundBy: ["root"],
    plant: (stores, { tenantId, root }) =>
      stores.reflectionRollups?.recordRunDelta(deltaOf({ tenantId, rootExecutionId: root })) ??
      Promise.resolve(),
  },
  {
    ...{ store: "reflectionRollups", collection: "agboss_reflection_anomalies" },
    foundBy: ["root", "thread"],
    plant: (stores, keys) => plantSample(stores, keys),
  },
  {
    ...{ store: "records", collection: "pause_answers", foundBy: ["root"] },
    plant: (stores, keys) =>
      stores.records?.savePauseAnswer(
        keys.tenantId,
        keys.root,
        answerOf("clerk", true, `${keys.child}:clerk-agent:1:call-1`),
      ) ?? Promise.resolve(),
  },
  ...REFLECTION_WRITES,
];

/** The writes the tree data probe contract makes under the mark: each row's writer, and a second one of the pause answers. */
export const LATE_WRITES: readonly PlantedRow[] = [
  ...MARKED_WRITES,
  {
    ...{ store: "records", collection: "pause_answers, not taken", foundBy: ["root"] },
    plant: (stores, keys) =>
      stores.records?.markPauseAnswerNotTaken(
        keys.tenantId,
        keys.root,
        answerOf("clerk", false, `${keys.child}:clerk-agent:1:call-1`),
      ) ?? Promise.resolve(),
  },
];
