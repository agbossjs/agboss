/**
 * #786: when the hold policy acts on a held tree next — what wakes a pool at zero. The earliest of what the clock alone brings
 * (the end of `minHoldAge`, the second notice, the timed cancel); never an instant that passed; nothing for a tree that waits
 * for an operator or for another build.
 */
import { describe, expect, it } from "vitest";
import {
  nextHoldActionAt,
  NOTICE_RETRY_AFTER,
  TTL_RETRY_AFTER,
  type LookedOutcome,
} from "../../src/application/hold-action-plan.js";
import { TtlOutcome, type Looked } from "../../src/application/hold-policy-actions.js";
import { resolvedHoldPolicy, type HoldPolicy } from "../../src/application/hold-policy.js";
import { HoldReason } from "../../src/infrastructure/execution-hold.js";
import { hours, minutes, ms } from "../../src/units/index.js";

const HELD_AT = 1_000_000;
const NOTHING_OWED: LookedOutcome = { ttl: TtlOutcome.Held, isNoticeOwed: false };

type Reason = NonNullable<HoldPolicy[HoldReason.NoCompatibleBuild]>;

/** A tree held at `HELD_AT`, looked at `age` later under `policy` for its reason. */
function lookedAt(
  age: number,
  policy: Reason,
  over: { readonly holdEpoch?: number; readonly nextActionAt?: number } = {},
): Looked {
  return {
    tree: {
      tenantId: "default",
      rootExecutionId: "root-1",
      hold: {
        reason: HoldReason.NoCompatibleBuild,
        heldAt: HELD_AT,
        liftAt: null,
        holdEpoch: over.holdEpoch ?? 1,
      },
      nextActionAt: over.nextActionAt,
    },
    policy: resolvedHoldPolicy(
      HoldReason.NoCompatibleBuild,
      { [HoldReason.NoCompatibleBuild]: policy },
      undefined,
    ),
    now: HELD_AT + age,
  };
}

const QUIET = { autoLift: false, escalation: false } as const;

describe("#786: when a hold's policy acts next", () => {
  it("nothing enabled: never", () => {
    expect(nextHoldActionAt(lookedAt(0, QUIET), NOTHING_OWED)).toBeNull();
  });

  it("a notice still owed: soon again, at one instant however often a live worker tries", () => {
    const policy = { ...QUIET, ttl: hours(2) };
    const owed = { ttl: TtlOutcome.Held, isNoticeOwed: true };
    const retry = HELD_AT + 5 + NOTICE_RETRY_AFTER;
    expect(nextHoldActionAt(lookedAt(5, policy, { nextActionAt: HELD_AT }), owed)).toBe(retry);
    expect(nextHoldActionAt(lookedAt(5, policy, { nextActionAt: HELD_AT + 5 }), owed)).toBe(retry);
    expect(nextHoldActionAt(lookedAt(6, policy, { nextActionAt: retry }), owed)).toBe(retry);
    // what comes earlier still comes first
    expect(nextHoldActionAt(lookedAt(hours(2) - 1, policy), owed)).toBe(HELD_AT + hours(2));
  });

  it("the second notice, until its instant; then never", () => {
    const policy = { autoLift: false, escalation: { escalateAfter: hours(1) } };
    expect(nextHoldActionAt(lookedAt(0, policy), NOTHING_OWED)).toBe(HELD_AT + hours(1));
    expect(nextHoldActionAt(lookedAt(hours(1), policy), NOTHING_OWED)).toBeNull();
  });

  it("the end of `minHoldAge`, until it passed; not once the attempts are spent", () => {
    const policy = {
      autoLift: { enabled: true, minHoldAge: minutes(10), maxAttempts: 2 },
      escalation: false,
    };
    expect(nextHoldActionAt(lookedAt(0, policy), NOTHING_OWED)).toBe(HELD_AT + minutes(10));
    expect(nextHoldActionAt(lookedAt(0, policy, { holdEpoch: 2 }), NOTHING_OWED)).toBe(
      HELD_AT + minutes(10),
    );
    expect(nextHoldActionAt(lookedAt(0, policy, { holdEpoch: 3 }), NOTHING_OWED)).toBeNull();
    // of age and refused: only another build changes that, and no clock brings one
    expect(nextHoldActionAt(lookedAt(minutes(10), policy), NOTHING_OWED)).toBeNull();
  });

  it("the timed cancel at its `ttl`; one that failed is tried again later, at one instant however often a live worker tries", () => {
    const policy = { ...QUIET, ttl: hours(2) };
    expect(nextHoldActionAt(lookedAt(hours(1), policy), NOTHING_OWED)).toBe(HELD_AT + hours(2));
    const retry = HELD_AT + hours(2) + TTL_RETRY_AFTER;
    expect(nextHoldActionAt(lookedAt(hours(2), policy), NOTHING_OWED)).toBe(retry);
    const again = lookedAt(hours(2) + minutes(5), policy, { nextActionAt: retry });
    expect(nextHoldActionAt(again, NOTHING_OWED)).toBe(retry);
    const passed = lookedAt(hours(2) + TTL_RETRY_AFTER, policy, { nextActionAt: retry });
    expect(nextHoldActionAt(passed, NOTHING_OWED)).toBe(retry + TTL_RETRY_AFTER);
    // an instant further away than a retry is none
    const far = lookedAt(hours(2), policy, { nextActionAt: retry + 1 });
    expect(nextHoldActionAt(far, NOTHING_OWED)).toBe(retry);
  });

  it("a blocked undo is escalated at once, no second notice is left; the cancel is tried again later", () => {
    const policy = {
      autoLift: false,
      ttl: hours(2),
      escalation: { escalateAfter: ms(hours(2) + minutes(10)) },
    };
    const blocked = { ttl: TtlOutcome.UndoBlocked, isNoticeOwed: false };
    expect(nextHoldActionAt(lookedAt(hours(2), policy), blocked)).toBe(
      HELD_AT + hours(2) + TTL_RETRY_AFTER,
    );
  });

  it("the earliest of all", () => {
    const policy = {
      autoLift: { enabled: true, minHoldAge: hours(3) },
      escalation: { escalateAfter: hours(1) },
      ttl: hours(2),
    };
    expect(nextHoldActionAt(lookedAt(0, policy), NOTHING_OWED)).toBe(HELD_AT + hours(1));
    expect(nextHoldActionAt(lookedAt(hours(1), policy), NOTHING_OWED)).toBe(HELD_AT + hours(2));
  });
});
