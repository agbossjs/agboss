import { lstatSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { flagOption, type CommandContext } from "./context.js";
import { type CliError, usageError } from "./errors.js";

/**
 * #998 PR 2 AC2, Decision 53: zero-config local CLI persistence in `.agboss/cli.sqlite` for default
 * in-memory applications, disableable via `--ephemeral`. Refuses symbolic links or non-regular files
 * at `.agboss` or `cli.sqlite*` so a cloned repository cannot redirect writes outside the project.
 */

export const CLI_STATE_FOLDER = ".agboss";
export const CLI_SQLITE_FILENAME = "cli.sqlite";

const SQLITE_SIDE_FILES = ["", "-wal", "-shm", "-journal"] as const;

/** Whether `file` is a readable `package.json` declaring an `"agboss"` field. */
export function hasAgbossField(file: string): boolean {
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(readFileSync(file)));
    const holder = Object(parsed) as object;
    return Object.hasOwn(holder, "agboss");
  } catch {
    return false;
  }
}

/**
 * The folder `.agboss/cli.sqlite` lives under: the nearest ancestor of `cwd` whose `package.json`
 * declares `"agboss"`, else `resolve(cwd)`.
 */
export function cliStateRootOf(cwd: string): string {
  const start = resolve(cwd);
  for (let dir = start; ;) {
    if (hasAgbossField(join(dir, "package.json"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return start;
}

const stateLinkError = (command: string, shown: string, reason: string): CliError =>
  usageError(command, "run.state-link", `${shown} ${reason}: refusing to open local CLI state`, {
    hint: "remove the symbolic link (or non-regular path) under .agboss/, or pass --ephemeral",
  });

/** Verifies `.agboss` and `cli.sqlite*` contain no symbolic link or non-regular entry. */
function assertSafeCliSqlitePath(command: string, stateDir: string, dbFile: string): void {
  const dirStat = lstatSync(stateDir, { throwIfNoEntry: false });
  if (dirStat !== undefined) {
    if (dirStat.isSymbolicLink()) {
      throw stateLinkError(command, CLI_STATE_FOLDER, "is a symbolic link");
    }
    if (!dirStat.isDirectory()) {
      throw stateLinkError(command, CLI_STATE_FOLDER, "is not a directory");
    }
  }
  for (const suffix of SQLITE_SIDE_FILES) {
    const file = `${dbFile}${suffix}`;
    const shown = `${CLI_STATE_FOLDER}/${CLI_SQLITE_FILENAME}${suffix}`;
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (stat === undefined) continue;
    if (stat.isSymbolicLink()) throw stateLinkError(command, shown, "is a symbolic link");
    if (!stat.isFile()) throw stateLinkError(command, shown, "is not a regular file");
  }
}

/** The `.agboss/cli.sqlite` path for `run` / `chat`, or `undefined` when `--ephemeral` is set. */
export function cliSqlitePathOf(context: CommandContext): string | undefined {
  if (flagOption(context.values, "ephemeral")) return undefined;
  const root = cliStateRootOf(context.io.cwd);
  const stateDir = join(root, CLI_STATE_FOLDER);
  const dbFile = join(stateDir, CLI_SQLITE_FILENAME);
  assertSafeCliSqlitePath(context.command, stateDir, dbFile);
  return dbFile;
}
