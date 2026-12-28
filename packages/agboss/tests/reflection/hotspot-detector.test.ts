/** #1664: the seven hotspots, each at its documented threshold and one step under it; the ranking and the judge-first flag. */
import { describe, expect, it } from "vitest";
import { NO_METRICS, NO_NODE } from "../../src/infrastructure/reflection-rollup-merge.js";
import type {
  LatencyBuckets,
  NodeRollupMetrics,
  ReflectionBucketMetrics,
  ReflectionRollupBucket,
} from "../../src/infrastructure/reflection-rollup-types.js";
import { ADVICE } from "../../src/reflection/hotspot-advice.js";
import {
  hotspotsOf,
  HOTSPOT_THRESHOLDS,
  type HotspotThresholds,
} from "../../src/reflection/hotspot-detector.js";
import { percentileMs } from "../../src/reflection/histogram.js";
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
    totalRuns: 20,
    ...more,
    nodes,
  };
  return hotspotsOf([workflowSummaryOf("support", [bucket])], thresholds).hotspots;
}

/** What a node alone in its workflow gives now, held to what it gave `before`. */
function besides(
  now: NodeRollupMetrics,
  before: NodeRollupMetrics,
  beforeRuns = 20,
): readonly (readonly [string, string, number | undefined])[] {
  const summaryOf = (one: NodeRollupMetrics, totalRuns: number) => ({
    ...workflowSummaryOf("support", []),
    totals: { ...NO_METRICS, totalRuns, totalSpendMicros: one.spendMicros },
    nodes: { a: { ...one, latencyMs: { p50: 0, p95: percentileMs(one.latencyBuckets, 0.95) } } },
  });
  return hotspotsOf([summaryOf(now, 20)], {}, [summaryOf(before, beforeRuns)]).hotspots.map(
    (one) => [one.kind, one.severity, one.metrics.growth],
  );
}

const shown = (...args: Parameters<typeof found>) =>
  found(...args).map((one) => [one.kind, one.severity, one.node]);

describe("cost-pareto-hotspot", () => {
  const spent = (a: number, b: number, more: Partial<NodeRollupMetrics> = {}) => ({
    a: node({ visits: 100, spendMicros: a, ...more }),
    b: node({ visits: 100, spendMicros: b }),
  });
  const of = (a: number, more: Partial<NodeRollupMetrics> = {}, totalRuns = 20) =>
    shown(spent(a, 1, more), { totalSpendMicros: 100, totalRuns });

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

  it("needs 20 runs and some spend", () => {
    expect(of(100, {}, 19)).toEqual([]);
    expect(shown({ a: node({ visits: 100 }) }, { totalSpendMicros: 0 })).toEqual([]);
  });

  it("says nothing of the share of a node that spends alone: it is always all of it", () => {
    const alone = { a: node({ visits: 100, spendMicros: 100 }), b: node({ visits: 100 }) };

    expect(shown(alone, { totalSpendMicros: 100 })).toEqual([]);
  });

  it("holds a node that spends alone to its own spend a visit in the window before", () => {
    const spending = (spendMicros: number) => node({ visits: 100, spendMicros });

    expect(besides(spending(149), spending(100))).toEqual([]);
    expect(besides(spending(150), spending(100))).toEqual([["cost-pareto-hotspot", "medium", 1.5]]);
    expect(besides(spending(200), spending(100))).toEqual([["cost-pareto-hotspot", "high", 2]]);
    // the window before had too few runs, or spent nothing: nothing to compare with
    expect(besides(spending(200), spending(100), 19)).toEqual([]);
    expect(besides(spending(200), spending(0))).toEqual([]);
  });

  it("tells the share, and ranks the larger one first regardless of input order", () => {
    const hotspots = found(spent(42, 58), { totalSpendMicros: 100 });
    expect(hotspots.map((one) => one.node)).toEqual(["b", "a"]);
    expect(hotspots[0]?.metrics).toMatchObject({ spendShare: 0.58, spendMicros: 58, visits: 100 });

    const reversed = found(spent(58, 42), { totalSpendMicros: 100 });
    expect(reversed.map((one) => one.node)).toEqual(["a", "b"]);
  });

  it("ignores zero-spend nodes even when costShare threshold is zero", () => {
    const nodes = {
      a: node({ visits: 20, spendMicros: 50 }),
      b: node({ visits: 20, spendMicros: 50 }),
      c: node({ visits: 20, spendMicros: 0 }),
    };
    expect(shown(nodes, { totalSpendMicros: 100 }, { costShare: 0 })).toEqual([
      ["cost-pareto-hotspot", "medium", "a"],
      ["cost-pareto-hotspot", "medium", "b"],
    ]);
  });
});

