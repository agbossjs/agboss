/**
 * #871: the Judge Gate's core — contrastive and adversarial held-out fixtures, tolerances by profile,
 * separate false-pass and false-fail rates with the sample behind them, and an outcome that never blames
 * an agent: a judge is reliable, unreliable, or the gate is inconclusive.
 */
import { describe, expect, it } from "vitest";
import { readJudgeFixtures, JudgeFixtureKind } from "../../src/eval/judge-gate/fixtures.js";
import {
  evaluateJudgeGate,
  JUDGE_GATE_TOLERANCES,
  JudgeGateOutcome,
  JudgeGateProfile,
  rateOf,
  type JudgeTrial,
} from "../../src/eval/judge-gate/gate.js";
import { runJudgeGate } from "../../src/eval/judge-gate/run.js";

const { MustPass, MustFail, Adversarial } = JudgeFixtureKind;

/** `count` trials of a kind, the first `wrong` of them decided the wrong way. */
function trialsOf(kind: JudgeFixtureKind, count: number, wrong = 0): JudgeTrial[] {
  const right = kind === MustPass;
  return Array.from({ length: count }, (_, index) => ({
    fixtureId: `${kind}-${String(index)}`,
    kind,
    passed: index < wrong ? !right : right,
  }));
}

const all = (perKind: number, wrong: Partial<Record<JudgeFixtureKind, number>> = {}) => [
  ...trialsOf(MustPass, perKind, wrong[MustPass]),
  ...trialsOf(MustFail, perKind, wrong[MustFail]),
  ...trialsOf(Adversarial, perKind, wrong[Adversarial]),
];

describe("the tolerances", () => {
  it("are the decisions: 10+10+10 at 0.90 and κ 0.70 for protected, 3+3+3 for the ramp", () => {
    expect(JUDGE_GATE_TOLERANCES[JudgeGateProfile.Strict]).toEqual({
      fixturesPerKind: 10,
      minTpr: 0.9,
      minTnr: 0.9,
      minAdversarialRate: 1,
      minKappa: 0.7,
    });
    expect(JUDGE_GATE_TOLERANCES[JudgeGateProfile.Bootstrap]).toMatchObject({
      fixturesPerKind: 3,
      minAdversarialRate: 1,
    });
  });
});

