import { textOption, type CommandContext } from "./context.js";
import { usageError } from "./errors.js";

/** The flags of `agboss run --pause` and the refusals of their combinations (#998 PR 2 AC2). */

export function assertNoPauseOnlyFlags(context: CommandContext): void {
  for (const name of ["decision", "reply", "answered-by"] as const) {
    if (textOption(context.values, name) !== undefined) {
      throw usageError("run", "usage.option-value", `option --${name} requires --pause <pauseId>`);
    }
  }
}

export function assertNoStartFlagsWithPause(context: CommandContext): void {
  const hasTask = context.positionals.some((part) => part.trim() !== "");
  if (
    hasTask ||
    textOption(context.values, "input") !== undefined ||
    textOption(context.values, "input-file") !== undefined
  ) {
    throw usageError(
      "run",
      "usage.option-value",
      "--pause resumes a pending pause and takes no task, --input or --input-file",
    );
  }
  if (textOption(context.values, "start") !== undefined) {
    throw usageError(
      "run",
      "usage.option-value",
      "--pause finds the workflow from the pause id and does not take --start",
    );
  }
  if (textOption(context.values, "thread") !== undefined) {
    throw usageError(
      "run",
      "usage.option-value",
      "--pause resumes the pause's own thread and does not take --thread",
    );
  }
}

function parseDecisionJson(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw usageError("run", "input.not-json", "option --decision is not valid JSON");
  }
}

/** The typed answer of `--decision <json>` or the free-text one of `--reply <text>`: exactly one. */
export function answerOf(
  rawDecision: string | undefined,
  rawReply: string | undefined,
): { readonly decision: unknown } | { readonly reply: string } {
  if (rawDecision !== undefined && rawReply !== undefined) {
    throw usageError(
      "run",
      "usage.option-value",
      "pass --decision <json> or --reply <text> with --pause, not both",
    );
  }
  if (rawDecision !== undefined) return { decision: parseDecisionJson(rawDecision) };
  if (rawReply === undefined) {
    throw usageError(
      "run",
      "usage.missing-option",
      "agboss run --pause <pauseId> needs --decision <json> or --reply <text>",
    );
  }
  if (rawReply.trim() === "") {
    throw usageError("run", "usage.option-value", "option --reply needs non-empty text");
  }
  return { reply: rawReply };
}
