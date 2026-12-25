import type { AppDeps } from "../app/app-deps.js";
import type { AssembledApplication } from "../application/assemble.js";
import { requireApplication } from "../application/application.js";
import type { Class } from "../components/injection.js";
import { isCodeJudge, isDeclarativeJudge } from "../components/judge-decorators.js";
import { checkedJudgeOf, loadedCriterionOf } from "../components/judge-parts.js";
import {
  JUDGE_GATE_TOLERANCES,
  JudgeGateOutcome,
  JudgeGateProfile,
  type JudgeGateReport,
} from "../eval/judge-gate/gate.js";
import { criterionLoaderOf, judgeParametersOf } from "../eval/judge-gate/judge-world.js";
import { judgeModelSpecOf } from "../eval/run/judge-check.js";
import { canonicalDigest } from "../trust/canonical.js";
import {
  JudgeRefusal,
  type InvalidJudgeCertificate,
  type JudgeCertificate,
} from "./live-judges.js";

/**
 * The certificate of a calibrated judge (#1664): what CI writes of one the Judge Gate found reliable, and what an instance holds
 * it against before the judge spends anything. Both sides read the judge the same way: as the workflow of the build would run it.
 */

/** A judge as an instance would run it: the part of a certificate that is compared. */
export type JudgeFacts = Pick<JudgeCertificate, "judgeId" | "model" | "promptCriteriaHash">;

/** Where a judge runs: the workflow whose runs it judges, as the application is assembled. */
export interface JudgeSetting {
  readonly assembled: AssembledApplication;
  /** The workflow's name. */
  readonly workflow: string;
  readonly env: NodeJS.ProcessEnv;
}

/** The setting with the workflow built. */
export interface JudgeHome extends JudgeSetting {
  readonly deps: AppDeps;
}

/** The model provider a judge without one of its own runs on, as in a suite that names none. */
export const providerOf = ({ assembled }: JudgeSetting): Class | undefined =>
  requireApplication(assembled.application, "live judge").options.modelProvider;

/**
 * The facts of a declarative judge; `undefined` for one no certificate covers. The model and the provider are the ones its call is
 * bound to, a profile's included; nothing is started for them.
 */
export async function judgeFactsOf(
  setting: JudgeSetting,
  judge: Class,
): Promise<JudgeFacts | undefined> {
  const { meta } = checkedJudgeOf("live judge", judge);
  if (!isDeclarativeJudge(meta)) return undefined;
  const { assembled, workflow, env } = setting;
  const home = assembled.workflows.find((one) => one.config.name === workflow);
  const criterion = await loadedCriterionOf(meta, criterionLoaderOf(assembled, workflow, env)());
  if (home === undefined || criterion === undefined) return undefined;
  // as its call is bound (`bindingOf`): a role is the name the provider and the profile give it (#1466)
  const { config, judgeLevels } = home;
  const deps = { config, evaluation: { judgeLevels } };
  const { model, modelProvider = "default" } = judgeModelSpecOf(deps, meta, providerOf(setting));
  const pinned = home.config.judges?.[meta.name]?.modelSnapshot;
  return {
    judgeId: meta.name,
    model: `${modelProvider}/${model}${pinned === undefined ? "" : `@${pinned}`}`,
    promptCriteriaHash: canonicalDigest({
      prompt: criterion.prompt,
      threshold: criterion.threshold ?? null,
      generationParameters: judgeParametersOf(model, home),
    }),
  };
}

const FLOOR = JUDGE_GATE_TOLERANCES[JudgeGateProfile.Strict].minKappa ?? 1;

/**
 * The certificate of a judge the Judge Gate just found reliable; `undefined` unless the report is a `Reliable` one of the
 * strict profile: three fixtures of a kind say too little of a judge that scores production.
 */
