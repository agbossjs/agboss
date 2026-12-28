/**
 * #1664: targeted unit tests for reflection-checks shard — every validation error message,
 * name, cause, boundary check, filter default, merge tie-break, and bucket ordering key.
 */
import type { ReflectionAnomalySample } from "../../src/infrastructure/reflection-rollup-types.js";
import { asFixture } from "../helpers/as-fixture.js";
import { describe, expect, it } from "vitest";
import {
  assertReflectionLimit,
  assertReflectionScoreClaim,
  assertReflectionScoreRequestClaim,
  assertReflectionScoreRequestUpdate,
  assertReflectionScoreSettlement,
  assertReflectionWrite,
  ReflectionDeltaInvalidError,
} from "../../src/stores/index.js";
import { selectsAnomaly } from "../../src/infrastructure/reflection-rollup-filter.js";
import {
  bucketOfDelta,
  mergedBucket,
  NO_METRICS,
} from "../../src/infrastructure/reflection-rollup-merge.js";
import { compareBuckets } from "../../src/infrastructure/reflection-rollup-order.js";
import {
  deltaOf,
  metricsOf,
  sampleOf,
} from "../../src/testing/contracts/reflection-rollup-data.js";
import {
  requestClaimOf,
  requestUpdateOf,
} from "../../src/testing/contracts/reflection-rollup-request.cases.js";

const reasonOf = (fn: () => void): string => {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(ReflectionDeltaInvalidError);
    const err = error as ReflectionDeltaInvalidError;
    expect(err.name).toBe("ReflectionDeltaInvalidError");
    expect(err.message).toBe(
      `[reflection.invalid-delta] the reflection rollup was refused, nothing was written: ${err.reason}`,
    );
    return err.reason;
  }
  throw new Error("expected ReflectionDeltaInvalidError");
};

const baseClaim = () => ({
  tenantId: "acme",
  rootExecutionId: "run-1",
  threadId: "t-1",
  judgeHash: "j-1",
  claimId: "c-1",
  claimedAt: new Date(1000),
  claimedUntil: new Date(2000),
  expiresAt: new Date(3000),
});

const baseSettlement = () => ({
  tenantId: "acme",
  rootExecutionId: "run-1",
  judgeHash: "j-1",
  claimId: "c-1",
  state: "scored" as const,
  passed: true,
  spendMicros: 1,
  tokens: 2,
});

describe("ReflectionDeltaInvalidError and assertReflectionLimit", () => {
  it("keeps name, message, reason, and cause", () => {
    const cause = new Error("inner");
    const err = new ReflectionDeltaInvalidError({ reason: "bad field", cause });

    expect(err.name).toBe("ReflectionDeltaInvalidError");
    expect(err.reason).toBe("bad field");
    expect(err.cause).toBe(cause);
    expect(err.message).toBe(
      "[reflection.invalid-delta] the reflection rollup was refused, nothing was written: bad field",
    );
  });

  it("refuses invalid limits with the exact message", () => {
    expect(() => {
      assertReflectionLimit(0);
    }).toThrow("a reflection read's or sweep's limit is a positive whole number");
    expect(() => {
      assertReflectionLimit(1.5);
    }).toThrow("a reflection read's or sweep's limit is a positive whole number");
    expect(() => {
      assertReflectionLimit(1);
    }).not.toThrow();
  });
});

