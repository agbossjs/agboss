import { EraseStatus, type EraseReport } from "@agboss/core";
import { ms } from "@agboss/core/units";
import { blank, commandLineOf, optionOf, type CommandPart } from "./cli/command-line.js";
import {
  flagOption,
  textOption,
  type CommandContext,
  type CommandHandler,
  type CommandOutcome,
} from "./cli/context.js";
import { CliError, tenantOptionOf, usageError } from "./cli/errors.js";
import { erasureFailure, manifestOf } from "./erase-edges.js";
import { handleJob } from "./erase-job.js";
import { openControlApp, type ControlApp } from "./operator/control-app.js";
import { placePartsOf } from "./operator/remote-options.js";

/**
 * `agboss erase tenant | owner | thread | actor` (#1471): the application started as `agboss run` starts it, its
 * `app.eraseData` called, the app closed. An erasure needs `--dry-run` (nothing changes) or the selector
 * confirmed (`--confirm <selector>`, or `--yes`) — never a prompt an agent or a pipe cannot answer.
 */

const COMMAND = "erase";
type Subcommand = "tenant" | "owner" | "thread" | "actor";

interface Selection {
  readonly subcommand: Subcommand;
  readonly tenantId: string;
  readonly key: string | undefined;
}

/** The selector as the operator confirms it: `tenant:acme`, `owner:acme/u-42`, `thread:acme/t-1`, `actor:acme/emp-7`. */
const selectorText = (selection: Selection): string =>
  selection.subcommand === "tenant"
    ? `tenant:${selection.tenantId}`
    : `${selection.subcommand}:${selection.tenantId}/${selection.key ?? ""}`;

/**
 * The selector as a message may show it (#1471 L7): an actor's id is the very identity the request erases, so
 * it is never echoed to a terminal, a log or the JSON envelope — a placeholder stands for it.
 */
const shownSelector = (selection: Selection): string =>
  selection.subcommand === "actor"
    ? `actor:${selection.tenantId}/<actor-id>`
    : selectorText(selection);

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
      `--confirm does not name the selector "${shownSelector(selection)}"`,
    );
  if (confirmed === selector || flagOption(context.values, "yes")) return;
  throw usageError(
    COMMAND,
    "usage.confirmation-required",
    `agboss erase ${selection.subcommand} erases data for good: add --dry-run to see what it reaches, or ${optionOf("confirm", shownSelector(selection))}${context.io.stdinIsTTY === true ? "" : " (stdin is not a terminal: nothing is asked)"}`,
    {
      hint: "run it with --dry-run first, then with --confirm once the selector is the one meant",
      nextCommand: commandLineOf(`erase ${selection.subcommand}`, [
        ...selectionParts(selection),
        ...placePartsOf(context),
        ["dry-run", true],
      ]),
    },
  );
}

const selectionParts = (selection: Selection): readonly CommandPart[] => [
  ["tenant", selection.tenantId],
  [selection.subcommand, selection.subcommand === "actor" ? blank("<actor-id>") : selection.key],
];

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
  const { actorPseudonym } = report.selector;
  context.say(
    actorPseudonym === undefined
      ? `${report.status === EraseStatus.DryRun ? "would erase" : "erased"}: ${String(report.trees.total)} execution tree(s), ${String(report.trees.cancelled)} cancelled or already over`
      : `${report.status === EraseStatus.DryRun ? "would pseudonymise" : "pseudonymised"} the actor as ${actorPseudonym} (keyed HMAC; irreversible once the key is rotated out and destroyed)`,
  );
  for (const [store, done] of Object.entries(report.stores))
    for (const [kind, counts] of [
      ["erased", done.erased],
      ["tombstoned", done.tombstoned],
      ["cleared", done.cleared],
      ["anonymised", done.anonymised ?? {}],
    ] as const)
      for (const [collection, count] of Object.entries(counts))
        context.say(`  ${store}.${collection}: ${kind} ${String(count)}`);
  for (const notice of report.notices) context.say(`note: ${notice}`);
  if (report.unfinishedUndo.length > 0)
    context.say(`undo unfinished: ${report.unfinishedUndo.join(", ")}`);
};

