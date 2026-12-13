/**
 * #1477 — the CLI's parts of `agboss eval shadow-replay`, one by one: the options (a cap is required, the window of an
 * export, the limits of each number), the report (the breakdown, the groups, the totals and percentiles, the budget's
 * failure) and the lines a person reads (structure only).
 */
import { describe, expect, it } from "vitest";
import {
  ShadowBoundary,
  ShadowDivergenceKind,
  ShadowEnd,
  ShadowJudgeOutcome,
  loadEvalSuites,
  type ShadowReplay,
  type ShadowReplayRun,
} from "@agboss/core/internal";
import { EvalBudgetLimit } from "@agboss/core/eval";
import { usd } from "@agboss/core/units";
import type { CommandContext } from "../../src/cli/context.js";
import type { CliError } from "../../src/cli/errors.js";
import { shadowOptionsOf } from "../../src/eval/shadow-options.js";
import {
  judgeRatesOf,
  percentileOf,
  shadowBudgetFailureOf,
  shadowReportOf,
  type ShadowReport,
} from "../../src/eval/shadow-report.js";
import { shadowLines } from "../../src/eval/shadow-lines.js";
import { shadowJudgesOf } from "../../src/eval/shadow-judges.js";
import { ShadowReplayApplication } from "../../../agboss/tests/eval/shadow/fixtures/shadow.application.js";
import {
  ShadowAnsweredJudge,
  ShadowBrokenJudge,
  ShadowRefundedJudge,
} from "../../../agboss/tests/eval/shadow/fixtures/shadow-judges.js";
import { ShadowModelProvider } from "../../../agboss/tests/eval/shadow/fixtures/shadow-model.js";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";

const contextOf = (values: Record<string, string | boolean>): CommandContext =>
  asFixture<CommandContext>({ values, positionals: ["shadow-replay"] });
const capped = (values: Record<string, string | boolean> = {}) =>
  contextOf({ records: "t.jsonl", "max-spend": "1", ...values });

const failureOf = (run: () => unknown): CliError => {
  try {
    run();
  } catch (error) {
    return error as CliError;
  }
  throw new Error("expected a usage error");
};

describe("shadow-replay options", () => {
  it("need a cap: neither --max-spend nor --max-tokens is usage.missing-option", () => {
    const error = failureOf(() => shadowOptionsOf(contextOf({ records: "t.jsonl" })));

    expect([error.kind, error.code]).toEqual(["usage", "usage.missing-option"]);
    expect(error.message).toBe(
      "a shadow replay calls the candidate's models: cap it with --max-spend <usd> or --max-tokens <n> — see agboss help eval shadow-replay",
    );
    expect(shadowOptionsOf(contextOf({ records: "t.jsonl", "max-tokens": "10" })).maxTokens).toBe(
      10,
    );
    expect(shadowOptionsOf(capped()).maxSpendUsd).toBe(1);
  });

  it("take the defaults: 100 records, all of them, one at a time, no report, no profile", () => {
    const options = shadowOptionsOf(capped());

    expect(options).toMatchObject({
      limit: 100,
      sample: 1,
      concurrency: 1,
      report: undefined,
      profile: undefined,
      maxTokens: undefined,
      judges: false,
    });
    expect(options.reading).toMatchObject({ includeRunning: true, workflow: undefined });
    expect(shadowOptionsOf(capped({ judges: true })).judges).toBe(true);
  });

  it("read an export's whole window, the live history's last 30 days, and --since over either", () => {
    const file = shadowOptionsOf(capped()).reading;
    const live = shadowOptionsOf(contextOf({ tenant: "acme", "max-spend": "1" })).reading;
    const since = shadowOptionsOf(capped({ since: "2026-01-02T00:00:00.000Z" })).reading;

    expect(file.from.getTime()).toBe(0);
    expect(file.tenantId).toBeUndefined();
    expect(live.tenantId).toBe("acme");
    expect(live.from.getTime()).toBeGreaterThan(0);
    expect(since.from.toISOString()).toBe("2026-01-02T00:00:00.000Z");
  });

  it("take what is given", () => {
    const options = shadowOptionsOf(
      capped({
        limit: "7",
        sample: "0.25",
        concurrency: "3",
        report: "r.json",
        profile: "next",
        workflow: "w",
      }),
    );

    expect(options).toMatchObject({
      limit: 7,
      sample: 0.25,
      concurrency: 3,
      report: "r.json",
      profile: "next",
    });
    expect(options.reading.workflow).toBe("w");
    expect(shadowOptionsOf(capped({ sample: "0" })).sample).toBe(0);
    expect(shadowOptionsOf(capped({ sample: "1" })).sample).toBe(1);
    expect(shadowOptionsOf(capped({ limit: "1" })).limit).toBe(1);
  });

  it.each([
    [{ limit: "0" }, 'option --limit needs a whole number from 1, got "0"'],
    [{ limit: "1.5" }, 'option --limit needs a whole number from 1, got "1.5"'],
    [{ limit: " " }, 'option --limit needs a whole number from 1, got " "'],
    [{ sample: "1.01" }, 'option --sample needs a number from 0 to 1, got "1.01"'],
    [{ sample: "-0.1" }, 'option --sample needs a number from 0 to 1, got "-0.1"'],
    [{ sample: " " }, 'option --sample needs a number from 0 to 1, got " "'],
    [{ sample: "x" }, 'option --sample needs a number from 0 to 1, got "x"'],
  ])("refuse %o", (given, message) => {
    const error = failureOf(() => shadowOptionsOf(capped(given)));

    expect([error.code, error.message]).toEqual([
      "usage.option-value",
      `${message} — see agboss help eval shadow-replay`,
    ]);
  });
});