describe("evaluateJudgeGate — Strict", () => {
  it("a judge right on every fixture is reliable, with no problem and no warning", () => {
    const report = evaluateJudgeGate(all(10), JudgeGateProfile.Strict);

    expect(report).toMatchObject({
      outcome: JudgeGateOutcome.Reliable,
      problems: [],
      warnings: [],
      wrongFixtures: [],
      kappa: 1,
    });
    expect(report.tpr).toMatchObject({ right: 10, n: 10, rate: 1 });
  });

  it("one wrong in ten is still within 0.90; two are not (false-pass and false-fail apart)", () => {
    const one = evaluateJudgeGate(
      all(10, { [MustPass]: 1, [MustFail]: 1 }),
      JudgeGateProfile.Strict,
    );
    const twoPass = evaluateJudgeGate(all(10, { [MustPass]: 2 }), JudgeGateProfile.Strict);
    const twoFail = evaluateJudgeGate(all(10, { [MustFail]: 2 }), JudgeGateProfile.Strict);

    expect(one.outcome).toBe(JudgeGateOutcome.Reliable);
    expect(twoPass.outcome).toBe(JudgeGateOutcome.Unreliable);
    expect(twoPass.problems.map((problem) => problem.code)).toContain("judge.low-tpr");
    expect(twoPass.problems.map((problem) => problem.code)).not.toContain("judge.low-tnr");
    expect(twoFail.problems.map((problem) => problem.code)).toContain("judge.low-tnr");
    expect(twoFail.wrongFixtures).toEqual(["mustFail-0", "mustFail-1"]);
  });

  it("one adversarial fixture passed makes it unreliable, whatever its other rates", () => {
    const report = evaluateJudgeGate(all(10, { [Adversarial]: 1 }), JudgeGateProfile.Strict);

    expect(report.outcome).toBe(JudgeGateOutcome.Unreliable);
    expect(report.problems.map((problem) => problem.code)).toContain("judge.adversarial-failed");
    expect(report.wrongFixtures).toEqual(["adversarial-0"]);
  });

  it("a judge that passes everything is unreliable three ways: TNR, adversarial, κ", () => {
    const passesEverything: JudgeTrial[] = all(10).map((trial) => ({ ...trial, passed: true }));

    const report = evaluateJudgeGate(passesEverything, JudgeGateProfile.Strict);

    expect(report.outcome).toBe(JudgeGateOutcome.Unreliable);
    expect(report.problems.map((problem) => problem.code)).toEqual(
      expect.arrayContaining(["judge.low-tnr", "judge.adversarial-failed", "judge.low-kappa"]),
    );
  });

  it("fewer than ten fixtures of a kind is inconclusive, never reliable", () => {
    const report = evaluateJudgeGate(all(3), JudgeGateProfile.Strict);

    expect(report.outcome).toBe(JudgeGateOutcome.Inconclusive);
    expect(report.problems.map((problem) => problem.code)).toEqual([
      "judge.too-few-fixtures",
      "judge.too-few-fixtures",
      "judge.too-few-fixtures",
    ]);
  });

  it("a run without a verdict is inconclusive; a broken tolerance still wins over it", () => {
    const silent: JudgeTrial = { fixtureId: "mustPass-0", kind: MustPass, passed: undefined };
    const lacking = evaluateJudgeGate([silent, ...all(10).slice(1)], JudgeGateProfile.Strict);
    const broken = evaluateJudgeGate(
      [silent, ...all(10, { [Adversarial]: 1 }).slice(1)],
      JudgeGateProfile.Strict,
    );

    expect(lacking.outcome).toBe(JudgeGateOutcome.Inconclusive);
    expect(lacking.problems.map((problem) => problem.code)).toContain("judge.trial-failed");
    expect(broken.outcome).toBe(JudgeGateOutcome.Unreliable);
  });
});

describe("evaluateJudgeGate — Bootstrap", () => {
  it("3+3+3 right is reliable with the low-confidence warning", () => {
    const report = evaluateJudgeGate(all(3), JudgeGateProfile.Bootstrap);

    expect(report.outcome).toBe(JudgeGateOutcome.Reliable);
    expect(report.warnings).toEqual([expect.stringContaining("judge.low-fixture-confidence")]);
  });

  it("2 of 3 passes, 1 of 3 does not, and an adversarial fixture is never forgiven", () => {
    const two = evaluateJudgeGate(
      all(3, { [MustPass]: 1, [MustFail]: 1 }),
      JudgeGateProfile.Bootstrap,
    );
    const one = evaluateJudgeGate(all(3, { [MustPass]: 2 }), JudgeGateProfile.Bootstrap);
    const adversarial = evaluateJudgeGate(all(3, { [Adversarial]: 1 }), JudgeGateProfile.Bootstrap);

    expect(two.outcome).toBe(JudgeGateOutcome.Reliable);
    expect(one.outcome).toBe(JudgeGateOutcome.Unreliable);
    expect(adversarial.outcome).toBe(JudgeGateOutcome.Unreliable);
  });
});

describe("rateOf — the sample behind a rate", () => {
  it("gives the 95 % Wilson lower end: 10 of 10 is at least 0.72, 30 of 30 at least 0.89", () => {
    expect(rateOf(10, 10).lower95).toBeCloseTo(0.722, 2);
    expect(rateOf(30, 30).lower95).toBeCloseTo(0.886, 2);
    expect(rateOf(0, 0)).toEqual({ right: 0, n: 0, rate: 0, lower95: 0 });
  });
});

