/** #1664: a certificate is written by the strict Judge Gate of the judge as production runs it, and held against it at the build and the start. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { candidateOf } from "../../src/application/candidate-application.js";
import { createApp } from "../../src/application/create-app.js";
import { JudgeFixtureKind, type JudgeFixture } from "../../src/eval/judge-gate/fixtures.js";
import { JudgeGateOutcome } from "../../src/eval/judge-gate/gate.js";
import { SpendMeter } from "../../src/eval/run/spend-meter.js";
import { certificateProblemsOf, isDrift } from "../../src/reflection/certificate-check.js";
import { certifiedJudgeOf } from "../../src/reflection/certify.js";
import {
  JudgeRefusal,
  type JudgeCertificate,
  type ReflectionLiveJudge,
} from "../../src/reflection/live-judges.js";
import { replyWith } from "../../src/testing/index.js";
import { days, usd, type Milliseconds } from "../../src/units/index.js";
import {
  CodeJudge,
  Desk,
  deskApplication,
  DeskWorkflow,
  ran,
  ToneJudge,
  toneCertificate,
} from "./fixtures/scoring.applications.js";

const certified = await toneCertificate();
const NOW = new Date("2026-12-24T00:00:00.000Z");
const { MustPass, MustFail, Adversarial } = JudgeFixtureKind;

let desk: Desk;
beforeEach(() => {
  desk = new Desk();
  desk.judgeSays(true);
});
afterEach(() => desk.close());

const toneWith = (certificate?: JudgeCertificate): readonly ReflectionLiveJudge[] => [
  { workflow: DeskWorkflow, judge: ToneJudge, certificate },
];

const FIXTURES: readonly JudgeFixture[] = [MustPass, MustFail, Adversarial].flatMap((kind) =>
  Array.from({ length: 10 }, (_, index) => ({
    ...{ id: `${kind}-${String(index)}`, kind, finish: "desk-workflow-finish" },
    ...{ output: { text: "Gladly." }, task: "start desk-workflow-start: hello" },
  })),
);

/** The judge's model answers the fixtures in their order: right, or `passed` to every one. */
function judgeAnswers(passed?: boolean): void {
  const script = desk.book.scriptOf("judge:tone-judge").reset();
  for (const { kind } of FIXTURES)
    script.thenReturn(
      replyWith(JSON.stringify({ passed: passed ?? kind === MustPass, reason: "" }), {
        cost: usd(0.01),
      }),
    );
}

async function certify(meter = new SpendMeter(), judge: ReflectionLiveJudge["judge"] = ToneJudge) {
  const built = await desk.instance(deskApplication());
  return certifiedJudgeOf(built, {
    ...{ judge, workflow: "desk-workflow", fixtures: FIXTURES, meter },
    ...{ options: { processEnv: {} }, now: NOW },
  });
}

describe("#1664: certifying a judge", () => {
  it("one that the strict gate finds reliable gets a certificate that lets it score", async () => {
    judgeAnswers();
    const meter = new SpendMeter();

    const done = await certify(meter);

    expect(done?.report.outcome).toBe(JudgeGateOutcome.Reliable);
    expect(done?.certificate).toEqual({
      ...certified,
      agreementScore: 1,
      calibratedAt: NOW.toISOString(),
    });
    expect(meter.report().spentUsd).toBeCloseTo(0.3, 10);
    const application = deskApplication({ judges: toneWith(done?.certificate) });
    const { assembled } = await desk.instance(application);
    expect(await certificateProblemsOf(assembled, { processEnv: {} }, NOW)).toEqual([]);
  });

  it("one that passes everything gets none", async () => {
    judgeAnswers(true);
    const done = await certify();

    expect(done?.report.outcome).toBe(JudgeGateOutcome.Unreliable);
    expect(done?.certificate).toBeUndefined();
  });

  it("a limit stops the calls, and a judge asked in part is not certified", async () => {
    judgeAnswers();
    const meter = new SpendMeter({ maxSpendUsd: usd(0.05) });
    const done = await certify(meter);

    expect(meter.report().exceeded).toBeDefined();
    expect(desk.judgeCalls).toBeLessThan(FIXTURES.length);
    expect(done?.report.outcome).toBe(JudgeGateOutcome.Inconclusive);
    expect(done?.certificate).toBeUndefined();
  });

  it("one decided by its own code is not run", async () => {
    expect(await certify(new SpendMeter(), CodeJudge)).toBeUndefined();
  });

  it("a fixture of a finish the workflow does not have gives no verdict", async () => {
    const built = await desk.instance(deskApplication());
    const fixtures = FIXTURES.map((one) => ({ ...one, finish: "other-workflow-finish" }));
    const done = await certifiedJudgeOf(built, {
      ...{ judge: ToneJudge, workflow: "desk-workflow", fixtures, meter: new SpendMeter() },
      now: NOW,
    });

    expect(done?.certificate).toBeUndefined();
    expect(desk.judgeCalls).toBe(0);
  });
});

