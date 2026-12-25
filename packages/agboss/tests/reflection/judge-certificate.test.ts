/** #1664: which judges may score production — declared, and certified in CI as they run here; anything else is refused before a cent. */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { JudgeGateOutcome, JudgeGateProfile } from "../../src/eval/judge-gate/gate.js";
import { certificateOf, judgeFactsOf } from "../../src/reflection/judge-certificate.js";
import {
  judgeCertificateIn,
  JudgeRefusal,
  type JudgeCertificate,
  type ReflectionLiveJudge,
} from "../../src/reflection/live-judges.js";
import { modelProviderOf } from "../../src/models/model-provider.decorator.js";
import { usd } from "../../src/units/index.js";
import {
  CodeJudge,
  Desk,
  deskApplication,
  DeskWorkflow,
  ForgetfulWorkflow,
  ran,
  ToneJudge,
  toneCertificate,
} from "./fixtures/scoring.applications.js";

const certified = await toneCertificate();
const ASKED = {
  tenantId: "default",
  workflow: "desk-workflow",
  sampleRate: 1,
  maxSpendUsd: usd(1),
} as const;

let desk: Desk;
beforeEach(() => {
  desk = new Desk();
  desk.judgeSays(true);
});
afterEach(() => desk.close());

const toneWith = (certificate?: JudgeCertificate): ReflectionLiveJudge => ({
  workflow: DeskWorkflow,
  judge: ToneJudge,
  certificate,
});

async function refusalWith(judges: readonly ReflectionLiveJudge[], asked: object = {}) {
  const one = await desk.instance(deskApplication({ judges }));
  await ran(one, 1);
  const error: unknown = await one.app.reflection
    .scoreSample({ ...ASKED, ...asked })
    .catch((thrown: unknown) => thrown);
  expect(desk.judgeCalls).toBe(0);
  return error;
}

describe("#1664: a judge that is not certified as it runs is refused", () => {
  it.each<[JudgeRefusal, JudgeCertificate | undefined]>([
    [JudgeRefusal.NoCertificate, undefined],
    [JudgeRefusal.OtherJudge, { ...certified, judgeId: "other-judge" }],
    [JudgeRefusal.OtherModel, { ...certified, model: `${certified.model}@2026-01-01` }],
    [JudgeRefusal.OtherCriteria, { ...certified, promptCriteriaHash: "0".repeat(64) }],
    [JudgeRefusal.LowAgreement, { ...certified, agreementScore: 0.69 }],
    [JudgeRefusal.InvalidCertificate, { ...certified, agreementScore: Number.NaN }],
    [JudgeRefusal.InvalidCertificate, { ...certified, calibratedAt: "2999-01-01T00:00:00.000Z" }],
    [JudgeRefusal.InvalidCertificate, { ...certified, calibratedAt: "soon" }],
    [JudgeRefusal.InvalidCertificate, { ...certified, ...{ onlyFor: "other-workflow" } }],
  ])("%s", async (refusal, certificate) => {
    expect(await refusalWith([toneWith(certificate)])).toMatchObject({
      ...{ code: "reflection.judge-refused", refusal },
      ...{ judge: "tone-judge", workflow: "desk-workflow" },
    });
  });

  it("no judge declared, one not declared by that name, and another workflow", async () => {
    const refused = { code: "reflection.judge-refused", refusal: JudgeRefusal.NotDeclared };

    expect(await refusalWith([])).toMatchObject(refused);
    expect(await refusalWith([toneWith(certified)], { judges: ["other"] })).toMatchObject(refused);
    expect(await refusalWith([toneWith(certified)], { workflow: "other" })).toMatchObject(refused);
  });
});

describe("#1664: the facts of a judge as it runs", () => {
  const factsUnder = async (settings?: { model?: string; modelProvider?: string }) => {
    const { assembled } = await desk.instance(deskApplication());
    const judges = settings === undefined ? {} : { "tone-judge": settings };
    const workflows = assembled.workflows.map((one) => ({
      ...one,
      config: { ...one.config, judges } as typeof one.config,
    }));
    const setting = { assembled: { ...assembled, workflows }, workflow: "desk-workflow", env: {} };
    return judgeFactsOf(setting, ToneJudge);
  };

  it("follow the profile: a provider or a model it gives the judge is another model", async () => {
    const own = await factsUnder();
    const moved = await factsUnder({ model: "test/judge", modelProvider: "mirror-model-provider" });
    const cheaper = await factsUnder({ model: "test/cheap" });

    expect(own).toMatchObject({ judgeId: "tone-judge" });
    expect(moved?.model).toBe("mirror-model-provider/test/judge");
    expect(cheaper?.model).toBe(own?.model.replace("test/judge", "test/cheap"));
    expect(cheaper?.model).not.toBe(own?.model);
  });
});

