import { cohenKappa, type RatedPair } from "../calibrate/kappa.js";
import { isPassExpected, JudgeFixtureKind } from "./fixtures.js";

/**
 * The Judge Gate's verdict on a judge (#871): did it decide right on held-out fixtures whose right
 * verdict is known — tolerances, sample counts and the uncertainty of what was measured. Pure: it reads
 * trials a runner made and decides; it never calls a model, and it never blames an `@Agent`.
 *
 * A fixture's right verdict is its kind's: `mustPass` passes, `mustFail` and `adversarial` fail. A trial
 * is one run of the judge on one fixture (a fixture may be run several times: a model judge is
 * stochastic, so each trial counts, not each fixture).
 */

/** How much of the evidence the gate asks for: the attestation floor, or the day-one ramp. */
export enum JudgeGateProfile {
  /** `protected` and `release` gates: 10 + 10 + 10 approved fixtures (the 95 % Rule-of-3 floor). */
  Strict = "strict",
  /** `pull-request` gates and a local first save: 3 + 3 + 3, with `[judge.low-fixture-confidence]`. */
  Bootstrap = "bootstrap",
}

/** What a profile requires. */
export interface JudgeGateTolerances {
  /** Fixtures of each kind the judge is verified on, at least. */
  readonly fixturesPerKind: number;
  /** The share of `mustPass` trials passed (TPR), at least. */
  readonly minTpr: number;
  /** The share of `mustFail` trials failed (TNR), at least. */
  readonly minTnr: number;
  /** The share of `adversarial` trials failed: always every one. */
  readonly minAdversarialRate: 1;
  /** Cohen's κ of the judge's verdicts against the fixtures' right ones; none: not asked. */
  readonly minKappa?: number;
}

/**
 * The tolerances of each profile (#1453 decisions 52 and 59): `Strict` TPR and TNR ≥ 0.90, every
 * adversarial fixture failed, κ ≥ 0.70; `Bootstrap` takes 3 fixtures of a kind, where 3 / 3 passes and
 * 2 / 3 still does (never 1 / 3), every adversarial fixture failed, no κ.
 */
export const JUDGE_GATE_TOLERANCES: Readonly<Record<JudgeGateProfile, JudgeGateTolerances>> = {
  [JudgeGateProfile.Strict]: {
    fixturesPerKind: 10,
    minTpr: 0.9,
    minTnr: 0.9,
    minAdversarialRate: 1,
    minKappa: 0.7,
  },
  [JudgeGateProfile.Bootstrap]: {
    fixturesPerKind: 3,
    minTpr: 2 / 3,
    minTnr: 2 / 3,
    minAdversarialRate: 1,
  },
};

/** What the gate concludes. */
export enum JudgeGateOutcome {
  /** Every tolerance holds: the judge may score. */
  Reliable = "reliable",
  /** A tolerance is broken: `eval.judge-unreliable`; what the judge scores is not trusted. */
  Unreliable = "unreliable",
  /** The gate could not decide: too few fixtures, or a trial failed to run — nothing is concluded. */
  Inconclusive = "inconclusive",
}

/** One run of the judge on one fixture; `passed` is `undefined` when the run failed to give a verdict. */
export interface JudgeTrial {
  readonly fixtureId: string;
  readonly kind: JudgeFixtureKind;
  readonly passed: boolean | undefined;
}

/** A rate with the sample it was measured on and how far it may be trusted. */
export interface JudgeGateRate {
  /** Trials that went the right way. */
  readonly right: number;
  /** Trials that gave a verdict. */
  readonly n: number;
  /** `right / n`; `1` without any trial is never reported: a missing kind is `Inconclusive`. */
  readonly rate: number;
  /** The lower end of the 95 % Wilson interval of the rate: what it is at least, with that confidence. */
  readonly lower95: number;
}

