import type { ScheduleStatusRecord } from "@agboss/core";
import { ExecutionRole } from "@agboss/core";
import type { ScheduleAction, ScheduleChange, ScheduleChangeOutput } from "@agboss/core/internal";
import {
  flagOption,
  textOption,
  type CommandContext,
  type CommandHandler,
  type CommandOutcome,
} from "./cli/context.js";
import { usageError } from "./cli/errors.js";
import { actorOf, assertConfirmed, idArgument, scopeOf, tenantOf } from "./cli/operator-options.js";
import { checkedKeyOption } from "./cli/run-context.js";
import { openControlApp, type ControlApp, type Duty } from "./operator/control-app.js";
import { operatorErrorOf } from "./operator/refusals.js";

/**
 * `agboss schedules list | pause | resume | trigger` (#1615): the application's own calls, within one tenant. A change needs
 * `--dry-run` (nothing changes) or `--yes`.
 */

const COMMAND = "schedules";

/** What each change does, as the refusal of one nobody confirmed says it. */
const WHAT: Readonly<Record<ScheduleAction, string>> = {
  pause: "stops the schedule until it is resumed",
  resume: "lets the schedule fire again",
  trigger: "starts a run now",
};

const isChange = (subcommand: string | undefined): subcommand is ScheduleAction =>
  subcommand !== undefined && Object.hasOwn(WHAT, subcommand);

const dayOf = (at: Date | undefined, none: string): string =>
  at === undefined ? none : at.toISOString();

/** What keeps a schedule from firing, in the order it matters; empty for one that fires. */
function restOf(schedule: ScheduleStatusRecord): string {
  if (schedule.isErased) return " [tenant erased]";
  if (!schedule.enabled) return " [disabled]";
  if (schedule.isPaused)
    return schedule.pauseReason === undefined ? " [paused]" : ` [paused: ${schedule.pauseReason}]`;
  return schedule.isDormant ? " [no slot to come]" : "";
}

const lineOf = (schedule: ScheduleStatusRecord): string =>
  [
    `  ${schedule.name}${restOf(schedule)}`,
    `tenant ${schedule.tenantId}`,
    schedule.cadence,
    `next ${dayOf(schedule.nextFireAt, "none")}`,
    `last fired ${dayOf(schedule.lastFiredAt, "never")}`,
    ...(schedule.activeExecutionId === undefined ? [] : [`run ${schedule.activeExecutionId}`]),
  ].join(" · ");

async function listed(context: CommandContext, app: ControlApp): Promise<CommandOutcome> {
  const items = await app.schedules(scopeOf(context, `${COMMAND} list`));
  context.say(`schedules: ${String(items.length)}`);
  for (const schedule of items) context.say(lineOf(schedule));
  return { result: { items } };
}

/** What the options ask of one schedule; an option that another change has is refused by the parser. */
function changeOf(context: CommandContext, action: ScheduleAction): ScheduleChange {
  const command = `${COMMAND} ${action}`;
  const key = textOption(context.values, "idempotency-key");
  return {
    action,
    name: idArgument(context, command, "name"),
    tenantId: tenantOf(context, command),
    actor: actorOf(context, command),
    dryRun: flagOption(context.values, "dry-run"),
    reason: textOption(context.values, "reason"),
    catchUp: flagOption(context.values, "catch-up") ? true : undefined,
    idempotencyKey:
      key === undefined ? undefined : checkedKeyOption(command, "idempotency-key", key),
  };
}

/** What became of it, in a line. */
function sentenceOf(output: ScheduleChangeOutput): string {
  if (output.dryRun) {
    const { schedule, action, wouldChange } = output;
    return `dry run: agboss schedules ${action} would ${wouldChange ? "change" : "leave"} ${schedule.name}${restOf(schedule)}${wouldChange ? "" : " as it is"}`;
  }
  const { action, name, execution } = output;
  if (execution === undefined) return `${name}: ${action}d`;
  return execution.deduplicated
    ? `${name}: started before under this key: run ${execution.executionId} (${execution.status})`
    : `${name}: run ${execution.executionId} is queued`;
}

/**
 * What the instance is for the call. A trigger queues a run of this build, as an instance that takes requests does: it claims none
 * itself. Any other call reads, or writes one row.
 */
const dutyOf = (change: ScheduleChange | undefined): Duty =>
  change?.action === "trigger" && change.dryRun !== true
    ? { registersBuild: true, role: ExecutionRole.Ingress }
    : { registersBuild: false };

export const handle: CommandHandler = async (context) => {
  const [subcommand] = context.positionals;
  if (subcommand !== "list" && !isChange(subcommand))
    throw usageError(
      COMMAND,
      "usage.missing-argument",
      'expected "agboss schedules list|pause|resume|trigger …"',
    );
  const change = subcommand === "list" ? undefined : changeOf(context, subcommand);
  if (change !== undefined)
    assertConfirmed(context, `${COMMAND} ${change.action}`, WHAT[change.action]);
  const app = await openControlApp(context, dutyOf(change));
  try {
    if (change === undefined) return await listed(context, app);
    const output = await app.changeSchedule(change);
    context.say(sentenceOf(output));
    return { result: output };
  } catch (error) {
    throw operatorErrorOf(error, "schedules");
  } finally {
    await app.close();
  }
};
