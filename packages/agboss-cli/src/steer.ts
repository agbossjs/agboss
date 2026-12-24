import { AGBossError, ValidationError } from "@agboss/core";
import {
  flagOption,
  textOption,
  type CommandContext,
  type CommandHandler,
  type CommandOutcome,
} from "./cli/context.js";
import { CliError, tenantOptionOf, usageError } from "./cli/errors.js";
import { actorOf } from "./cli/operator-options.js";
import { openControlApp } from "./operator/control-app.js";
import { cameLate, STEER_REFUSALS } from "./operator/refusals.js";
import { ApplicationRefusal } from "./operator/remote-answer.js";
import { isRemote } from "./operator/remote-options.js";

/**
 * `agboss steer <threadId> "<instruction>" --actor <id>` (#1529): the application started as `agboss run`
 * starts it, its `app.steer` called with the actor, the agent, the tenant and the owner given, the app
 * closed. A call the application refuses — the thread ended, is being cancelled or stopped, is held, erased,
 * blocked by an erasure or another owner's — is a conflict (`steer.refused`, exit 4), nothing written; an
 * actor, instruction or agent it does not take is a usage error.
 */

const COMMAND = "steer";

/** The thread and the instruction, both required. */
function positionalsOf(context: CommandContext): {
  readonly threadId: string;
  readonly instruction: string;
} {
  const [threadId, instruction, ...rest] = context.positionals;
  if (threadId === undefined || instruction === undefined || rest.length > 0)
    throw usageError(
      COMMAND,
      "usage.missing-argument",
      'expected agboss steer <threadId> "<instruction>" --actor <id>',
    );
  return { threadId, instruction };
}

/** The call `app.steer` gets: `--actor` required, but for a remote, whose actor is the token's. */
function optionsOf(context: CommandContext, instruction: string) {
  const actor = actorOf(context, COMMAND);
  if (actor === undefined && !isRemote(context))
    throw usageError(
      COMMAND,
      "usage.missing-argument",
      "agboss steer needs --actor <id>: who steers",
    );
  const text = (name: string, key: string): Readonly<Record<string, string>> => {
    const value = textOption(context.values, name);
    return value === undefined ? {} : { [key]: value };
  };
  const tenant = tenantOptionOf(COMMAND, textOption(context.values, "tenant"));
  return {
    ...(actor === undefined ? {} : { actor }),
    instruction,
    ...text("agent", "agent"),
    ...text("owner", "ownerId"),
    ...(tenant === undefined ? {} : { tenantId: tenant }),
    ...(flagOption(context.values, "unpause") ? { unpause: true } : {}),
  };
}

/** Why the application refused, as the CLI says it: a usage error for what was given, a conflict for the thread. */
function refusalOf(error: unknown): CliError | undefined {
  if (cameLate(error)) return undefined;
  if (error instanceof ValidationError.DtoInvalid)
    return usageError(COMMAND, "usage.option-value", error.message);
  const code =
    error instanceof AGBossError || error instanceof ApplicationRefusal ? error.code : "";
  if (!STEER_REFUSALS.has(code)) return undefined;
  return new CliError(
    "conflict",
    "steer.refused",
    `the thread takes no directive (${code}): ${(error as Error).message}`,
    {
      details: { cause: code },
    },
  );
}

export const handle: CommandHandler = async (context): Promise<CommandOutcome> => {
  const { threadId, instruction } = positionalsOf(context);
  const options = optionsOf(context, instruction);
  const app = await openControlApp(context, { registersBuild: true });
  try {
    const output = await app.steer(threadId, options);
    context.say(
      `steered ${output.executionId}: directive ${output.steerId}${output.unpaused ? ", unpaused" : ""}`,
    );
    return { result: output };
  } catch (error) {
    const refusal = refusalOf(error);
    if (refusal === undefined) throw error;
    throw refusal;
  } finally {
    await app.close();
  }
};
