import { AGBossError, ExecutionError, ErasureInProgressError, ValidationError } from "@agboss/core";
import { createAppWith } from "@agboss/core/internal";
import { loadCliApplication } from "./cli/cli-application.js";
import {
  flagOption,
  textOption,
  type CommandContext,
  type CommandHandler,
  type CommandOutcome,
} from "./cli/context.js";
import { CliError, tenantOptionOf, usageError } from "./cli/errors.js";
import { refuseRemote } from "./operator/remote-options.js";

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

/** The call `app.steer` gets: `--actor` required. */
function optionsOf(context: CommandContext, instruction: string) {
  const actor = textOption(context.values, "actor");
  if (actor === undefined)
    throw usageError(
      COMMAND,
      "usage.missing-argument",
      "agboss steer needs --actor <id>: who steers",
    );
  const text = (name: string, key: string): Readonly<Record<string, string>> => {
    const value = textOption(context.values, name);
    return value === undefined ? {} : { [key]: value };
  };
  const org = textOption(context.values, "org");
  const tenant = tenantOptionOf(COMMAND, textOption(context.values, "tenant"));
  return {
    actor: org === undefined ? { id: actor } : { id: actor, orgId: org },
    instruction,
    ...text("agent", "agent"),
    ...text("owner", "ownerId"),
    ...(tenant === undefined ? {} : { tenantId: tenant }),
    ...(flagOption(context.values, "unpause") ? { unpause: true } : {}),
  };
}

/** Why the application refused, as the CLI says it: a usage error for what was given, a conflict for the thread. */
function refusalOf(error: unknown): CliError | undefined {
  if (error instanceof ValidationError.DtoInvalid)
    return usageError(COMMAND, "usage.option-value", error.message);
  const isRefused =
    error instanceof ExecutionError.AlreadyTerminal ||
    error instanceof ExecutionError.Held ||
    error instanceof ExecutionError.Erased ||
    error instanceof ExecutionError.ThreadOwnerMismatch ||
    error instanceof ExecutionError.UnknownThread ||
    error instanceof ExecutionError.InvalidThreadId ||
    error instanceof ErasureInProgressError;
  if (!isRefused) return undefined;
  const code = error instanceof AGBossError ? error.code : "refused";
  return new CliError(
    "conflict",
    "steer.refused",
    `the thread takes no directive (${code}): ${error.message}`,
    {
      details: { cause: code },
    },
  );
}

export const handle: CommandHandler = async (context): Promise<CommandOutcome> => {
  refuseRemote(context);
  const { threadId, instruction } = positionalsOf(context);
  const options = optionsOf(context, instruction);
  const { application } = await loadCliApplication(context);
  const app = await createAppWith(application, {
    profile: textOption(context.values, "profile"),
    processEnv: context.io.env,
    registersBuild: true,
  });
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
