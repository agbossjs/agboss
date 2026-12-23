/** #1664: the fixed latency histogram of the rollups. */
import { describe, expect, it } from "vitest";
import {
  LATENCY_BOUNDS_MS,
  latencyBucketsOf,
  latencyIndexOf,
  percentileBoundMs,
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

  it("reads a percentile as the upper bound of the bucket it falls in, null in the overflow, undefined when empty", () => {
    const buckets = [0, 5, 4, 0, 0, 0, 0, 0, 1] as const;

    expect(percentileBoundMs(buckets, 0.5)).toBe(200);
    expect(percentileBoundMs(buckets, 0.6)).toBe(500);
    expect(percentileBoundMs(buckets, 0.9)).toBe(500);
    expect(percentileBoundMs(buckets, 0.95)).toBeNull();
    expect(percentileBoundMs([0, 0, 0, 0, 0, 0, 0, 0, 0], 0.5)).toBeUndefined();
  });
});
