import { EraseStatus, type EraseReport } from "@agboss/core";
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

/**
 * `agboss erase tenant | owner | thread` (#1471): the application started as `agboss run` starts it, its
 * `app.eraseData` called, the app closed. An erasure needs `--dry-run` (nothing changes) or the selector
 * confirmed (`--confirm <selector>`, or `--yes`) — never a prompt an agent or a pipe cannot answer.
 */

const COMMAND = "erase";
type Subcommand = "tenant" | "owner" | "thread";
type JobCommand = "status" | "cancel";

interface Selection {
  readonly subcommand: Subcommand;
  readonly tenantId: string;
  readonly key: string | undefined;
}

/** The selector as the operator confirms it: `tenant:acme`, `owner:acme/u-42`, `thread:acme/t-1`. */
const selectorText = (selection: Selection): string =>
  selection.subcommand === "tenant"
    ? `tenant:${selection.tenantId}`
    : `${selection.subcommand}:${selection.tenantId}/${selection.key ?? ""}`;

function selectionOf(context: CommandContext, subcommand: Subcommand): Selection {
  const tenantId = tenantOptionOf(COMMAND, textOption(context.values, "tenant")) ?? "default";
  if (subcommand === "tenant") return { subcommand, tenantId, key: undefined };
  const key = textOption(context.values, subcommand);
  if (key === undefined || key === "")
    throw usageError(
      COMMAND,
      "usage.missing-argument",
      `agboss erase ${subcommand} needs --${subcommand} <id>`,
    );
  return { subcommand, tenantId, key };
}

/** An erasure is a dry run, or confirmed; never an unconfirmed one where nobody can answer. */
function assertConfirmed(context: CommandContext, selection: Selection): void {
  if (flagOption(context.values, "dry-run")) return;
  const selector = selectorText(selection);
  const confirmed = textOption(context.values, "confirm");
  if (confirmed !== undefined && confirmed !== selector)
    throw usageError(
      COMMAND,
      "usage.option-value",
      `--confirm names "${confirmed}", the selector is "${selector}"`,
    );
  if (confirmed === selector || flagOption(context.values, "yes")) return;
  throw usageError(
    COMMAND,
    "usage.confirmation-required",
    `agboss erase ${selection.subcommand} erases data for good: add --dry-run to see what it reaches, or --confirm ${selector}${context.io.stdinIsTTY === true ? "" : " (stdin is not a terminal: nothing is asked)"}`,
    {
      hint: "run it with --dry-run first, then with --confirm once the selector is the one meant",
      nextCommand: `agboss erase ${selection.subcommand} ${selectionFlags(selection)} --dry-run`,
    },
  );
}

const selectionFlags = (selection: Selection): string =>
  `--tenant ${selection.tenantId}${selection.key === undefined ? "" : ` --${selection.subcommand} ${selection.key}`}`;

/** `--undo-drain-timeout <seconds>`: a positive whole number. */
function drainOf(context: CommandContext): number {
  const given = textOption(context.values, "undo-drain-timeout") ?? "30";
  const seconds = Number(given);
  if (Number.isInteger(seconds) && seconds >= 1) return seconds * 1000;
  throw usageError(
    COMMAND,
    "usage.option-value",
    `option --undo-drain-timeout needs a whole number of seconds, got "${given}"`,
  );
}

const lines = (context: CommandContext, report: EraseReport): void => {
  context.say(
    `${report.status === EraseStatus.DryRun ? "would erase" : "erased"}: ${String(report.trees.total)} execution tree(s), ${String(report.trees.cancelled)} cancelled live`,
  );
  for (const [store, done] of Object.entries(report.stores))
    for (const [kind, counts] of [
      ["erased", done.erased],
      ["tombstoned", done.tombstoned],
      ["cleared", done.cleared],
    ] as const)
      for (const [collection, count] of Object.entries(counts))
        context.say(`  ${store}.${collection}: ${kind} ${String(count)}`);
  for (const notice of report.notices) context.say(`note: ${notice}`);
  if (report.unfinishedUndo.length > 0)
    context.say(`undo unfinished: ${report.unfinishedUndo.join(", ")}`);
};

