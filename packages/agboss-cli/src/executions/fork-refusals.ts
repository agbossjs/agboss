import { ConfigError, ForkError, LimitError, SimulationError } from "@agboss/core";
import { CliError, usageError } from "../cli/errors.js";
import { mapRunError } from "../cli/run-context.js";
import { notFound, refusalOf } from "../executions-shared.js";
import { FORK } from "./fork-request.js";

/**
 * What the command says of a fork the application refused (#1621), by the exit code of #1480's table: a call the caller
 * got wrong (2), a source with nothing to start from (3), one still moving (4), the fork's own cap reached (8). Each
 * names steps, components and counts; never a value of the source.
 */

const usage = (error: ForkError, message: string, details: Record<string, unknown>, hint: string) =>
  usageError(FORK, error.code, message, { details, hint });

/** The facts of a refusal, by name: ids of steps, fields and effects. */
function factsOf(error: ForkError): Readonly<Record<string, readonly string[]>> {
  if (error instanceof ForkError.LiveAfterApproval) return { approvals: error.approvals };
  if (error instanceof ForkError.LiveAfterGuard) return { guards: error.guards };
  if (error instanceof ForkError.CompensatedSource) return { steps: error.steps };
  if (error instanceof ForkError.UnendedSource)
    return { executions: [error.executionId], steps: error.steps };
  if (error instanceof ForkError.UnsettledCall)
    return { executions: [error.executionId], calls: error.calls };
  if (error instanceof ForkError.GraphChanged) return { nodes: error.nodes };
  if (error instanceof ForkError.SurrogateLiveRefused || error instanceof ForkError.CallerChanged)
    return { fields: error.fields };
  if (error instanceof ForkError.UnacknowledgedEffects)
    return { effects: error.effects, unknown: error.unknown };
  return {};
}

/** A live fork the source does not prove safe: the error says why and the way round it, the facts say where. */
function refusedOf(error: ForkError): CliError {
  const details = factsOf(error);
  const named = Object.entries(details).flatMap(([name, ids]) =>
    ids.length === 0 ? [] : [`${name}: ${ids.join(", ")}`],
  );
  const message = [error.message, ...named].join("; ");
  return usageError(FORK, error.code, message, { details });
}

/** A step or an override the source does not have, or not that way: what the caller corrects in the command line. */
function wrongStepOf(error: ForkError): CliError {
  if (error instanceof ForkError.AmbiguousVisit) {
    const { nodeId, visits } = error;
    const hint = `pass one of them: ${visits.map((one) => `--from-step ${one}`).join(" | ")}`;
    const message = `${nodeId} ran ${String(visits.length)} times (${visits.join(", ")}): name the visit`;
    return usage(error, message, { visits }, hint);
  }
  if (error instanceof ForkError.UnknownStep) {
    const { nodeId, targets } = error;
    const message = `${nodeId} is no step this execution can be forked from (${targets.join(", ")})`;
    return usage(error, message, { targets }, "pass one of the steps the message lists");
  }
  if (error instanceof ForkError.ParallelBranchStep) {
    const { nodeId, launchedBy } = error;
    const from = launchedBy ?? "the step that launches it";
    const message = `${nodeId} runs only inside a parallel launch: fork from ${from}`;
    return usage(error, message, { launchedBy: launchedBy ?? null }, `--from-step ${from}`);
  }
  if (error instanceof ForkError.UnknownOverrideTarget) {
    const { overrideKind, target } = error;
    const message = `the workflow has no ${target} to override (${overrideKind})`;
    return usage(error, message, { overrideKind, target }, "agboss describe lists its components");
  }
  return refusedOf(error);
}

/** A `ForkError` as the CLI tells it. */
function forkRefusalOf(error: ForkError, executionId: string): CliError {
  if (error instanceof ForkError.SourceNotFound) return notFound(executionId);
  if (error instanceof ForkError.RunningHeader)
    return new CliError("conflict", error.code, error.message);
  if (
    error instanceof ForkError.PayloadCompacted ||
    error instanceof ForkError.OutdatedExport ||
    error instanceof ForkError.InvalidRecord ||
    error instanceof ForkError.CheckpointUnreadable
  )
    return new CliError("language", error.code, error.message);
  return wrongStepOf(error);
}

/** The name of the budget the fork's own `--max-spend` and `--max-tokens` set. */
const FORK_BUDGET = "fork-budget";

/** The CLI's own error for a refusal of a fork; the error itself when it is none this command knows. */
export function forkErrorOf(error: unknown, executionId: string): unknown {
  if (error instanceof ForkError) return forkRefusalOf(error, executionId);
  if (error instanceof LimitError.Budget && error.budget.name === FORK_BUDGET)
    return new CliError(
      "eval-blocked",
      "eval.budget-exceeded",
      "--max-spend or --max-tokens stopped the fork; the source is as it was",
    );
  if (error instanceof ConfigError.Prompt)
    return usageError(FORK, "fork.prompt-invalid", error.message);
  if (error instanceof SimulationError)
    return usageError(FORK, "fork.simulation-refused", error.message);
  // Stryker disable next-line BooleanLiteral: operatorErrorOf already maps validation.dto-invalid to CliError, so isPauseResume is never observed
  return mapRunError(refusalOf(error), false);
}
