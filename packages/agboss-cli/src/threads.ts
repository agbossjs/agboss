import {
  InterruptMode,
  type CancelOptions,
  type PauseExecutionOptions,
  type StopOptions,
  type UnpauseExecutionOptions,
} from "@agboss/core";
import {
  flagOption,
  textOption,
  type CommandContext,
  type CommandHandler,
  type CommandOutcome,
} from "./cli/context.js";
import { usageError } from "./cli/errors.js";
import { actorOf, assertConfirmed, idArgument, tenantOf } from "./cli/operator-options.js";
import { checkedKeyOption } from "./cli/run-context.js";
import { openLocalOperatorSurface } from "./operator/local-surface.js";
import type { OperatorSurface } from "./operator/operator-surface.js";
import { operatorErrorOf } from "./operator/refusals.js";

/**
 * `agboss threads cancel | stop | pause | unpause | history` (#1624): the operator surface's calls on one thread.
 * `--actor <id> [--org <id>]` names an audited operator in the thread's status history (#1471's actor guard),
 * `--any-owner` (only with `--actor`, never with `--owner`) lets that operator reach a user-owned thread. cancel and
 * stop are a dry run or confirmed; pause and unpause execute directly.
 */

const COMMAND = "threads";
const MODE_BY_TEXT = new Map<string, InterruptMode>(
  Object.values(InterruptMode).map((one) => [one, one]),
);

/** What every call carries: the thread's tenant, and who asks — an owner, or an audited operator. */
function callerOf(context: CommandContext, command: string) {
  const tenantId = tenantOf(context, command);
  const owner = textOption(context.values, "owner");
  const actor = actorOf(context, command);
  const anyOwner = flagOption(context.values, "any-owner");
  // refused here, before the application starts, as the application refuses it before any store is read
  if (anyOwner && actor === undefined)
    throw usageError(
      command,
      "usage.option-value",
      "option --any-owner needs --actor <id>: name the operator",
    );
  if (anyOwner && owner !== undefined)
    throw usageError(
      command,
      "usage.option-value",
      "pass --owner <ownerId> or --any-owner, not both",
    );
  const reason = textOption(context.values, "reason");
  return {
    ...(tenantId === undefined ? {} : { tenantId }),
    ...(owner === undefined ? {} : { ownerId: checkedKeyOption(command, "owner", owner) }),
    ...(actor === undefined ? {} : { actor }),
    ...(anyOwner ? { anyOwner: true } : {}),
    ...(reason === undefined ? {} : { reason }),
  };
}

/** `--mode`: how the step in flight is treated. */
function modeOf(context: CommandContext, command: string): { readonly mode?: InterruptMode } {
  const given = textOption(context.values, "mode");
  if (given === undefined) return {};
  const mode = MODE_BY_TEXT.get(given);
  if (mode === undefined)
    throw usageError(
      command,
      "usage.option-value",
      `option --mode is one of ${[...MODE_BY_TEXT.keys()].join(", ")}, got "${given}"`,
    );
  return { mode };
}

/** What a verb comes to once its flags are checked. */
interface Plan {
  readonly registersBuild: boolean;
  readonly run: (surface: OperatorSurface, threadId: string) => Promise<CommandOutcome>;
}

const said = (context: CommandContext, line: string): void => {
  context.say(line);
};

const VERBS: Readonly<Record<string, (context: CommandContext) => Plan>> = {
  cancel: (context) => {
    const command = `${COMMAND} cancel`;
    const options: CancelOptions = callerOf(context, command);
    assertConfirmed(context, command, "cancels a thread and runs its undo");
    const dryRun = flagOption(context.values, "dry-run");
    return {
      registersBuild: !dryRun,
      run: async (surface, threadId) => {
        const result = await surface.cancelThread(threadId, {
          ...options,
          ...(dryRun ? { dryRun } : {}),
        });
        said(context, `${dryRun ? "would cancel" : "cancel"}: ${JSON.stringify(result)}`);
        return { result };
      },
    };
  },
  stop: (context) => {
    const command = `${COMMAND} stop`;
    const options: StopOptions = { ...callerOf(context, command), ...modeOf(context, command) };
    assertConfirmed(context, command, "stops a thread for good");
    const dryRun = flagOption(context.values, "dry-run");
    return {
      registersBuild: !dryRun,
      run: async (surface, threadId) => {
        const result = await surface.stopThread(threadId, {
          ...options,
          ...(dryRun ? { dryRun } : {}),
        });
        said(context, `${dryRun ? "would stop" : "stop"}: ${JSON.stringify(result)}`);
        return { result };
      },
    };
  },
  pause: (context) => {
    const command = `${COMMAND} pause`;
    const options: PauseExecutionOptions = {
      ...callerOf(context, command),
      ...modeOf(context, command),
    };
    return {
      registersBuild: true,
      run: async (surface, threadId) => {
        const result = await surface.pauseThread(threadId, options);
        said(context, `pause: ${result.state}`);
        return { result };
      },
    };
  },
  unpause: (context) => {
    const options: UnpauseExecutionOptions = callerOf(context, `${COMMAND} unpause`);
    return {
      registersBuild: true,
      run: async (surface, threadId) => {
        const result = await surface.unpauseThread(threadId, options);
        said(context, `unpaused: ${result.status} (execution ${result.executionId})`);
        return {
          result: {
            thread: result.threadId,
            executionId: result.executionId,
            tenantId: result.tenantId,
            status: result.status,
          },
        };
      },
    };
  },
  history: (context) => {
    const tenantId = tenantOf(context, `${COMMAND} history`);
    return {
      registersBuild: false,
      run: async (surface, threadId) => {
        const rows = await surface.getThreadHistory(
          threadId,
          tenantId === undefined ? {} : { tenantId },
        );
        for (const row of rows)
          said(
            context,
            `${String(row.seq)}  ${row.fromStatus ?? "-"} -> ${row.toStatus}  ${row.trigger}${row.actor === undefined ? "" : `  actor ${row.actor}`}${row.reason === undefined ? "" : `  ${row.reason}`}  ${row.at.toISOString()}`,
          );
        return { result: rows };
      },
    };
  },
};

export const handle: CommandHandler = async (context) => {
  const name = context.positionals[0] ?? "";
  const verb = VERBS[name];
  if (verb === undefined)
    throw usageError(
      COMMAND,
      "usage.missing-argument",
      'expected "agboss threads <cancel|stop|pause|unpause|history> <threadId>"',
    );
  const threadId = idArgument(context, `${COMMAND} ${name}`, "threadId");
  const plan = verb(context);
  const surface = await openLocalOperatorSurface(context, { registersBuild: plan.registersBuild });
  try {
    return await plan.run(surface, threadId);
  } catch (error) {
    throw operatorErrorOf(error, name === "stop" ? "stop" : undefined);
  } finally {
    await surface.close();
  }
};
