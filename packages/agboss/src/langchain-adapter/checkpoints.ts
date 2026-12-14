/**
 * The checkpoint saver contract (#1553): the class a store's saver extends, the in-memory saver,
 * the checkpoint and its tuple, metadata, listing options, channel versions and pending writes,
 * and the state snapshot a graph reads back. `@langchain/langgraph-checkpoint` is a direct
 * dependency of `@agboss/core` (not only LangGraph's), and `@agboss/core/stores` re-exports this
 * surface, so a store outside the core (`@agboss/postgres`, `@agboss/mongodb`, `@agboss/mysql`)
 * builds its saver on the same classes the runtime compiles with, and names no `@langchain/*`
 * package of its own.
 *
 * The saver contract is the same across the supported band (`langchain-matrix.json`: checkpoint
 * 1.2.0 to 1.2.3 — `BaseCheckpointSaver`, `MemorySaver`, the tuple and the writes are unchanged;
 * 1.2.3 adds the `JsonPlusSerializer` export, which the framework does not use). A difference a
 * later version brings is normalized here, for every saver at once.
 *
 * `WRITES_IDX_MAP` (#1599) is LangGraph's own map of the special write channels (`__error__`, `__scheduled__`,
 * `__interrupt__`, `__resume__`) to their negative write indexes: a saver's `putWrites` stores a special write at
 * its index (and a regular write at its position) so the two never collide, as LangGraph's own savers do.
 */
export {
  BaseCheckpointSaver,
  copyCheckpoint,
  emptyCheckpoint,
  MemorySaver,
  WRITES_IDX_MAP,
} from "@langchain/langgraph-checkpoint";
export type {
  ChannelVersions,
  Checkpoint,
  CheckpointListOptions,
  CheckpointMetadata,
  CheckpointTuple,
  PendingWrite,
} from "@langchain/langgraph-checkpoint";
export type { StateSnapshot } from "@langchain/langgraph";