describe("#1664, #1466: the facts of a judge whose provider's names a profile changes", () => {
  it("name the model its call is bound to, not the name the judge declares", async () => {
    const { assembled } = await desk.instance(deskApplication());
    const factsWith = (models?: Readonly<Record<string, string>>) => {
      const workflows = assembled.workflows.map((one) => {
        const provider = one.judgeLevels?.application;
        if (models === undefined || provider === undefined) return one;
        const providerOverlays = { [modelProviderOf(provider).name]: { models } };
        return { ...one, judgeLevels: { ...one.judgeLevels, providerOverlays } };
      });
      return judgeFactsOf(
        { assembled: { ...assembled, workflows }, workflow: "desk-workflow", env: {} },
        ToneJudge,
      );
    };

    const own = await factsWith();
    const renamed = await factsWith({ "test/judge": "test/judge-of-the-profile" });

    expect(renamed?.model).toBe(own?.model.replace("test/judge", "test/judge-of-the-profile"));
    expect(renamed?.model).not.toBe(own?.model);
  });
});

describe("#1664: a judge that may score", () => {
  it("is found by its class or its name, and one of code alone needs no certificate", async () => {
    const judges = [toneWith(certified), { workflow: DeskWorkflow, judge: CodeJudge }];
    const one = await desk.instance(deskApplication({ judges }));
    await ran(one, 1);
    const scored = (named: readonly (typeof CodeJudge | string)[]) =>
      one.app.reflection.scoreSample({ ...ASKED, judges: named });

    expect(await scored([CodeJudge])).toMatchObject({ passed: 1, spentUsd: 0 });
    expect(await scored(["tone-judge", "code-judge"])).toMatchObject({
      ...{ passed: 1, alreadyClaimed: 1 },
    });
  });
});

describe("#1664: a history that is not kept has nothing to score", () => {
  it.each([
    { isHistoryKept: false, workflow: DeskWorkflow },
    { isHistoryKept: true, workflow: ForgetfulWorkflow },
  ])("%o", async ({ isHistoryKept, workflow }) => {
    const judges = [{ workflow, judge: CodeJudge }];
    const one = await desk.instance(deskApplication({ judges, workflow, isHistoryKept }));

    await expect(one.app.reflection.scoreSample(ASKED)).rejects.toMatchObject({
      code: "history.not-configured",
    });
  });
});

describe("#1664: the certificate CI writes", () => {
  const { agreementScore: _score, calibratedAt: _at, ...facts } = certified;
  const now = new Date("2026-12-24T00:00:00.000Z");
  const reliable = { outcome: JudgeGateOutcome.Reliable, profile: JudgeGateProfile.Strict };

  it("is written of a judge the strict gate found reliable", () => {
    expect(certificateOf(facts, { ...reliable, kappa: 0.8 }, now)).toEqual({
      ...facts,
      agreementScore: 0.8,
      calibratedAt: now.toISOString(),
    });
  });

  it("is not written of any other", () => {
    const bootstrap = { ...reliable, profile: JudgeGateProfile.Bootstrap, kappa: 1 };
    const unreliable = { ...reliable, outcome: JudgeGateOutcome.Unreliable, kappa: 0.5 };
    expect(certificateOf(facts, bootstrap, now)).toBeUndefined();
    expect(certificateOf(facts, unreliable, now)).toBeUndefined();
    expect(certificateOf(facts, { ...reliable, kappa: undefined }, now)).toBeUndefined();
  });
});

describe("#1664: judgeCertificateIn", () => {
  const folder = mkdtempSync(join(tmpdir(), "agboss-certificate-"));
  const written = (text: string): string => {
    const file = join(folder, "tone-judge.desk-workflow.json");
    writeFileSync(file, text);
    return file;
  };

  it("reads what certify wrote, by a path or a URL", () => {
    const file = written(JSON.stringify(certified));

    expect(judgeCertificateIn(file)).toEqual(certified);
    expect(judgeCertificateIn(pathToFileURL(file))).toEqual(certified);
  });

  it.each([
    ["missing", () => join(folder, "none.json")],
    ["unreadable", () => folder],
    ["unreadable", () => new URL("https://example.com/tone-judge.json")],
    ["damaged", () => written("<<<<<<< HEAD\n{")],
    ["damaged", () => written("")],
    ["damaged", () => written("null")],
    ["damaged", () => written('"text"')],
  ])("%s: never throws, and the refusal names the file", async (invalid, given) => {
    const file = given();

    const certificate = judgeCertificateIn(file);

    expect(certificate).toEqual({ invalid, file: String(file) });
    expect(await refusalWith([{ ...toneWith(), certificate }])).toMatchObject({
      refusal: JudgeRefusal.InvalidCertificate,
      message: expect.stringContaining(`${String(file)} is ${invalid}`) as string,
    });
  });
});
