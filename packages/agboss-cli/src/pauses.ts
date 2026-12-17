import { PauseStatus, type ListedPause, type PausesQuery } from "@agboss/core";
import { flagOption, textOption, type CommandContext, type CommandHandler } from "./cli/context.js";
import { usageError } from "./cli/errors.js";
import { scopeOf } from "./cli/operator-options.js";
import { answered } from "./pauses-answer.js";
import { reassigned, timedOut } from "./pauses-change.js";
import { openLocalOperatorSurface } from "./operator/local-surface.js";
import { limitOf, type Plan } from "./operator/plan.js";
import { operatorErrorOf } from "./operator/refusals.js";

/**
 * `agboss pauses list | answer | reassign | timeout` (#1624): the operator surface's calls on the open pauses of the
 * application. A listing hides the pauses' ids (the right to answer) unless `--include-pause-ids`; a change of
 * who or when is a dry run or confirmed; an answer is the answer `agboss run` gives when it resumes a pause.
 */

const COMMAND = "pauses";
const STATUS_BY_TEXT = new Map<string, PauseStatus>(
  Object.values(PauseStatus).map((one) => [one, one]),
);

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
  const given = textOption(context.values, "status");
  const status = given === undefined ? undefined : STATUS_BY_TEXT.get(given);
  if (given !== undefined && status === undefined)
    throw usageError(
      command,
      "usage.option-value",
      `option --status is one of ${[...STATUS_BY_TEXT.keys()].join(", ")}, got "${given}"`,
    );
  const cursor = textOption(context.values, "cursor");
  return {
    ...scopeOf(context, command),
    ...(status === undefined ? {} : { status }),
    ...text("target", "target"),
    ...text("channel", "channel"),
    ...text("assignee", "assignee"),
    ...text("external-ref", "externalRef"),
    ...text("expiring-before", "expiringBefore"),
    includePauseIds: flagOption(context.values, "include-pause-ids"),
    limit: limitOf(context, `${COMMAND} list`),
    ...(cursor === undefined ? {} : { cursor }),
  };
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
