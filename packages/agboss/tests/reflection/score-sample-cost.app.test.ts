/**
 * #1664: what `scoreSample` makes of a judge's call whose cost nobody knows, of one a paid detector refused, and of a judge that takes
 * longer than the lease of its run: the limits hold, and nothing is paid for twice.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { failWith, ModelFailure, replyWith } from "../../src/testing/index.js";
import { minutes, usd } from "../../src/units/index.js";
import { collect, instanceMeter, valueOf } from "../metrics/support/metric-reader.js";
import {
  CalmJudge,
  CodeJudge,
  Desk,
  deskApplication,
  DeskWorkflow,
  judgedRuns,
  NoNamesPolicy,
  ran,
  storeOf,
  ToneJudge,
  toneCertificate,
} from "./fixtures/scoring.applications.js";

const ALL = {
  tenantId: "default",
  workflow: "desk-workflow",
  sampleRate: 1,
  maxSpendUsd: usd(1),
} as const;
const NONE = { passed: 0, failed: 0, noVerdict: 0, alreadyClaimed: 0, discarded: 0 };

const code = deskApplication({ judges: [{ workflow: DeskWorkflow, judge: CodeJudge }] });
const certificate = await toneCertificate();
const toned = deskApplication({
  judges: [{ workflow: DeskWorkflow, judge: ToneJudge, certificate }],
});

let desk: Desk;
beforeEach(() => {
  desk = new Desk();
  desk.judgeSays(true);
});
afterEach(() => desk.close());

/** The judge's model answers for $0.01 the calls `isAnswered` picks, counted from 1; the others time out. */
function judgeAnswers(isAnswered: (call: number) => boolean): void {
  let calls = 0;
  const passed = replyWith(JSON.stringify({ passed: true, reason: "" }), { cost: usd(0.01) });
  desk.book
    .scriptOf("judge:tone-judge")
    .reset()
    .respondWith(() => {
      calls += 1;
      return isAnswered(calls) ? passed : failWith(ModelFailure.Timeout);
    });
}

describe("#1664: a judge's call that fails and does not say what it cost", () => {
  it("counts as the dearest call before it, and three in a row stop the scoring", async () => {
    const one = await desk.instance(toned);
    await ran(one, 6);
    judgeAnswers((call) => call === 1);

    const report = await one.app.reflection.scoreSample(ALL);

    expect(report).toMatchObject({ passed: 1, noVerdict: 3, stoppedBy: "unknown-cost" });
    expect(report.spentUsd).toBeCloseTo(0.04, 10);
    expect(desk.judgeCalls).toBe(4);
  });

  it("resets the unknown-cost streak when the judge's own model answers with its cost", async () => {
    const one = await desk.instance(toned);
    await ran(one, 5);
    // Calls 1 and 2 fail, call 3 answers (resetting the streak), calls 4 and 5 fail (streak is 2 < 3)
    judgeAnswers((call) => call === 3);

    const report = await one.app.reflection.scoreSample(ALL);

    expect(report).toMatchObject({ passed: 1, noVerdict: 4 });
    expect(report.stoppedBy).toBeUndefined();
    expect(desk.judgeCalls).toBe(5);
  });

  it("stops the scoring too when a judge of code judges the same runs in between", async () => {
    const both = deskApplication({
      judges: [
        { workflow: DeskWorkflow, judge: ToneJudge, certificate },
        { workflow: DeskWorkflow, judge: CodeJudge },
      ],
    });
    const one = await desk.instance(both);
    await ran(one, 6);
    judgeAnswers(() => false);

    const report = await one.app.reflection.scoreSample(ALL);

    expect(report).toMatchObject({ noVerdict: 3, stoppedBy: "unknown-cost" });
    expect(desk.judgeCalls).toBe(3);
  });

  it("stops the scoring too when another judge's model answers in between, for nothing", async () => {
    const calm = { judge: CalmJudge, certificate: await toneCertificate(CalmJudge) };
    const both = deskApplication({
      judges: [
        { workflow: DeskWorkflow, judge: ToneJudge, certificate },
        { workflow: DeskWorkflow, ...calm },
      ],
    });
    const free = replyWith(JSON.stringify({ passed: true, reason: "" }), { cost: usd(0) });
    desk.book.scriptOf("judge:calm-judge").thenReturnAlways(free);
    const one = await desk.instance(both);
    await ran(one, 6);
    judgeAnswers(() => false);

    const report = await one.app.reflection.scoreSample(ALL);

    expect(report).toMatchObject({ noVerdict: 3, stoppedBy: "unknown-cost" });
    expect(desk.judgeCalls).toBe(3);
  });

  it("reaches the limit it counts against", async () => {
    const one = await desk.instance(toned);
    await ran(one, 4);
    judgeAnswers((call) => call % 2 === 1);

    const report = await one.app.reflection.scoreSample({ ...ALL, maxSpendUsd: usd(0.02) });

    expect(report).toMatchObject({ passed: 1, noVerdict: 1, stoppedBy: "spend" });
  });

  it("is asked again by a later call, when the provider is back", async () => {
    const one = await desk.instance(toned);
    await ran(one, 1);
    judgeAnswers(() => false);
    expect(await one.app.reflection.scoreSample(ALL)).toMatchObject({ noVerdict: 1 });

    desk.judgeSays(true);
    expect(await one.app.reflection.scoreSample(ALL)).toMatchObject({ passed: 1 });
  });

  it("a text a paid detector refuses is charged, and not paid for again", async () => {
    const guarded = deskApplication({
      judges: [{ workflow: DeskWorkflow, judge: ToneJudge, certificate }],
      piiPolicies: [NoNamesPolicy],
    });
    desk.detectorFinds(0.002);
    const one = await desk.instance(guarded);
    await ran(one, 1);
    const { executionHistory } = one.infrastructure;
    const find = executionHistory.findByTenantIdAndExecutionId.bind(executionHistory);
    vi.spyOn(executionHistory, "findByTenantIdAndExecutionId").mockImplementation(
      async (...key) => {
        const kept = await find(...key);
        return kept && { ...kept, output: { text: "Ask Dana Cohen." } };
      },
    );

    const report = await one.app.reflection.scoreSample(ALL);

    expect(report).toMatchObject({ ...NONE, noVerdict: 1 });
    expect(report.stoppedBy).toBeUndefined();
    expect(report.spentUsd).toBeGreaterThan(0);
    expect(desk.judgeCalls).toBe(0);
    expect(await one.app.reflection.scoreSample(ALL)).toMatchObject({
      ...{ ...NONE, alreadyClaimed: 1, spentUsd: 0 },
    });
  });
});

