/** #1664: the seven hotspots, each at its documented threshold and one step under it; the ranking and the judge-first flag. */
import { describe, expect, it } from "vitest";
import { NO_METRICS, NO_NODE } from "../../src/infrastructure/reflection-rollup-merge.js";
import type {
  LatencyBuckets,
  NodeRollupMetrics,
  ReflectionBucketMetrics,
  ReflectionRollupBucket,
} from "../../src/infrastructure/reflection-rollup-types.js";
import {
  hotspotsOf,
  HOTSPOT_THRESHOLDS,
  type HotspotThresholds,
} from "../../src/reflection/hotspot-detector.js";
import { workflowSummaryOf } from "../../src/reflection/summary.js";
import { asFixture } from "../helpers/as-fixture.js";

/** `count` observations in the bucket at `index`. */
const histogram = (index: number, count: number): LatencyBuckets =>
  asFixture<LatencyBuckets>(NO_NODE.latencyBuckets.map((_, at) => (at === index ? count : 0)));

const node = (more: Partial<NodeRollupMetrics>): NodeRollupMetrics => ({ ...NO_NODE, ...more });

function found(
  nodes: Readonly<Record<string, NodeRollupMetrics>>,
  more: Partial<ReflectionBucketMetrics> = {},
  thresholds: Partial<HotspotThresholds> = {},
) {
  const bucket: ReflectionRollupBucket = {
    ...NO_METRICS,
    tenantId: "acme",
    bucketStartMs: 0,
    bucketWidthMs: 3_600_000,
    workflow: "support",
    buildId: "b1",
    profile: "base",
    experimentId: "",
    variantId: "",
    isShadowDryRun: false,
    expiresAt: new Date(1),
    totalRuns: 10,
    ...more,
    nodes,
  };
  return hotspotsOf([workflowSummaryOf("support", [bucket])], thresholds);
}

const shown = (...args: Parameters<typeof found>) =>
  found(...args).map((one) => [one.kind, one.severity, one.node]);

describe("cost-pareto-hotspot", () => {
  const spent = (a: number, b: number, more: Partial<NodeRollupMetrics> = {}) => ({
    a: node({ visits: 100, spendMicros: a, ...more }),
    b: node({ visits: 100, spendMicros: b }),
  });
  const of = (a: number, more: Partial<NodeRollupMetrics> = {}, totalRuns = 10) =>
    shown(spent(a, 0, more), { totalSpendMicros: 100, totalRuns });

  it("is medium from 40 % of the spend and high from 70 %", () => {
    expect(of(39)).toEqual([]);
    expect(of(40)).toEqual([["cost-pareto-hotspot", "medium", "a"]]);
    expect(of(69)).toEqual([["cost-pareto-hotspot", "medium", "a"]]);
    expect(of(70)).toEqual([["cost-pareto-hotspot", "high", "a"]]);
  });

  it("is high from 50 % when 15 % of the visits were sent back by a judge", () => {
    expect(of(50, { judgeRetries: 15 })).toEqual([["cost-pareto-hotspot", "high", "a"]]);
    expect(of(50, { judgeRetries: 14 })).toEqual([["cost-pareto-hotspot", "medium", "a"]]);
    expect(of(49, { judgeRetries: 15 })).toEqual([["cost-pareto-hotspot", "medium", "a"]]);
  });

  it("needs 10 runs and some spend", () => {
    expect(of(100, {}, 9)).toEqual([]);
    expect(shown({ a: node({ visits: 100 }) }, { totalSpendMicros: 0 })).toEqual([]);
  });

  it("tells the share, and ranks the larger one first", () => {
    const hotspots = found(spent(42, 58), { totalSpendMicros: 100 });

    expect(hotspots.map((one) => one.node)).toEqual(["b", "a"]);
    expect(hotspots[0]?.metrics).toMatchObject({ spendShare: 0.58, spendMicros: 58, visits: 100 });
  });
});

