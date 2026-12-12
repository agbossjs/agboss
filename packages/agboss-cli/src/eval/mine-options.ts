import { tenantOptionOf, usageError } from "../cli/errors.js";
import { flagOption, textOption, type CommandContext } from "../cli/context.js";

export const COMMAND = "eval mine-traces";

/** The commands that read the same history options as `eval mine-traces`. */
const READERS: ReadonlySet<string> = new Set(["score-traces", "shadow-replay"]);

/** The command a usage error names: `eval score-traces` and `eval shadow-replay` read the history options of `eval mine-traces`. */
export const commandOf = (context: CommandContext): string => {
  const [verb = ""] = context.positionals;
  return READERS.has(verb) ? `eval ${verb}` : COMMAND;
};
const DAY = 24 * 60 * 60 * 1000;
const DEFAULT_SINCE = 30 * DAY;
const DEFAULT_LIMIT = 20;
/** The units of a duration: `7d`, `12h`, `30m`, `2w`. */
const UNITS: Readonly<Record<string, number>> = { m: 60_000, h: 3_600_000, d: DAY, w: 7 * DAY };

/** `--since`: an ISO 8601 time, or how long ago (`7d`); `fallback` when none was given. */
export function sinceOf(context: CommandContext, now: Date): Date {
  const given = textOption(context.values, "since");
  if (given === undefined) return new Date(now.getTime() - DEFAULT_SINCE);
  const duration = /^(\d+)([mhdw])$/u.exec(given);
  if (duration !== null)
    return new Date(now.getTime() - Number(duration[1]) * (UNITS[duration[2] ?? "d"] ?? DAY));
  const at = new Date(given);
  if (!Number.isNaN(at.getTime())) return at;
  throw usageError(
    commandOf(context),
    "usage.option-value",
    `option --since needs an ISO 8601 time or a duration such as 7d, 12h, 30m, 2w, got "${given}"`,
  );
}

/** `--until`: an ISO 8601 time; the end of time without it. */
export function untilOf(context: CommandContext): Date {
  const given = textOption(context.values, "until");
  if (given === undefined) return new Date("9999-12-31T23:59:59.999Z");
  const at = new Date(given);
  if (!Number.isNaN(at.getTime())) return at;
  throw usageError(
    commandOf(context),
    "usage.option-value",
    `option --until needs an ISO 8601 time, got "${given}"`,
  );
}

/** `--limit`: a whole number from 1. */
export function limitOf(context: CommandContext): number {
  const given = textOption(context.values, "limit");
  if (given === undefined) return DEFAULT_LIMIT;
  const limit = Number(given);
  if (Number.isInteger(limit) && limit >= 1) return limit;
  throw usageError(
    commandOf(context),
    "usage.option-value",
    `option --limit needs a whole number from 1, got "${given}"`,
  );
}

/** Whose records: `--tenant`, `--all-tenants` or a file. */
export function tenantOf(context: CommandContext): string | undefined {
  const tenant = tenantOptionOf(commandOf(context), textOption(context.values, "tenant"));
  const isAll = flagOption(context.values, "all-tenants");
  const isFile = textOption(context.values, "records") !== undefined;
  if (isFile || (tenant === undefined) === isAll) return tenant;
  throw usageError(
    commandOf(context),
    "records.tenant-required",
    "name the tenant whose history to mine with --tenant <id>, or every tenant's with --all-tenants (one of them), or read an export with --records <export.jsonl>",
  );
}

/** What the reading takes: the window, the workflow, the running ones. */
export interface Reading {
  readonly from: Date;
  readonly to: Date;
  readonly workflow: string | undefined;
  readonly includeRunning: boolean;
  readonly tenantId: string | undefined;
}