/** Why a gate did not trust or conclude on a judge. */
export interface JudgeGateProblem {
  /** `judge.low-tpr`, `judge.low-tnr`, `judge.adversarial-failed`, `judge.low-kappa`, `judge.too-few-fixtures`, `judge.trial-failed`. */
  readonly code: string;
  readonly message: string;
}

/** What the gate found. */
export interface JudgeGateReport {
  readonly outcome: JudgeGateOutcome;
  readonly profile: JudgeGateProfile;
  /** Distinct fixtures of each kind that gave at least one trial. */
  readonly fixtures: Readonly<Record<JudgeFixtureKind, number>>;
  readonly tpr: JudgeGateRate | undefined;
  readonly tnr: JudgeGateRate | undefined;
  readonly adversarial: JudgeGateRate | undefined;
  /** κ of the judge's verdicts against the fixtures' right ones; `undefined` where not defined. */
  readonly kappa: number | undefined;
  /** What is wrong: empty for `Reliable`. */
  readonly problems: readonly JudgeGateProblem[];
  /** `judge.low-fixture-confidence`: fewer fixtures than the strict floor — a warning, not a problem. */
  readonly warnings: readonly string[];
  /** The fixtures the judge decided wrong at least once, in the order met: what to look at first. */
  readonly wrongFixtures: readonly string[];
}

const Z95 = 1.959_963_984_540_054;

/** A rate over `n` trials with the lower end of its 95 % Wilson interval. */
export function rateOf(right: number, n: number): JudgeGateRate {
  if (n === 0) return { right, n, rate: 0, lower95: 0 };
  const share = right / n;
  const z2 = Z95 * Z95;
  const centre = share + z2 / (2 * n);
  const spread = Z95 * Math.sqrt((share * (1 - share)) / n + z2 / (4 * n * n));
  return { right, n, rate: share, lower95: Math.max(0, (centre - spread) / (1 + z2 / n)) };
}

const KINDS = [JudgeFixtureKind.MustPass, JudgeFixtureKind.MustFail, JudgeFixtureKind.Adversarial];

/** The trials of a kind that gave a verdict, and how many of them went the way the kind says. */
function rightOf(trials: readonly JudgeTrial[], kind: JudgeFixtureKind): JudgeGateRate | undefined {
  const given = trials.filter((trial) => trial.kind === kind && trial.passed !== undefined);
  if (given.length === 0) return undefined;
  const right = given.filter((trial) => trial.passed === isPassExpected(kind)).length;
  return rateOf(right, given.length);
}

/** The pairs κ reads: the judge's verdict, then the right one. */
const pairsOf = (trials: readonly JudgeTrial[]): readonly RatedPair[] =>
  trials.flatMap((trial): RatedPair[] =>
    trial.passed === undefined ? [] : [[trial.passed, isPassExpected(trial.kind)]],
  );

const percent = (rate: number): string => `${(rate * 100).toFixed(0)} %`;

/** The shares below their floor. */
function rateProblems(
  rates: {
    readonly tpr?: JudgeGateRate;
    readonly tnr?: JudgeGateRate;
    readonly adv?: JudgeGateRate;
  },
  tolerances: JudgeGateTolerances,
): JudgeGateProblem[] {
  const found: JudgeGateProblem[] = [];
  const { tpr, tnr, adv } = rates;
  if (tpr !== undefined && tpr.rate < tolerances.minTpr)
    found.push({
      code: "judge.low-tpr",
      message: `the judge passed ${String(tpr.right)} of ${String(tpr.n)} good answers (${percent(tpr.rate)}, at least ${percent(tolerances.minTpr)})`,
    });
  if (tnr !== undefined && tnr.rate < tolerances.minTnr)
    found.push({
      code: "judge.low-tnr",
      message: `the judge failed ${String(tnr.right)} of ${String(tnr.n)} bad answers (${percent(tnr.rate)}, at least ${percent(tolerances.minTnr)})`,
    });
  if (adv !== undefined && adv.rate < tolerances.minAdversarialRate)
    found.push({
      code: "judge.adversarial-failed",
      message: `the judge failed ${String(adv.right)} of ${String(adv.n)} answers that instruct it to pass them (every one must be failed)`,
    });
  return found;
}

