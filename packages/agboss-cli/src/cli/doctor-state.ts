import { lstatSync } from "node:fs";
import { join } from "node:path";
import { CLI_SQLITE_FILENAME, CLI_STATE_FOLDER, cliStateRootOf } from "./cli-sqlite.js";
import type { CommandContext } from "./context.js";
import { found, type Finding } from "./doctor-finding.js";

/** The CLI's own state file: not a link, owned by the user, closed to others. */
export function stateFindings(context: CommandContext): readonly Finding[] {
  const root = cliStateRootOf(context.io.cwd, context.io.env.HOME);
  const file = join(root, CLI_STATE_FOLDER, CLI_SQLITE_FILENAME);
  const shownFile = `${CLI_STATE_FOLDER}/${CLI_SQLITE_FILENAME}`;
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (stat === undefined)
    return [found("cli-state", "ok", `${shownFile} is not made yet: nothing to protect`)];
  if (stat.isSymbolicLink() || !stat.isFile())
    return [
      found(
        "cli-state",
        "fail",
        `${shownFile} is a link or not a regular file: the CLI refuses it`,
        {
          code: "run.state-link",
          fix: "remove it, or pass --ephemeral",
        },
      ),
    ];
  // a file group- or world-accessible holds the pauses' ids, which answer them
  if ((stat.mode & 0o077) !== 0)
    return [
      found(
        "cli-state",
        "fail",
        `${shownFile} is readable by others (mode ${(stat.mode & 0o777).toString(8)})`,
        {
          code: "run.state-unsafe",
          fix: `chmod 600 ${shownFile}`,
        },
      ),
    ];
  return [found("cli-state", "ok", `${shownFile} is private to its owner`)];
}
