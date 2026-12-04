import { compatibilityFindings } from "./check-compatibility.js";
import type { LanguageCheck } from "./check-language.js";
import { problemBlock, warningText, type CheckProblem } from "./check-problems.js";
import type { CommandContext } from "./context.js";
import { CliError } from "./errors.js";
import type { GatesPolicy } from "./gates-policy.js";

/** Where `gate run` stopped and why. */
export interface Stop {
  readonly failure: CliError;
  readonly failedStage: string;
  readonly promoted?: boolean;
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
  const against = policy.compatibility?.against ?? [];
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
      },
    };
  if (found.warnings.length === 0) return { ran: true };
  if (policy.compatibility?.warnings !== "error") {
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
    },
  };
}