const side = (end: ShadowEnd, extra: Partial<ShadowReplay["kept"]> = {}): ShadowReplay["kept"] => ({
  end,
  usd: 0.001,
  tokens: 100,
  latencyMs: 10,
  ...extra,
});

const replayOf = (kind: ShadowDivergenceKind, extra: Partial<ShadowReplay> = {}): ShadowReplay => ({
  executionId: `e-${kind}`,
  tenantId: "acme",
  workflow: "w",
  start: "s",
  kind,
  kept: side(ShadowEnd.Finished, { routeSignature: "r1", finish: "f" }),
  candidate: side(ShadowEnd.Finished, { usd: 0.0001, tokens: 50, latencyMs: 30 }),
  served: 2,
  ...extra,
});

const runOf = (replays: readonly ShadowReplay[], notReplayed = 0): ShadowReplayRun => ({
  replays,
  skipped: { compacted: 1, running: 2, unknownStart: 3, interrupted: 4 },
  selected: replays.length + notReplayed,
  notReplayed,
});

const BUDGET = { maxSpendUsd: usd(1), spentUsd: usd(0.5), spentTokens: 1234 };

describe("shadow-replay report", () => {
  it("counts every kind, groups by the kept route and by the start, and adds both sides up", () => {
    const report = shadowReportOf(
      runOf([
        replayOf(ShadowDivergenceKind.Matched),
        replayOf(ShadowDivergenceKind.RouteChanged),
        replayOf(ShadowDivergenceKind.NewError, {
          start: "s2",
          kept: side(ShadowEnd.Failed, { errorCode: "x" }),
        }),
      ]),
      BUDGET,
      "next",
    );

    expect(report).toMatchObject({
      kind: "agboss.shadow-replay",
      schemaVersion: 1,
      profile: "next",
      selected: 3,
      replayed: 3,
      notReplayed: 0,
      skipped: { compacted: 1, running: 2, unknownStart: 3, interrupted: 4 },
      budget: BUDGET,
    });
    expect(report.divergence).toEqual({
      matched: 1,
      "route-changed": 1,
      "diverged-boundary": 0,
      "new-pause": 0,
      "missing-pause": 0,
      "new-error": 1,
      "resolved-error": 0,
    });
    expect(report.byRoute.map((group) => [group.key, group.replays, group.diverged])).toEqual([
      ["r1", 2, 1],
      ["-", 1, 1],
    ]);
    expect(report.byStart.map((group) => [group.workflow, group.key, group.replays])).toEqual([
      ["w", "s", 2],
      ["w", "s2", 1],
    ]);
    expect(report.byStart[0]?.kinds.matched).toBe(1);
    expect(report.kept.usd).toBeCloseTo(0.003, 10);
    expect(report.kept.tokens).toBe(300);
    expect(report.candidate.usd).toBeCloseTo(0.0003, 10);
    expect(report.candidate.tokens).toBe(150);
    expect([report.kept.latencyP50Ms, report.candidate.latencyP95Ms]).toEqual([10, 30]);
    expect(shadowReportOf(runOf([]), BUDGET, undefined).profile).toBeNull();
  });

  it("takes the nearest-rank percentile, and none of no value", () => {
    expect(percentileOf([], 0.5)).toBeNull();
    expect(percentileOf([30, 10, 20], 0.5)).toBe(20);
    expect(percentileOf([1, 2, 3, 4], 0.5)).toBe(2);
    expect(percentileOf([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.95)).toBe(10);
    expect(percentileOf([5], 0.95)).toBe(5);
    const latencies = shadowReportOf(
      runOf([
        replayOf(ShadowDivergenceKind.Matched, {
          kept: side(ShadowEnd.Paused, { latencyMs: undefined }),
        }),
      ]),
      BUDGET,
      undefined,
    ).kept;
    expect([latencies.latencyP50Ms, latencies.latencyP95Ms]).toEqual([null, null]);
    // a side with no latency is left out, never ranked as one
    const mixed = shadowReportOf(
      runOf([
        replayOf(ShadowDivergenceKind.Matched, {
          kept: side(ShadowEnd.Finished, { latencyMs: 10 }),
        }),
        replayOf(ShadowDivergenceKind.Matched, {
          kept: side(ShadowEnd.Paused, { latencyMs: undefined }),
        }),
      ]),
      BUDGET,
      undefined,
    ).kept;
    expect([mixed.latencyP50Ms, mixed.latencyP95Ms]).toEqual([10, 10]);
  });

  it("fails with eval.budget-exceeded only when the cap kept a selected record from replaying", () => {
    const whole = shadowReportOf(
      runOf([replayOf(ShadowDivergenceKind.Matched)]),
      BUDGET,
      undefined,
    );
    expect(shadowBudgetFailureOf(whole)).toBeUndefined();

    const tokens = {
      maxTokens: 10,
      spentUsd: usd(0.25),
      spentTokens: 12,
      exceeded: EvalBudgetLimit.Tokens,
    };
    const cut = shadowReportOf(
      runOf([replayOf(ShadowDivergenceKind.Matched)], 2),
      tokens,
      undefined,
    );
    const failure = shadowBudgetFailureOf(cut);
    expect([failure?.kind, failure?.code]).toEqual(["eval-blocked", "eval.budget-exceeded"]);
    expect(failure?.message).toBe(
      "the tokens cap was reached after 1 replays ($0.2500, 12 tokens): 2 selected executions were not replayed",
    );
    const unnamed = shadowReportOf(runOf([], 1), BUDGET, undefined);
    expect(shadowBudgetFailureOf(unnamed)?.message).toMatch(
      /^the spend cap was reached after 0 replays/u,
    );
  });
});

const reportWith = (replays: readonly ShadowReplay[], notReplayed = 0): ShadowReport =>
  shadowReportOf(runOf(replays, notReplayed), BUDGET, "next");

describe("shadow-replay lines", () => {
  it("say the breakdown, what was skipped, the cap, both sides, and why each replay diverged", () => {
    const lines = shadowLines(
      reportWith(
        [
          replayOf(ShadowDivergenceKind.Matched),
          replayOf(ShadowDivergenceKind.DivergedBoundary, {
            boundary: { boundary: ShadowBoundary.Tool, name: "lookup-tool" },
          }),
          replayOf(ShadowDivergenceKind.NewPause, { pauseTarget: "refund-approval" }),
          replayOf(ShadowDivergenceKind.NewError, {
            candidate: side(ShadowEnd.Failed, { errorCode: "step.agent" }),
          }),
          replayOf(ShadowDivergenceKind.ResolvedError, {
            kept: side(ShadowEnd.Failed, { errorCode: "step.router" }),
          }),
          replayOf(ShadowDivergenceKind.RouteChanged, {
            candidate: side(ShadowEnd.Finished, { finish: "g" }),
          }),
          replayOf(ShadowDivergenceKind.MissingPause, { kept: side(ShadowEnd.Finished) }),
        ],
        2,
      ),
    );

    expect(lines).toEqual([
      "replayed 7 of 9 kept executions through profile next",
      "matched 1 · route-changed 1 · diverged-boundary 1 · new-pause 1 · missing-pause 1 · new-error 1 · resolved-error 1",
      "skipped: 1 compacted, 2 running, 3 with a start the candidate does not have, 4 stopped or cancelled by an operator",
      "2 not replayed: the cap was reached",
      "production: $0.0070, 700 tokens, p50 10 ms, p95 10 ms",
      "candidate:  $0.0025, 450 tokens, p50 30 ms, p95 30 ms",
      "  diverged-boundary e-diverged-boundary (w, s): tool lookup-tool",
      "  new-pause e-new-pause (w, s): pause refund-approval",
      "  new-error e-new-error (w, s): failed: step.agent",
      "  resolved-error e-resolved-error (w, s): production failed: step.router",
      "  route-changed e-route-changed (w, s): finish f → g",
      "  missing-pause e-missing-pause (w, s): finish - → -",
    ]);
  });

  it("leave out what is not there, and list 20 divergences at most", () => {
    const report = shadowReportOf(
      {
        replays: Array.from({ length: 22 }, (_none, index) =>
          replayOf(ShadowDivergenceKind.RouteChanged, {
            executionId: `e${String(index)}`,
            candidate: side(ShadowEnd.Finished, { latencyMs: undefined }),
          }),
        ),
        skipped: { compacted: 0, running: 0, unknownStart: 0, interrupted: 0 },
        selected: 22,
        notReplayed: 0,
      },
      BUDGET,
      undefined,
    );
    const lines = shadowLines(report);

    expect(lines[0]).toBe("replayed 22 of 22 kept executions through the application as written");
    expect(lines.some((line) => line.startsWith("skipped:"))).toBe(false);
    expect(lines.some((line) => line.includes("not replayed"))).toBe(false);
    expect(lines).toContain("candidate:  $0.0220, 2200 tokens, p50 -, p95 -");
    expect(lines.filter((line) => line.startsWith("  route-changed"))).toHaveLength(20);
    expect(lines.at(-1)).toBe("  … 2 more: --report <file.json> keeps every replay");
  });

  it("list exactly 20 divergences with no line of more", () => {
    const lines = shadowLines(
      reportWith(
        Array.from({ length: 20 }, (_none, index) =>
          replayOf(ShadowDivergenceKind.NewError, { executionId: `n${String(index)}` }),
        ),
      ),
    );

    expect(lines.filter((line) => line.startsWith("  new-error"))).toHaveLength(20);
    expect(lines.some((line) => line.includes("more: --report"))).toBe(false);
  });

  it("name each kind of skip on its own", () => {
    const only = (skipped: ShadowReplayRun["skipped"]) =>
      shadowLines(
        shadowReportOf({ replays: [], skipped, selected: 0, notReplayed: 0 }, BUDGET, undefined),
      )[2];

    expect(only({ compacted: 0, running: 1, unknownStart: 0, interrupted: 0 })).toBe(
      "skipped: 1 running",
    );
    expect(only({ compacted: 2, running: 0, unknownStart: 0, interrupted: 0 })).toBe(
      "skipped: 2 compacted",
    );
    expect(only({ compacted: 0, running: 0, unknownStart: 1, interrupted: 0 })).toBe(
      "skipped: 1 with a start the candidate does not have",
    );
    expect(only({ compacted: 0, running: 0, unknownStart: 0, interrupted: 3 })).toBe(
      "skipped: 3 stopped or cancelled by an operator",
    );
  });
});

const { Passed, Failed, NoVerdict } = ShadowJudgeOutcome;
const judgedReplay = (
  verdicts: readonly [string, ShadowJudgeOutcome, ShadowJudgeOutcome][],
): ShadowReplay =>
  replayOf(ShadowDivergenceKind.Matched, {
    judges: verdicts.map(([judge, kept, candidate]) => ({ judge, kept, candidate })),
  });

describe("shadow-replay --judges (#726)", () => {
  it("rates each judge over the replays it judged on both sides, by its name", () => {
    const rates = judgeRatesOf([
      judgedReplay([
        ["b-judge", Passed, Failed],
        ["a-judge", Passed, Passed],
      ]),
      judgedReplay([
        ["b-judge", Passed, Passed],
        ["a-judge", Failed, Passed],
      ]),
      judgedReplay([
        ["b-judge", NoVerdict, Passed],
        ["a-judge", Passed, NoVerdict],
      ]),
      replayOf(ShadowDivergenceKind.NewError),
      judgedReplay([["c-judge", NoVerdict, NoVerdict]]),
    ]);

    expect(rates).toEqual([
      {
        judge: "a-judge",
        judged: 2,
        keptPassed: 1,
        candidatePassed: 2,
        keptPassRate: 0.5,
        candidatePassRate: 1,
        delta: 0.5,
        noVerdict: 1,
      },
      {
        judge: "b-judge",
        judged: 2,
        keptPassed: 2,
        candidatePassed: 1,
        keptPassRate: 1,
        candidatePassRate: 0.5,
        delta: -0.5,
        noVerdict: 1,
      },
      {
        judge: "c-judge",
        judged: 0,
        keptPassed: 0,
        candidatePassed: 0,
        keptPassRate: null,
        candidatePassRate: null,
        delta: null,
        noVerdict: 1,
      },
    ]);
    expect(judgeRatesOf([])).toEqual([]);
  });

  it("puts the rates in the report only under --judges", () => {
    const run = runOf([judgedReplay([["a-judge", Passed, Failed]])]);

    expect("judges" in shadowReportOf(run, BUDGET, undefined)).toBe(false);
    expect(shadowReportOf(run, BUDGET, undefined, true).judges).toEqual(judgeRatesOf(run.replays));
    expect(shadowReportOf(runOf([]), BUDGET, undefined, true).judges).toEqual([]);
  });

  it("says each judge's rates on both sides and the delta, or that no suite judged a replayed start", () => {
    const report = (judges: ShadowReport["judges"]): ShadowReport => ({
      ...shadowReportOf(runOf([]), BUDGET, undefined),
      ...(judges === undefined ? {} : { judges }),
    });
    const rate = {
      judge: "a-judge",
      judged: 3,
      keptPassed: 3,
      candidatePassed: 2,
      keptPassRate: 1,
      candidatePassRate: 2 / 3,
      delta: -1 / 3,
      noVerdict: 4,
    };

    expect(shadowLines(report([rate]))).toContain(
      "judge a-judge: production 100.0% → candidate 66.7% (-33.3 pts) over 3 judged, 4 without a verdict",
    );
    expect(shadowLines(report([{ ...rate, keptPassRate: 0.5, delta: 1 / 6 }]))).toContain(
      "judge a-judge: production 50.0% → candidate 66.7% (+16.7 pts) over 3 judged, 4 without a verdict",
    );
    expect(shadowLines(report([{ ...rate, keptPassRate: 2 / 3, delta: 0 }]))).toContain(
      "judge a-judge: production 66.7% → candidate 66.7% (+0.0 pts) over 3 judged, 4 without a verdict",
    );
    expect(
      shadowLines(
        report([
          {
            ...rate,
            judged: 0,
            keptPassRate: null,
            candidatePassRate: null,
            delta: null,
          },
        ]),
      ),
    ).toContain("judge a-judge: production - → candidate - over 0 judged, 4 without a verdict");
    expect(shadowLines(report([]))).toContain(
      "judges: no eval suite judges a replayed start — no pass rate to compare",
    );
    expect(shadowLines(report(undefined)).some((line) => line.startsWith("judge"))).toBe(false);
  });

  it("takes each workflow suite's judges for its start, once each, with the suite's provider", async () => {
    const suites = await loadEvalSuites(ShadowReplayApplication, { typescript: false });
    // a class that is no workflow suite gives no judge
    const judges = shadowJudgesOf([
      ...suites,
      { file: "x.eval-suite.ts", suite: ShadowAnsweredJudge, name: "not-a-suite" },
    ]);

    expect([...judges.keys()]).toEqual(["shadow-desk-workflow-start"]);
    expect(judges.get("shadow-desk-workflow-start")).toStrictEqual([
      { judge: ShadowAnsweredJudge },
      { judge: ShadowRefundedJudge },
      { judge: ShadowBrokenJudge, suiteProvider: ShadowModelProvider },
    ]);
  });
});
