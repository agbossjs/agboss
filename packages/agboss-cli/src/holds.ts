import {
  HeldChangeOutcome,
  HoldReason,
  type HeldChangeOutput,
  type HeldExecution,
} from "@agboss/core";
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
import { actorOf } from "./cli/operator-options.js";
import { groupHeld, groupLines } from "./holds-groups.js";

/**
 * `agboss holds list | lift | cancel` (#1458): the application started as `agboss run` starts it, its
 * `app.listHeld`, `app.liftHold` and `app.cancelHeld` called, the app closed. A change needs `--dry-run` (nothing
 * changes) or `--yes` when stdin is not a terminal — never a prompt an agent or a pipe cannot answer.
 */

const COMMAND = "holds";

const REASONS: readonly string[] = Object.values(HoldReason);
const REASON_BY_TEXT = new Map<string, HoldReason>(
  Object.values(HoldReason).map((one) => [one, one]),
);

/** `--limit`: 1 to 1000. */
function limitOf(context: CommandContext): number {
  const given = textOption(context.values, "limit") ?? "100";
  const limit = Number(given);
  if (Number.isInteger(limit) && limit >= 1 && limit <= 1000) return limit;
  throw usageError(
    COMMAND,
    "usage.option-value",
    `option --limit needs a whole number from 1 to 1000, got "${given}"`,
  );
}

/** `--reason`: one of the hold reasons, else a usage error. */
function reasonOf(context: CommandContext): HoldReason | undefined {
  const given = textOption(context.values, "reason");
  if (given === undefined) return undefined;
  const reason = REASON_BY_TEXT.get(given);
  if (reason === undefined)
    throw usageError(
      COMMAND,
      "usage.option-value",
      `option --reason is one of ${REASONS.join(", ")}, got "${given}"`,
    );
  return reason;
}

/** The selection the options say: tenant or all tenants, execution, thread, reason, build. */
function selectionOf(context: CommandContext) {
  const tenant = tenantOptionOf(COMMAND, textOption(context.values, "tenant"));
  const isAll = flagOption(context.values, "all-tenants");
  if (tenant !== undefined && isAll)
    throw usageError(
      COMMAND,
      "usage.option-value",
      "name --tenant <id> or --all-tenants, not both",
    );
  if (isAll && textOption(context.values, "thread") !== undefined)
    throw usageError(
      COMMAND,
      "usage.option-value",
      "name --thread within one tenant (--tenant <id>), not with --all-tenants",
    );
  const reason = reasonOf(context);
  const text = (name: string): Readonly<Record<string, string>> => {
    const value = textOption(context.values, name);
    return value === undefined ? {} : { [name]: value };
  };
  return {
    ...(isAll ? { allTenants: true as const } : tenant === undefined ? {} : { tenantId: tenant }),
    ...(textOption(context.values, "execution") === undefined
      ? {}
      : { executionId: textOption(context.values, "execution") }),
    ...text("thread"),
    ...(reason === undefined ? {} : { reason }),
    ...(textOption(context.values, "build") === undefined
      ? {}
      : { heldByBuildId: textOption(context.values, "build") }),
  };
}

const heldLine = (held: HeldExecution): string =>
  `${held.executionId}  ${held.threadId ?? "(no record)"}  ${held.reason}  build ${held.heldByBuildId ?? "-"}  held ${held.heldAt.toISOString()}${held.liftAt === undefined ? "" : `  lifting since ${held.liftAt.toISOString()}`}`;

/** A change is a dry run, or confirmed (`--yes`); never an unconfirmed one where nobody can answer. */
function assertConfirmed(context: CommandContext, subcommand: string): void {
  if (flagOption(context.values, "dry-run") || flagOption(context.values, "yes")) return;
  throw usageError(
    COMMAND,
    "usage.confirmation-required",
    `agboss holds ${subcommand} changes executions: add --dry-run to see which, or --yes to change them${context.io.stdinIsTTY === true ? "" : " (stdin is not a terminal: nothing is asked)"}`,
    {
      hint: "run it with --dry-run first, then with --yes once the selection is the one meant",
      nextCommand: `agboss holds ${subcommand} ${selectionText(context)}--dry-run`,
    },
  );
}

