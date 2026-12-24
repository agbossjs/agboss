import type { Clock } from "../infrastructure/clock.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import type { OutboundCallRepository } from "../infrastructure/outbound-call.repository.js";
import type { StalePendingCalls } from "../infrastructure/outbound-call-record.js";
import { hours, minutes, type Milliseconds } from "../units/index.js";
import type { TimerLook } from "./pause-timers.js";

/**
 * The look at the calls whose outcome nobody knows (#1843): nothing ends one on its own, so an instance says it when
 * one has waited longer than `@Application({ pendingCallWarningAfter })` — which is the oldest and how to settle it.
 * It reads one count and one record of the shared store, over every tenant, and changes nothing.
 */

/** How long a call may stay of unknown outcome before the log tells an operator, when nothing else is set. */
export const DEFAULT_PENDING_CALL_WARNING_AFTER: Milliseconds = hours(24);

/** How often an instance looks, at the most: the loop ticks every few seconds, a warning after hours needs no such reads. */
export const PENDING_CALLS_EVERY: Milliseconds = minutes(5);

/** What the look works with. */
export interface PendingCallSources {
  readonly outboundCalls: Pick<OutboundCallRepository, "pendingSince">;
  readonly clock: Clock;
  readonly log: FrameworkLog;
  /** `@Application({ pendingCallWarningAfter })`; none: 24 hours. */
  readonly after?: Milliseconds | undefined;
}

/** What the log last told: said again when it got worse, or after the same time once more. */
interface Told {
  readonly at: number;
  readonly count: number;
}

const isNews = (told: Told | undefined, count: number, now: number, after: number): boolean =>
  told === undefined || count > told.count || now - told.at >= after;

/** The warning: how many, the oldest and what to do about it; names and ids only, never a payload. */
function warn(
  log: FrameworkLog,
  { count, oldest }: StalePendingCalls,
  after: Milliseconds,
  now: number,
): void {
  if (oldest === undefined) return;
  const waited = Math.floor(
    (now - Date.parse(oldest.attemptStartedAt ?? oldest.recordedAt)) / minutes(1),
  );
  log.warn(
    "outbound-call.unsettled",
    `${String(count)} outbound call(s) have been of unknown outcome for more than ${String(after / minutes(1))} minutes, and nothing ends them on their own. The oldest, ${oldest.idempotencyKey} (${oldest.target} ${oldest.operation}), has waited ${String(waited)} minutes: find out from the peer whether it was carried out, then say so with app.settleOutboundCall or agboss executions settle-outbound`,
    { executionId: oldest.executionId, tenantId: oldest.tenantId },
  );
}

/** The look of one instance: at most one read per `PENDING_CALLS_EVERY` (or per `after`, when that is shorter). */
export function pendingCallLookOf(sources: PendingCallSources): TimerLook {
  const { outboundCalls, clock, log } = sources;
  const after = sources.after ?? DEFAULT_PENDING_CALL_WARNING_AFTER;
  const every = Math.min(after, PENDING_CALLS_EVERY);
  let lookedAt: number | undefined;
  let told: Told | undefined;
  return {
    name: "pending-calls",
    run: async () => {
      const now = clock.now().getTime();
      if (lookedAt !== undefined && now - lookedAt < every) return;
      lookedAt = now;
      const stale = await outboundCalls.pendingSince(new Date(now - after));
      if (stale.count === 0) {
        told = undefined;
        return;
      }
      if (!isNews(told, stale.count, now, after)) return;
      told = { at: now, count: stale.count };
      warn(log, stale, after, now);
    },
  };
}