describe("assertReflectionWrite exact reasons", () => {
  const write = (
    patch: Record<string, unknown>,
    sample?: ReturnType<typeof sampleOf> | Record<string, unknown>,
  ) =>
    reasonOf(() => {
      assertReflectionWrite(
        { ...deltaOf(), ...patch },
        sample as ReturnType<typeof sampleOf> | undefined,
      );
    });

  it("checks runPhase anchors, countedUntil, and key fields", () => {
    expect(write({ runPhase: "xheld" })).toBe("runPhase is no phase of a run or a pause");
    expect(write({ runPhase: "heldx" })).toBe("runPhase is no phase of a run or a pause");
    expect(write({ countedUntil: new Date("bad") })).toBe("countedUntil is no valid Date");
    expect(write({ rootExecutionId: "" })).toBe("rootExecutionId is empty");
    expect(write({ rootExecutionId: 42 })).toBe("rootExecutionId is empty");
    expect(write({ bucketStartMs: 1.5 })).toBe("bucketStartMs is no whole number");
    expect(write({ bucketWidthMs: 0 })).toBe("bucketWidthMs is no whole number from 1");
    expect(write({ expiresAt: new Date("bad") })).toBe("expiresAt is no valid Date");
    expect(write({ anomalyReservoirPerBucket: 1.5 })).toBe(
      "anomalyReservoirPerBucket is no whole number from 0",
    );
    expect(write({ anomalyReservoirPerBucket: -1 })).toBe(
      "anomalyReservoirPerBucket is no whole number from 0",
    );
  });

  it("checks counters, histograms, entries by name, and forbidden names", () => {
    expect(write({ metrics: null })).toBe("no counters");
    expect(write({ metrics: "bad" })).toBe("no counters");
    expect(write({ metrics: { ...NO_METRICS, totalRuns: -1 } })).toBe(
      "totalRuns is no whole number from 0",
    );
    expect(write({ metrics: { ...NO_METRICS, durationBuckets: [0] } })).toBe(
      `durationBuckets is no histogram of ${String(NO_METRICS.durationBuckets.length)} counts`,
    );
    expect(write({ metrics: { ...NO_METRICS, nodes: null } })).toBe("nodes: no entries by name");
    expect(write({ metrics: { ...NO_METRICS, nodes: "bad" } })).toBe("nodes: no entries by name");
    expect(
      write({
        metrics: { ...NO_METRICS, nodes: Object.fromEntries([["__proto__", {}]]) },
      }),
    ).toBe("nodes: __proto__ is a name no entry may have");
    expect(write({ metrics: { ...NO_METRICS, nodes: { a: null } } })).toBe("nodes: no counters");
    expect(write({ metrics: { ...NO_METRICS, errorCodeCounts: { e: -1 } } })).toBe(
      "errorCodeCounts: a count is no whole number from 0",
    );
    expect(write({ metrics: { ...NO_METRICS, errorCodeCounts: null } })).toBe(
      "errorCodeCounts: no entries by name",
    );
  });

  it("checks every sample foreign key, date, spendMicros, and durationMs bounds", () => {
    const baseDelta = deltaOf();
    const base = sampleOf("s-1", 0, { executionId: baseDelta.rootExecutionId });
    const writeBase = (sample: Record<string, unknown>) =>
      reasonOf(() => {
        assertReflectionWrite(baseDelta, asFixture<ReflectionAnomalySample>(sample));
      });
    expect(writeBase({ ...base, tenantId: "other" })).toBe(
      "the sample's tenantId is not its delta's",
    );
    expect(writeBase({ ...base, executionId: "other" })).toBe(
      "the sample's executionId is not its delta's",
    );
    expect(writeBase({ ...base, workflow: "other" })).toBe(
      "the sample's workflow is not its delta's",
    );
    expect(writeBase({ ...base, experimentId: "exp" })).toBe(
      "the sample's experimentId is not its delta's",
    );
    expect(writeBase({ ...base, variantId: "v" })).toBe(
      "the sample's variantId is not its delta's",
    );
    expect(writeBase({ ...base, isShadowDryRun: true })).toBe(
      "the sample's isShadowDryRun is not its delta's",
    );
    expect(writeBase({ ...base, recordedAt: new Date("bad") })).toBe(
      "the sample's recordedAt is no valid Date",
    );
    expect(writeBase({ ...base, expiresAt: new Date("bad") })).toBe(
      "the sample's expiresAt is no valid Date",
    );
    expect(writeBase({ ...base, spendMicros: -1 })).toBe(
      "the sample's spendMicros is no whole number from 0",
    );
    expect(writeBase({ ...base, durationMs: "5" })).toBe("the sample's durationMs is no duration");
    expect(() => {
      assertReflectionWrite(
        baseDelta,
        sampleOf("s-ok", 0, {
          executionId: baseDelta.rootExecutionId,
          durationMs: Number.MAX_SAFE_INTEGER,
        }),
      );
    }).not.toThrow();
  });
});

