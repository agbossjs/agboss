import {
  ExecutionStatus,
  PauseStatus,
  Timeout,
  type ExecutionOutput,
  type ListedPause,
  type PauseActor,
  type PauseCallerOptions,
  type PausesQuery,
} from "@agboss/core";
import type { Milliseconds, WorkingDuration } from "@agboss/core/units";
import {
  flagOption,
  listOption,
  textOption,
  type CommandContext,
  type CommandHandler,
  type CommandOutcome,
} from "./cli/context.js";
import { durationOf } from "./cli/duration-option.js";
import { usageError } from "./cli/errors.js";
import { assertConfirmed, idArgument, scopeOf, tenantOf } from "./cli/operator-options.js";
import { cliPendingPausesOf } from "./cli/run-pause.js";
import { actorFromOption, checkedKeyOption } from "./cli/run-context.js";
import { finishedOutputOf, pausedOutputOf, type PausedOutput } from "./cli/run-report.js";
import { openLocalOperatorSurface } from "./operator/local-surface.js";
import { operatorErrorOf } from "./operator/refusals.js";
import type { OperatorSurface } from "./operator/operator-surface.js";

/**
 * `agboss pauses list | answer | reassign | timeout` (#1624): the operator surface's calls on the open pauses of the
 * application. A listing hides the pauses' ids (the right to answer) unless `--include-pause-ids`; a change of
 * who or when is a dry run or confirmed; an answer is `agboss run --pause`'s, with its checks and exit codes.
 */

const COMMAND = "pauses";
const STATUSES: readonly string[] = Object.values(PauseStatus);

/** `--limit`: 1 to 1000. */
function limitOf(context: CommandContext): number {
  const given = textOption(context.values, "limit") ?? "100";
  const limit = Number(given);
  if (Number.isInteger(limit) && limit >= 1 && limit <= 1000) return limit;
  throw usageError(
    `${COMMAND} list`,
    "usage.option-value",
    `option --limit needs a whole number from 1 to 1000, got "${given}"`,
  );
}

/** What a pause is as the list shows it: never its `input`; its id only when it was asked for. */
function pauseLineOf(pause: ListedPause, includeIds: boolean): Record<string, unknown> {
  return {
    pauseKey: pause.pauseKey,
    ...(includeIds && pause.pauseId !== undefined ? { pauseId: pause.pauseId } : {}),
    status: pause.status,
    kind: pause.kind,
    respondent: pause.respondent,
    step: pause.step,
    target: pause.target,
    ...(pause.channel === undefined ? {} : { channel: pause.channel }),
    ...(pause.assignees === undefined ? {} : { assignees: pause.assignees }),
    ...(pause.externalRef === undefined ? {} : { externalRef: pause.externalRef }),
    tenantId: pause.tenantId,
    threadId: pause.threadId,
    executionId: pause.rootExecutionId,
    askedAt: pause.askedAt.toISOString(),
    ...(pause.expiresAt === undefined ? {} : { expiresAt: pause.expiresAt.toISOString() }),
    ...(pause.reason === undefined ? {} : { reason: pause.reason }),
    ...(pause.closedAt === undefined ? {} : { closedAt: pause.closedAt.toISOString() }),
  };
}

/** The query the options say. */
function queryOf(context: CommandContext): PausesQuery & ReturnType<typeof scopeOf> {
  const command = `${COMMAND} list`;
  const text = (name: string, field: string): Readonly<Record<string, string>> => {
    const value = textOption(context.values, name);
    return value === undefined ? {} : { [field]: value };
  };
  const status = textOption(context.values, "status");
  if (status !== undefined && !STATUSES.includes(status))
    throw usageError(
      command,
      "usage.option-value",
      `option --status is one of ${STATUSES.join(", ")}, got "${status}"`,
    );
  const cursor = textOption(context.values, "cursor");
  return {
    ...scopeOf(context, command),
    ...(status === undefined ? {} : { status: status as PauseStatus }),
    ...text("target", "target"),
    ...text("channel", "channel"),
    ...text("assignee", "assignee"),
    ...text("external-ref", "externalRef"),
    ...text("expiring-before", "expiringBefore"),
    includePauseIds: flagOption(context.values, "include-pause-ids"),
    limit: limitOf(context),
    ...(cursor === undefined ? {} : { cursor }),
  };
}

/** What a verb comes to once its flags are checked: whether it continues an execution, and the call it makes. */
interface Plan {
  readonly registersBuild: boolean;
  readonly run: (surface: OperatorSurface) => Promise<CommandOutcome>;
}

function listed(context: CommandContext): Plan {
  const query = queryOf(context);
  const includeIds = query.includePauseIds === true;
  return {
    registersBuild: false,
    run: async (surface) => {
      const page = await surface.listPauses(query);
      for (const pause of page.items)
        context.say(
          `${includeIds ? `${pause.pauseId ?? "-"}  ` : ""}${pause.pauseKey}  ${pause.status}  ${pause.target}${pause.channel === undefined ? "" : ` (${pause.channel})`}  thread ${pause.threadId}${pause.expiresAt === undefined ? "" : `  expires ${pause.expiresAt.toISOString()}`}`,
        );
      context.say(
        `${String(page.items.length)} pause(s)${page.nextCursor === undefined ? "" : `; more: --cursor ${page.nextCursor}`}`,
      );
      return {
        result: {
          items: page.items.map((pause) => pauseLineOf(pause, includeIds)),
          ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
        },
      };
    },
  };
}

