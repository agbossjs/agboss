import { closeSync, openSync, writeSync } from "node:fs";
import { type ProvenanceSink } from "@agboss/core";
import { textOption, type CommandContext } from "./cli/context.js";
import { CliError } from "./cli/errors.js";

/** The edges of `agboss erase` that are not its selection (#1471): the provenance manifest written, the engine's refusals as the CLI's own. */

/** The manifest of `--provenance-manifest-out <file.jsonl>`: one JSON line per tree root and thread, written as they are met. */
export function manifestOf(
  context: CommandContext,
): { readonly sink: ProvenanceSink; readonly close: () => void } | undefined {
  const file = textOption(context.values, "provenance-manifest-out");
  if (file === undefined) return undefined;
  const fd = openSync(file, "w");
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
export function erasureFailure(error: unknown, flags: string): unknown {
  const code = (error as { code?: unknown }).code;
  if (code === "erasure.blocked-by-open-pauses")
    return new CliError(
      "conflict",
      "erase.blocked-by-open-pauses",
      "the actor is the one assignee of open pauses: nothing was changed",
      {
        hint: "reassign those pauses (app.reassignPause), or pass --reassign-open-pauses-to <assignee>",
        nextCommand: `agboss erase actor ${flags} --reassign-open-pauses-to <assignee> --dry-run`,
        details: { pauseIds: (error as { pauseIds?: unknown }).pauseIds },
      },
    );
  if (code === "erasure.trees-failed")
    return treesFailed(error as { executionIds?: unknown; jobId?: unknown; step?: unknown });
  if (code === "erasure.abandon-not-kept") {
    const jobId = String((error as { jobId?: unknown }).jobId);
    return new CliError(
      "conflict",
      "erase.running",
      `another instance runs this request (job ${jobId}), which is open without --abandon-undo: the option was not kept`,
      {
        hint: "run the same command again once agboss erase status shows blocked-by-undo",
        nextCommand: `agboss erase status ${jobId}`,
        details: { jobId },
      },
    );
  }
  if (code === "erasure.no-anonymisation-key")
    return new CliError(
      "language",
      "erase.no-anonymisation-key",
      "this application has no key to anonymise an actor under",
      { hint: "name anonymisationSecret (or piiSecret) in its @DatabaseStorage" },
    );
  return error;
}

/** What an operator can do about the trees a request failed at: a mark that fails is never gone past, with or without an undo. */
function treesFailed(engine: {
  readonly executionIds?: unknown;
  readonly jobId?: unknown;
  readonly step?: unknown;
}): CliError {
  const jobId = String(engine.jobId);
  const isMark = engine.step === "mark";
  return new CliError(
    "conflict",
    "erase.trees-failed",
    `some executions of the selector could not be ${isMark ? "marked erased" : "cancelled or read"}: the request (job ${jobId}) is not finished and its block stays`,
    {
      hint: isMark
        ? "cure what the lease store fails on and run the same command again: no store erases before every execution is marked, --abandon-undo included"
        : `cure what they fail on and run the same command again; --abandon-undo erases them with their undo unknown; agboss erase cancel ${jobId} calls the request off`,
      nextCommand: `agboss erase status ${jobId}`,
      details: { jobId, executionIds: engine.executionIds },
    },
  );
}
