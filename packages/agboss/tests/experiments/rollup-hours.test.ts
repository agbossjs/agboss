/** #1665 over #1664: the hours the monitor judges an arm by, read from the reflection rollups, and what the queue saw end beside them. */
import { describe, expect, it } from "vitest";
import {
  hoursOfRollups,
  notComparedShadowsOf,
  type NotComparedReader,
  type ReadExperiment,
  type RollupHour,
} from "../../src/experiments/rollup-hours.js";
import { ExperimentMode } from "../../src/experiments/types.js";
import type { EndedOfVariant } from "../../src/infrastructure/root-queue-results.js";
import { days, hours } from "../../src/units/index.js";

const bucket = (hour: number, totalRuns: number): RollupHour => ({
  ...{ bucketStartMs: hour * hours(1), bucketWidthMs: hours(1), totalRuns },
  ...{ failedRuns: 1, toolSpinRuns: 2, guardrailBlockedRuns: 3, stalledPauseRuns: 5 },
  ...{
    pauseCohortRuns: 9,
    pausesOpened: 6,
    pausesClosed: 7,
    totalSpendMicros: 8,
    durationBuckets: [1, 0, 2],
  },
});
const ended = (variantId: string, hour: number, count: number): EndedOfVariant => ({
  ...{ variantId, hourStartMs: hour * hours(1), ended: count },
});
const experiment = (mode = ExperimentMode.ProfileSplit, tenantScope = "*"): ReadExperiment => ({
  ...{ experimentId: "e-1", mode, workflow: "support", tenantScope },
  createdAt: new Date(hours(3)),
});

const readerOf = (
  buckets: readonly RollupHour[],
  rows: readonly EndedOfVariant[] = [],
  widthMs: number = hours(1),
) => {
  const asked: unknown[] = [];
  const read = hoursOfRollups({
    rollups: {
      queryBuckets: (filter) => {
        asked.push(filter);
        return Promise.resolve(buckets);
      },
    },
    rootQueue: { endedOfExperiment: () => Promise.resolve(rows) },
    widthMs,
  });
  return { asked, read };
};

describe("#1665: the hours of an arm", () => {
  it("are of that arm alone, the tenants, builds and profiles of an hour added up, oldest first", async () => {
    const { asked, read } = readerOf([bucket(2, 10), bucket(1, 3), bucket(2, 5)]);

    const observed = await read(experiment(), "v1");

    expect(asked).toEqual([{ experimentId: "e-1", variantId: "v1", scope: "include-canaries" }]);
    expect(observed.map((one) => [one.bucketStartMs / hours(1), one.totalRuns])).toEqual([
      [1, 3],
      [2, 15],
    ]);
    expect(observed[1]).toMatchObject({
      ...{ failedRuns: 2, toolSpinRuns: 4, guardrailBlockedRuns: 6 },
      ...{
        stalledPauseRuns: 10,
        pauseCohortRuns: 18,
        pausesOpened: 12,
        pausesClosed: 14,
        totalSpendMicros: 16,
      },
      durationBuckets: [2, 0, 4],
    });
  });

  it("carry how many roots of the arm ended, also in an hour no rollup is of", async () => {
    const { read } = readerOf(
      [bucket(1, 3)],
      [ended("v1", 1, 4), ended("v1", 2, 6), ended("v2", 1, 90)],
    );
    expect((await read(experiment(), "v1")).map((one) => [one.totalRuns, one.endedRuns])).toEqual([
      [3, 4],
      [0, 6],
    ]);
  });

  it("of an application whose rollups are a day wide carry the ends of the day", async () => {
    const day = { ...bucket(0, 9), bucketWidthMs: days(1) };
    const { read } = readerOf([day], [ended("v1", 1, 4), ended("v1", 23, 6)], days(1));
    expect((await read(experiment(), "v1")).map((one) => [one.totalRuns, one.endedRuns])).toEqual([
      [9, 10],
    ]);
  });

  it("around a change of the bucket width keep both periods of one start, and each ended root beside the one that counted it", async () => {
    const day = { ...bucket(0, 9), bucketWidthMs: days(1) };
    const { read } = readerOf(
      [day, bucket(0, 2), bucket(5, 4)],
      [ended("v1", 0, 5), ended("v1", 1, 6), ended("v1", 5, 5)],
    );
    const seen = await read(experiment(), "v1");
    expect(
      seen.map((one) => [
        one.bucketStartMs / hours(1),
        one.bucketWidthMs,
        one.totalRuns,
        one.endedRuns,
      ]),
    ).toEqual([
      [0, hours(1), 2, 2],
      [0, days(1), 9, 9],
      // one root more than anybody counted: it is missing, whichever hour it is told by
      [1, hours(1), 0, 1],
      [5, hours(1), 4, 4],
    ]);
  });

  it("of a mirror: a variant's are its shadows', control's the live traffic it draws from since it was created", async () => {
    const { asked, read } = readerOf([bucket(4, 1)], [ended("one", 4, 7)]);
    const mirror = ExperimentMode.ShadowMirror;

    const [shadow] = await read(experiment(mirror), "one");
    await read(experiment(mirror, "acme"), "control");
    await read(experiment(mirror), "control");

    const live = { workflow: "support", sinceMs: hours(3), scope: "include-canaries" };
    expect(asked).toEqual([
      { experimentId: "e-1", variantId: "one", scope: "shadow-only" },
      { ...live, tenantId: "acme" },
      { ...live, tenantId: undefined },
    ]);
    expect(shadow?.endedRuns).toBeUndefined();
  });
});

describe("the shadows nobody compares (#1665 r2 N1)", () => {
  it("are added up by variant and reason over the kept hours, other error codes aside", async () => {
    const asked: unknown[] = [];
    const buckets: Awaited<ReturnType<NotComparedReader["queryBuckets"]>> = [
      { variantId: "v2", errorCodeCounts: { "not-compared:refused": 1 } },
      { variantId: "v1", errorCodeCounts: { "not-compared:stale": 2, "tool.failed": 9 } },
      { variantId: "v1", errorCodeCounts: { "not-compared:stale": 3 } },
      { variantId: "v1", errorCodeCounts: { "not-compared:rate_limit": 1 } },
    ];
    const rollups: NotComparedReader = {
      queryBuckets: (filter) => {
        asked.push(filter);
        return Promise.resolve(buckets);
      },
    };

    expect(await notComparedShadowsOf(rollups, "e-1")).toEqual([
      { variantId: "v1", reason: "rate_limit", shadows: 1 },
      { variantId: "v1", reason: "stale", shadows: 5 },
      { variantId: "v2", reason: "refused", shadows: 1 },
    ]);
    expect(asked).toEqual([{ experimentId: "e-1", scope: "shadow-only" }]);
  });
});
