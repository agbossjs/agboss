/** #1664: the rules every reflection store shares through `@agboss/core/stores`: who gets a claimed row, and how a kept bucket is read. */
import { describe, expect, it } from "vitest";
import {
  LATENCY_BOUNDS_MS,
  NO_METRICS,
  reflectionMetricsOfText,
  reflectionScoreClaimed,
  reflectionScoreRequestClaimed,
} from "../../src/stores/index.js";

const NOW = new Date("2026-12-24T10:00:00.000Z");
const LATER = new Date(NOW.getTime() + 1);

describe("reflectionScoreClaimed (#1664)", () => {
  const claim = { claimId: "mine", claimedAt: NOW };
  const held = { claimId: "theirs", state: "claimed", attempts: 2, claimedUntil: NOW } as const;

  it("gives a run nobody scored", () => {
    expect(reflectionScoreClaimed(undefined, claim)).toEqual({ isClaimed: true, lostAttempts: 0 });
  });

  it("gives a run whose holder's time is up, to the millisecond, with every attempt before it lost", () => {
    expect(reflectionScoreClaimed(held, claim)).toEqual({ isClaimed: true, lostAttempts: 2 });
    expect(reflectionScoreClaimed({ ...held, claimedUntil: LATER }, claim)).toEqual({
      isClaimed: false,
      state: "claimed",
    });
  });

  it("gives its own run again before its time is up, its own attempt not lost", () => {
    const own = { ...held, claimId: "mine", claimedUntil: LATER };
    expect(reflectionScoreClaimed(own, claim)).toEqual({ isClaimed: true, lostAttempts: 1 });
  });

  it.each(["scored", "failed"] as const)("gives a run that is %s to nobody", (state) => {
    for (const claimId of ["mine", "theirs"])
      expect(reflectionScoreClaimed({ ...held, claimId, state }, claim)).toEqual({
        isClaimed: false,
        state,
      });
  });
});

describe("reflectionScoreRequestClaimed (#1664)", () => {
  const claim = { requestHash: "asked", claimedAt: NOW };
  const kept = { requestHash: "asked", claimedUntil: NOW, spendMicros: 7, tokens: 3 };
  const refused = { isClaimed: false, requestHash: "asked", report: undefined };

  it("gives a free key with nothing spent", () => {
    const free = { isClaimed: true, spendMicros: 0, tokens: 0 };
    expect(reflectionScoreRequestClaimed(undefined, claim)).toEqual(free);
  });

  it("gives the key of a lost holder, to the millisecond, with what it had spent", () => {
    const taken = { isClaimed: true, spendMicros: 7, tokens: 3 };
    expect(reflectionScoreRequestClaimed(kept, claim)).toEqual(taken);
    expect(reflectionScoreRequestClaimed({ ...kept, claimedUntil: LATER }, claim)).toEqual(refused);
  });

  it("answers an ended request with its report, and another request with whose key it is", () => {
    const ended = { ...kept, report: "{}" };
    expect(reflectionScoreRequestClaimed(ended, claim)).toEqual({ ...refused, report: "{}" });
    const other = { ...kept, requestHash: "other" };
    expect(reflectionScoreRequestClaimed(other, claim)).toEqual({
      ...refused,
      requestHash: "other",
    });
  });
});

describe("reflectionMetricsOfText (#1664)", () => {
  const read = (metrics: object) => reflectionMetricsOfText(JSON.stringify(metrics), { row: "1" });

  it("reads back what a store keeps", () => {
    expect(read(NO_METRICS)).toEqual(NO_METRICS);
  });

  it("refuses a histogram with a bucket too few or too many, and a counter that is missing", () => {
    const few = LATENCY_BOUNDS_MS.map(() => 0);
    expect(() => read({ ...NO_METRICS, durationBuckets: few })).toThrow();
    expect(() => read({ ...NO_METRICS, queueWaitBuckets: [...few, 0, 0] })).toThrow();
    expect(() => read({ ...NO_METRICS, totalRuns: undefined })).toThrow();
  });
});