describe("#1664: the call of an instance that died, on a run that is gone when another takes over", () => {
  it.each([
    ["a judge with a model: an estimate that counts against the limits", toned, 0.02],
    ["a judge of code: nothing", code, 0],
  ])("%s", async (_what, application, spentUsd) => {
    const one = await desk.instance(application);
    const two = await desk.instance(application);
    await ran(one, 1);
    await desk.clock.advance(minutes(1));
    const [lost] = await ran(one, 1);
    const store = storeOf(one);
    const settle = store.settleScore.bind(store);
    // the first run is left for the other instance, the second's call is paid and never settled
    vi.spyOn(store, "settleScore").mockImplementation((end) =>
      end.rootExecutionId === lost?.executionId
        ? Promise.reject(new Error("the process died"))
        : settle({ ...end, state: "released", passed: undefined, delta: undefined }),
    );
    await expect(one.app.reflection.scoreSample(ALL)).rejects.toThrow("the process died");
    await desk.clock.advance(minutes(10));
    const { executionHistory } = two.infrastructure;
    const find = executionHistory.findByTenantIdAndExecutionId.bind(executionHistory);
    vi.spyOn(executionHistory, "findByTenantIdAndExecutionId").mockImplementation(
      async (tenantId, id) => (id === lost?.executionId ? undefined : find(tenantId, id)),
    );

    const report = await two.app.reflection.scoreSample(ALL);

    expect(report).toMatchObject({ passed: 1, discarded: 1 });
    expect(report.spentUsd).toBeCloseTo(spentUsd, 10);
  });
});

describe("#1664: a judge that takes longer than the lease", () => {
  it("keeps its run: no other instance judges it meanwhile, and nothing is counted as lost", async () => {
    const one = await desk.instance(code);
    const two = await desk.instance(code);
    await ran(one, 1);
    const meanwhile: unknown[] = [];
    CodeJudge.during = async () => {
      CodeJudge.during = () => Promise.resolve();
      for (let look = 0; look < 4; look += 1) {
        await desk.clock.advance(minutes(4));
        meanwhile.push(await two.app.reflection.scoreSample(ALL));
      }
    };

    expect(await one.app.reflection.scoreSample(ALL)).toMatchObject({ passed: 1 });

    expect(meanwhile).toMatchObject(Array.from({ length: 4 }, () => ({ alreadyClaimed: 1 })));
    expect(await judgedRuns(two)).toEqual([1, 0]);
  });
});