/** Calls the request off; one past phase 1 is `erase.cannot-cancel` (exit 4). */
async function cancelled(
  context: CommandContext,
  app: Awaited<ReturnType<typeof createAppWith>>,
  known: EraseReport,
): Promise<CommandOutcome> {
  try {
    const report = await app.cancelErasure(known.jobId);
    context.say(`request ${known.jobId}: ${report.status}`);
    return { result: report };
  } catch (error) {
    if ((error as { code?: unknown }).code !== "erasure.cannot-cancel") throw error;
    throw new CliError(
      "conflict",
      "erase.cannot-cancel",
      `request ${known.jobId} is ${known.status}: only a request still in phase 1 (blocked) is called off`,
    );
  }
}

/** `agboss erase status|cancel <jobId>`: a request by its id. */
async function handleJob(context: CommandContext, subcommand: JobCommand): Promise<CommandOutcome> {
  const jobId = context.positionals[1];
  if (jobId === undefined || jobId === "")
    throw usageError(
      COMMAND,
      "usage.missing-argument",
      `agboss erase ${subcommand} needs the job id the erasure's report carried`,
    );
  const dryRun = subcommand === "cancel" && flagOption(context.values, "dry-run");
  if (subcommand === "cancel" && !dryRun && !flagOption(context.values, "yes"))
    throw usageError(
      COMMAND,
      "usage.confirmation-required",
      `agboss erase cancel releases the block of request ${jobId}: add --dry-run to see it, or --yes`,
      { nextCommand: `agboss erase cancel ${jobId} --dry-run` },
    );
  const { application } = await loadCliApplication(context);
  const app = await createAppWith(application, {
    profile: textOption(context.values, "profile"),
    processEnv: context.io.env,
  });
  try {
    const known = await app.erasureStatus(jobId);
    if (known === undefined)
      throw new CliError("language", "erase.unknown-job", "no erasure request has this id");
    if (subcommand === "status" || dryRun) {
      context.say(`request ${jobId}: ${known.status}`);
      return { result: known };
    }
    return await cancelled(context, app, known);
  } finally {
    await app.close();
  }
}

export const handle: CommandHandler = async (context) => {
  const [subcommand] = context.positionals;
  if (subcommand === "status" || subcommand === "cancel") return handleJob(context, subcommand);
  if (subcommand !== "tenant" && subcommand !== "owner" && subcommand !== "thread")
    throw usageError(
      COMMAND,
      "usage.missing-argument",
      'expected "agboss erase tenant|owner|thread|status|cancel …"',
    );
  const selection = selectionOf(context, subcommand);
  assertConfirmed(context, selection);
  const { application } = await loadCliApplication(context);
  const app = await createAppWith(application, {
    profile: textOption(context.values, "profile"),
    processEnv: context.io.env,
  });
  try {
    return await run(context, app, selection);
  } finally {
    await app.close();
  }
};

async function run(
  context: CommandContext,
  app: Awaited<ReturnType<typeof createAppWith>>,
  selection: Selection,
): Promise<CommandOutcome> {
  const { tenantId, key } = selection;
  const report = await app.eraseData(
    {
      tenantId,
      ...(selection.subcommand === "owner" ? { ownerId: key } : {}),
      ...(selection.subcommand === "thread" ? { threadId: key } : {}),
    } as Parameters<typeof app.eraseData>[0],
    {
      dryRun: flagOption(context.values, "dry-run"),
      abandonUndo: flagOption(context.values, "abandon-undo"),
      undoDrainTimeout: drainOf(context) as never,
    },
  );
  lines(context, report);
  if (report.status === EraseStatus.BlockedByUndo)
    return {
      result: report,
      failure: new CliError(
        "conflict",
        "erase.blocked-by-undo",
        `${String(report.unfinishedUndo.length)} execution(s) have not drained their undo: nothing was erased and the block stays (${report.unfinishedUndo.join(", ")}); call again with --abandon-undo to go on`,
      ),
    };
  return { result: report };
}
