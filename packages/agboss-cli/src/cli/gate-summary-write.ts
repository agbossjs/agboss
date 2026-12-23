import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
  flagOption,
  textOption,
  trustedEnvOf,
  type CommandContext,
  type CommandOutcome,
} from "./context.js";
import { CliError, usageError } from "./errors.js";
import { summaryInputOf } from "./gate-summary-input.js";
import { renderGateSummary } from "./gate-summary.js";
import type { Trigger } from "./gates-policy.js";

/**
 * Where the verdict summary of `gate run` is written (#1629): the one place a gate writes beside its own reports, outside
 * every stage and after the outcome settled — so the holdout's custody (no file of the tree changes while it runs) is never
 * in its way. `--summary <file>` is relative to the trusted workspace the command was invoked in, never to a pull request's
 * tree under `--pr`; `GITHUB_STEP_SUMMARY` is the process's own variable, never the project's `.env`.
 */

/** `--summary` and `--no-summary` together: a usage error, before any stage runs. */
export function summaryFlagsOf(context: CommandContext): void {
  if (
    textOption(context.values, "summary") !== undefined &&
    flagOption(context.values, "no-summary")
  )
    throw usageError("gate run", "usage.option-value", "--summary and --no-summary are exclusive");
}

function append(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${text}\n`, "utf8");
}

/** The errno code of a failed write (`EACCES`), never the message that names a path. */
const reasonOf = (error: unknown): string => String((error as NodeJS.ErrnoException).code);

/**
 * The outcome, once its summary is written: to `--summary <file>` when given (a failed write is exit 2, the gate's verdict
 * still stands in the file the log shows), else appended to `GITHUB_STEP_SUMMARY` unless `--no-summary` (a failed write is
 * a warning, the exit code is the gate's own).
 */
export function summarized(
  invoked: CommandContext,
  trigger: Trigger,
  outcome: CommandOutcome,
  asData: boolean,
): CommandOutcome {
  const explicit = textOption(invoked.values, "summary");
  const fromEnv =
    explicit === undefined && !flagOption(invoked.values, "no-summary")
      ? trustedEnvOf(invoked.io).GITHUB_STEP_SUMMARY
      : undefined;
  if (explicit === undefined && (fromEnv === undefined || fromEnv === "")) return outcome;
  const text = renderGateSummary(summaryInputOf(trigger, outcome, asData));
  if (explicit !== undefined) {
    try {
      append(resolve(invoked.io.cwd, explicit), text);
    } catch (error) {
      throw new CliError(
        "usage",
        "usage.option-value",
        `--summary ${explicit}: not written (${reasonOf(error)}) — see agboss help gate run`,
      );
    }
    return outcome;
  }
  try {
    append(fromEnv ?? "", text);
    return outcome;
  } catch (error) {
    return {
      ...outcome,
      warnings: [
        ...(outcome.warnings ?? []),
        `summary: GITHUB_STEP_SUMMARY not written (${reasonOf(error)})`,
      ],
    };
  }
}