const drifted = { ...certified, promptCriteriaHash: "0".repeat(64) };

describe("#1664: the certificates of a build", () => {
  it.each([
    [drifted, JudgeRefusal.OtherCriteria, true],
    [{ ...certified, model: "other/model" }, JudgeRefusal.OtherModel, true],
    [JSON.parse("null") as JudgeCertificate, JudgeRefusal.InvalidCertificate, true],
    [undefined, JudgeRefusal.NoCertificate, false],
  ])("%j is told as %s, a drift: %s", async (certificate, refusal, drift) => {
    const { assembled } = await desk.instance(deskApplication({ judges: toneWith(certificate) }));

    const problems = await certificateProblemsOf(assembled, { processEnv: {} }, NOW);

    expect(problems).toEqual([{ workflow: "desk-workflow", judge: "tone-judge", refusal }]);
    expect(problems.map(isDrift)).toEqual([drift]);
    expect(desk.judgeCalls).toBe(0);
  });

  it("an application without live judges has nothing to tell", async () => {
    const { assembled } = await desk.instance(deskApplication());

    expect(await certificateProblemsOf(assembled, { processEnv: {} }, NOW)).toEqual([]);
  });
});

describe("#1664: the start of an application with live judges", () => {
  const started = async (
    judges?: readonly ReflectionLiveJudge[],
    maxCertificateAge?: Milliseconds,
  ) => {
    const application = deskApplication({ judges, maxCertificateAge });
    const app = await createApp(application, { processEnv: {} });
    await app.close();
    return app.name;
  };

  it("is refused when a certificate is not the judge's as it runs", async () => {
    await expect(started(toneWith(drifted))).rejects.toMatchObject({
      ...{ code: "reflection.judge-refused", refusal: JudgeRefusal.OtherCriteria },
      ...{ workflow: "desk-workflow", judge: "tone-judge" },
    });
  });

  it("goes as before without live judges, without a certificate, with a judge of code and with a certificate that fits", async () => {
    for (const judges of [
      undefined,
      toneWith(),
      [{ workflow: DeskWorkflow, judge: CodeJudge }],
      toneWith(certified),
    ])
      expect(await started(judges)).toBe("desk-application");
  });

  it("a certificate that grew too old stops the scoring, not the start", async () => {
    await started(toneWith(certified), days(30));
    const application = deskApplication({
      judges: toneWith(certified),
      maxCertificateAge: days(30),
    });
    const one = await desk.instance(application);
    await ran(one, 1);
    const asked = { tenantId: "default", workflow: "desk-workflow", maxSpendUsd: usd(1) };

    await expect(one.app.reflection.scoreSample(asked)).rejects.toMatchObject({
      refusal: JudgeRefusal.TooOld,
    });
    const problems = await certificateProblemsOf(one.assembled, { processEnv: {} }, NOW);
    expect(problems.map(isDrift)).toEqual([true]);
  });

  it("a test and a tool start an application whose certificate no longer fits, so it can be certified again", async () => {
    const one = await desk.instance(deskApplication({ judges: toneWith(drifted) }));

    expect(one.workflows).toHaveLength(1);
  });
});

describe("#1665: a candidate profile that changes the live judge", () => {
  const under = async (certificate: JudgeCertificate, checksCertificates?: true) => {
    const { assembled } = await desk.instance(deskApplication({ judges: toneWith(certified) }));
    const changed = await desk.instance(deskApplication({ judges: toneWith(certificate) }));
    const withCandidateProfile = () => Promise.resolve(changed.assembled);
    return candidateOf(
      {
        assembled: { ...assembled, withCandidateProfile },
        options: { processEnv: {} },
        seams: { checksCertificates },
      },
      "economy",
    );
  };

  it("is refused before an experiment is written: its judge is not the one CI certified", async () => {
    await expect(under(drifted, true)).rejects.toMatchObject({
      ...{ code: "reflection.judge-refused", refusal: JudgeRefusal.OtherCriteria },
    });
  });

  it("goes with a certificate that fits, and unasked on the paths that check none", async () => {
    expect((await under(certified, true)).name).toBe("desk-application");
    expect((await under(drifted)).name).toBe("desk-application");
  });
});
