/** #1664: the pure arithmetic of the reflection rollups. */
import { describe, expect, it } from "vitest";
import {
  addedByName,
  addedMetrics,
  bucketOfDelta,
  mergedBucket,
  NO_METRICS,
} from "../../src/infrastructure/reflection-rollup-merge.js";
import {
  byText,
  compareBuckets,
  surplusOf,
} from "../../src/infrastructure/reflection-rollup-order.js";
import {
  deltaOf,
  metricsOf,
  sampleOf,
} from "../../src/testing/contracts/reflection-rollup-data.js";

describe("reflection rollup merge (#1664)", () => {
  it("adds entries by name, a name like __proto__ being an entry like any other", () => {
    const left = Object.fromEntries([
      ["__proto__", 1],
      ["a", 1],
    ]);
    const right = Object.fromEntries([
      ["__proto__", 2],
      ["b", 5],
    ]);

    const sum = addedByName(left, right, (one, other) => one + other);

    expect(Object.getOwnPropertyDescriptor(sum, "__proto__")?.value).toBe(3);
    expect(Object.getPrototypeOf(sum)).toBe(Object.prototype);
    expect(sum).toMatchObject({ a: 1, b: 5 });
  });

  it("adds every counter, histogram bucket and node field of a delta to the kept ones", () => {
    const one = metricsOf({
      totalRuns: 1,
      succeededRuns: 2,
      failedRuns: 3,
      cancelledRuns: 4,
      heldRuns: 5,
      toolSpinRuns: 6,
      cycleSaturatedRuns: 7,
      guardrailBlockedRuns: 8,
      feedbackPositive: 9,
      feedbackNegative: 10,
      judgePassedRuns: 11,
      judgeFailedRuns: 12,
      judgeHumanDisagreements: 13,
      totalInputTokens: 14,
      totalCachedInputTokens: 15,
      totalOutputTokens: 16,
      totalSpendMicros: 17,
      durationBuckets: [1, 2, 3, 4, 5, 6, 7, 8, 9],
      queueWaitBuckets: [9, 8, 7, 6, 5, 4, 3, 2, 1],
      openPausedRuns: 18,
      stalledPauseRuns: 19,
      nodes: {
        n: {
          visits: 1,
          errors: 2,
          judgeRetries: 3,
          judgeFailures: 4,
          maxVisitsHits: 5,
          toolSpins: 6,
          guardrailBlocks: 7,
          pauseOpened: 8,
          pauseExpiredOrAbandoned: 9,
          toolApprovalsDeclinedOrEdited: 10,
          inputTokens: 11,
          cachedInputTokens: 12,
          outputTokens: 13,
          spendMicros: 14,
          latencyBuckets: [1, 1, 1, 1, 1, 1, 1, 1, 1],
        },
      },
      errorCodeCounts: { e: 20 },
    });

    const twice = addedMetrics(one, one);

    expect(twice.totalRuns).toBe(2);
    expect(twice.succeededRuns).toBe(4);
    expect(twice.failedRuns).toBe(6);
    expect(twice.cancelledRuns).toBe(8);
    expect(twice.heldRuns).toBe(10);
    expect(twice.toolSpinRuns).toBe(12);
    expect(twice.cycleSaturatedRuns).toBe(14);
    expect(twice.guardrailBlockedRuns).toBe(16);
    expect(twice.feedbackPositive).toBe(18);
    expect(twice.feedbackNegative).toBe(20);
    expect(twice.judgePassedRuns).toBe(22);
    expect(twice.judgeFailedRuns).toBe(24);
    expect(twice.judgeHumanDisagreements).toBe(26);
    expect(twice.totalInputTokens).toBe(28);
    expect(twice.totalCachedInputTokens).toBe(30);
    expect(twice.totalOutputTokens).toBe(32);
    expect(twice.totalSpendMicros).toBe(34);
    expect(twice.durationBuckets).toEqual([2, 4, 6, 8, 10, 12, 14, 16, 18]);
    expect(twice.queueWaitBuckets).toEqual([18, 16, 14, 12, 10, 8, 6, 4, 2]);
    expect(twice.openPausedRuns).toBe(36);
    expect(twice.stalledPauseRuns).toBe(38);
    expect(twice.errorCodeCounts).toEqual({ e: 40 });
    expect(twice.nodes["n"]).toEqual({
      visits: 2,
      errors: 4,
      judgeRetries: 6,
      judgeFailures: 8,
      maxVisitsHits: 10,
      toolSpins: 12,
      guardrailBlocks: 14,
      pauseOpened: 16,
      pauseExpiredOrAbandoned: 18,
      toolApprovalsDeclinedOrEdited: 20,
      inputTokens: 22,
      cachedInputTokens: 24,
      outputTokens: 26,
      spendMicros: 28,
      latencyBuckets: [2, 2, 2, 2, 2, 2, 2, 2, 2],
    });
  });

  it("keeps the later expiry and the kept width when a delta is merged", () => {
    const kept = bucketOfDelta(deltaOf({ expiresAt: new Date(2000) }));

    expect(
      mergedBucket(kept, deltaOf({ expiresAt: new Date(1000), bucketWidthMs: 5 })).expiresAt,
    ).toEqual(new Date(2000));
    expect(
      mergedBucket(kept, deltaOf({ expiresAt: new Date(3000), bucketWidthMs: 5 })),
    ).toMatchObject({
      expiresAt: new Date(3000),
      bucketWidthMs: kept.bucketWidthMs,
    });
  });

  it("orders texts by their bytes and a ring's surplus by newest, an id breaking a tie", () => {
    expect(byText("Z", "a")).toBeLessThan(0);
    expect(byText("é", "z")).toBeGreaterThan(0);
    const ring = [sampleOf("a", 1), sampleOf("b", 2), sampleOf("c", 2), sampleOf("d", 0)];

    expect(surplusOf(ring, 2)).toEqual(["a", "d"]);
    expect(surplusOf(ring, 4)).toEqual([]);
    expect(surplusOf(ring, 0)).toHaveLength(4);
  });

  it("orders buckets by their hour first, then by tenant", () => {
    const hour = bucketOfDelta(deltaOf());
    const next = bucketOfDelta(deltaOf({ bucketStartMs: hour.bucketStartMs + 1 }));
    const other = bucketOfDelta(deltaOf({ tenantId: "zed" }));

    expect([next, other, hour].sort(compareBuckets)).toEqual([hour, other, next]);
    expect(addedMetrics(NO_METRICS, NO_METRICS)).toEqual(NO_METRICS);
  });
});
