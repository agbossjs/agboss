/**
 * #1492: the poll of a pause as pure functions — what every store's compare-and-set reads. Each condition of `claimPoll`
 * (pending, sent and scheduled, due, unclaimed, open, a claim that ends after it begins), the token fence of `reschedulePoll`,
 * `releasePoll` and `resolveOnPoll`, what a poll's answer is (no actor, no delegate mark, the usage kept), the poll state
 * a close clears, and what `markSent` schedules.
 */
import { describe, expect, it } from "vitest";
import { StoreError } from "../../src/core/error-families/store-errors.js";
import { unclaimed, withoutPoll } from "../../src/infrastructure/pause-poll-state.js";
import {
  claimPollChange,
  isPollDueAt,
  releasePollChange,
  reschedulePollChange,
  resolveOnPollChange,
} from "../../src/infrastructure/pause-poll-transitions.js";
import {
  PauseResolution,
  PauseStatus,
  type PauseAnswer,
  type PauseRecord,
} from "../../src/infrastructure/pause-record.js";
import {
  cancelChange,
  decideChange,
  expireChange,
  markSentChange,
  resolveChange,
} from "../../src/infrastructure/pause-transitions.js";
import { seenOf } from "../../src/infrastructure/pause-seen.js";
import {
  NO_RECIPIENTS,
  type PauseRecipients,
  type PauseSeen,
} from "../../src/infrastructure/pause-notices.js";
import {
  APPROVED_BY_MANAGER,
  DECIDED_ANSWER,
  expiringPauseOf,
  pauseOf,
} from "../../src/testing/contracts/paused-execution-data.js";

const at = (minute: number): Date =>
  new Date(`2026-01-05T11:${String(minute).padStart(2, "0")}:00.000Z`);

/** A sent, pending pause whose poll is due at minute 5. */
const polledPause = (extra: Partial<PauseRecord> = {}): PauseRecord => ({
  ...pauseOf("p1"),
  isSent: true,
  nextPollAt: at(5),
  ...extra,
});

const claimed = (extra: Partial<PauseRecord> = {}): PauseRecord =>
  polledPause({ pollClaimToken: "mine", pollClaimedUntil: at(9), pollAttempts: 1, ...extra });

describe("#1492 isPollDueAt", () => {
  it("is true for a pending pause scheduled at or before the time, unclaimed or past its claim, and open", () => {
    expect(isPollDueAt(polledPause(), at(5))).toBe(true);
    expect(isPollDueAt(polledPause(), at(4))).toBe(false);
    expect(isPollDueAt(polledPause({ pollClaimedUntil: at(8) }), at(7))).toBe(false);
    expect(isPollDueAt(polledPause({ pollClaimedUntil: at(8) }), at(8))).toBe(true);
    expect(isPollDueAt({ ...polledPause(), nextPollAt: undefined }, at(9))).toBe(false);
    expect(isPollDueAt(polledPause({ status: PauseStatus.Resolved }), at(9))).toBe(false);
    expect(isPollDueAt(polledPause({ expiresAt: at(9) }), at(9))).toBe(false);
    expect(isPollDueAt(polledPause({ expiresAt: at(10) }), at(9))).toBe(true);
  });
});

