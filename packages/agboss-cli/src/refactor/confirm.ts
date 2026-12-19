import { flagOption, type CommandContext } from "../cli/context.js";
import { usageError } from "../cli/errors.js";

/** The confirmation a command that edits source asks for (#1625): `--dry-run` or `--yes`, else exit 2. Whether it is a dry run. */
export function dryRunOf(context: CommandContext, command: string): boolean {
  const dryRun = flagOption(context.values, "dry-run");
  if (!dryRun && !flagOption(context.values, "yes"))
    throw usageError(
      command,
      "usage.confirmation-required",
      `${command} needs --dry-run (what would change) or --yes (do it)`,
    );
  return dryRun;
}

/** The positional arguments of `command`, exactly `count` of them. */
export function argumentsOf(
  context: CommandContext,
  command: string,
  count: number,
): readonly string[] {
  if (context.positionals.length < count)
    throw usageError(
      command,
      "usage.missing-argument",
      `${command} needs ${String(count)} argument(s)`,
    );
  return context.positionals;
}