describe("#1664: under a key, an outage and a long judge", () => {
  const KEYED = { ...ALL, idempotencyKey: "nightly-24" } as const;

  it("an outage ends the call, not the request: it goes on when it is asked again", async () => {
    const one = await desk.instance(toned);
    await ran(one, 4);
    judgeAnswers(() => false);
    expect(await one.app.reflection.scoreSample(KEYED)).toMatchObject({
      ...{ noVerdict: 3, stoppedBy: "unknown-cost" },
    });

    desk.judgeSays(true);
    const report = await one.app.reflection.scoreSample(KEYED);
    expect(report).toMatchObject({ ...NONE, passed: 4 });
    expect(await one.app.reflection.scoreSample(KEYED)).toEqual(report);
  });

  it("no other instance takes the request over while one judge is at work", async () => {
    const one = await desk.instance(code);
    const two = await desk.instance(code);
    await ran(one, 1);
    const meanwhile: unknown[] = [];
    CodeJudge.during = async () => {
      for (let look = 0; look < 4; look += 1) {
        await desk.clock.advance(minutes(4));
        meanwhile.push(await two.app.reflection.scoreSample(KEYED).catch((e: unknown) => e));
      }
    };

    expect(await one.app.reflection.scoreSample(KEYED)).toMatchObject({ passed: 1 });

    expect(meanwhile).toMatchObject(Array.from({ length: 4 }, () => ({ isRunning: true })));
  });
});

describe("#1664: what the judges cost is in the metrics of the instance that paid", () => {
  const SPEND = "agboss.instance.models.spend";
  const JUDGE = { provider: "test-model-provider", model: "test/judge", workflow: "desk-workflow" };

  it("every paid call once, under the judge's model and the workflow it scores", async () => {
    const meter = instanceMeter();
    const one = await desk.instance(toned, meter.provider);
    await ran(one, 2);

    const report = await one.app.reflection.scoreSample(ALL);

    const spent = valueOf(await collect(meter), SPEND, JUDGE);
    expect(spent).toBeCloseTo(0.02, 10);
    expect(report.spentUsd).toBeCloseTo(0.02, 10);
  });

  it("a call whose holder died before it settled, and the one of the instance that took over", async () => {
    const [first, second] = [instanceMeter(), instanceMeter()];
    const one = await desk.instance(toned, first.provider);
    const two = await desk.instance(toned, second.provider);
    await ran(one, 1);
    vi.spyOn(storeOf(one), "settleScore").mockRejectedValueOnce(new Error("the process died"));
    await expect(one.app.reflection.scoreSample(ALL)).rejects.toThrow("the process died");
    await desk.clock.advance(minutes(10));
    await two.app.reflection.scoreSample(ALL);

    expect(valueOf(await collect(first), SPEND, JUDGE)).toBeCloseTo(0.01, 10);
    expect(valueOf(await collect(second), SPEND, JUDGE)).toBeCloseTo(0.01, 10);
  });
});

describe("#1664: what the judges cost is in the rollups of the runs they scored", () => {
  const costOf = async (one: Awaited<ReturnType<Desk["instance"]>>) =>
    (await one.app.reflection.summarize({ tenantId: "default" })).totals;

  it("a verdict with its calls, dollars and tokens, apart from what the runs spent themselves", async () => {
    const one = await desk.instance(toned);
    await ran(one, 2);
    const before = await costOf(one);

    const report = await one.app.reflection.scoreSample(ALL);

    const after = await costOf(one);
    expect(after).toMatchObject({
      ...{ judgeCalls: 2, judgeSpendMicros: 20_000, judgeTokens: report.spentTokens },
      ...{ estimatedJudgeCalls: 0, estimatedJudgeSpendMicros: 0, estimatedJudgeTokens: 0 },
      totalSpendMicros: before.totalSpendMicros,
    });
    expect(before.judgeCalls).toBe(0);
  });

  it("a call nobody knows the cost of is an estimate with a count of its own, never among the known", async () => {
    const one = await desk.instance(toned);
    await ran(one, 2);
    judgeAnswers((call) => call === 1);

    expect(await one.app.reflection.scoreSample(ALL)).toMatchObject({ passed: 1, noVerdict: 1 });

    expect(await costOf(one)).toMatchObject({
      ...{ judgeCalls: 1, judgeSpendMicros: 10_000 },
      ...{ estimatedJudgeCalls: 1, estimatedJudgeSpendMicros: 10_000 },
    });
  });

  it("the lost call of an instance that died is an estimate of the one that takes over", async () => {
    const one = await desk.instance(toned);
    await ran(one, 1);
    vi.spyOn(storeOf(one), "settleScore").mockRejectedValueOnce(new Error("the process died"));
    await expect(one.app.reflection.scoreSample(ALL)).rejects.toThrow("the process died");
    expect(await costOf(one)).toMatchObject({ judgeCalls: 0, estimatedJudgeCalls: 0 });
    await desk.clock.advance(minutes(10));

    await one.app.reflection.scoreSample(ALL);

    expect(await costOf(one)).toMatchObject({
      ...{ judgeCalls: 1, judgeSpendMicros: 10_000 },
      ...{ estimatedJudgeCalls: 1, estimatedJudgeSpendMicros: 10_000 },
    });
  });

  it("a judge of code costs nothing and books nothing", async () => {
    const one = await desk.instance(code);
    await ran(one, 1);

    expect(await one.app.reflection.scoreSample(ALL)).toMatchObject({ passed: 1 });

    expect(await costOf(one)).toMatchObject({ judgeCalls: 0, estimatedJudgeCalls: 0 });
  });
});
