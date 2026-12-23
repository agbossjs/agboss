import { textOption, type CommandContext, type CommandOutcome } from "../cli/context.js";
import { usageError } from "../cli/errors.js";
import type { OperatorSurface } from "./operator-surface.js";

/** What a verb comes to once its flags are checked: whether it continues an execution, and the call it makes. */
export interface Plan {
  readonly registersBuild: boolean;
  readonly run: (surface: OperatorSurface) => Promise<CommandOutcome>;
}

/** `--limit`: 1 to 1000 (default 100), for the page of the command named. */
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