describe("latency-bottleneck", () => {
  const of = (nodeAt: number, workflowAt: number, visits = 10) =>
    shown(
      { a: node({ visits, latencyBuckets: histogram(nodeAt, visits) }) },
      { durationBuckets: histogram(workflowAt, 10) },
    );

  it("is high at a p95 of 15 s, whatever the workflow's", () => {
    expect(of(7, 8)).toEqual([["latency-bottleneck", "high", "a"]]);
    // 14 500 ms of 57 750 ms: under 15 s and under half
    expect(of(6, 7)).toEqual([]);
  });

  it("is medium from half of the workflow's p95 and 1 s, high from three quarters and 2.5 s", () => {
    expect(of(4, 4)).toEqual([["latency-bottleneck", "medium", "a"]]); // 2 425 ms, all of it
    expect(of(5, 5)).toEqual([["latency-bottleneck", "high", "a"]]); // 4 875 ms, all of it
    expect(of(4, 5)).toEqual([]); // 2 425 of 4 875 ms: 49.7 %
    expect(of(3, 3)).toEqual([]); // 975 ms
  });

  it("needs 10 visits, and a workflow with a duration for the share", () => {
    expect(of(7, 7, 9)).toEqual([]);
    expect(
      shown({ a: node({ visits: 10, latencyBuckets: histogram(5, 10) }) }, { totalRuns: 10 }),
    ).toEqual([]);
  });
});

describe("tool-spin-hotspot", () => {
  const of = (toolSpins: number, visits: number) => shown({ a: node({ visits, toolSpins }) });

  it("is critical from 5 % of the visits, high from 1 % or from 3 spins", () => {
    expect(of(5, 100)).toEqual([["tool-spin-hotspot", "critical", "a"]]);
    expect(of(4, 100)).toEqual([["tool-spin-hotspot", "high", "a"]]);
    expect(of(1, 100)).toEqual([["tool-spin-hotspot", "high", "a"]]);
    expect(of(1, 101)).toEqual([]);
    expect(of(3, 1000)).toEqual([["tool-spin-hotspot", "high", "a"]]);
    expect(of(2, 1000)).toEqual([]);
    expect(of(0, 0)).toEqual([]);
  });
});

describe("cycle-max-visits-saturation", () => {
  const of = (more: Partial<NodeRollupMetrics>) => shown({ a: node({ visits: 100, ...more }) });

  it("is high from 10 % of the visits at the limit, or a judge's retry a visit", () => {
    expect(of({ maxVisitsHits: 10 })).toEqual([["cycle-max-visits-saturation", "high", "a"]]);
    expect(of({ maxVisitsHits: 9 })).toEqual([]);
    expect(of({ judgeRetries: 100 })).toEqual([["cycle-max-visits-saturation", "high", "a"]]);
    expect(of({ judgeRetries: 99 })).toEqual([]);
    expect(of({ visits: 0 })).toEqual([]);
  });
});

describe("prompt-cache-miss", () => {
  const of = (inputTokens: number, cachedInputTokens: number) =>
    shown({ a: node({ visits: 1, inputTokens, cachedInputTokens }) });

  it("is medium under a quarter cached of 50 000 input tokens", () => {
    expect(of(50_000, 12_499)).toEqual([["prompt-cache-miss", "medium", "a"]]);
    expect(of(50_000, 12_500)).toEqual([]);
    expect(of(49_999, 0)).toEqual([]);
  });
});

describe("abandoned-pause-hotspot", () => {
  const of = (pauseOpened: number, pauseExpiredOrAbandoned: number) =>
    shown({ a: node({ visits: 1, pauseOpened, pauseExpiredOrAbandoned }) });

  it("is high from a quarter of 10 pauses", () => {
    expect(of(12, 3)).toEqual([["abandoned-pause-hotspot", "high", "a"]]);
    expect(of(10, 2)).toEqual([]);
    expect(of(9, 9)).toEqual([]);
  });
});

