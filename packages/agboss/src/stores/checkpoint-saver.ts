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
  type ChannelVersions,
  type Checkpoint,
  type CheckpointListOptions,
  type CheckpointMetadata,
  type CheckpointTuple,
  type PendingWrite,
} from "../langchain-adapter/checkpoints.js";
export type { RunnableConfig } from "../langchain-adapter/runnables.js";
