import type { PauseActor } from "@agboss/core";
import { flagOption, textOption, type CommandContext } from "./context.js";
import { usageError } from "./errors.js";
import { actorOf, tenantOf } from "./operator-options.js";
import { checkedKeyOption } from "./run-context.js";

/** Who asks for a thread: its owner, or an audited operator who may reach any owner's. */
export interface ThreadCaller {
  readonly tenantId?: string;
  readonly ownerId?: string;
  readonly actor?: PauseActor;
  readonly anyOwner?: true;
}

/** Whether something else than `--actor` names the operator: the token of a remote control plane (#1626), where `--actor` is only what the user expects to be. */
interface ActorSource {
  readonly isActorKnown?: boolean;
}

/** Refused before the application starts, as the application refuses it before any store is read. */
function assertAnyOwnerNamed(command: string, isNamed: boolean, owner: string | undefined): void {
  if (!isNamed)
    throw usageError(
      command,
      "usage.option-value",
      "option --any-owner needs --actor <id>: name the operator",
    );
  if (owner !== undefined)
    throw usageError(
      command,
      "usage.option-value",
      "pass --owner <ownerId> or --any-owner, not both",
    );
}

/** `--owner`, `--actor [--org]` and `--any-owner` (only with a named operator, never with `--owner`). */
export function ownerCallerOf(
  context: CommandContext,
  command: string,
  { isActorKnown = false }: ActorSource = {},
): Omit<ThreadCaller, "tenantId"> {
  const owner = textOption(context.values, "owner");
  const actor = actorOf(context, command);
  const anyOwner = flagOption(context.values, "any-owner");
  if (anyOwner) assertAnyOwnerNamed(command, actor !== undefined || isActorKnown, owner);
  return {
    ...(owner === undefined ? {} : { ownerId: checkedKeyOption(command, "owner", owner) }),
    ...(actor === undefined ? {} : { actor }),
    ...(anyOwner ? { anyOwner: true } : {}),
  };
}

/** The same with `--tenant <id>`. */
export function threadCallerOf(
  context: CommandContext,
  command: string,
  source: ActorSource = {},
): ThreadCaller {
  const tenantId = tenantOf(context, command);
  return {
    ...(tenantId === undefined ? {} : { tenantId }),
    ...ownerCallerOf(context, command, source),
  };
}