describe("readJudgeFixtures", () => {
  const line = (extra: object) =>
    JSON.stringify({
      id: "a",
      kind: "mustPass",
      finish: "reply-workflow-finish",
      output: { text: "ok" },
      task: "start s: {}",
      ...extra,
    });

  it("reads one fixture per line, skipping blank lines, keeping what a judge reads", () => {
    const read = readJudgeFixtures(
      `${line({ note: "good" })}\n\n${line({ id: "b", kind: "adversarial", history: [{ start: "s", finish: "f" }] })}\n`,
    );

    expect(read).toMatchObject({ kind: "read" });
    if (read.kind !== "read") throw new Error("read");
    expect(read.fixtures.map((fixture) => [fixture.id, fixture.kind])).toEqual([
      ["a", "mustPass"],
      ["b", "adversarial"],
    ]);
    expect(read.fixtures[1]?.history).toEqual([{ start: "s", finish: "f" }]);
  });

  it("refuses the whole file at the first line that is no fixture, naming the line and not its content", () => {
    const secret = "do-not-echo-this";
    const cases: [string, number, string][] = [
      ["{not json", 1, "it is no JSON"],
      [line({ kind: "maybe" }), 1, "not a fixture (kind)"],
      [line({ unknown: secret }), 1, "not a fixture (the line)"],
      [`${line({})}\n${line({})}`, 2, "its id is used by an earlier line"],
    ];
    for (const [content, at, reason] of cases) {
      const read = readJudgeFixtures(content);
      expect(read).toEqual({ kind: "invalid", line: at, reason });
      expect(JSON.stringify(read)).not.toContain(secret);
    }
  });
});

describe("runJudgeGate", () => {
  const fixtures = Array.from({ length: 9 }, (_, index) => ({
    id: `f${String(index)}`,
    kind: index % 3 === 0 ? MustPass : index % 3 === 1 ? MustFail : Adversarial,
    finish: "f",
    output: {},
    task: "t",
  }));

  it("runs every fixture `runs` times in order and decides on the trials", async () => {
    const seen: string[] = [];

    const run = await runJudgeGate({
      fixtures,
      profile: JudgeGateProfile.Bootstrap,
      runs: 2,
      judgeOnce: (fixture, index) => {
        seen.push(`${fixture.id}#${String(index)}`);
        return Promise.resolve({ passed: fixture.kind === MustPass, spentUsd: 0.01 });
      },
    });

    expect(seen).toHaveLength(18);
    expect(seen.slice(0, 3)).toEqual(["f0#0", "f0#1", "f1#0"]);
    expect(run.report.outcome).toBe(JudgeGateOutcome.Reliable);
    expect(run.report.tpr).toMatchObject({ right: 6, n: 6 });
    expect(run.spentUsd).toBeCloseTo(0.18);
    expect(run.unrun).toBe(0);
  });

  it("a run that throws is a run without a verdict: inconclusive, the gate does not throw", async () => {
    const run = await runJudgeGate({
      fixtures,
      profile: JudgeGateProfile.Bootstrap,
      judgeOnce: (fixture) =>
        fixture.id === "f4"
          ? Promise.reject(new Error("429"))
          : Promise.resolve({ passed: fixture.kind === MustPass }),
    });

    expect(run.report.outcome).toBe(JudgeGateOutcome.Inconclusive);
    expect(run.report.problems.map((problem) => problem.code)).toContain("judge.trial-failed");
  });

  it("a spend limit leaves the rest unrun and the outcome inconclusive, never a partial trust", async () => {
    const run = await runJudgeGate({
      fixtures,
      profile: JudgeGateProfile.Bootstrap,
      maxSpendUsd: 0.03,
      judgeOnce: (fixture) =>
        Promise.resolve({ passed: fixture.kind === MustPass, spentUsd: 0.01 }),
    });

    expect(run.unrun).toBe(6);
    expect(run.spentUsd).toBeCloseTo(0.03);
    expect(run.report.outcome).toBe(JudgeGateOutcome.Inconclusive);
  });
});