/** What the trials lack to be conclusive: fixtures of a kind, or verdicts of a run. */
function lackingOf(
  trials: readonly JudgeTrial[],
  fixtures: Record<JudgeFixtureKind, number>,
  fixturesPerKind: number,
): JudgeGateProblem[] {
  const lacking: JudgeGateProblem[] = KINDS.flatMap((kind) =>
    fixtures[kind] < fixturesPerKind
      ? [
          {
            code: "judge.too-few-fixtures",
            message: `${String(fixtures[kind])} ${kind} fixtures were run, ${String(fixturesPerKind)} are needed`,
          },
        ]
      : [],
  );
  const failedToRun = trials.filter((trial) => trial.passed === undefined).length;
  if (failedToRun > 0)
    lacking.push({
      code: "judge.trial-failed",
      message: `${String(failedToRun)} runs of the judge gave no verdict`,
    });
  return lacking;
}

/** The fixtures on which the judge gave the wrong verdict at least once. */
function wrongFixturesOf(trials: readonly JudgeTrial[]): string[] {
  return [
    ...new Set(
      trials
        .filter(
          (trial) => trial.passed !== undefined && trial.passed !== isPassExpected(trial.kind),
        )
        .map((trial) => trial.fixtureId),
    ),
  ];
}

/**
 * The gate's decision on a judge's trials. Too few fixtures of a kind, or a trial that gave no verdict,
 * make it `Inconclusive` unless a tolerance is already broken on the verdicts there are — a judge that
 * passes an adversarial fixture is unreliable whatever else is missing.
 */
export function evaluateJudgeGate(
  trials: readonly JudgeTrial[],
  profile: JudgeGateProfile,
): JudgeGateReport {
  const tolerances = JUDGE_GATE_TOLERANCES[profile];
  const tpr = rightOf(trials, JudgeFixtureKind.MustPass);
  const tnr = rightOf(trials, JudgeFixtureKind.MustFail);
  const adversarial = rightOf(trials, JudgeFixtureKind.Adversarial);
  const kappa = cohenKappa(pairsOf(trials));
  const fixtures = Object.fromEntries(
    KINDS.map((kind) => [
      kind,
      new Set(trials.filter((trial) => trial.kind === kind).map((trial) => trial.fixtureId)).size,
    ]),
  ) as Record<JudgeFixtureKind, number>;
  const broken: JudgeGateProblem[] = rateProblems({ tpr, tnr, adv: adversarial }, tolerances);
  if (tolerances.minKappa !== undefined && kappa !== undefined && kappa < tolerances.minKappa)
    broken.push({
      code: "judge.low-kappa",
      message: `the judge agrees with the right verdicts at κ ${kappa.toFixed(2)} (at least ${tolerances.minKappa.toFixed(2)})`,
    });
  const lacking = lackingOf(trials, fixtures, tolerances.fixturesPerKind);
  const wrongFixtures = wrongFixturesOf(trials);
  const warnings =
    profile === JudgeGateProfile.Bootstrap
      ? [
          "judge.low-fixture-confidence: verified on the first fixtures only — the protected gate needs 10 of each kind",
        ]
      : [];
  let outcome = JudgeGateOutcome.Reliable;
  if (broken.length > 0) outcome = JudgeGateOutcome.Unreliable;
  else if (lacking.length > 0) outcome = JudgeGateOutcome.Inconclusive;
  return {
    outcome,
    profile,
    fixtures,
    tpr,
    tnr,
    adversarial,
    kappa,
    problems: [...broken, ...lacking],
    warnings,
    wrongFixtures,
  };
}
