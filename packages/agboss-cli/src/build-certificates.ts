import {
  certificateProblemsOf,
  isDrift,
  type AssembledApplication,
  type CertificateProblem,
} from "@agboss/core/internal";
import type { CommandContext } from "./cli/context.js";
import { CliError } from "./cli/errors.js";

/**
 * The live judges of a profile held against their certificates while it is built (#1664): a certificate that is not the judge's as this
 * build runs it — another prompt, model or provider, one too old — ends the build, before the first `scoreSample` in production does.
 */

const CERTIFY = "agboss eval certify --suite <name> --out <dir>";

const lineOf = ({ judge, workflow, refusal, detail }: CertificateProblem): string =>
  `${judge} for ${workflow} (${detail === undefined ? refusal : `${refusal}: ${detail}`})`;

/** Refuses a build whose certificates have drifted; a judge nobody certified yet is a warning. */
export async function certificateWarningsOf(
  context: CommandContext,
  assembled: AssembledApplication,
  profile: string,
): Promise<readonly string[]> {
  const options = { processEnv: context.io.env };
  const problems = await certificateProblemsOf(assembled, options, new Date());
  const drifted = problems.filter(isDrift);
  if (drifted.length > 0)
    throw new CliError(
      "language",
      "build.judge-certificate",
      `profile ${profile}: the certificate is not the judge's as this build runs it: ${drifted.map(lineOf).join(", ")}`,
      { hint: `certify the judges again: ${CERTIFY}` },
    );
  return problems.map(
    (one) => `profile ${profile}: scoreSample will refuse ${lineOf(one)} — ${CERTIFY}`,
  );
}
