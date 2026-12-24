import { compatibilityFindings } from "./check-compatibility.js";
import type { LanguageCheck } from "./check-language.js";
import { problemBlock, warningText, type CheckProblem } from "./check-problems.js";
import type { CommandContext } from "./context.js";
import { CliError } from "./errors.js";
import { problemsOf } from "./gate-problems.js";
import type { GateProblemSummary } from "./gate-summary-types.js";
import type { GatesPolicy } from "./gates-policy.js";

/** Where `gate run` stopped and why. */
export interface Stop {
  readonly failure: CliError;
  readonly failedStage: string;
  readonly promoted?: boolean;
  /** What the stage found, by code and item (#1629): for `result.problems` and the verdict summary, never the messages. */
  readonly problems?: readonly GateProblemSummary[];
}

/** A warning the policy promoted to an error, as a line. */
export const promotedText = (warning: CheckProblem): string =>
  warningText(warning).replace("warning:", "error (warning promoted by gates.yaml):");

/**
 * The compatibility stage (#1464): the source against the snapshots `compatibility.against` names,
 * after the language passed. An incompatibility stops with exit 6; a warning of the layer
 * (`[federation.version-not-bumped]`) only where `compatibility: { warnings: error }`, with exit 7.
 * A policy that names no snapshot has no such stage.
 */
export function compatibilityStop(
  context: CommandContext,
  language: LanguageCheck,
  policy: GatesPolicy,
): { readonly ran: boolean; readonly stop?: Stop } {
  const { against = [], warnings } = policy.compatibility ?? {};
  if (against.length === 0 || language.assembly.kind !== "ok") return { ran: false };
  const found = compatibilityFindings(context, language.file, language.assembly.assembled, against);
  found.problems.forEach((problem) => {
    context.say(problemBlock(problem));
  });
  if (found.problems.length > 0)
    return {
      ran: true,
      stop: {
        failure: new CliError(
          "compatibility",
          "check.incompatible",
          `${String(found.problems.length)} compatibility problem(s) in ${language.file}`,
        ),
        failedStage: "compatibility",
        problems: problemsOf(found.problems),
      },
    };
  if (warnings !== "error" || found.warnings.length === 0) {
    found.warnings.forEach((warning) => {
      context.say(warningText(warning));
    });
    return { ran: true };
  }
  found.warnings.forEach((warning) => {
    context.say(promotedText(warning));
  });
  return {
    ran: true,
    stop: {
      failure: new CliError(
        "gate",
        "gate.warnings-promoted",
        `${String(found.warnings.length)} warning(s) of the compatibility layer, an error under compatibility: { warnings: error } in gates.yaml`,
      ),
      failedStage: "compatibility",
      promoted: true,
      problems: problemsOf(found.warnings),
    },
  };
}

/** The language stage: an error stops the run with exit 3, a warning the policy promotes with exit 7. */
export function languageStop(
  context: CommandContext,
  language: LanguageCheck,
  policy: GatesPolicy,
): Stop | undefined {
  if (language.problems.length > 0) {
    language.problems.forEach((problem) => {
      context.say(`${problem.file} ${problem.code} ${problem.message}`);
    });
    return {
      failure: new CliError(
        "language",
        "check.failed",
        `${String(language.problems.length)} problem(s) in ${language.file}`,
      ),
      failedStage: "language",
      problems: problemsOf(language.problems),
    };
  }
  if (language.warnings.length === 0 || policy.language?.warnings !== "error") return undefined;
  language.warnings.forEach((warning) => {
    context.say(promotedText(warning));
  });
  return {
    failure: new CliError(
      "gate",
      "gate.warnings-promoted",
      `${String(language.warnings.length)} warning(s) of the language, an error under language: { warnings: error } in gates.yaml`,
    ),
    failedStage: "language",
    promoted: true,
    problems: problemsOf(language.warnings),
  };
}
