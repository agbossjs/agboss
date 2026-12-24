import { ExecutionStatus, type ExecutionOutput, type PausesQuery } from "@agboss/core";
import { textOption, type CommandContext } from "./cli/context.js";
import { usageError } from "./cli/errors.js";
import { idArgument, pauseCallerOf } from "./cli/operator-options.js";
import { cliPendingPausesOf, runWayOf, type ResumeWay } from "./cli/run-pause.js";
import { finishedOutputOf, pausedOutputOf } from "./cli/run-report.js";
import type { Plan } from "./operator/plan.js";
import { isRemote, placePartsOf } from "./operator/remote-options.js";

/**
 * `agboss pauses answer <pauseId> (--decision <json> | --reply <text>)` (#1624): the answer `agboss run` gives when it
 * resumes a pause — the same checks, outputs and exit codes — through the operator surface; no confirmation.
 */

/** `--decision <json>` or `--reply <text>`: exactly one. */
function answerOf(
  context: CommandContext,
): { readonly decision: unknown } | { readonly reply: string } {
  const command = "pauses answer";
  const decision = textOption(context.values, "decision");
  const reply = textOption(context.values, "reply");
  if (decision !== undefined && reply !== undefined)
    throw usageError(
      command,
      "usage.option-value",
      "pass --decision <json> or --reply <text>, not both",
    );
  if (decision !== undefined) {
    try {
      return { decision: JSON.parse(decision) as unknown };
    } catch {
      throw usageError(command, "input.not-json", "option --decision is not valid JSON");
    }
  }
  if (reply === undefined || reply.trim() === "")
    throw usageError(
      command,
      "usage.missing-option",
      "agboss pauses answer needs --decision <json> or --reply <non-empty text>",
    );
  return { reply };
}

/** A pause on a remote is answered by this command again: `agboss run` goes to none. */
const nextWayOf = (context: CommandContext): ResumeWay =>
  isRemote(context)
    ? { command: "pauses answer", place: placePartsOf(context) }
    : runWayOf(context);

export function answered(context: CommandContext): Plan {
  const command = "pauses answer";
  const pauseId = idArgument(context, command, "pauseId");
  const request = { pauseId, ...answerOf(context) };
  const caller = pauseCallerOf(context, command);
  return {
    registersBuild: true,
    run: async (surface) => {
      const result: ExecutionOutput = await surface.answerPause(request, caller);
      if (result.status !== ExecutionStatus.Paused) {
        context.say(
          `${result.status}: execution ${result.executionId} (thread ${result.threadId})`,
        );
        return { result: finishedOutputOf({}, result) };
      }
      const ownerId = "ownerId" in caller ? caller.ownerId : undefined;
      const pending = await cliPendingPausesOf(
        { listPauses: (query: PausesQuery) => surface.listPauses(query) },
        result,
        ownerId,
        nextWayOf(context),
      );
      context.say(
        `paused again: ${String(pending.length)} pending pause(s) on thread ${result.threadId}`,
      );
      for (const item of pending)
        context.say(`  ${item.pauseId}  ${item.target}  resume: ${item.resumeCommand}`);
      return { result: pausedOutputOf({}, result, pending) };
    },
  };
}
