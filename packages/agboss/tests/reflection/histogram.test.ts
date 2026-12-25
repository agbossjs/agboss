/** #1664: the fixed latency histogram of the rollups. */
import { describe, expect, it } from "vitest";
import { LATENCY_BOUNDS_MS } from "../../src/infrastructure/reflection-rollup-merge.js";
import { latencyBucketsOf, latencyIndexOf, percentileMs } from "../../src/reflection/histogram.js";
import { latencyOf } from "../../src/testing/contracts/reflection-rollup-data.js";

const HOUR = 3_600_000;

describe("the latency histogram (#1664)", () => {
  it("has a bucket for each time up to 24 hours: agent runs take hours", () => {
    expect(LATENCY_BOUNDS_MS).toEqual([
      ...[50, 200, 500, 1000, 2500, 5000, 15_000, 60_000],
      ...[120_000, 300_000, 600_000, 1_800_000, HOUR, 3 * HOUR, 8 * HOUR, 24 * HOUR],
    ]);
  });

  it("tells a run of ten minutes from one of a minute, and one of eight hours from one of three", () => {
    const p95Of = (ms: number) => percentileMs(latencyBucketsOf(ms), 0.95);
    expect(p95Of(600_000)).toBeGreaterThan(4 * p95Of(61_000));
    expect(p95Of(8 * HOUR)).toBeGreaterThan(2 * p95Of(3 * HOUR));
  });

  it.each([
    [0, 0],
    [50, 0],
    [51, 1],
    [200, 1],
    [201, 2],
    [500, 2],
    [501, 3],
    [1000, 3],
    [1001, 4],
    [2500, 4],
    [2501, 5],
    [5000, 5],
    [5001, 6],
    [15000, 6],
    [15001, 7],
    [60000, 7],
    [60001, 8],
    [120_000, 8],
    [120_001, 9],
    [HOUR, 12],
    [24 * HOUR, 15],
    [24 * HOUR + 1, 16],
    [1_000 * HOUR, 16],
  ])("puts %i ms in bucket %i (an upper bound is inclusive)", (ms, index) => {
    expect(latencyIndexOf(ms)).toBe(index);
  });

  it("counts one observation in its bucket", () => {
    expect(latencyBucketsOf(300)).toEqual([0, 0, 1, ...Array.from({ length: 14 }, () => 0)]);
  });

  it("puts a negative or non-finite time in the first bucket: a clock that went back is no slow run", () => {
    expect(latencyIndexOf(-5)).toBe(0);
    expect(latencyIndexOf(Number.NaN)).toBe(0);
  });

  it("interpolates a percentile inside the bucket it falls in", () => {
    // 5 in (50, 200], 4 in (200, 500], 1 above 24 h
    const buckets = latencyOf({ 1: 5, 2: 4, 16: 1 });

    expect(percentileMs(buckets, 0.5)).toBe(200);
    expect(percentileMs(buckets, 0.6)).toBe(275);
    expect(percentileMs(buckets, 0.9)).toBe(500);
    expect(percentileMs(buckets, 0.1)).toBe(80);
  });

  it.each([
    [{ 0: 1 }, 0.5, 25],
    [{ 6: 1 }, 0.95, 14_500],
    [{ 7: 1 }, 0.95, 57_750],
    [{ 8: 1 }, 0.95, 117_000],
    [{ 15: 1 }, 0.5, 16 * HOUR],
    [{ 3: 3 }, 0.5, 750],
    // 95 % of 3 is 2.85: rounded to the millisecond
    [{ 3: 3 }, 0.95, 975],
    [{ 0: 2, 3: 1 }, 0.95, 925],
  ] as const)("reads %j at %d as %d ms", (counts, quantile, ms) => {
    expect(percentileMs(latencyOf(counts), quantile)).toBe(ms);
  });

  it("reads the open last bucket as its lower bound, never an invented upper one", () => {
    expect(percentileMs(latencyOf({ 1: 5, 2: 4, 16: 1 }), 0.95)).toBe(24 * HOUR);
    expect(percentileMs(latencyOf({ 16: 7 }), 0.5)).toBe(24 * HOUR);
  });

  it("is 0 when nothing was observed, and the lower edge of the first bucket used at the quantile 0", () => {
    expect(percentileMs(latencyOf(), 0.95)).toBe(0);
    expect(percentileMs(latencyOf({ 2: 4 }), 0)).toBe(200);
  });
});
