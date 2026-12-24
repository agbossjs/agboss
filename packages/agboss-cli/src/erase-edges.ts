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
export function erasureFailure(error: unknown, selection: readonly CommandPart[]): unknown {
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
          ["reassign-open-pauses-to", blank("<assignee>")],
          ["dry-run", true],
        ]),
        ...(pauseIds === undefined ? {} : { details: { pauseIds } }),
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
