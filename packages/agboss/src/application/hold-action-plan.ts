import { hours, minutes } from "../units/index.js";
import type { Milliseconds } from "../units/index.js";
import { TtlOutcome, type Looked } from "./hold-policy-actions.js";

/**
 * When the hold policy has something to do with a held tree next (#786): kept on the tree's fence row, so that a pool at zero
 * is woken for a notice, a timed cancel or the end of a `minHoldAge` — and rests while the tree only waits for an operator.
 * A live worker looks at every held tree at each tick whatever is kept: the instant is an autoscaler's alone.
 */

/** How long a pool may rest before a timed cancel that failed or whose undo is blocked, or a look that failed, is tried again. */
export const TTL_RETRY_AFTER: Milliseconds = hours(1);

/** How long a pool may rest before a notice that is still owed is tried again. */
export const NOTICE_RETRY_AFTER: Milliseconds = minutes(5);

/** How the look just made went, for what is left to do. */
export interface LookedOutcome {
  readonly ttl: TtlOutcome;
  /** A notice was due and is not told: the tree's lease was another's, or its channel failed and is tried again. */
  readonly isNoticeOwed: boolean;
  /** When the calls the tree is held for are asked about next (#1843). */
  readonly askAt?: number | undefined;
}

/** The next attempt at what was just tried: a live worker tries at every tick, so the instant kept is not written anew each time. */
export function retryAt(
  { tree, now }: Pick<Looked, "tree" | "now">,
  after: Milliseconds = TTL_RETRY_AFTER,
): number {
  const kept = tree.nextActionAt ?? 0;
  const limit = now + after;
  if (kept <= now) return limit;
  return Math.min(kept, limit);
}

/** When the timed cancel acts next: once its `ttl` passed, or again later when it failed or its undo is blocked. */
function cancelAt(looked: Looked): number | undefined {
  const { tree, policy, now } = looked;
  if (policy.ttl === undefined) return undefined;
  const due = tree.hold.heldAt + policy.ttl;
  return due > now ? due : retryAt(looked);
}

/** The next instant (ms) the policy acts on the tree by the clock alone; `null`: it waits for an operator or another build. */
export function nextHoldActionAt(looked: Looked, outcome: LookedOutcome): number | null {
  const { tree, policy, now } = looked;
  const { autoLift, escalation } = policy;
  const { heldAt, holdEpoch } = tree.hold;
  const isLiftTried = autoLift.enabled && holdEpoch <= autoLift.maxAttempts;
  // a blocked undo was escalated at once: both notices are told
  const isSecondLeft = escalation.enabled && outcome.ttl !== TtlOutcome.UndoBlocked;
  const candidates = [
    // of age already: the proof was refused, and only another build changes that
    isLiftTried ? heldAt + autoLift.minHoldAge : undefined,
    isSecondLeft ? heldAt + escalation.escalateAfter : undefined,
    cancelAt(looked),
    outcome.askAt,
    outcome.isNoticeOwed ? retryAt(looked, NOTICE_RETRY_AFTER) : undefined,
  ];
  const instants: number[] = [];
  for (const candidate of candidates) {
    const at = candidate ?? -Infinity;
    if (at > now) instants.push(at);
  }
  return instants.length === 0 ? null : Math.min(...instants);
}
