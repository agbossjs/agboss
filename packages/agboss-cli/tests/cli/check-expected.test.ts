/**
 * #1550: what `check --stats` and `describe --stats` print under a start's worst case — the figures of the stats file that
 * are this start's, their share of the worst case where the report has one, and `[stats.mixed-builds]` when they are of
 * another build. The shard `cli-expectations` mutates `cli/check-expected.ts`.
 */
import { describe, expect, it } from "vitest";
import { WorstCaseMeasure } from "@agboss/core/internal";
import type { StartExpectationStats } from "@agboss/core";
import { startExpectationOf } from "../../src/cli/check-expected.js";

const stats = (over: Partial<StartExpectationStats> = {}): StartExpectationStats => ({
  workflow: "w",
  start: "s",
  source: "execution-history",
  mixedBuilds: false,
  sampleCount: 120,
  nonFinishedCount: 0,
  snapshotHash: "mine",
  activeDurationMs: { p50: 1000, p95: 2000, p99: 4000 },
  wallDurationMs: { p50: 1, p95: 1, p99: 1 },
  outputTokens: { p50: 100, p95: 200, p99: 400 },
  spendUsd: { p50: 0, p95: 0, p99: 0 },
  ...over,
});
const rows = [
  { measure: WorstCaseMeasure.Time, total: 20, madeUp: "" },
  { measure: WorstCaseMeasure.Tokens, total: 2000, madeUp: "" },
];
const start = { workflow: "w", start: "s" };

describe("#1550: a start's expected rows", () => {
  it("are the stats of the current build, with the share of the worst case's seconds and tokens", () => {
    const found = startExpectationOf(start, rows, { stats: [stats()], ownHash: "mine" });

    expect(found?.stats.sampleCount).toBe(120);
    expect(found?.lines.at(1)).toBe(
      "  active time    p50 1 s · p95 2 s (10% of worst case) · p99 4 s (20% of worst case)",
    );
    expect(found?.lines.at(2)).toBe(
      "  output tokens  p50 100 · p95 200 (10% of worst case) · p99 400 (20% of worst case)",
    );
    expect(found?.lines).toHaveLength(4);
    expect(found?.lines.at(-1)).toBe("  spend USD      p50 $0.0000 · p95 $0.0000 · p99 $0.0000");
  });

  it("a report with no worst-case rows gives no share, and a start the file does not know gives nothing", () => {
    const found = startExpectationOf(start, [], { stats: [stats()], ownHash: "mine" });

    expect(found?.lines.join("\n")).not.toContain("of worst case");
    expect(
      startExpectationOf({ workflow: "w", start: "other" }, rows, {
        stats: [stats()],
        ownHash: "mine",
      }),
    ).toBeUndefined();
  });

  it("a file of another build says so, naming both snapshots; one with no snapshot says unknown", () => {
    const other = startExpectationOf(start, rows, {
      stats: [stats({ snapshotHash: "theirs" })],
      ownHash: "mine",
    });
    const none = startExpectationOf(start, rows, {
      stats: [stats({ snapshotHash: undefined })],
      ownHash: "mine",
    });

    expect(other?.lines.at(-1)).toBe(
      "[stats.mixed-builds] these figures are of another build than this source (snapshot theirs, not mine): read them as a guide, not as this build's",
    );
    expect(none?.lines.at(-1)).toContain("(snapshot unknown, not mine)");
  });
});