describe("score claim, settlement, and score request checks", () => {
  it("checks claimScore fields, dates, and equal expiresAt/claimedUntil boundary", () => {
    expect(
      reasonOf(() => {
        assertReflectionScoreClaim({ ...baseClaim(), tenantId: "" });
      }),
    ).toBe("the claim's tenantId is empty");
    expect(
      reasonOf(() => {
        assertReflectionScoreClaim({ ...baseClaim(), rootExecutionId: 123 as never });
      }),
    ).toBe("the claim's rootExecutionId is empty");
    expect(
      reasonOf(() => {
        assertReflectionScoreClaim({ ...baseClaim(), claimedAt: new Date("bad") });
      }),
    ).toBe("the claim's claimedAt is no valid Date");
    expect(
      reasonOf(() => {
        assertReflectionScoreClaim({ ...baseClaim(), claimedUntil: new Date(1000) });
      }),
    ).toBe("the claim's claimedUntil is not after claimedAt");
    expect(
      reasonOf(() => {
        assertReflectionScoreClaim({ ...baseClaim(), expiresAt: new Date(1999) });
      }),
    ).toBe("the claim's expiresAt is before claimedUntil");
    expect(() => {
      assertReflectionScoreClaim({ ...baseClaim(), expiresAt: new Date(2000) });
    }).not.toThrow();
  });

  it("checks settleScore state, passed, spend, tokens, and delta verdict/run matching", () => {
    expect(
      reasonOf(() => {
        assertReflectionScoreSettlement({ ...baseSettlement(), claimId: "" });
      }),
    ).toBe("the settlement's claimId is empty");
    expect(
      reasonOf(() => {
        assertReflectionScoreSettlement({ ...baseSettlement(), state: "bogus" as never });
      }),
    ).toBe("the settlement's state is none");
    expect(
      reasonOf(() => {
        assertReflectionScoreSettlement({ ...baseSettlement(), passed: undefined });
      }),
    ).toBe("the settlement's passed goes with a scored run only");
    expect(
      reasonOf(() => {
        assertReflectionScoreSettlement({ ...baseSettlement(), spendMicros: -1 });
      }),
    ).toBe("the settlement's spendMicros is no whole number from 0");
    expect(
      reasonOf(() => {
        assertReflectionScoreSettlement({ ...baseSettlement(), tokens: -1 });
      }),
    ).toBe("the settlement's tokens is no whole number from 0");
    expect(
      reasonOf(() => {
        assertReflectionScoreSettlement({
          ...baseSettlement(),
          state: "failed",
          passed: undefined,
          delta: deltaOf({ metrics: metricsOf({ judgeFailedRuns: 1 }) }),
        });
      }),
    ).toBe("the settlement's delta has a verdict its state has not");
    expect(
      reasonOf(() => {
        assertReflectionScoreSettlement({
          ...baseSettlement(),
          delta: deltaOf({ tenantId: "other", rootExecutionId: "run-1" }),
        });
      }),
    ).toBe("the settlement's delta is of another run");
    expect(
      reasonOf(() => {
        assertReflectionScoreSettlement({
          ...baseSettlement(),
          delta: deltaOf({ tenantId: "acme", rootExecutionId: "other" }),
        });
      }),
    ).toBe("the settlement's delta is of another run");
  });

  it("checks score request claim and update exact reasons", () => {
    expect(
      reasonOf(() => {
        assertReflectionScoreRequestClaim(requestClaimOf({ tenantId: "" }));
      }),
    ).toBe("the request's tenantId is empty");
    expect(
      reasonOf(() => {
        assertReflectionScoreRequestClaim(requestClaimOf({ requestKey: 42 as never }));
      }),
    ).toBe("the request's requestKey is empty");
    expect(
      reasonOf(() => {
        assertReflectionScoreRequestClaim(requestClaimOf({ claimedAt: new Date("bad") }));
      }),
    ).toBe("the request's claimedAt is no valid Date");
    expect(
      reasonOf(() => {
        assertReflectionScoreRequestClaim(
          requestClaimOf({ claimedAt: new Date(2000), claimedUntil: new Date(2000) }),
        );
      }),
    ).toBe("the request's claimedUntil is not after claimedAt");
    expect(
      reasonOf(() => {
        assertReflectionScoreRequestClaim(
          requestClaimOf({
            claimedAt: new Date(1000),
            claimedUntil: new Date(3000),
            expiresAt: new Date(2000),
          }),
        );
      }),
    ).toBe("the request's expiresAt is before claimedUntil");

    const req = requestClaimOf();
    expect(
      reasonOf(() => {
        assertReflectionScoreRequestUpdate(requestUpdateOf(req, { claimId: "" }));
      }),
    ).toBe("the request's claimId is empty");
    expect(
      reasonOf(() => {
        assertReflectionScoreRequestUpdate(requestUpdateOf(req, { report: "" }));
      }),
    ).toBe("the request's report is empty");
    expect(
      reasonOf(() => {
        assertReflectionScoreRequestUpdate(requestUpdateOf(req, { claimedUntil: new Date("bad") }));
      }),
    ).toBe("the request's claimedUntil is no valid Date");
    expect(
      reasonOf(() => {
        assertReflectionScoreRequestUpdate(requestUpdateOf(req, { spendMicros: -1 }));
      }),
    ).toBe("the request's spendMicros is no whole number from 0");
    expect(
      reasonOf(() => {
        assertReflectionScoreRequestUpdate(requestUpdateOf(req, { tokens: -1 }));
      }),
    ).toBe("the request's tokens is no whole number from 0");
  });
});

describe("filter defaults, merge tie-break, and shadow bucket order", () => {
  it("selectsAnomaly defaults scope to primary and matches empty experiment/variant against undefined", () => {
    const plain = sampleOf("a", 0);
    const shadow = sampleOf("b", 0, { isShadowDryRun: true });
    expect(
      selectsAnomaly({ tenantId: "acme", limit: 10, experimentId: "", variantId: "" }, plain),
    ).toBe(true);
    expect(selectsAnomaly({ tenantId: "acme", limit: 10 }, shadow)).toBe(false);
  });

  it("mergedBucket keeps kept.expiresAt reference on equal timestamps", () => {
    const kept = bucketOfDelta(deltaOf({ expiresAt: new Date(2000) }));
    const merged = mergedBucket(kept, deltaOf({ expiresAt: new Date(2000) }));
    expect(merged.expiresAt).toBe(kept.expiresAt);
  });

  it("compareBuckets orders primary before shadow when all other keys match", () => {
    const primary = bucketOfDelta(deltaOf({ isShadowDryRun: false }));
    const shadow = bucketOfDelta(deltaOf({ isShadowDryRun: true }));
    expect(compareBuckets(primary, shadow)).toBeLessThan(0);
    expect(compareBuckets(shadow, primary)).toBeGreaterThan(0);
  });
});
