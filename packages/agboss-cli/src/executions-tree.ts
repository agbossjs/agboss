import { type ExecutionFeedbackRequest } from "@agboss/core";
import { listOption, textOption, type CommandContext } from "./cli/context.js";
import { usageError } from "./cli/errors.js";
import { idArgument, tenantOf } from "./cli/operator-options.js";
import { COMMAND, limitOf, notFound, type Plan } from "./executions-shared.js";

/** `executions audit | outbound | pending-outbound | feedback` (#1624): the tree's rows, the pending calls and the feedback appended. */

/** `audit` and `outbound`: the rows of the tree `executionId` roots. */
export function treeRead(context: CommandContext, verb: "audit" | "outbound"): Plan {
  const command = `${COMMAND} ${verb}`;
  const rootExecutionId = idArgument(context, command, "executionId");
  const tenantId = tenantOf(context, command) ?? "default";
  const tree = { tenantId, rootExecutionId };
  return {
    run: async (surface) => {
      const rows = await (verb === "audit"
        ? surface.getAuditLog(tree)
        : surface.getOutboundCalls(tree));
      context.say(
        `${String(rows.length)} ${verb === "audit" ? "audit event(s)" : "outbound call(s)"}`,
      );
      return { result: rows };
    },
  };
}

export function pendingOutbound(context: CommandContext): Plan {
  const command = `${COMMAND} pending-outbound`;
  const after = textOption(context.values, "after");
  const query = {
    tenantId: tenantOf(context, command) ?? "default",
    limit: limitOf(context, command),
    ...(after === undefined ? {} : { after }),
  };
  return {
    run: async (surface) => {
      const page = await surface.getPendingOutboundCalls(query);
      context.say(
        `${String(page.calls.length)} pending call(s)${page.next === undefined ? "" : `; more: --after ${page.next}`}`,
      );
      return { result: page };
    },
  };
}

/** `--score <n>`: a number from -1 to 1. */
function scoreOf(context: CommandContext, command: string): number {
  const given = textOption(context.values, "score");
  if (given === undefined)
    throw usageError(
      command,
      "usage.missing-option",
      "agboss executions feedback needs --score <-1..1>",
    );
  const score = Number(given);
  if (given.trim() !== "" && Number.isFinite(score) && score >= -1 && score <= 1) return score;
  throw usageError(
    command,
    "usage.option-value",
    `option --score needs a number from -1 to 1, got "${given}"`,
  );
}

export function feedback(context: CommandContext): Plan {
  const command = `${COMMAND} feedback`;
  const executionId = idArgument(context, command, "executionId");
  const kind = textOption(context.values, "kind");
  if (kind === undefined)
    throw usageError(
      command,
      "usage.missing-option",
      "agboss executions feedback needs --kind <label>",
    );
  const text = (name: string): Readonly<Record<string, string>> => {
    const value = textOption(context.values, name);
    return value === undefined ? {} : { [name]: value };
  };
  const tags = listOption(context.values, "tag");
  const tenantId = tenantOf(context, command);
  const request: ExecutionFeedbackRequest = {
    executionId,
    score: scoreOf(context, command),
    kind,
    ...(tenantId === undefined ? {} : { tenantId }),
    ...(tags.length === 0 ? {} : { tags }),
    ...text("comment"),
    ...text("outcome"),
  };
  return {
    run: async (surface) => {
      const appended = await surface.recordFeedback(request);
      if (!appended) throw notFound(executionId);
      context.say(`feedback appended to ${executionId}`);
      return { result: { appended } };
    },
  };
}
