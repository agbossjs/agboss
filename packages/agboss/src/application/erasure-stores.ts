import type { BaseCheckpointSaver } from "../langchain-adapter/checkpoints.js";
import { OrderedCheckpointSaver } from "../app/leased-checkpointer.js";
import { unwrappedSaverOf } from "../app/compressing-checkpointer.js";
import type { Infrastructure } from "../infrastructure/contracts.js";

/**
 * The stores an erasure reaches on an instance (#1471, #1664), by the infrastructure's name for them: what `app.eraseData` erases
 * through and — the same list, so the two never drift — what the GC of fence rows asks, in this order, before a fence row goes
 * (#1689). A store that keeps a person's data and is not here survives an erasure —
 * `tests/application/erase-surface-guard.test.ts` fails it. The lease store is the surface's `leases`, the job's home.
 */
export const ERASE_STORE_KEYS = [
  // before the records: the retention writes a closed pause's answer to the records, then removes the pause — read in this
  // order, one of the two is always seen holding it (#1689 re-review)
  "pausedExecutions",
  "records",
  "executionTrees",
  "checkpointer",
  "meshRequests",
  "a2aTasks",
  "a2aFiles",
  "a2aDirectMessages",
  "executionHistory",
  "childQueue",
  "rootQueue",
  "reflectionRollups",
  "fencedEffects",
  "outboundCalls",
  "executionStreams",
  "schedules",
  "experiments",
  "auditLog",
] as const;

/** Where those stores are read from. */
export type ErasureStoreSources = Pick<Infrastructure, (typeof ERASE_STORE_KEYS)[number]>;

/** The saver the application listed, under the sealing and ordering wrappers the instance reads through. */
export const rawSaverOf = (saver: BaseCheckpointSaver): BaseCheckpointSaver => {
  const ordered = unwrappedSaverOf(saver);
  return ordered instanceof OrderedCheckpointSaver ? ordered.saver : ordered;
};

export const erasureStoresOf = (surface: ErasureStoreSources): Readonly<Record<string, object>> =>
  Object.fromEntries(
    ERASE_STORE_KEYS.map((key) => [
      key,
      key === "checkpointer" ? rawSaverOf(surface[key]) : surface[key],
    ]),
  );
