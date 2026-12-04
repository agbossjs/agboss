import { describe, expect, it } from "vitest";
import { mayClaim } from "../../src/infrastructure/child-claim.js";
import { queuedChild } from "../../src/testing/contracts/queued-child.js";

/** #1465 part 2: whether a build with an eligibility may claim a queued child — the rule every store's atomic claim keeps to. */

const KEY = "order:order:launch";
const built = (over: Record<string, unknown> = {}) =>
  queuedChild("c-1", {
    buildId: "v1",
    snapshotHash: "h1",
    buildSequence: 3,
    entryKey: KEY,
    ...over,
  });
const allowing = (buildSequence: number, ...entries: [string, string][]) => ({
  buildSequence,
  entries: entries.map(([snapshotHash, entryKey]) => ({ snapshotHash, entryKey })),
});

describe("whether a build may claim a queued child", () => {
  it("may claim anything when it gives no eligibility (an instance with no build of its own)", () => {
    expect(mayClaim(built(), undefined)).toBe(true);
    expect(mayClaim(built({ buildSequence: 99, snapshotHash: "unknown" }), undefined)).toBe(true);
  });

  it("may claim a child with no recorded snapshot, whatever it gives", () => {
    expect(mayClaim(queuedChild("c-1"), allowing(1))).toBe(true);
    expect(mayClaim(built({ snapshotHash: undefined, buildSequence: 99 }), allowing(1))).toBe(true);
  });

  it("may claim a child whose pair is allowed and whose rank is the build's or below", () => {
    expect(mayClaim(built(), allowing(3, ["h1", KEY]))).toBe(true);
    expect(mayClaim(built(), allowing(4, ["h1", KEY]))).toBe(true);
  });

  it("may not claim a child of a higher rank", () => {
    expect(mayClaim(built(), allowing(2, ["h1", KEY]))).toBe(false);
  });

  it("may not claim a child whose pair is not allowed: the snapshot and the entry go together", () => {
    expect(mayClaim(built(), allowing(9))).toBe(false);
    expect(mayClaim(built(), allowing(9, ["h2", KEY]))).toBe(false);
    expect(mayClaim(built(), allowing(9, ["h1", "other:order:launch"]))).toBe(false);
    expect(mayClaim(built(), allowing(9, ["h2", KEY], ["h1", "other:order:launch"]))).toBe(false);
    expect(mayClaim(built(), allowing(9, ["h2", KEY], ["h1", KEY]))).toBe(true);
  });

  it("fails closed for a row that names a snapshot but no rank, or no entry", () => {
    expect(mayClaim(built({ buildSequence: undefined }), allowing(1_000_000, ["h1", KEY]))).toBe(
      false,
    );
    expect(mayClaim(built({ entryKey: undefined }), allowing(9, ["h1", KEY]))).toBe(false);
  });
});