describe("#1492 claimPollChange", () => {
  it("claims a due poll: the claim set, the attempt counted from 1, nothing else changed, no notice", () => {
    const change = claimPollChange(polledPause(), at(6), { token: "t", until: at(9) });

    expect(change).toEqual({
      pause: { ...polledPause(), pollClaimedUntil: at(9), pollClaimToken: "t", pollAttempts: 1 },
      notices: [],
    });
    expect(
      claimPollChange(polledPause({ pollAttempts: 4 }), at(6), { token: "t", until: at(9) })?.pause
        .pollAttempts,
    ).toBe(5);
  });

  it("refuses what is not due, claimed, closed, sent never, past its deadline, or a claim that ends no later than it begins", () => {
    const claim = { token: "t", until: at(9) };

    expect(claimPollChange(polledPause(), at(4), claim)).toBeUndefined();
    expect(claimPollChange(claimed(), at(8), claim)).toBeUndefined();
    expect(
      claimPollChange(polledPause({ status: PauseStatus.Cancelled }), at(6), claim),
    ).toBeUndefined();
    expect(claimPollChange({ ...pauseOf("p1"), isSent: true }, at(6), claim)).toBeUndefined();
    expect(claimPollChange(polledPause({ expiresAt: at(6) }), at(6), claim)).toBeUndefined();
    expect(claimPollChange(polledPause(), at(6), { token: "t", until: at(6) })).toBeUndefined();
    expect(claimPollChange(polledPause(), at(6), { token: "t", until: at(5) })).toBeUndefined();
  });

  it("takes a claim that lapsed, with the next attempt and the new token", () => {
    const change = claimPollChange(claimed(), at(9), { token: "peer", until: at(12) });

    expect(change?.pause).toMatchObject({
      pollClaimToken: "peer",
      pollClaimedUntil: at(12),
      pollAttempts: 2,
    });
  });

  it("refuses an Invalid Date, naming the field, before anything is judged", () => {
    expect(() =>
      claimPollChange(polledPause(), new Date(Number.NaN), { token: "t", until: at(9) }),
    ).toThrow(/Invalid Date was given for at of a pause/);
    expect(() =>
      claimPollChange(polledPause(), at(6), { token: "t", until: new Date(Number.NaN) }),
    ).toThrow(/until/);
  });
});

describe("#1569 reschedulePollChange: the refused candidates", () => {
  const schedule = { at: at(7), nextPollAt: at(17), failures: 0 };
  const refusing = (
    pause: PauseRecord,
    refusedCandidateId?: string,
  ): readonly string[] | undefined =>
    reschedulePollChange(pause, "mine", { ...schedule, refusedCandidateId })?.pause
      .refusedCandidateIds;

  it("starts the list, appends newest last, moves a repeat to the end and leaves them when none is given", () => {
    expect(refusing(claimed(), "a")).toEqual(["a"]);
    expect(refusing(claimed({ refusedCandidateIds: ["a", "b"] }), "c")).toEqual(["a", "b", "c"]);
    expect(refusing(claimed({ refusedCandidateIds: ["a", "b"] }), "a")).toEqual(["b", "a"]);
    expect(refusing(claimed({ refusedCandidateIds: ["a", "b"] }))).toEqual(["a", "b"]);
    expect(refusing(claimed())).toBeUndefined();
  });

  it("keeps at most 64, the oldest dropped first", () => {
    const full = Array.from({ length: 64 }, (_, n) => `c-${String(n)}`);
    const next = refusing(claimed({ refusedCandidateIds: full }), "new") ?? [];
    expect(next).toHaveLength(64);
    expect(next[0]).toBe("c-1");
    expect(next.at(-1)).toBe("new");
  });

  it("is cleared with the rest of the poll state", () => {
    expect(withoutPoll(claimed({ refusedCandidateIds: ["a"] }))).not.toHaveProperty(
      "refusedCandidateIds",
    );
  });
});

describe("#1492 reschedulePollChange", () => {
  const schedule = { at: at(7), nextPollAt: at(17), failures: 2 };

  it("schedules the next poll for the holder: claim gone, last poll and failures written, the reference kept", () => {
    const change = reschedulePollChange(claimed({ externalRef: "ci-1" }), "mine", schedule);

    expect(change?.notices).toEqual([]);
    expect(change?.pause).toEqual({
      ...unclaimed(claimed({ externalRef: "ci-1" })),
      nextPollAt: at(17),
      lastPolledAt: at(7),
      pollConsecutiveFailures: 2,
    });
  });

  it("a reference the poll gave replaces the pause's and its newest entry's", () => {
    const change = reschedulePollChange(claimed({ externalRef: "ci-1" }), "mine", {
      ...schedule,
      externalRef: "ci-2",
    });

    expect(change?.pause.externalRef).toBe("ci-2");
    expect(change?.pause.trail.at(-1)).toMatchObject({ externalRef: "ci-2" });
  });

  it("is refused for another token, for a pause that is not pending, and for an Invalid Date", () => {
    expect(reschedulePollChange(claimed(), "other", schedule)).toBeUndefined();
    expect(reschedulePollChange(polledPause(), "mine", schedule)).toBeUndefined();
    expect(
      reschedulePollChange(claimed({ status: PauseStatus.Resolved }), "mine", schedule),
    ).toBeUndefined();
    expect(() =>
      reschedulePollChange(claimed(), "mine", { ...schedule, nextPollAt: new Date(Number.NaN) }),
    ).toThrow(/nextPollAt/);
    expect(() =>
      reschedulePollChange(claimed(), "mine", { ...schedule, at: new Date(Number.NaN) }),
    ).toThrow(/Invalid Date was given for at of a pause/);
  });
});