/** The selection options as given, to repeat them in the command that follows (`--build 7f3a --all-tenants `). */
function selectionText(context: CommandContext): string {
  const given = ["execution", "thread", "reason", "build", "tenant"].flatMap((name) => {
    const value = textOption(context.values, name);
    return value === undefined ? [] : [`--${name} ${value} `];
  });
  return [...given, ...(flagOption(context.values, "all-tenants") ? ["--all-tenants "] : [])].join(
    "",
  );
}

/** The tenant options of the list, repeated in the commands its groups recommend. */
function tenantSelectionOf(context: CommandContext): string {
  if (flagOption(context.values, "all-tenants")) return " --all-tenants";
  const tenant = textOption(context.values, "tenant");
  return tenant === undefined ? "" : ` --tenant ${tenant}`;
}

const changeLines = (context: CommandContext, verb: string, output: HeldChangeOutput): void => {
  context.say(
    `${output.dryRun ? "would " : ""}${verb}: ${String(output.changed)} of ${String(output.matched)} held${output.hasMore ? " (more match: call again)" : ""}`,
  );
  for (const item of output.items)
    context.say(
      `  ${item.executionId}  ${item.threadId ?? "-"}  ${item.outcome}${item.code === undefined ? "" : `  ${item.code}`}`,
    );
};

export const handle: CommandHandler = async (context) => {
  const [subcommand] = context.positionals;
  if (subcommand !== "list" && subcommand !== "lift" && subcommand !== "cancel")
    throw usageError(
      COMMAND,
      "usage.missing-argument",
      'expected "agboss holds list|lift|cancel …"',
    );
  if (subcommand !== "list") assertConfirmed(context, subcommand);
  const selection = selectionOf(context);
  const limit = limitOf(context);
  const { application } = await loadCliApplication(context);
  const app = await createAppWith(application, {
    profile: textOption(context.values, "profile"),
    processEnv: context.io.env,
  });
  try {
    return await run(context, app, { subcommand, selection, limit });
  } finally {
    await app.close();
  }
};

/** `holds list`: one page of the held executions; `truncated` and `nextCursor` say where it goes on (#1494). */
async function listPage(
  context: CommandContext,
  app: Awaited<ReturnType<typeof createAppWith>>,
  selection: ReturnType<typeof selectionOf>,
  limit: number,
): Promise<CommandOutcome> {
  const cursor = textOption(context.values, "cursor");
  const page = await app.listHeld({
    ...selection,
    limit,
    ...(cursor === undefined ? {} : { cursor }),
  });
  const groups = groupHeld(page.items, new Date(), tenantSelectionOf(context));
  context.say(`held: ${String(page.items.length)}`);
  for (const group of groups) {
    context.say("");
    for (const line of groupLines(group)) context.say(line);
    for (const held of page.items)
      if (held.reason === group.reason && held.heldByBuildId === group.heldByBuildId)
        context.say(`  ${heldLine(held)}`);
  }
  if (page.nextCursor !== undefined) context.say(`  next: --cursor ${page.nextCursor}`);
  return {
    result: {
      items: page.items,
      groups,
      truncated: page.nextCursor !== undefined,
      ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
    },
  };
}

async function run(
  context: CommandContext,
  app: Awaited<ReturnType<typeof createAppWith>>,
  call: {
    readonly subcommand: "list" | "lift" | "cancel";
    readonly selection: ReturnType<typeof selectionOf>;
    readonly limit: number;
  },
): Promise<CommandOutcome> {
  const { selection, limit } = call;
  if (call.subcommand === "list") return listPage(context, app, selection, limit);
  const actor = actorOf(context, COMMAND);
  const command = {
    ...selection,
    limit,
    ...(actor === undefined ? {} : { actor }),
    dryRun: flagOption(context.values, "dry-run"),
    ...(textOption(context.values, "note") === undefined
      ? {}
      : { operatorReason: textOption(context.values, "note") }),
  };
  const output =
    call.subcommand === "lift" ? await app.liftHold(command) : await app.cancelHeld(command);
  changeLines(context, call.subcommand === "lift" ? "lifted" : "cancelled", output);
  const failed = output.items.filter((item) => item.outcome === HeldChangeOutcome.Failed);
  if (failed.length > 0)
    return {
      result: output,
      failure: new CliError(
        "conflict",
        "holds.change-failed",
        `${String(failed.length)} of ${String(output.matched)} held executions could not be changed (their holds stand): ${failed.map((one) => `${one.executionId} ${one.code ?? ""}`).join(", ")}`,
      ),
    };
  return { result: output };
}
