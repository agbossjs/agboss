/**
 * #863: what a session decided for one suite, as the run artifact says it — the counts of runs and verdicts replayed and live,
 * what the replays saved, and every decision with its reasons; the decisions of another suite are not this one's.
 */
import { describe, expect, it } from "vitest";
import { replayFieldOf, replayReportOf } from "../../../src/eval/replay/report.js";
import type { EvalReplay, ReplayDecision } from "../../../src/eval/replay/session.js";

const sessionOf = (decisions: ReplayDecision[]): EvalReplay => ({
  ttlMs: 5000,
  now: () => new Date(),
  store: { read: () => undefined, write: () => undefined },
  caseIdentityOf: () => undefined,
  manifestOfNode: () => undefined,
  manifestOfStep: () => undefined,
  manifestOfJudge: () => undefined,
  decisions,
});

const decision = (over: Partial<ReplayDecision>): ReplayDecision => ({
  kind: "run",
  suite: "s",
  caseName: "c",
  run: 1,
  outcome: "live",
  ...over,
});

describe("replayReportOf", () => {
  const decisions: ReplayDecision[] = [
    decision({ outcome: "replayed", savedUsd: 0.25, savedTokens: 100 }),
    decision({ run: 2, outcome: "replayed", savedUsd: 0.5, savedTokens: 50 }),
    decision({ run: 3, reason: "absent" }),
    decision({ kind: "judge", judge: "g", outcome: "replayed", savedUsd: 0.125, savedTokens: 7 }),
    decision({
      kind: "judge",
      judge: "g",
      run: 2,
      reason: "manifest",
      invalidations: [{ part: "judge:g", change: "changed", message: "judge changed: g" }],
    }),
    decision({ suite: "other", outcome: "replayed", savedUsd: 9, savedTokens: 9 }),
    decision({
      kind: "step",
      node: "planner-agent",
      visit: 2,
      copy: 3,
      item: 4,
      outcome: "replayed",
      savedUsd: 0.0625,
      savedTokens: 3,
      savedLatencyMs: 250,
      savedRetries: 1,
    }),
    decision({ kind: "step", node: "writer-agent", visit: 1, copy: 1, reason: "absent" }),
  ];

  it("counts the runs and the verdicts of the suite, replayed and live, and what the replays saved", () => {
    const report = replayReportOf(sessionOf(decisions), "s");

    expect(report.ttlMs).toBe(5000);
    expect(report.runs).toEqual({ replayed: 2, live: 1 });
    expect(report.steps).toEqual({ replayed: 1, live: 1 });
    expect(report.judges).toEqual({ replayed: 1, live: 1 });
    expect(report.savedUsd).toBe(0.9375);
    expect(report.savedTokens).toBe(160);
  });

  it("lists every decision of the suite with its judge, reason and invalidation lines, and nothing else", () => {
    const report = replayReportOf(sessionOf(decisions), "s");

    expect(report.decisions).toStrictEqual([
      { kind: "run", case: "c", run: 1, outcome: "replayed" },
      { kind: "run", case: "c", run: 2, outcome: "replayed" },
      { kind: "run", case: "c", run: 3, outcome: "live", reason: "absent" },
      { kind: "judge", case: "c", run: 1, judge: "g", outcome: "replayed" },
      {
        kind: "judge",
        case: "c",
        run: 2,
        judge: "g",
        outcome: "live",
        reason: "manifest",
        invalidations: ["judge changed: g"],
      },
      {
        kind: "step",
        case: "c",
        run: 1,
        node: "planner-agent",
        visit: 2,
        copy: 3,
        item: 4,
        outcome: "replayed",
        savedLatencyMs: 250,
        savedRetries: 1,
      },
      {
        kind: "step",
        case: "c",
        run: 1,
        node: "writer-agent",
        visit: 1,
        copy: 1,
        outcome: "live",
        reason: "absent",
      },
    ]);
  });

  it("a decision with an empty list of invalidations says none", () => {
    const report = replayReportOf(
      sessionOf([decision({ reason: "manifest", invalidations: [] })]),
      "s",
    );

    expect(report.decisions).toEqual([
      { kind: "run", case: "c", run: 1, outcome: "live", reason: "manifest" },
    ]);
  });

  it("a suite the session decided nothing for has an empty report", () => {
    expect(replayReportOf(sessionOf(decisions), "none")).toEqual({
      ttlMs: 5000,
      runs: { replayed: 0, live: 0 },
      steps: { replayed: 0, live: 0 },
      judges: { replayed: 0, live: 0 },
      savedUsd: 0,
      savedTokens: 0,
      decisions: [],
    });
  });
});

describe("replayFieldOf", () => {
  it("is the report of the suite under `replay`, and nothing for a run with no session", () => {
    expect(replayFieldOf(undefined, "s")).toEqual({});
    expect(replayFieldOf(sessionOf([]), "s").replay?.ttlMs).toBe(5000);
  });
});