describe("#1492 releasePollChange", () => {
  it("gives the claim back for its token and nothing else", () => {
    expect(releasePollChange(claimed(), "mine")).toEqual({
      pause: unclaimed(claimed()),
      notices: [],
    });
    expect(releasePollChange(claimed(), "other")).toBeUndefined();
    expect(releasePollChange(claimed({ status: PauseStatus.Cancelled }), "mine")).toBeUndefined();
    expect(releasePollChange(claimed(), "mine")?.pause).toMatchObject({
      nextPollAt: at(5),
      pollAttempts: 1,
    });
  });
});

describe("#1492 resolveOnPollChange", () => {
  const sent = { ...claimed(), isSent: true };
  /** The answer over the pause as it is: checked against nothing older. */
  const answeredAsSeen = (
    pause: PauseRecord,
    token: string,
    answer: PauseAnswer,
    time: Date,
    recipients: PauseRecipients,
  ) => resolveOnPollChange(pause, token, answer, time, recipients, undefined, seenOf(pause));

  it("records the answer for the holder: Resolved, DecidedOnPoll, no actor, no delegate mark, the usage kept, the poll state cleared, closed written", () => {
    const answer = {
      decision: { approved: true },
      actor: { id: "someone" },
      byDelegate: true as const,
      usage: [],
    };

    const change = answeredAsSeen(sent, "mine", answer, at(7), {
      channel: "refund-approval-channel",
      listeners: ["audit-listener"],
    });

    expect(change?.pause).toMatchObject({
      status: PauseStatus.Resolved,
      resolution: PauseResolution.DecidedOnPoll,
      resolvedAt: at(7),
      answer: { decision: { approved: true }, actor: undefined, usage: [] },
    });
    expect(change?.pause.answer?.byDelegate).toBeUndefined();
    expect(change?.pause).not.toHaveProperty("nextPollAt");
    expect(change?.pause).not.toHaveProperty("pollClaimToken");
    expect(change?.notices.map((notice) => notice.recipient).sort()).toEqual([
      "channel:refund-approval-channel",
      "listener:audit-listener",
    ]);
  });

  it("keeps no usage key when the answer had none", () => {
    const change = answeredAsSeen(sent, "mine", DECIDED_ANSWER, at(7), NO_RECIPIENTS);

    expect(change?.pause.answer).toStrictEqual({ decision: { approved: true }, actor: undefined });
  });

  it("is refused for another token, at or after the deadline, on a closed pause, and for an Invalid Date; an unsent pause writes no notice", () => {
    expect(answeredAsSeen(sent, "other", DECIDED_ANSWER, at(7), NO_RECIPIENTS)).toBeUndefined();
    expect(
      answeredAsSeen({ ...sent, expiresAt: at(7) }, "mine", DECIDED_ANSWER, at(7), NO_RECIPIENTS),
    ).toBeUndefined();
    expect(
      answeredAsSeen({ ...sent, expiresAt: at(8) }, "mine", DECIDED_ANSWER, at(7), NO_RECIPIENTS)
        ?.pause.status,
    ).toBe(PauseStatus.Resolved);
    expect(
      answeredAsSeen(
        { ...sent, status: PauseStatus.Cancelled },
        "mine",
        DECIDED_ANSWER,
        at(7),
        NO_RECIPIENTS,
      ),
    ).toBeUndefined();
    expect(() =>
      answeredAsSeen(sent, "mine", DECIDED_ANSWER, new Date(Number.NaN), NO_RECIPIENTS),
    ).toThrow(/Invalid Date was given for at of a pause/);
    expect(
      answeredAsSeen({ ...sent, isSent: false }, "mine", DECIDED_ANSWER, at(7), {
        channel: "c",
        listeners: ["l"],
      })?.notices,
    ).toEqual([]);
  });

  it("is refused over a pause changed in place since it was checked, the claim still held (#1520); with no `seen` always", () => {
    const over = (pause: PauseRecord, seen: PauseSeen) =>
      resolveOnPollChange(pause, "mine", DECIDED_ANSWER, at(7), NO_RECIPIENTS, undefined, seen);
    const assigned = { ...sent, assignees: ["ann"], expiresAt: at(20) };

    expect(over(assigned, seenOf(assigned))?.pause.status).toBe(PauseStatus.Resolved);
    for (const change of [
      { assignees: ["bob"] },
      { assignees: undefined },
      { expiresAt: at(30) },
      { expiresAt: undefined },
      { trail: [...assigned.trail, ...assigned.trail] },
    ])
      expect(over({ ...assigned, ...change }, seenOf(assigned))).toBeUndefined();
    expect(over(assigned, undefined as never)).toBeUndefined();
  });
});