describe("latency-bottleneck", () => {
  const quick = node({ visits: 20, latencyBuckets: histogram(0, 20) });
  const of = (nodeAt: number, workflowAt: number, visits = 20) =>
    shown(
      { a: node({ visits, latencyBuckets: histogram(nodeAt, visits) }), b: quick },
      { durationBuckets: histogram(workflowAt, 20) },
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

  it("needs 20 visits, and a workflow with a duration for the share", () => {
    expect(of(7, 7, 19)).toEqual([]);
    const slow = node({ visits: 20, latencyBuckets: histogram(5, 20) });
    expect(shown({ a: slow, b: quick })).toEqual([]);
  });

  it("says nothing of the share of the only node, unless it takes 15 s", () => {
    const only = (at: number) =>
      shown(
        { a: node({ visits: 20, latencyBuckets: histogram(at, 20) }) },
        { durationBuckets: histogram(at, 20) },
      );

    expect(only(5)).toEqual([]);
    expect(only(7)).toEqual([["latency-bottleneck", "high", "a"]]);
  });

  it("holds the only node to its own p95 in the window before, from a second on", () => {
    const at = (index: number) => node({ visits: 20, latencyBuckets: histogram(index, 20) });
    const kinds = (...args: Parameters<typeof besides>) =>
      besides(...args).map(([kind, severity]) => [kind, severity]);

    expect(kinds(at(5), at(5))).toEqual([]);
    expect(kinds(at(5), at(4))).toEqual([["latency-bottleneck", "high"]]); // 4 875 of 2 425 ms
    expect(kinds(at(3), at(1))).toEqual([]); // 975 ms: quick, however much it grew
    expect(kinds(at(5), at(4), 19)).toEqual([]);
  });

  it("treats exact share, floor, and p95 boundaries as inclusive and reports exact metrics", () => {
    const slow = node({ visits: 20, latencyBuckets: histogram(4, 20) }); // 2425 ms
    const fast = node({ visits: 20, latencyBuckets: histogram(0, 20) });
    const medium = found(
      { a: slow, b: fast },
      { durationBuckets: histogram(4, 20) },
      { latencyShare: 1, latencyFloorMs: 2425 },
    );
    expect(medium).toMatchObject([
      {
        kind: "latency-bottleneck",
        severity: "medium",
        metrics: { nodeP95Ms: 2425, workflowP95Ms: 2425, visits: 20, share: 1 },
      },
    ]);
    expect("growth" in (medium[0]?.metrics ?? {})).toBe(false);

    const high = found(
      { a: slow, b: fast },
      { durationBuckets: histogram(4, 20) },
      { latencyShareHigh: 1, latencyFloorHighMs: 2425 },
    );
    expect(high.map((one) => [one.kind, one.severity])).toEqual([["latency-bottleneck", "high"]]);

    // sibling below minRuns does not count as comparable
    const uncomparable = found(
      { a: slow, b: node({ visits: 19, latencyBuckets: histogram(0, 19) }) },
      { durationBuckets: histogram(4, 20) },
    );
    expect(uncomparable).toEqual([]);

    // single node at exact latencyP95Ms is high even with no growth
    const exactP95 = found(
      { a: slow },
      { durationBuckets: histogram(4, 20) },
      { latencyP95Ms: 2425 },
    );
    expect(exactP95.map((one) => [one.kind, one.severity])).toEqual([
      ["latency-bottleneck", "high"],
    ]);

    // single node at exact latencyFloorMs compares with earlier window and includes growth metric
    const summaryOf = (index: number) => ({
      ...workflowSummaryOf("support", []),
      totals: { ...NO_METRICS, totalRuns: 20 },
      durationMs: { p50: 0, p95: percentileMs(histogram(index, 20), 0.95) },
      nodes: {
        a: {
          ...node({ visits: 20, latencyBuckets: histogram(index, 20) }),
          latencyMs: { p50: 0, p95: percentileMs(histogram(index, 20), 0.95) },
        },
      },
    });
    const grown = hotspotsOf([summaryOf(4)], { latencyFloorMs: 2425 }, [summaryOf(1)]).hotspots;
    expect(grown).toMatchObject([
      {
        kind: "latency-bottleneck",
        severity: "high",
        metrics: {
          nodeP95Ms: 2425,
          workflowP95Ms: 2425,
          visits: 20,
          share: 1,
          growth: 2425 / percentileMs(histogram(1, 20), 0.95),
        },
      },
    ]);
  });
});

describe("tool-spin-hotspot", () => {
  const of = (toolSpins: number, totalRuns: number) =>
    shown({ a: node({ visits: totalRuns, toolSpins }) }, { totalRuns });

  it("is medium from 5 % of the runs and high from 20 %", () => {
    expect(of(4, 100)).toEqual([]);
    expect(of(5, 100)).toEqual([["tool-spin-hotspot", "medium", "a"]]);
    expect(of(19, 100)).toEqual([["tool-spin-hotspot", "medium", "a"]]);
    expect(of(20, 100)).toEqual([["tool-spin-hotspot", "high", "a"]]);
  });

  it("says nothing below 20 runs, whatever the share", () => {
    expect(of(19, 19)).toEqual([]);
    expect(of(1, 20)).toEqual([["tool-spin-hotspot", "medium", "a"]]);
    expect(of(0, 0)).toEqual([]);
    expect(
      shown(
        { a: node({ visits: 20, toolSpins: 0 }) },
        { totalRuns: 20 },
        { affectedRate: 0, affectedRateHigh: 0 },
      ),
    ).toEqual([]);
  });

  it("reports exact tool spin metrics", () => {
    expect(found({ a: node({ visits: 100, toolSpins: 5 }) }, { totalRuns: 100 })).toMatchObject([
      {
        kind: "tool-spin-hotspot",
        metrics: { toolSpins: 5, visits: 100, totalRuns: 100, affectedRate: 0.05 },
      },
    ]);
  });
});

describe("cycle-max-visits-saturation", () => {
  const of = (more: Partial<NodeRollupMetrics>, totalRuns = 100) =>
    shown({ a: node({ visits: 200, ...more }) }, { totalRuns });

  it("is medium from 5 % of the runs at the limit and high from 20 %", () => {
    expect(of({ maxVisitsHits: 4 })).toEqual([]);
    expect(of({ maxVisitsHits: 5 })).toEqual([["cycle-max-visits-saturation", "medium", "a"]]);
    expect(of({ maxVisitsHits: 20 })).toEqual([["cycle-max-visits-saturation", "high", "a"]]);
  });

  it("is medium at a judge's retry a visit", () => {
    expect(of({ judgeRetries: 200 })).toEqual([["cycle-max-visits-saturation", "medium", "a"]]);
    expect(of({ judgeRetries: 199 })).toEqual([]);
    expect(of({ visits: 0 })).toEqual([]);
  });

  it("says nothing below 20 runs", () => {
    expect(of({ maxVisitsHits: 19, judgeRetries: 900 }, 19)).toEqual([]);
  });

  it("requires positive judge retries even at a zero threshold, reports exact metrics, and ranks by max impact", () => {
    expect(
      shown(
        { a: node({ visits: 200, maxVisitsHits: 0, judgeRetries: 0 }) },
        { totalRuns: 100 },
        { judgeRetriesPerVisit: 0 },
      ),
    ).toEqual([]);

    const hotspots = found(
      {
        byHits: node({ visits: 200, maxVisitsHits: 15, judgeRetries: 0 }),
        byBoth: node({ visits: 200, maxVisitsHits: 10, judgeRetries: 20 }),
      },
      { totalRuns: 100 },
    );
    expect(hotspots.map((one) => one.node)).toEqual(["byHits", "byBoth"]);
    expect(hotspots[1]?.metrics).toEqual({
      maxVisitsHits: 10,
      judgeRetries: 20,
      visits: 200,
      totalRuns: 100,
      affectedRate: 0.1,
      retriesPerVisit: 0.1,
    });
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

  it("says nothing of a node that read no tokens, whatever the threshold", () => {
    expect(shown({ a: node({ visits: 1 }) }, {}, { cacheInputTokens: 0 })).toEqual([]);
  });

  it("reports exact cache metrics and ranks by uncached tokens", () => {
    const hotspots = found({
      moreTotal: node({ visits: 1, inputTokens: 60_000, cachedInputTokens: 14_000 }),
      moreMissed: node({ visits: 1, inputTokens: 55_000, cachedInputTokens: 5_000 }),
    });
    expect(hotspots.map((one) => one.node)).toEqual(["moreMissed", "moreTotal"]);
    expect(hotspots[1]?.metrics).toEqual({
      inputTokens: 60_000,
      cachedInputTokens: 14_000,
      cachedShare: 14_000 / 60_000,
    });
  });
});

describe("abandoned-pause-hotspot", () => {
  const of = (pauseOpened: number, pauseExpiredOrAbandoned: number) =>
    shown({ a: node({ visits: 1, pauseOpened, pauseExpiredOrAbandoned }) });

  it("is high from a quarter of 10 pauses", () => {
    expect(of(12, 3)).toEqual([["abandoned-pause-hotspot", "high", "a"]]);
    expect(of(10, 3)).toEqual([["abandoned-pause-hotspot", "high", "a"]]);
    expect(of(10, 2)).toEqual([]);
    expect(of(9, 9)).toEqual([]);
    expect(
      found({ a: node({ visits: 1, pauseOpened: 12, pauseExpiredOrAbandoned: 3 }) }),
    ).toMatchObject([
      {
        kind: "abandoned-pause-hotspot",
        severity: "high",
        metrics: { pauseOpened: 12, pauseExpiredOrAbandoned: 3, abandonedRate: 0.25 },
      },
    ]);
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

  it("counts from the first disagreement, below the runs any other rule needs", () => {
    const report = hotspotsOf([
      {
        ...workflowSummaryOf("support", []),
        totals: { ...NO_METRICS, totalRuns: 1, judgeHumanDisagreements: 1 },
      },
    ]);

    expect(report.hotspots).toMatchObject([
      { kind: "judge-human-drift", severity: "critical", judgeFirstBlocked: true },
    ]);
    expect(report.workflows).toEqual([
      { workflow: "support", status: "insufficient-data", observedRuns: 1, requiredRuns: 20 },
    ]);
  });

  it("flags nothing without one, nor another workflow", () => {
    expect(found(nodes).some((one) => one.judgeFirstBlocked)).toBe(false);
    const drifted = workflowSummaryOf("b", []);
    const other = workflowSummaryOf("a", []);
    const { hotspots } = hotspotsOf([
      {
        ...other,
        totals: { ...NO_METRICS, totalRuns: 20 },
        nodes: { n: { ...node({ visits: 10, toolSpins: 9 }), latencyMs: { p50: 0, p95: 0 } } },
      },
      { ...drifted, totals: { ...drifted.totals, judgeHumanDisagreements: 2 } },
    ]);

    expect(hotspots.map((one) => [one.workflow, one.kind, one.judgeFirstBlocked])).toEqual([
      ["b", "judge-human-drift", true],
      ["a", "tool-spin-hotspot", false],
    ]);
  });

  it("ranks high severity before medium even when the medium kind comes earlier in the rule order", () => {
    const hotspots = found(
      {
        a: node({ visits: 20, spendMicros: 80, toolSpins: 0 }),
        b: node({ visits: 20, spendMicros: 1, toolSpins: 1 }),
      },
      { totalSpendMicros: 100 },
    );

    expect(hotspots.map((one) => [one.kind, one.severity, one.node])).toEqual([
      ["cost-pareto-hotspot", "high", "a"],
      ["tool-spin-hotspot", "medium", "b"],
    ]);
  });

  it("breaks equal-rank ties by id regardless of node order", () => {
    const first = found({
      z: node({ visits: 10, toolSpins: 5 }),
      a: node({ visits: 10, toolSpins: 5 }),
    });
    const second = found({
      a: node({ visits: 10, toolSpins: 5 }),
      z: node({ visits: 10, toolSpins: 5 }),
    });

    expect(first.map((one) => one.node)).toEqual(["a", "z"]);
    expect(second.map((one) => one.node)).toEqual(["a", "z"]);
  });

  it("keeps input order when duplicate workflow entries produce equal hotspot ids", () => {
    const make = (judgePassedRuns: number) => ({
      ...workflowSummaryOf("support", []),
      totals: { ...NO_METRICS, totalRuns: 20, judgeHumanDisagreements: 1, judgePassedRuns },
    });
    const { hotspots } = hotspotsOf([make(1), make(2)]);
    expect(hotspots.map((one) => one.metrics.judgePassedRuns)).toEqual([1, 2]);
  });

  it("gives each an id of its workflow, kind and node, with levers and exact verification commands", () => {
    const hotspots = found(nodes);

    expect(new Set(hotspots.map((one) => one.id)).size).toBe(hotspots.length);
    expect(found(nodes)).toEqual(hotspots);
    const spin = hotspots.find((one) => one.kind === "tool-spin-hotspot" && one.node === "a");
    expect(spin?.id).toBe("tool-spin-hotspot:support:a");
    expect(spin?.verificationCommands).toEqual([
      "npx agboss reflect hotspots --workflow support --json",
      "npx agboss reflect anomalies --bucket tool-spin --workflow support --json",
      "npx agboss check",
    ]);
    const cost = found(
      { a: node({ visits: 20, spendMicros: 50 }), b: node({ visits: 20, spendMicros: 1 }) },
      { totalSpendMicros: 100 },
    )[0];
    expect(cost?.verificationCommands).toEqual([
      "npx agboss reflect hotspots --workflow support --json",
      "npx agboss check",
    ]);
    for (const one of hotspots) {
      expect(one.discussionPrompts.length).toBeGreaterThan(0);
      expect(one.sampleExecutionIds).toEqual([]);
    }
    expect(ADVICE).toEqual({
      "judge-human-drift": {
        prompts: [
          "People disagree with the judge: recalibrate the @Judge (its rubric, its examples, its model) before any prompt is changed against its verdicts.",
          "Which of the disagreements are the judge's mistake, and which show a case its rubric does not name?",
        ],
        samples: "judge-human-disagreement",
      },
      "tool-spin-hotspot": {
        prompts: [
          "Should executionLimits.loopPolicy stop this agent sooner, or does the task need more calls?",
          "Does the tool's refusal tell the model what to do instead, or could a @ToolInterceptor refuse the call by a precondition?",
        ],
        samples: "tool-spin",
      },
      "cycle-max-visits-saturation": {
        prompts: [
          "Could the deterministic part of the check move into the DTO, an @Action or a code @Judge, so the cycle converges?",
          "Does the node see its earlier attempts — historyOf(Dto, { maxPrevious }) — and is that enough or too much?",
        ],
        samples: "cycle-saturation",
      },
      "cost-pareto-hotspot": {
        prompts: [
          "Would a cheaper model profile keep the quality of this node? An A/B experiment answers it.",
          "Could a deterministic step or a decision model take part of its visits?",
        ],
      },
      "latency-bottleneck": {
        prompts: [
          "Could part of this node's work run in parallel or before it is needed?",
          "Would a faster model, a shorter context or fewer tool calls keep its quality?",
        ],
      },
      "prompt-cache-miss": {
        prompts: [
          "Does something that changes with every call stand before the stable part of the prompt?",
          "Are the tools and the context rendered in the same order in every call?",
        ],
      },
      "abandoned-pause-hotspot": {
        prompts: [
          "Does the pause reach the person who can answer, on a channel they read, with time enough?",
          "Does this decision need a person every time, or could a rule take the plain cases?",
        ],
      },
    });
  });

  it("escapes % and : in hotspot ids and omits the node segment for workflow-level drift", () => {
    const drifted = (workflow: string) =>
      hotspotsOf([
        {
          ...workflowSummaryOf(workflow, []),
          totals: { ...NO_METRICS, totalRuns: 20, judgeHumanDisagreements: 1 },
          nodes: {
            "n:1": { ...node({ visits: 10, toolSpins: 5 }), latencyMs: { p50: 0, p95: 0 } },
          },
        },
      ]);

    const colon = drifted("a:b");
    const percent = drifted("a%3Ab");
    expect(colon.hotspots[0]?.id).toBe("judge-human-drift:a%3Ab");
    expect(percent.hotspots[0]?.id).toBe("judge-human-drift:a%253Ab");
    expect(colon.hotspots[1]?.id).toBe("tool-spin-hotspot:a%3Ab:n%3A1");
    expect(colon.workflows).toEqual([
      { workflow: "a:b", status: "assessed", observedRuns: 20, requiredRuns: 20 },
    ]);
  });

  it("writes the workflow's name into a command as one shell word", () => {
    const commandFor = (workflow: string) =>
      hotspotsOf([
        {
          ...workflowSummaryOf(workflow, []),
          totals: { ...NO_METRICS, judgeHumanDisagreements: 1 },
        },
      ]).hotspots[0]?.verificationCommands.join("\n");

    expect(commandFor("a; rm 'x'")).toContain(`--workflow 'a; rm '\\''x'\\'''`);
    expect(commandFor(" bad")).toContain("--workflow ' bad'");
    expect(commandFor("support")).toContain("--workflow support");
  });
});

describe("the thresholds", () => {
  it("are a parameter: one given replaces its default, the rest stay", () => {
    const nodes = {
      a: node({ visits: 20, spendMicros: 30, toolSpins: 4 }),
      b: node({ visits: 20, spendMicros: 1 }),
    };
    const spend = { totalSpendMicros: 100 };
    const spin = ["tool-spin-hotspot", "high", "a"];

    expect(shown(nodes, spend, { costShare: 0.3 })).toEqual([
      spin,
      ["cost-pareto-hotspot", "medium", "a"],
    ]);
    expect(shown(nodes, spend, { costShare: 0.3, minRuns: 21 })).toEqual([]);
    expect(shown(nodes, spend, { costShare: undefined })).toEqual([spin]);
  });

  it.each(["minRun", "constructor"])(
    "refuse the unknown name %s: a misspelt one would do nothing",
    (name) => {
      expect(() => found({}, {}, { [name]: 1 })).toThrow(new RegExp(`${name}.*minRuns, costShare`));
      expect(() => found({}, {}, { [name]: undefined })).toThrow(name);
    },
  );

  it.each([Number.NaN, -1, Number.POSITIVE_INFINITY])("refuse %s, naming the one", (value) => {
    expect(() => found({}, {}, { latencyShare: value })).toThrow(/latencyShare/);
  });

  it("have the documented defaults", () => {
    expect(HOTSPOT_THRESHOLDS).toEqual({
      minRuns: 20,
      costShare: 0.4,
      costShareHigh: 0.7,
      costShareHighWithRetries: 0.5,
      costRetryRate: 0.15,
      latencyP95Ms: 15_000,
      latencyShare: 0.5,
      latencyFloorMs: 1000,
      latencyShareHigh: 0.75,
      latencyFloorHighMs: 2500,
      growth: 1.5,
      growthHigh: 2,
      affectedRate: 0.05,
      affectedRateHigh: 0.2,
      judgeRetriesPerVisit: 1,
      cacheInputTokens: 50_000,
      cachedShare: 0.25,
      pausesOpened: 10,
      pauseAbandonedRate: 0.25,
    });
  });
});
