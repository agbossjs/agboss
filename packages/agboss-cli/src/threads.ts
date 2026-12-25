import {
  InterruptMode,
  type CancelOptions,
  type PauseExecutionOptions,
  type StopOptions,
  type UnpauseExecutionOptions,
} from "@agboss/core";
import { jsonText } from "./cli/printable.js";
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
import { openOperatorSurface } from "./operator/open-surface.js";
import { isRemote } from "./operator/remote-options.js";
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

/** What an operator does after a cancel that answered before the execution had ended (#1850). */
const NOT_SETTLED =
  "not settled yet: steps may still run and undoes are owed; look at `agboss executions list` until it is over, and at `agboss holds list`";

/** `--any-owner` is an audited operator's: it needs one, and names no owner. */
function checkAnyOwner(
  command: string,
  { isNamed, hasOwner }: { readonly isNamed: boolean; readonly hasOwner: boolean },
): void {
  if (!isNamed)
    throw usageError(
      command,
      "usage.option-value",
      "option --any-owner needs --actor <id>: name the operator",
    );
  if (hasOwner)
    throw usageError(
      command,
      "usage.option-value",
      "pass --owner <ownerId> or --any-owner, not both",
    );
}

/** What every call carries: the thread's tenant, and who asks — an owner, or an audited operator. */
function callerOf(context: CommandContext, command: string) {
  const tenantId = tenantOf(context, command);
  const owner = textOption(context.values, "owner");
  const actor = actorOf(context, command);
  const anyOwner = flagOption(context.values, "any-owner");
  // refused here, before the application starts, as the application refuses it before any store is read
  // remotely the operator is the token's: --actor is only what the user expects to be
  if (anyOwner)
    checkAnyOwner(command, {
      isNamed: actor !== undefined || isRemote(context),
      hasOwner: owner !== undefined,
    });
  const reason = textOption(context.values, "reason");
  return {
    ...(tenantId === undefined ? {} : { tenantId }),
    ...(owner === undefined ? {} : { ownerId: checkedKeyOption(command, "owner", owner) }),
    ...(actor === undefined ? {} : { actor }),
    ...(anyOwner ? { anyOwner: true } : {}),
    ...(reason === undefined ? {} : { reason }),
  };
}

/** `--mode`: how the step in flight is treated (the parser holds it to the modes: its `choices`). */
function modeOf(context: CommandContext): { readonly mode?: InterruptMode } {
  const mode = MODE_BY_TEXT.get(String(textOption(context.values, "mode")));
  return mode === undefined ? {} : { mode };
}

/** What a verb comes to once its flags are checked. */
interface Plan {
  readonly registersBuild: boolean;
  readonly run: (surface: OperatorSurface, threadId: string) => Promise<CommandOutcome>;
}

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
        context.say(`${dryRun ? "would cancel" : "cancel"}: ${jsonText(result)}`);
        if ("isUndoPending" in result && result.isUndoPending) context.say(NOT_SETTLED);
        return { result };
      },
    };
  },
  stop: (context) => {
    const command = `${COMMAND} stop`;
    const options: StopOptions = { ...callerOf(context, command), ...modeOf(context) };
    assertConfirmed(context, command, "stops a thread for good");
    const dryRun = flagOption(context.values, "dry-run");
    return {
      registersBuild: !dryRun,
      run: async (surface, threadId) => {
        const result = await surface.stopThread(threadId, {
          ...options,
          ...(dryRun ? { dryRun } : {}),
        });
        context.say(`${dryRun ? "would stop" : "stop"}: ${jsonText(result)}`);
        return { result };
      },
    };
  },
  pause: (context) => {
    const command = `${COMMAND} pause`;
    const options: PauseExecutionOptions = {
      ...callerOf(context, command),
      ...modeOf(context),
    };
    return {
      registersBuild: true,
      run: async (surface, threadId) => {
        const result = await surface.pauseThread(threadId, options);
        context.say(`pause: ${result.state}`);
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
        context.say(`unpaused: ${result.status} (execution ${result.executionId})`);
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
          context.say(
            `${String(row.seq)}  ${row.fromStatus ?? "-"} -> ${row.toStatus}  ${row.trigger}${row.actor === undefined ? "" : `  actor ${row.actor}`}${row.reason === undefined ? "" : `  ${row.reason}`}  ${row.at.toISOString()}`,
          );
        return { result: rows };
      },
    };
  },
};

export const handle: CommandHandler = async (context) => {
  const name = String(context.positionals[0]);
  const verb = VERBS[name];
  if (verb === undefined)
    throw usageError(
      COMMAND,
      "usage.missing-argument",
      'expected "agboss threads <cancel|stop|pause|unpause|history> <threadId>"',
    );
  const threadId = idArgument(context, `${COMMAND} ${name}`, "threadId");
  const plan = verb(context);
  const surface = await openOperatorSurface(context, { registersBuild: plan.registersBuild });
  try {
    return await plan.run(surface, threadId);
  } catch (error) {
    throw operatorErrorOf(error, name === "stop" || name === "cancel" ? name : undefined);
  } finally {
    await surface.close();
  }
};
