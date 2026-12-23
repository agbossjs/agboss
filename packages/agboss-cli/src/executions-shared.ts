import { HistoryError } from "@agboss/core";
import { textOption, type CommandContext, type CommandOutcome } from "./cli/context.js";
import { CliError, usageError } from "./cli/errors.js";
import type { OperatorSurface } from "./operator/operator-surface.js";
import { operatorErrorOf } from "./operator/refusals.js";

export const COMMAND = "executions";

export const notKept = (): CliError =>
  new CliError(
    "language",
    "records.not-kept",
    "the application keeps no execution records: set @Application({ retention: { executionRecords } }) to keep them",
  );

export const notFound = (executionId: string): CliError =>
  new CliError(
    "language",
    "records.not-found",
    `no execution of this id is kept in this tenant (${executionId}): it ran in another tenant, ended before it was kept, or its record expired`,
    { hint: "agboss executions list shows the kept executions" },
  );

/** A read of the history that the application does not keep. */
export const refusalOf = (error: unknown): unknown =>
  error instanceof HistoryError.NotConfigured ? notKept() : operatorErrorOf(error);

/** `--limit`: 1 to 1000. */
export function limitOf(context: CommandContext, command: string): number {
  const given = textOption(context.values, "limit") ?? "100";
  const limit = Number(given);
  if (Number.isInteger(limit) && limit >= 1 && limit <= 1000) return limit;
  throw usageError(
    command,
    "usage.option-value",
    `option --limit needs a whole number from 1 to 1000, got "${given}"`,
  );
}

/** What a verb comes to once its flags are checked. */
export interface Plan {
  readonly run: (surface: OperatorSurface) => Promise<CommandOutcome>;
}
