import { createHash } from "node:crypto";
import { PauseResolution, type PauseRecord } from "../infrastructure/pause-record.js";
import { NO_METRICS } from "../infrastructure/reflection-rollup-merge.js";
import type {
  ReflectionBucketMetrics,
  ReflectionPausePhase,
  ReflectionRollupDelta,
} from "../infrastructure/reflection-rollup-types.js";
import { bucketKeyOf, type RunSlice } from "./bucket-key.js";
import { COUNTED_FOR } from "./run-delta.js";
import type { ReflectionSettings } from "./run-facts.js";

/**
 * A pause as its bucket counts it (#1664): when it opens, when it is found open too long and when it closes, each once and in the
 * hour it happened. Whoever tells of a pause tells all that is known of it, so an event that was lost is counted with the next.
 */

/** What is known of one pause. */
export interface PauseMoments {
  readonly tenantId: string;
  readonly rootExecutionId: string;
  /** The right to answer the pause: only its hash goes to the store. */
  readonly pauseId: string;
  readonly askedAt: Date;
  /** When it had been open for as long as the policy or its reminder allows; absent while it was not found so. */
  readonly stalledAt?: Date | undefined;
  /** Absent while it waits. */
  readonly closedAt?: Date | undefined;
}

const ADDS: Readonly<Record<ReflectionPausePhase, Partial<ReflectionBucketMetrics>>> = {
  "pause-opened": { pausesOpened: 1 },
  "pause-stalled": { stalledPauseRuns: 1 },
  "pause-closed": { pausesClosed: 1 },
};

/** The pause as the row that counts it once names it. */
const nameOfPause = (pauseId: string): string =>
  createHash("sha256").update(pauseId).digest("hex").slice(0, 32);

/**
 * The deltas of what is known of `pause`, or why it is refused. An event whose counter has expired by `now` is left out: the row
 * that says it was counted lives as long as the counter (and `COUNTED_FOR` more), so after it a repeat would count again.
 */
export function pauseDeltasOf(
  pause: PauseMoments,
  slice: RunSlice,
  settings: ReflectionSettings,
  now: Date,
): { readonly deltas: readonly ReflectionRollupDelta[] } | { readonly refused: string } {
  const { rootExecutionId } = pause;
  const name = nameOfPause(pause.pauseId);
  const events: readonly (readonly [ReflectionPausePhase, Date | undefined])[] = [
    ["pause-opened", pause.askedAt],
    ["pause-stalled", pause.stalledAt],
    ["pause-closed", pause.closedAt],
  ];
  const deltas: ReflectionRollupDelta[] = [];
  for (const [phase, at] of events) {
    if (at === undefined) continue;
    const expiresMs = at.getTime() + settings.rollupTtlMs;
    if (expiresMs <= now.getTime()) continue;
    const key = bucketKeyOf(slice, at, settings);
    if ("refused" in key) return key;
    deltas.push({
      ...key,
      rootExecutionId,
      runPhase: `${phase}:${name}`,
      countedUntil: new Date(expiresMs + COUNTED_FOR),
      metrics: { ...NO_METRICS, ...ADDS[phase] },
      expiresAt: new Date(expiresMs),
      anomalyReservoirPerBucket: 0,
    });
  }
  return { deltas };
}

/** The pauses a tree's store keeps when it ended at `endedAt`, which closes the ones that wait; one its channel decided at once never waited. */
export const pauseMomentsOf = (
  stored: readonly Pick<
    PauseRecord,
    "tenantId" | "rootExecutionId" | "pauseId" | "askedAt" | "resolvedAt" | "resolution"
  >[],
  endedAt: Date,
): readonly PauseMoments[] =>
  stored
    .filter((pause) => pause.resolution !== PauseResolution.Decided)
    .map(({ tenantId, rootExecutionId, pauseId, askedAt, resolvedAt }) => ({
      ...{ tenantId, rootExecutionId, pauseId, askedAt },
      closedAt: resolvedAt ?? endedAt,
    }));