export function certificateOf(
  facts: JudgeFacts,
  report: Pick<JudgeGateReport, "outcome" | "profile" | "kappa">,
  now: Date,
): JudgeCertificate | undefined {
  const { outcome, profile, kappa } = report;
  if (outcome !== JudgeGateOutcome.Reliable || profile !== JudgeGateProfile.Strict)
    return undefined;
  if (kappa === undefined) return undefined;
  return { ...facts, agreementScore: kappa, calibratedAt: now.toISOString() };
}

const isText = (value: unknown): boolean => typeof value === "string" && value !== "";

const FIELDS: ReadonlySet<string> = new Set<keyof JudgeCertificate>([
  ...(["judgeId", "model", "promptCriteriaHash", "agreementScore", "calibratedAt"] as const),
]);

type Shipped = JudgeCertificate | InvalidJudgeCertificate;

/** Whether the JSON somebody shipped is a certificate, one measured before `now`. A field this version does not know may limit it: refused. */
function isCertificate(certificate: Shipped, now: Date): certificate is JudgeCertificate {
  if (typeof certificate !== "object" || (certificate as unknown) === null) return false;
  if ("invalid" in certificate) return false;
  const { judgeId, model, promptCriteriaHash, agreementScore, calibratedAt } = certificate;
  return (
    Object.keys(certificate).every((field) => FIELDS.has(field)) &&
    [judgeId, model, promptCriteriaHash, calibratedAt].every(isText) &&
    Number.isFinite(agreementScore) &&
    agreementScore <= 1 &&
    Date.parse(calibratedAt) <= now.getTime()
  );
}

/** Why the certificate does not cover the judge as it runs here; `undefined` when it does. */
export function refusalOf(
  certificate: Shipped | undefined,
  facts: JudgeFacts,
  { now, maxAgeMs = Number.POSITIVE_INFINITY }: { readonly now: Date; readonly maxAgeMs?: number },
): JudgeRefusal | undefined {
  if (certificate === undefined) return JudgeRefusal.NoCertificate;
  if (!isCertificate(certificate, now)) return JudgeRefusal.InvalidCertificate;
  if (certificate.judgeId !== facts.judgeId) return JudgeRefusal.OtherJudge;
  if (certificate.model !== facts.model) return JudgeRefusal.OtherModel;
  if (certificate.promptCriteriaHash !== facts.promptCriteriaHash)
    return JudgeRefusal.OtherCriteria;
  if (certificate.agreementScore < FLOOR) return JudgeRefusal.LowAgreement;
  const ageMs = now.getTime() - Date.parse(certificate.calibratedAt);
  return ageMs > maxAgeMs ? JudgeRefusal.TooOld : undefined;
}

/** A judge that may score, by the digest its claims carry; or why it may not. */
export type AdmittedJudge =
  { readonly judgeHash: string } | { readonly refusal: JudgeRefusal; readonly detail?: string };

/** Which file holds no certificate, and what is wrong with it. */
const detailOf = (certificate: Shipped | undefined): { readonly detail?: string } =>
  typeof certificate === "object" && (certificate as unknown) !== null && "invalid" in certificate
    ? { detail: `${certificate.file} is ${certificate.invalid}` }
    : {};

/** Holds a declared judge against its certificate. A judge of code alone costs nothing and is admitted by its name. */
export async function admittedJudgeOf(
  setting: JudgeSetting,
  { judge, certificate }: { readonly judge: Class; readonly certificate?: Shipped | undefined },
  now: Date,
): Promise<AdmittedJudge> {
  const { meta } = checkedJudgeOf("live judge", judge);
  if (isCodeJudge(meta)) return { judgeHash: canonicalDigest({ judgeId: meta.name }) };
  const facts = await judgeFactsOf(setting, judge);
  if (facts === undefined) return { refusal: JudgeRefusal.NotCertifiable };
  const maxAgeMs = setting.assembled.reflection?.scoring?.maxCertificateAgeMs;
  const refusal = refusalOf(certificate, facts, { now, maxAgeMs });
  return refusal === undefined
    ? { judgeHash: canonicalDigest(facts) }
    : { refusal, ...detailOf(certificate) };
}
