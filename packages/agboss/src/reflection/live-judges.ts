import { readFileSync } from "node:fs";
import type { Class } from "../components/injection.js";
import { AGBossError } from "../core/errors.js";

/**
 * The judges that may score an application's kept runs in production (#1664, `ReflectionService.scoreSample`): named in ordinary
 * code beside the application, each with the certificate its calibration in CI left. No file is searched and nothing is calibrated there.
 */

/**
 * What the Judge Gate certifies of a model judge, as JSON that ships with the build. `scoreSample` compares it with the judge as
 * the instance would run it, and refuses the judge when the two differ: verdicts of another prompt or model are nobody's.
 */
export interface JudgeCertificate {
  /** The judge's name. */
  readonly judgeId: string;
  /** Its provider and model, and the provider's pinned snapshot when the settings name one: `openai/gpt-6-luna@2026-11-01`. */
  readonly model: string;
  /** The digest of the criterion as the model reads it, the threshold and the generation parameters. */
  readonly promptCriteriaHash: string;
  /** Cohen's κ of its verdicts against the fixtures' right ones. */
  readonly agreementScore: number;
  /** When it was measured (ISO 8601). */
  readonly calibratedAt: string;
}

/** What `judgeCertificateIn` gives for a file that holds no certificate: the judge is refused, and the refusal names the file. */
export interface InvalidJudgeCertificate {
  readonly invalid: "missing" | "unreadable" | "damaged";
  /** The file, as it was given. */
  readonly file: string;
}

/**
 * The certificate that `agboss eval certify --out <dir>` wrote to `<dir>/<judge>.<workflow>.json`. It never throws: a missing, unreadable or
 * damaged file is an `InvalidJudgeCertificate`, which `agboss build`, the start and `scoreSample` refuse — so the application
 * still loads, and the judge can be certified again.
 */
export function judgeCertificateIn(file: string | URL): JudgeCertificate | InvalidJudgeCertificate {
  const invalid = (problem: InvalidJudgeCertificate["invalid"]): InvalidJudgeCertificate => ({
    invalid: problem,
    file: String(file),
  });
  let text: string;
  try {
    // Stryker disable next-line StringLiteral: readFileSync returns a Buffer for "" and JSON.parse decodes it as UTF-8 identically to "utf8"
    text = readFileSync(file, "utf8");
  } catch (error) {
    return invalid((error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unreadable");
  }
  try {
    const value: unknown = JSON.parse(text);
    // its fields are checked where the judge is held against it
    if (typeof value === "object" && value !== null) return value as JudgeCertificate;
  } catch {
    // no JSON: damaged, as JSON that is no object
  }
  return invalid("damaged");
}

/** A judge that may score the kept runs of a workflow: an entry of `Reflection.periodic({ judges })`. */
export interface ReflectionLiveJudge {
  /** The `@Workflow` whose runs it scores: one of the application's. */
  readonly workflow: Class;
  /** The `@Judge` class, the same one an eval suite lists. It judges the output of a finish of the workflow. */
  readonly judge: Class<object>;
  /** `judgeCertificateIn(file)`. Required for a judge with a model, or it is refused when it is to score; a judge decided by code alone costs nothing and needs none. */
  readonly certificate?: JudgeCertificate | InvalidJudgeCertificate | undefined;
}

/** Why a judge does not score. */
export enum JudgeRefusal {
  /** The application names no such judge for the workflow, or none at all. */
  NotDeclared = "not-declared",
  /** It has a model and no certificate. */
  NoCertificate = "no-certificate",
  /** Its certificate is none: the file is missing, unreadable or damaged, or a field is missing, is not what it should be, or is one this version does not know. */
  InvalidCertificate = "invalid-certificate",
  /** Its certificate is another judge's. */
  OtherJudge = "other-judge",
  /** It was calibrated on another model, provider or snapshot. */
  OtherModel = "other-model",
  /** It was calibrated with another criterion, threshold or other generation parameters. */
  OtherCriteria = "other-criteria",
  /** It agrees with the right verdicts too rarely. */
  LowAgreement = "low-agreement",
  /** It was calibrated longer ago than the policy's `maxCertificateAge`. */
  TooOld = "too-old",
  /** Its class asks the model itself: the prompt is in code, and no certificate can tell that it changed. */
  NotCertifiable = "not-certifiable",
}

const WHY: Readonly<Record<JudgeRefusal, string>> = {
  [JudgeRefusal.NotDeclared]: "the application names no such judge for the workflow",
  [JudgeRefusal.NoCertificate]: "it has a model and no certificate",
  [JudgeRefusal.InvalidCertificate]: "its certificate is not valid",
  [JudgeRefusal.OtherJudge]: "its certificate is another judge's",
  [JudgeRefusal.OtherModel]: "it was calibrated on another model",
  [JudgeRefusal.OtherCriteria]:
    "it was calibrated with another criterion, threshold or generation parameters",
  [JudgeRefusal.LowAgreement]: "it agrees with the right verdicts too rarely",
  [JudgeRefusal.TooOld]: "it was calibrated longer ago than maxCertificateAge allows",
  [JudgeRefusal.NotCertifiable]:
    "its class asks the model itself, and a certificate covers only a judge declared as @Judge({ model, prompt })",
};

const HELP: ReadonlyMap<JudgeRefusal, string> = new Map([
  [
    JudgeRefusal.NotDeclared,
    "name it in @Application({ reflection: Reflection.periodic({ judges: [{ workflow, judge, certificate }] }) })",
  ],
  [
    JudgeRefusal.NotCertifiable,
    "declare it as @Judge({ model, prompt }) with no judge() of its own, or decide by code alone",
  ],
]);

/** What a `ReflectionJudgeRefusedError` is made of. */
export interface ReflectionJudgeRefusedErrorOptions {
  readonly workflow: string;
  /** Absent when the workflow has no judge at all. */
  readonly judge?: string | undefined;
  readonly refusal: JudgeRefusal;
  /** More of it, such as the file that holds no certificate. */
  readonly detail?: string | undefined;
  readonly cause?: unknown;
}

/**
 * A judge is not declared, or not certified as it runs: `scoreSample` calls none of the judges, and `createApp` starts no application that
 * ships another judge's certificate. Nothing was read, spent or written.
 */
export class ReflectionJudgeRefusedError extends AGBossError {
  static override readonly code = "reflection.judge-refused" as const;
  declare readonly code: typeof ReflectionJudgeRefusedError.code;
  override name = "ReflectionJudgeRefusedError";
  readonly workflow: string;
  readonly judge: string | undefined;
  readonly refusal: JudgeRefusal;

  constructor(options: ReflectionJudgeRefusedErrorOptions) {
    const { workflow, judge, refusal, detail, cause } = options;
    const why = detail === undefined ? WHY[refusal] : `${WHY[refusal]}: ${detail}`;
    const who = judge === undefined ? "a judge" : `judge "${judge}"`;
    super(`[reflection.judge-refused] ${who} does not score ${workflow}: ${why}`, {
      cause,
      help: HELP.get(refusal) ?? "run agboss eval certify and ship the certificate it writes",
    });
    this.workflow = workflow;
    this.judge = judge;
    this.refusal = refusal;
  }
}
