import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { ExecutionHistoryRecord } from "@agboss/core";
import { flagOption, textOption, type CommandContext, type CommandOutcome } from "./cli/context.js";
import { idArgument, scopeOf, tenantOf } from "./cli/operator-options.js";
import { COMMAND, limitOf, notFound, refusalOf, type Plan } from "./executions-shared.js";
import { feedback, pendingOutbound, treeRead } from "./executions-tree.js";
import { settleOutbound } from "./executions-settle.js";
import { openOperatorSurface } from "./operator/open-surface.js";
import { compactExecutionOf } from "./operator/compact-execution.js";

/**
 * `agboss executions list | get | audit | outbound | pending-outbound | feedback` (#1624): the operator surface's
 * reads of the kept executions. A list is compact unless `--full` (a coding agent's context window is not a place
 * for steps and messages), `get --output` writes the whole record to a file, and `list`, `get` and `feedback` on an application
 * that keeps no execution records are `records.not-kept` (exit 3): an empty answer would read as "nothing ran".
 */

function listed(context: CommandContext): Plan {
  const command = `${COMMAND} list`;
  const text = (name: string, field: string): Readonly<Record<string, string>> => {
    const value = textOption(context.values, name);
    return value === undefined ? {} : { [field]: value };
  };
  const cursor = textOption(context.values, "cursor");
  const isFull = flagOption(context.values, "full");
  const query = {
    ...scopeOf(context, command),
    ...text("workflow", "workflow"),
    ...text("status", "status"),
    ...text("started-after", "startedAfter"),
    ...text("started-before", "startedBefore"),
    limit: limitOf(context, command),
    ...(cursor === undefined ? {} : { cursor }),
  };
  return {
    run: async (surface) => {
      const page = await surface.listExecutions(query);
      const items = isFull ? page.items : page.items.map(compactExecutionOf);
      for (const item of page.items)
        context.say(
          `${item.executionId}  ${item.status}  ${item.workflow.name}  ${item.startedAt}`,
        );
      context.say(
        `${String(page.items.length)} execution(s)${page.nextCursor === undefined ? "" : `; more: --cursor ${page.nextCursor}`}`,
      );
      return {
        result: {
          items,
          ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
        },
      };
    },
  };
}

function got(context: CommandContext): Plan {
  const command = `${COMMAND} get`;
  const executionId = idArgument(context, command, "executionId");
  const tenantId = tenantOf(context, command);
  const output = textOption(context.values, "output");
  return {
    run: async (surface) => {
      const record = await surface.getExecution(
        executionId,
        tenantId === undefined ? {} : { tenantId },
      );
      if (record === undefined) throw notFound(executionId);
      if (output === undefined) {
        context.say(
          `${record.executionId}  ${record.status}  ${record.workflow.name}  ${record.startedAt}`,
        );
        return { result: record };
      }
      return { result: written(context, output, record) };
    },
  };
}

/** The record as the JSON file `--output` names (its folder made), and what to say of it. */
function written(context: CommandContext, output: string, record: ExecutionHistoryRecord) {
  const file = resolve(context.io.cwd, output);
  const text = `${JSON.stringify(record, null, 2)}\n`;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  const bytes = Buffer.byteLength(text);
  context.say(`record: ${String(bytes)} bytes → ${output}`);
  return { output, bytes };
}

const VERBS: Readonly<Record<string, (context: CommandContext) => Plan>> = {
  list: listed,
  get: got,
  audit: (context) => treeRead(context, "audit"),
  outbound: (context) => treeRead(context, "outbound"),
  "pending-outbound": pendingOutbound,
  "settle-outbound": settleOutbound,
  feedback,
};

/** Whether `verb` is one this module serves (`export` and `stats` are the older handler's). */
export const isRead = (verb: string | undefined): boolean => verb !== undefined && verb in VERBS;

export async function executionsRead(context: CommandContext): Promise<CommandOutcome> {
  const plan = (VERBS[context.positionals[0] ?? ""] as (context: CommandContext) => Plan)(context);
  const surface = await openOperatorSurface(context, { registersBuild: false });
  try {
    return await plan.run(surface);
  } catch (error) {
    throw refusalOf(error);
  } finally {
    await surface.close();
  }
}