export const handle: CommandHandler = async (context) => {
  const [subcommand] = context.positionals;
  if (subcommand === "status" || subcommand === "cancel") return handleJob(context, subcommand);
  if (
    subcommand !== "tenant" &&
    subcommand !== "owner" &&
    subcommand !== "thread" &&
    subcommand !== "actor"
  )
    throw usageError(
      COMMAND,
      "usage.missing-argument",
      'expected "agboss erase tenant|owner|thread|actor|status|cancel …"',
    );
  const selection = selectionOf(context, subcommand);
  assertConfirmed(context, selection);
  const app = await openControlApp(context, {
    // a dry run only reads: a build would sweep, claim queued executions and resume erasures
    registersBuild: !flagOption(context.values, "dry-run"),
  });
  try {
    return await run(context, app, selection);
  } finally {
    await app.close();
  }
};

async function run(
  context: CommandContext,
  app: ControlApp,
  selection: Selection,
): Promise<CommandOutcome> {
  const { tenantId, key } = selection;
  const manifest = manifestOf(context);
  if (selection.subcommand !== "actor" && !flagOption(context.values, "dry-run"))
    context.say(
      "an erasure that reaches an execution answers 30 s after it marked the last one: once no instance can hold a lease of one",
    );
  try {
    const report = await app
      .eraseData(
        {
          tenantId,
          ...(selection.subcommand === "owner" ? { ownerId: key } : {}),
          ...(selection.subcommand === "thread" ? { threadId: key } : {}),
          ...(selection.subcommand === "actor" ? { actorId: key } : {}),
        } as Parameters<typeof app.eraseData>[0],
        {
          dryRun: flagOption(context.values, "dry-run"),
          abandonUndo: flagOption(context.values, "abandon-undo"),
          undoDrainTimeout: ms(drainOf(context)),
          anonymiseOrgId: flagOption(context.values, "anonymise-org-id"),
          reassignOpenPausesTo: textOption(context.values, "reassign-open-pauses-to"),
          ...(manifest === undefined ? {} : { provenanceManifest: manifest.sink }),
        },
      )
      .catch((error: unknown) => {
        throw erasureFailure(error, selectionParts(selection), placePartsOf(context));
      });
    return finished(context, report);
  } finally {
    manifest?.close();
  }
}

function finished(context: CommandContext, report: EraseReport): CommandOutcome {
  const statusCommand = commandLineOf("erase status", [report.jobId, ...placePartsOf(context)]);
  // another instance runs it: not a success, and nothing is said as done
  if (report.status === EraseStatus.Running)
    context.say(`running (job ${report.jobId}) — check with ${statusCommand}`);
  else lines(context, report);
  if (report.status === EraseStatus.BlockedByUndo)
    return {
      result: report,
      failure: new CliError(
        "conflict",
        "erase.blocked-by-undo",
        `${String(report.unfinishedUndo.length)} execution(s) have not drained their undo: nothing was erased and the block stays (${report.unfinishedUndo.join(", ")}); call again with --abandon-undo to go on`,
      ),
    };
  if (report.status === EraseStatus.Running)
    return {
      result: report,
      failure: new CliError(
        "conflict",
        "erase.running",
        `running (job ${report.jobId}) — another instance runs this request: check with ${statusCommand}`,
        { nextCommand: statusCommand },
      ),
    };
  if (report.status === EraseStatus.CompletedWithResidue)
    return {
      result: report,
      failure: new CliError(
        "conflict",
        "erase.completed-with-residue",
        `completed with residue: the write-ahead log of ${(report.residue ?? []).join(", ")} could not be truncated (another connection holds it)`,
        {
          hint: "close the other connections and run PRAGMA wal_checkpoint(TRUNCATE) on the file",
          nextCommand: statusCommand,
        },
      ),
    };
  return { result: report };
}
