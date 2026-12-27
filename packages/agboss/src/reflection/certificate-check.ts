import type { BuildOptions } from "../app/app-deps.js";
import type { AssembledApplication } from "../application/assemble.js";
import { withEnvOverrides } from "../application/env-overrides.js";
import { checkedJudgeOf } from "../components/judge-parts.js";
import { admittedJudgeOf } from "./judge-certificate.js";
import { JudgeRefusal, ReflectionJudgeRefusedError } from "./live-judges.js";

/**
 * The certificates of the live judges (#1664), held against the application before it runs: `agboss build` and the start find a judge
 * that is no longer the one CI certified, so the drift does not wait for the first `scoreSample`. No model is called.
 */

/** A live judge that would be refused. */
export interface CertificateProblem {
  readonly workflow: string;
  readonly judge: string;
  readonly refusal: JudgeRefusal;
  /** The file that holds no certificate. */
  readonly detail?: string;
}

/** The environment a judge's criterion is rendered with: the process's, a profile's values over it. */
export const judgeEnvOf = (
  assembled: AssembledApplication,
  options: BuildOptions = {},
): NodeJS.ProcessEnv => withEnvOverrides(options, assembled.envOverrides).processEnv ?? process.env;

/** Every live judge that `scoreSample` would refuse at `now`, and why. */
export async function certificateProblemsOf(
  assembled: AssembledApplication,
  options: BuildOptions,
  now: Date,
): Promise<readonly CertificateProblem[]> {
  const env = judgeEnvOf(assembled, options);
  const problems: CertificateProblem[] = [];
  // Stryker disable next-line ArrayDeclaration: "Stryker was here".workflow is undefined, which matches no real workflow's graph.type class
  for (const declared of assembled.reflection?.scoring?.judges ?? []) {
    const home = assembled.workflows.find((one) => one.graph.type === declared.workflow);
    // the policy's rules refuse a judge of a workflow the application does not run
    if (home === undefined) continue;
    const workflow = home.config.name;
    const answer = await admittedJudgeOf({ assembled, workflow, env }, declared, now);
    if (!("refusal" in answer)) continue;
    // Stryker disable next-line StringLiteral: admittedJudgeOf on line 41 already called checkedJudgeOf("live judge", declared.judge), so this call can never fail
    const { meta } = checkedJudgeOf("live judge", declared.judge);
    problems.push({ workflow, judge: meta.name, ...answer });
  }
  return problems;
}

/** Nobody certified it yet, or nobody can: it is refused when it is to score. */
const UNCERTIFIED: ReadonlySet<JudgeRefusal> = new Set([
  JudgeRefusal.NoCertificate,
  JudgeRefusal.NotCertifiable,
]);

/** Whether the build carries a certificate that is not the judge's as it runs: a mistake of the build. */
export const isDrift = ({ refusal }: CertificateProblem): boolean => !UNCERTIFIED.has(refusal);

/**
 * The start's check: refuses an application whose certificate is not the judge's as it runs. One that grew too old stops nothing but
 * the scoring, so a restart never fails for the time that passed.
 */
export async function assertCertificates(
  assembled: AssembledApplication,
  options: BuildOptions,
  now: Date,
): Promise<void> {
  const problems = await certificateProblemsOf(assembled, options, now);
  const drift = problems.find((one) => isDrift(one) && one.refusal !== JudgeRefusal.TooOld);
  if (drift !== undefined) throw new ReflectionJudgeRefusedError(drift);
}
