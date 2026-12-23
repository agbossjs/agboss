/** #1664: the fixed latency histogram of the rollups. */
import { describe, expect, it } from "vitest";
import {
  LATENCY_BOUNDS_MS,
  latencyBucketsOf,
  latencyIndexOf,
  percentileMs,
} from "../../src/reflection/histogram.js";

describe("the latency histogram (#1664)", () => {
  it("has the nine buckets of the spec: <=50, <=200, <=500, <=1000, <=2500, <=5000, <=15000, <=60000, >60000 ms", () => {
    expect(LATENCY_BOUNDS_MS).toEqual([50, 200, 500, 1000, 2500, 5000, 15000, 60000]);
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
    [10_000_000, 8],
  ])("puts %i ms in bucket %i (an upper bound is inclusive)", (ms, index) => {
    expect(latencyIndexOf(ms)).toBe(index);
  });

  it("counts one observation in its bucket", () => {
    expect(latencyBucketsOf(300)).toEqual([0, 0, 1, 0, 0, 0, 0, 0, 0]);
  });

  it("puts a negative or non-finite time in the first bucket: a clock that went back is no slow run", () => {
    expect(latencyIndexOf(-5)).toBe(0);
    expect(latencyIndexOf(Number.NaN)).toBe(0);
  });

  it("interpolates a percentile inside the bucket it falls in", () => {
    // 5 in (50, 200], 4 in (200, 500], 1 above 60 000
    const buckets = [0, 5, 4, 0, 0, 0, 0, 0, 1] as const;

    expect(percentileMs(buckets, 0.5)).toBe(200);
    expect(percentileMs(buckets, 0.6)).toBe(275);
    expect(percentileMs(buckets, 0.9)).toBe(500);
    expect(percentileMs(buckets, 0.1)).toBe(80);
  });

  it.each([
    [[1, 0, 0, 0, 0, 0, 0, 0, 0], 0.5, 25],
    [[0, 0, 0, 0, 0, 0, 1, 0, 0], 0.95, 14_500],
    [[0, 0, 0, 0, 0, 0, 0, 1, 0], 0.95, 57_750],
    [[0, 0, 0, 3, 0, 0, 0, 0, 0], 0.5, 750],
    // 95 % of 3 is 2.85: rounded to the millisecond
    [[0, 0, 0, 3, 0, 0, 0, 0, 0], 0.95, 975],
    [[2, 0, 0, 1, 0, 0, 0, 0, 0], 0.95, 925],
  ] as const)("reads %j at %d as %d ms", (buckets, quantile, ms) => {
    expect(percentileMs(buckets, quantile)).toBe(ms);
  });

  it("reads the open last bucket as its lower bound, never an invented upper one", () => {
    expect(percentileMs([0, 5, 4, 0, 0, 0, 0, 0, 1], 0.95)).toBe(60_000);
    expect(percentileMs([0, 0, 0, 0, 0, 0, 0, 0, 7], 0.5)).toBe(60_000);
  });

  it("is 0 when nothing was observed, and the lower edge of the first bucket used at the quantile 0", () => {
    expect(percentileMs([0, 0, 0, 0, 0, 0, 0, 0, 0], 0.95)).toBe(0);
    expect(percentileMs([0, 0, 4, 0, 0, 0, 0, 0, 0], 0)).toBe(200);
  });
});
