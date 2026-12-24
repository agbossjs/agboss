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
    return new CliError(
      "conflict",
      "erase.trees-failed",
      "some executions of the selector could not be cancelled, read or marked: the request is not finished and its block stays",
      {
        hint: "cure what they fail on and run the same command again; --abandon-undo erases them with their undo unknown",
        details: { executionIds: (error as { executionIds?: unknown }).executionIds },
      },
    );
  if (code === "erasure.no-anonymisation-key")
    return new CliError(
      "language",
      "erase.no-anonymisation-key",
      "this application has no key to anonymise an actor under",
      { hint: "name anonymisationSecret (or piiSecret) in its @DatabaseStorage" },
    );
  return error;
}
