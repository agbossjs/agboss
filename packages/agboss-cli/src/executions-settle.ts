import type { SettleOutboundCallRequest } from "@agboss/core";
import { commandLineOf } from "./cli/command-line.js";
import { flagOption, textOption, type CommandContext } from "./cli/context.js";
import { usageError } from "./cli/errors.js";
import { actorOf, idArgument, tenantOf } from "./cli/operator-options.js";
import { COMMAND, type Plan } from "./executions-shared.js";
import { operatorErrorOf } from "./operator/refusals.js";
import { isRemote, placePartsOf } from "./operator/remote-options.js";

/** `agboss executions settle-outbound` (#1843): an operator's word on a call whose outcome nobody knew. */

const LINE = `${COMMAND} settle-outbound`;

/** An option the command cannot do without. */
function needed(context: CommandContext, name: string, what: string): string {
  const value = textOption(context.values, name);
  if (value !== undefined && value.trim() !== "") return value;
  throw usageError(LINE, "usage.missing-option", `agboss ${LINE} needs --${name} ${what}`);
}

/** `--outcome`: what the operator found in the other system. */
function outcomeOf(context: CommandContext): SettleOutboundCallRequest["outcome"] {
  const given = needed(context, "outcome", "<executed|not-executed>");
  if (given === "executed" || given === "not-executed") return given;
  throw usageError(
    LINE,
    "usage.option-value",
    `option --outcome is executed or not-executed, got "${given}"`,
  );
}

/** `--result <json>`: the text is never shown in an error, it is what the other system answered. */
function resultOf(context: CommandContext): Pick<SettleOutboundCallRequest, "result"> {
  const given = textOption(context.values, "result");
  if (given === undefined) return {};
  try {
    const result: unknown = JSON.parse(given);
    return { result };
  } catch {
    throw usageError(LINE, "usage.option-value", "option --result is not JSON");
  }
}

export function settleOutbound(context: CommandContext): Plan {
  const id = idArgument(context, LINE, "id");
  const outcome = outcomeOf(context);
  const reason = needed(context, "reason", "<text>");
  const actor = actorOf(context, LINE);
  if (actor === undefined && !isRemote(context))
    throw usageError(LINE, "usage.missing-option", `agboss ${LINE} needs --actor <id>`);
  const result = resultOf(context);
  const tenantId = tenantOf(context, LINE);
  if (!flagOption(context.values, "yes"))
    throw usageError(
      LINE,
      "usage.confirmation-required",
      `agboss ${LINE} settles the call for good, as ${outcome}: add --yes to do it`,
      {
        hint: "look the call up in the other system first; agboss executions pending-outbound shows it",
        nextCommand: commandLineOf(`${COMMAND} pending-outbound`, [
          ["tenant", tenantId],
          ...placePartsOf(context),
          ["json", true],
        ]),
      },
    );
  const request = {
    id,
    outcome,
    reason,
    ...(actor === undefined ? {} : { actor }),
    ...result,
    ...(tenantId === undefined ? {} : { tenantId }),
  };
  return {
    run: async (surface) => {
      const settled = await surface.settleOutboundCall(request).catch((error: unknown) => {
        throw operatorErrorOf(error, "settle");
      });
      context.say(
        `${settled.name} (${settled.operation} on ${settled.target}) is settled as ${outcome}`,
      );
      return { result: settled };
    },
  };
}
