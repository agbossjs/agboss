import { Timeout } from "@agboss/core";
import type { Milliseconds, WorkingDuration } from "@agboss/core/units";
import { flagOption, listOption, textOption, type CommandContext } from "./cli/context.js";
import { durationOf } from "./cli/duration-option.js";
import { usageError } from "./cli/errors.js";
import { assertConfirmed, idArgument, pauseCallerOf } from "./cli/operator-options.js";
import type { Plan } from "./operator/plan.js";

/**
 * `agboss pauses reassign` and `agboss pauses timeout` (#1624): the operator surface's changes of who an open pause
 * is for and how long it waits — each a dry run (the open pause and the change, nothing written) or confirmed.
 */

/** The reassignment the options say: what moves, and where. */
function reassignmentOf(context: CommandContext, pauseId: string) {
  const command = "pauses reassign";
  const groups = listOption(context.values, "assignee-group");
  const assignees = [
    ...listOption(context.values, "assignee"),
    ...groups.map((group) => ({ group })),
  ];
  const release = flagOption(context.values, "release");
  if (release && assignees.length > 0)
    throw usageError(
      command,
      "usage.option-value",
      "pass --assignee <id> or --assignee-group <id>, or --release, not both",
    );
  const timeout = textOption(context.values, "timeout");
  const text = (name: string): Readonly<Record<string, string>> => {
    const value = textOption(context.values, name);
    return value === undefined ? {} : { [name]: value };
  };
  const anyOrg = flagOption(context.values, "any-org");
  const change = {
    ...(anyOrg ? { anyOrg } : {}),
    ...text("target"),
    ...text("channel"),
    ...(release ? { assignees: [] } : assignees.length === 0 ? {} : { assignees }),
    ...(timeout === undefined ? {} : { timeout: durationOf(command, "timeout", timeout) }),
  };
  if (Object.keys(change).length === 0)
    throw usageError(
      command,
      "usage.missing-option",
      "agboss pauses reassign needs something to change: --assignee, --assignee-group, --release, --any-org, --target, --channel or --timeout",
    );
  return { pauseId, ...change, ...text("reason") };
}

function wording(change: unknown): string {
  return JSON.stringify(change, (_key, value: unknown) =>
    value instanceof Date ? value.toISOString() : value,
  );
}

export function reassigned(context: CommandContext): Plan {
  const command = "pauses reassign";
  const pauseId = idArgument(context, command, "pauseId");
  const request = reassignmentOf(context, pauseId);
  const caller = pauseCallerOf(context, command);
  assertConfirmed(context, command, "moves a pause");
  const dryRun = flagOption(context.values, "dry-run");
  return {
    // a dry run only reads: a build would sweep and claim queued executions
    registersBuild: !dryRun,
    run: async (surface) => {
      const result = await surface.reassignPause(
        { ...request, ...(dryRun ? { dryRun } : {}) },
        caller,
      );
      context.say(`${dryRun ? "would reassign" : "reassigned"}: ${wording(result)}`);
      return { result };
    },
  };
}

/** The new deadline the options say: a duration, or none. */
function timeoutOf(context: CommandContext): Milliseconds | WorkingDuration | Timeout {
  const command = "pauses timeout";
  const given = textOption(context.values, "timeout");
  const clear = flagOption(context.values, "clear");
  if (clear === (given !== undefined))
    throw usageError(
      command,
      clear ? "usage.option-value" : "usage.missing-option",
      "pass --timeout <duration> or --clear, one of them",
    );
  return given === undefined ? Timeout.None : durationOf(command, "timeout", given);
}

export function timedOut(context: CommandContext): Plan {
  const command = "pauses timeout";
  const pauseId = idArgument(context, command, "pauseId");
  const reason = textOption(context.values, "reason");
  const request = {
    pauseId,
    timeout: timeoutOf(context),
    ...(reason === undefined ? {} : { reason }),
  };
  const caller = pauseCallerOf(context, command);
  assertConfirmed(context, command, "changes a pause's deadline");
  const dryRun = flagOption(context.values, "dry-run");
  return {
    // a dry run only reads: a build would sweep and claim queued executions
    registersBuild: !dryRun,
    run: async (surface) => {
      const result = await surface.setPauseTimeout(
        { ...request, ...(dryRun ? { dryRun } : {}) },
        caller,
      );
      context.say(`${dryRun ? "would change" : "changed"}: ${wording(result)}`);
      return { result };
    },
  };
}
