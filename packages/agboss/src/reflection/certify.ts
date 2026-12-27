import type { BuiltApplication } from "../application/create-app.js";
import type { BuildOptions } from "../app/app-deps.js";
import type { Class } from "../components/injection.js";
import type { JudgeFixture } from "../eval/judge-gate/fixtures.js";
import { fixtureJudgeOf } from "../eval/judge-gate/fixture-judge.js";
import { JudgeGateProfile, type JudgeGateReport } from "../eval/judge-gate/gate.js";
import { runJudgeGate } from "../eval/judge-gate/run.js";
import type { SpendMeter } from "../eval/run/spend-meter.js";
import { totalCost, totalTokens } from "../finops/usage.js";
import { judgeEnvOf } from "./certificate-check.js";
import { certificateOf, judgeFactsOf, providerOf } from "./judge-certificate.js";
import type { JudgeCertificate } from "./live-judges.js";

/**
 * What `agboss eval certify` does with one judge (#1664): the strict Judge Gate over its fixtures, the judge run as `scoreSample` would run it
 * (the workflow's settings, the application's model provider), and the certificate when it is found reliable.
 */

/** Which judge, for which workflow, on what, and the meter its calls are charged to. */
export interface CertifyRequest {
  readonly judge: Class<object>;
  /** The workflow's name. */
  readonly workflow: string;
  readonly fixtures: readonly JudgeFixture[];
  /** Its limits stop the calls; the fixtures left have no verdict, so the judge is not certified. */
  readonly meter: SpendMeter;
  readonly options?: BuildOptions;
  readonly now: Date;
}

/** What the gate said, and the certificate of a judge it found reliable. */
export interface CertifiedJudge {
  readonly report: JudgeGateReport;
  readonly certificate: JudgeCertificate | undefined;
}

/**
 * The fixtures of the workflow: a judge of several workflows has one file for all of them. A finish that no workflow of the application has
 * stays in, and gives no verdict: a misspelt one is found, not left out.
 */
const ownFixtures = (
  { workflows }: BuiltApplication,
  workflow: string,
  fixtures: readonly JudgeFixture[],
): readonly JudgeFixture[] => {
  const has = (one: BuiltApplication["workflows"][number], { finish }: JudgeFixture) =>
    one.deps.graph.nodes.get(finish)?.declaration !== undefined;
  return fixtures.filter((fixture) => {
    const homes = workflows.filter((one) => has(one, fixture));
    return homes.length === 0 || homes.some((one) => one.deps.config.name === workflow);
  });
};

/** Runs a judge through the strict gate; `undefined` for one no certificate covers, nothing spent. */
export async function certifiedJudgeOf(
  built: BuiltApplication,
  { judge, workflow, fixtures, meter, options, now }: CertifyRequest,
): Promise<CertifiedJudge | undefined> {
  const { assembled } = built;
  const setting = { assembled, workflow, env: judgeEnvOf(assembled, options) };
  const facts = await judgeFactsOf(setting, judge);
  if (facts === undefined) return undefined;
  // a finish of the same name in another workflow would run the judge with that one's settings
  const home = {
    assembled,
    workflows: built.workflows.filter((one) => one.deps.config.name === workflow),
  };
  const once = fixtureJudgeOf(home, judge, providerOf(setting), {
    env: setting.env,
    onSpent: (spent) => {
      meter.charge({ usd: totalCost(spent), tokens: totalTokens(spent) });
    },
  });
  const { report } = await runJudgeGate({
    fixtures: ownFixtures(built, workflow, fixtures),
    profile: JudgeGateProfile.Strict,
    judgeOnce: async (fixture, run) =>
      // Stryker disable next-line ObjectLiteral: runJudgeGate reads only result.passed and result.spentUsd, so {} is identical to { passed: undefined }
      meter.report().exceeded === undefined ? once(fixture, run) : { passed: undefined },
  });
  return { report, certificate: certificateOf(facts, report, now) };
}
