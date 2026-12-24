import { blank, commandLineOf, type CommandPart } from "../cli/command-line.js";

/** The command lines the eval commands hand out in more than one place. */

/** A command a person signs with a hardware key: its parts, then the key to fill in. */
export const signLineOf = (command: string, parts: readonly CommandPart[]): string =>
  commandLineOf(command, [...parts, ["key", blank("<your hardware key>")]]);

/** `agboss eval review --suite <name> --list`, or of a judge's drafts. */
export const reviewLineOf = (by: "suite" | "judge", name: string): string =>
  commandLineOf("eval review", [
    [by, name],
    ["list", true],
  ]);

/** A run or a rescore of one suite that saves its baseline. */
export const saveBaselineLineOf = (
  command: "eval run" | "eval rescore-baseline",
  suite: string,
): string =>
  commandLineOf(command, [
    ["suite", suite],
    ["save-baseline", true],
  ]);

/** The approval of a judge's drafts by their ids; none are named where the reader chooses them. */
export const approveDraftsLineOf = (judge: string, ids?: readonly string[]): string =>
  ids === undefined
    ? commandLineOf("eval approve", [
        ["judge", judge],
        ["fixture", blank("<ids>")],
        ["key", blank("<path>")],
      ])
    : signLineOf("eval approve", [
        ["judge", judge],
        ["fixture", ids.join(",")],
      ]);
