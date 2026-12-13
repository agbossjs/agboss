import type { CostReport } from "../finops/usage.js";
import type { ExecutionTreeSummary } from "../infrastructure/execution-history-types.js";

/**
 * The summary of an ended tree (#1550): what it cost and how long it ran. Its compute time is the
 * wall time without the time a human or a channel was asked — the worst-case bounds count compute
 * only, so a percentile beside them must too.
 */

/** When a pause was asked and answered; `resolvedAt` absent while it was open. */
export interface PauseInterval {
  readonly askedAt: Date;
  readonly resolvedAt: Date | undefined;
}

/** Which build, assembly and profiles ran the tree; none of it a value of the execution. */
export interface TreeIdentity {
  readonly buildId?: string | undefined;
  readonly snapshotHash?: string | undefined;
  readonly profile?: string | undefined;
}

/**
 * How long some pause was open within `[startMs, endMs]`: the union of the intervals, so two pauses of
 * parallel children that overlap count once. An open pause is open until `endMs`; one that ended
 * before the tree started or began after it ended counts for the part inside.
 */
export function pauseWaitOf(
  pauses: readonly PauseInterval[],
  window: { readonly startMs: number; readonly endMs: number },
): number {
  const clamped = pauses
    .map((pause) => ({
      from: Math.max(window.startMs, pause.askedAt.getTime()),
      to: Math.min(window.endMs, pause.resolvedAt?.getTime() ?? window.endMs),
    }))
    .sort((a, b) => a.from - b.from);
  let total = 0;
  let reachedTo = Number.NEGATIVE_INFINITY;
  for (const { from, to } of clamped) {
    // what lies inside what is already counted, or outside the window, adds nothing
    total += Math.max(0, to - Math.max(from, reachedTo));
    reachedTo = Math.max(reachedTo, to);
  }
  return total;
}

/**
 * The summary of a tree that ended: `spend` is the root's, which holds its children's (counting them
 * again would double the cost); its times are the record's, `pauses` the tree's resolved and open ones.
 * `undefined` when a time does not read (a record with no usable start).
 */
export function treeSummaryOf(parts: {
  readonly spend: Pick<CostReport, "totalUsd" | "outputTokens" | "totalTokens">;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly pauses: readonly PauseInterval[];
  readonly identity?: TreeIdentity | undefined;
}): ExecutionTreeSummary | undefined {
  const startMs = Date.parse(parts.startedAt);
  const endMs = Date.parse(parts.endedAt);
  if (Number.isNaN(startMs) || Number.isNaN(endMs)) return undefined;
  const wallDurationMs = Math.max(0, endMs - startMs);
  const pauseWaitMs = Math.min(
    wallDurationMs,
    pauseWaitOf(parts.pauses, { startMs, endMs: Math.max(startMs, endMs) }),
  );
  const { identity } = parts;
  return {
    totalUsd: parts.spend.totalUsd,
    outputTokens: parts.spend.outputTokens,
    totalTokens: parts.spend.totalTokens,
    activeDurationMs: Math.max(0, wallDurationMs - pauseWaitMs),
    wallDurationMs,
    pauseWaitMs,
    ...(identity?.buildId === undefined ? {} : { buildId: identity.buildId }),
    ...(identity?.snapshotHash === undefined ? {} : { snapshotHash: identity.snapshotHash }),
    ...(identity?.profile === undefined ? {} : { profile: identity.profile }),
  };
}

/**
 * The summary of a kept record that has none (written before #1550): its spend and its times, with the
 * waits it cannot know — so its active time is its wall time, the same as `wall`; never a guess of more.
 */
export function legacyTreeSummaryOf(record: {
  readonly spend: Pick<CostReport, "totalUsd" | "outputTokens" | "totalTokens">;
  readonly startedAt: string;
  readonly endedAt?: string | undefined;
  readonly pauses: readonly PauseInterval[];
}): ExecutionTreeSummary | undefined {
  // no end, or one that does not read, is no summary (`treeSummaryOf` reads no time from an empty text)
  // Stryker disable next-line StringLiteral: equivalent: any text that does not read as a time gives the same no summary
  return treeSummaryOf({ ...record, endedAt: record.endedAt ?? "" });
}
