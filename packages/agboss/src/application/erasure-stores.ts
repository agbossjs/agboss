import type { BaseCheckpointSaver } from "../langchain-adapter/checkpoints.js";
import { OrderedCheckpointSaver } from "../app/leased-checkpointer.js";
import { unwrappedSaverOf } from "../app/compressing-checkpointer.js";
import type { Infrastructure } from "../infrastructure/contracts.js";

/**
 * The stores an erasure reaches on an instance (#1471), by the application's name for them: what `app.eraseData` erases through
 * and — the same list, so the two never drift — what the GC of fence rows asks before a fence row goes (#1689).
 */
export type ErasureStoreSources = Pick<
  Infrastructure,
  | "records"
  | "pausedExecutions"
  | "executionTrees"
  | "checkpointer"
  | "meshRequests"
  | "a2aTasks"
  | "a2aFiles"
  | "a2aDirectMessages"
  | "executionHistory"
  | "childQueue"
  | "rootQueue"
  | "fencedEffects"
  | "outboundCalls"
  | "executionStreams"
  | "schedules"
  | "auditLog"
>;

/** The saver the application listed, under the sealing and ordering wrappers the instance reads through. */
export const rawSaverOf = (saver: BaseCheckpointSaver): BaseCheckpointSaver => {
  const ordered = unwrappedSaverOf(saver);
  return ordered instanceof OrderedCheckpointSaver ? ordered.saver : ordered;
};

export const erasureStoresOf = (
  surface: ErasureStoreSources,
): Readonly<Record<string, object>> => ({
  // before the records: the retention writes a closed pause's answer to the records, then removes the pause — read in this
  // order, one of the two is always seen holding it (#1689 re-review)
  pausedExecutions: surface.pausedExecutions,
  records: surface.records,
  executionTrees: surface.executionTrees,
  checkpointer: rawSaverOf(surface.checkpointer),
  meshRequests: surface.meshRequests,
  a2aTasks: surface.a2aTasks,
  a2aFiles: surface.a2aFiles,
  a2aDirectMessages: surface.a2aDirectMessages,
  executionHistory: surface.executionHistory,
  childQueue: surface.childQueue,
  rootQueue: surface.rootQueue,
  fencedEffects: surface.fencedEffects,
  outboundCalls: surface.outboundCalls,
  executionStreams: surface.executionStreams,
  schedules: surface.schedules,
  auditLog: surface.auditLog,
});
