import { closeSync, openSync, writeSync } from "node:fs";
import { resolve } from "node:path";
import { type ProvenanceSink } from "@agboss/core";
import { blank, commandLineOf, type CommandPart } from "./cli/command-line.js";
import { textOption, type CommandContext } from "./cli/context.js";
import { CliError } from "./cli/errors.js";

/** The edges of `agboss erase` that are not its selection (#1471): the provenance manifest written, the engine's refusals as the CLI's own. */

/** The manifest of `--provenance-manifest-out <file.jsonl>`: one JSON line per tree root and thread, written as they are met. */
export function manifestOf(
  context: CommandContext,
): { readonly sink: ProvenanceSink; readonly close: () => void } | undefined {
  const file = textOption(context.values, "provenance-manifest-out");
  if (file === undefined) return undefined;
  const fd = openSync(resolve(context.io.cwd, file), "w");
  return {
    sink: (entry) => {
      writeSync(fd, `${JSON.stringify(entry)}\n`);
    },
    close: () => {
      closeSync(fd);
    },
  };
}

/** A refusal of the engine as the CLI's own failure (exit code and code), never a stored text. */
export function erasureFailure(
  error: unknown,
  selection: readonly CommandPart[],
  remote: readonly CommandPart[] = [],
): unknown {
  const code = (error as { code?: unknown }).code;
  if (code === "erasure.blocked-by-open-pauses") {
    const { pauseIds } = error as { readonly pauseIds?: readonly string[] };
    return new CliError(
      "conflict",
      "erase.blocked-by-open-pauses",
      "the actor is the one assignee of open pauses: nothing was changed",
      {
        hint:
          pauseIds === undefined
            ? "someone who may answer pauses finds them with agboss pauses list --assignee <actor> --include-pause-ids and reassigns them; or pass --reassign-open-pauses-to <assignee>"
            : "reassign those pauses (app.reassignPause), or pass --reassign-open-pauses-to <assignee>",
        nextCommand: commandLineOf("erase actor", [
          ...selection,
          ...remote,
          ["reassign-open-pauses-to", blank("<assignee>")],
          ["dry-run", true],
        ]),
        ...(pauseIds === undefined ? {} : { details: { pauseIds } }),
      },
    );
  }
  if (code === "erasure.trees-failed") return treesFailed(error as FailedTrees, remote);
  if (code === "erasure.abandon-not-kept")
    return abandonNotKept((error as { readonly jobId?: string }).jobId, remote);
  if (code === "erasure.no-anonymisation-key")
    return new CliError(
      "language",
      "erase.no-anonymisation-key",
      "this application has no key to anonymise an actor under",
      { hint: "name anonymisationSecret (or piiSecret) in its @DatabaseStorage" },
    );
  return error;
}

/** An `--abandon-undo` that came while another instance runs the request; a control plane names the request only to who may erase in its tenant. */
const abandonNotKept = (jobId: string | undefined, remote: readonly CommandPart[]): CliError =>
  new CliError(
    "conflict",
    "erase.running",
    `another instance runs this request${jobId === undefined ? "" : ` (job ${jobId})`}, which is open without --abandon-undo: the option was not kept`,
    {
      hint: "run the same command again in a moment",
      ...(jobId === undefined
        ? {}
        : { nextCommand: commandLineOf("erase status", [jobId, ...remote]), details: { jobId } }),
    },
  );

/** An erasure that failed at some executions: thrown by the engine, or answered by a control plane, which says no step. */
interface FailedTrees {
  readonly jobId: string;
  readonly executionIds: readonly string[];
  /** How many they are, when the ids are the first ones only. */
  readonly total?: number;
  readonly step?: string;
}

/** What could not be done, and what helps, by the step it stopped at; `cancel` calls the request off. */
function adviceOf(
  step: string | undefined,
  cancel: string,
): readonly [failed: string, hint: string] {
  if (step === "mark")
    return [
      "marked erased",
      "cure what the lease store fails on and run the same command again: no store erases before every execution is marked, --abandon-undo included",
    ];
  if (step === undefined)
    return [
      "cancelled, read or marked erased",
      `cure what they fail on, as the instance's log says, and run the same command again; if they cannot be cancelled or read, --abandon-undo erases them with their undo unknown; ${cancel} calls the request off while it waits for their undo`,
    ];
  return [
    "cancelled or read",
    `cure what they fail on and run the same command again; --abandon-undo erases them with their undo unknown; ${cancel} calls the request off`,
  ];
}

/** What an operator can do about the trees a request failed at: a mark that fails is never gone past, with or without an undo. */
function treesFailed(
  { jobId, executionIds, total, step }: FailedTrees,
  remote: readonly CommandPart[],
): CliError {
  const [failed, hint] = adviceOf(step, commandLineOf("erase cancel", [jobId, ...remote]));
  return new CliError(
    "conflict",
    "erase.trees-failed",
    `some executions of the selector could not be ${failed}: the request (job ${jobId}) is not finished and its block stays`,
    {
      hint,
      nextCommand: commandLineOf("erase status", [jobId, ...remote]),
      details: { jobId, executionIds, ...(total === undefined ? {} : { total }) },
    },
  );
}