/** Who calls: `--answered-by <actor> [--org]` for a channel's pause, `--owner <ownerId>` for an owner's, or neither. */
function callerOf(context: CommandContext, command: string): PauseCallerOptions {
  const tenantId = tenantOf(context, command);
  const owner = textOption(context.values, "owner");
  const given = textOption(context.values, "answered-by");
  const org = textOption(context.values, "org");
  if (given !== undefined && owner !== undefined)
    throw usageError(
      command,
      "usage.option-value",
      "pass --answered-by <actor> (a channel's pause) or --owner <ownerId> (an owner's pause), not both",
    );
  if (org !== undefined && given === undefined)
    throw usageError(command, "usage.option-value", "option --org needs --answered-by <actor>");
  const actor: PauseActor | undefined = actorFromOption(command, given);
  const withOrg =
    actor === undefined || org === undefined
      ? actor
      : { ...actor, orgId: checkedKeyOption(command, "org", org) };
  const base = tenantId === undefined ? {} : { tenantId };
  if (withOrg !== undefined) return { ...base, actor: withOrg };
  return owner === undefined
    ? base
    : { ...base, ownerId: checkedKeyOption(command, "owner", owner) };
}

/** `--decision <json>` or `--reply <text>`: exactly one. */
function answerOf(
  context: CommandContext,
): { readonly decision: unknown } | { readonly reply: string } {
  const command = `${COMMAND} answer`;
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

function answered(context: CommandContext): Plan {
  const command = `${COMMAND} answer`;
  const pauseId = idArgument(context, command, "pauseId");
  const request = { pauseId, ...answerOf(context) };
  const caller = callerOf(context, command);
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
        { listPauses: (query: PausesQuery) => surface.listPauses(query) } as never,
        result,
        ownerId,
      );
      context.say(
        `paused again: ${String(pending.length)} pending pause(s) on thread ${result.threadId}`,
      );
      for (const item of pending)
        context.say(`  ${item.pauseId}  ${item.target}  resume: ${item.resumeCommand}`);
      return { result: pausedOutputOf({}, result as PausedOutput, pending) };
    },
  };
}

/** The reassignment the options say: what moves, and where. */
function reassignmentOf(context: CommandContext, pauseId: string) {
  const command = `${COMMAND} reassign`;
  const assignees = listOption(context.values, "assignee");
  const release = flagOption(context.values, "release");
  if (release && assignees.length > 0)
    throw usageError(command, "usage.option-value", "pass --assignee <id> or --release, not both");
  const timeout = textOption(context.values, "timeout");
  const text = (name: string): Readonly<Record<string, string>> => {
    const value = textOption(context.values, name);
    return value === undefined ? {} : { [name]: value };
  };
  const request = {
    pauseId,
    ...text("target"),
    ...text("channel"),
    ...text("reason"),
    ...(release ? { assignees: [] } : assignees.length === 0 ? {} : { assignees }),
    ...(timeout === undefined ? {} : { timeout: durationOf(command, "timeout", timeout) }),
  };
  if (Object.keys(request).length === 1)
    throw usageError(
      command,
      "usage.missing-option",
      "agboss pauses reassign needs something to change: --assignee, --release, --target, --channel or --timeout",
    );
  return request;
}

function wording(change: unknown): string {
  return JSON.stringify(change, (_key, value: unknown) =>
    value instanceof Date ? value.toISOString() : value,
  );
}

function reassigned(context: CommandContext): Plan {
  const command = `${COMMAND} reassign`;
  const pauseId = idArgument(context, command, "pauseId");
  const request = reassignmentOf(context, pauseId);
  const caller = callerOf(context, command);
  assertConfirmed(context, command, "moves a pause");
  const dryRun = flagOption(context.values, "dry-run");
  return {
    registersBuild: true,
    run: async (surface) => {
      const result = await surface.reassignPause(
        { ...request, ...(dryRun ? { dryRun } : {}) } as never,
        caller,
      );
      context.say(`${dryRun ? "would reassign" : "reassigned"}: ${wording(result)}`);
      return { result };
    },
  };
}

/** The new deadline the options say: a duration, or none. */
function timeoutOf(context: CommandContext): Milliseconds | WorkingDuration | Timeout {
  const command = `${COMMAND} timeout`;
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

function timedOut(context: CommandContext): Plan {
  const command = `${COMMAND} timeout`;
  const pauseId = idArgument(context, command, "pauseId");
  const reason = textOption(context.values, "reason");
  const request = {
    pauseId,
    timeout: timeoutOf(context),
    ...(reason === undefined ? {} : { reason }),
  };
  const caller = callerOf(context, command);
  assertConfirmed(context, command, "changes a pause's deadline");
  const dryRun = flagOption(context.values, "dry-run");
  return {
    registersBuild: true,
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

const VERBS: Readonly<Record<string, (context: CommandContext) => Plan>> = {
  list: listed,
  answer: answered,
  reassign: reassigned,
  timeout: timedOut,
};

export const handle: CommandHandler = async (context) => {
  const verb = VERBS[context.positionals[0] ?? ""];
  if (verb === undefined)
    throw usageError(
      COMMAND,
      "usage.missing-argument",
      'expected "agboss pauses <list|answer|reassign|timeout> …"',
    );
  // the flags are checked before the application is loaded: a usage error costs no start
  const plan = verb(context);
  const surface = await openLocalOperatorSurface(context, { registersBuild: plan.registersBuild });
  try {
    return await plan.run(surface);
  } catch (error) {
    throw operatorErrorOf(error);
  } finally {
    await surface.close();
  }
};