describe("judge-human-drift and the ranking", () => {
  const nodes = {
    z: node({ visits: 10, toolSpins: 5 }),
    a: node({ visits: 10, toolSpins: 5, inputTokens: 60_000 }),
    m: node({ visits: 10, toolSpins: 9, maxVisitsHits: 5 }),
  };

  it("is critical at one disagreement, first of its workflow, and flags every sibling", () => {
    const hotspots = found(nodes, { judgeHumanDisagreements: 1, feedbackNegative: 1 });

    expect(hotspots.map((one) => [one.kind, one.node])).toEqual([
      ["judge-human-drift", undefined],
      ["tool-spin-hotspot", "m"],
      ["tool-spin-hotspot", "a"],
      ["tool-spin-hotspot", "z"],
      ["cycle-max-visits-saturation", "m"],
      ["prompt-cache-miss", "a"],
    ]);
    expect(hotspots.every((one) => one.judgeFirstBlocked)).toBe(true);
    expect(hotspots[0]).toMatchObject({
      severity: "critical",
      metrics: { judgeHumanDisagreements: 1 },
    });
  });

  it("flags nothing without one, nor another workflow", () => {
    expect(found(nodes).some((one) => one.judgeFirstBlocked)).toBe(false);
    const drifted = workflowSummaryOf("b", []);
    const other = workflowSummaryOf("a", []);
    const hotspots = hotspotsOf([
      {
        ...other,
        nodes: { n: { ...node({ visits: 10, toolSpins: 9 }), latencyMs: { p50: 0, p95: 0 } } },
      },
      { ...drifted, totals: { ...drifted.totals, judgeHumanDisagreements: 2 } },
    ]);

    expect(hotspots.map((one) => [one.workflow, one.kind, one.judgeFirstBlocked])).toEqual([
      ["b", "judge-human-drift", true],
      ["a", "tool-spin-hotspot", false],
    ]);
  });

  it("gives each an id of its workflow, kind and node, with levers and commands to run", () => {
    const hotspots = found(nodes);

    expect(new Set(hotspots.map((one) => one.id)).size).toBe(hotspots.length);
    expect(found(nodes)).toEqual(hotspots);
    for (const one of hotspots) {
      expect(one.discussionPrompts.length).toBeGreaterThan(0);
      expect(one.verificationCommands.length).toBeGreaterThan(0);
      expect(one.sampleExecutionIds).toEqual([]);
    }
  });

  it("writes the workflow's name into a command as one shell word", () => {
    const [one] = hotspotsOf([
      {
        ...workflowSummaryOf("a; rm 'x'", []),
        totals: { ...NO_METRICS, judgeHumanDisagreements: 1 },
      },
    ]);

    expect(one?.verificationCommands.join("\n")).toContain(`--workflow 'a; rm '\\''x'\\'''`);
  });
});

describe("the thresholds", () => {
  it("are a parameter: one given replaces its default, the rest stay", () => {
    const nodes = { a: node({ visits: 10, spendMicros: 30, toolSpins: 1 }) };

    expect(shown(nodes, { totalSpendMicros: 100 }, { costShare: 0.3 })).toEqual([
      ["tool-spin-hotspot", "critical", "a"],
      ["cost-pareto-hotspot", "medium", "a"],
    ]);
    expect(shown(nodes, { totalSpendMicros: 100 }, { costShare: 0.3, minRuns: 11 })).toEqual([
      ["tool-spin-hotspot", "critical", "a"],
    ]);
    expect(shown(nodes, {}, { costShare: undefined })).toHaveLength(1);
  });

  it.each([Number.NaN, -1, Number.POSITIVE_INFINITY])("refuse %s, naming the one", (value) => {
    expect(() => found({}, {}, { latencyShare: value })).toThrow(/latencyShare/);
  });

  it("have the documented defaults", () => {
    expect(HOTSPOT_THRESHOLDS).toEqual({
      minRuns: 10,
      costShare: 0.4,
      costShareHigh: 0.7,
      costShareHighWithRetries: 0.5,
      costRetryRate: 0.15,
      latencyP95Ms: 15_000,
      latencyShare: 0.5,
      latencyFloorMs: 1000,
      latencyShareHigh: 0.75,
      latencyFloorHighMs: 2500,
      spinRateCritical: 0.05,
      spinRate: 0.01,
      spinCount: 3,
      visitsLimitRate: 0.1,
      judgeRetriesPerVisit: 1,
      cacheInputTokens: 50_000,
      cachedShare: 0.25,
      pausesOpened: 10,
      pauseAbandonedRate: 0.25,
    });
  });
});