describe("#1492 the poll state a close clears", () => {
  const live = claimed({ pollConsecutiveFailures: 2, lastPolledAt: at(3), expiresAt: at(30) });

  it("withoutPoll drops the six fields and nothing else; unclaimed drops the claim only", () => {
    expect(withoutPoll(live)).toEqual({ ...pauseOf("p1"), isSent: true, expiresAt: at(30) });
    expect(unclaimed(live)).toEqual({
      ...polledPause({
        pollAttempts: 1,
        pollConsecutiveFailures: 2,
        lastPolledAt: at(3),
        expiresAt: at(30),
      }),
    });
  });

  it("resolve, cancel, expire and a decision at once leave none of it on the closed pause", () => {
    const withPoll = { ...live, ...expiringPauseOf("p1"), ...live };
    const closers = [
      resolveChange(withPoll, APPROVED_BY_MANAGER, at(7), NO_RECIPIENTS),
      cancelChange(withPoll, PauseResolution.Cancelled, at(7), NO_RECIPIENTS),
      expireChange({ ...withPoll, expiresAt: at(7) }, {}, at(7), NO_RECIPIENTS),
      decideChange(withPoll, DECIDED_ANSWER, at(7), seenOf(withPoll)),
    ];

    for (const closer of closers) {
      expect(closer).toBeDefined();
      for (const key of [
        "nextPollAt",
        "pollClaimedUntil",
        "pollClaimToken",
        "pollAttempts",
        "pollConsecutiveFailures",
        "lastPolledAt",
      ])
        expect(closer?.pause).not.toHaveProperty(key);
    }
  });
});

describe("#1492 markSent schedules the first poll", () => {
  it("a pending, unsent pause gets nextPollAt; one already sent keeps its schedule; a closed one gets none", () => {
    const unsent = pauseOf("p1");

    expect(markSentChange(unsent, NO_RECIPIENTS, undefined, at(5)).pause.nextPollAt).toEqual(at(5));
    expect(markSentChange(unsent, NO_RECIPIENTS).pause).not.toHaveProperty("nextPollAt");
    expect(
      markSentChange(
        { ...unsent, isSent: true, nextPollAt: at(5) },
        NO_RECIPIENTS,
        undefined,
        at(40),
      ).pause.nextPollAt,
    ).toEqual(at(5));
    expect(
      markSentChange({ ...unsent, status: PauseStatus.Cancelled }, NO_RECIPIENTS, undefined, at(5))
        .pause,
    ).not.toHaveProperty("nextPollAt");
    expect(() => markSentChange(unsent, NO_RECIPIENTS, undefined, new Date(Number.NaN))).toThrow(
      /nextPollAt/,
    );
  });
});
