/**
 * The checkpoint saver contract of `@agboss/core/stores` (#1553): the classes and types the runtime
 * compiles its graphs with, through the LangChain adapter, so a store's saver (`@agboss/postgres`,
 * `@agboss/mongodb`, `@agboss/mysql`, your own) extends the very `BaseCheckpointSaver` LangGraph calls
 * and names no `@langchain/*` package of its own.
 */
export {
  BaseCheckpointSaver,
  copyCheckpoint,
  emptyCheckpoint,
  WRITES_IDX_MAP,
  type ChannelVersions,
  type Checkpoint,
  type CheckpointListOptions,
  type CheckpointMetadata,
  type CheckpointTuple,
  type PendingWrite,
} from "../langchain-adapter/checkpoints.js";
export type { RunnableConfig } from "../langchain-adapter/runnables.js";

// the optional indexed read of a thread's newest checkpoint (#962, #1599): a store's saver implements
// `latestByStep`; `hasLatestByStep` and the pure order functions stay as they were
export type { LatestByStepCheckpointSaver } from "../infrastructure/latest-by-step.js";
