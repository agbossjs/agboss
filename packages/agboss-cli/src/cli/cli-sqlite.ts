import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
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
 * declares `"agboss"`, else `resolve(cwd)`. The walk never goes above `home`: a `package.json` or a
 * state folder of a parent the user does not own the project in is never trusted.
 */
export function cliStateRootOf(cwd: string, home: string = homedir()): string {
  const start = resolve(cwd);
  const ceiling = resolve(home);
  for (let dir = start; ;) {
    if (hasAgbossField(join(dir, "package.json"))) return dir;
    const parent = dirname(dir);
    if (parent === dir || dir === ceiling) break;
    dir = parent;
  }
  return start;
}

const stateLinkError = (command: string, shown: string, reason: string): CliError =>
  usageError(command, "run.state-link", `${shown} ${reason}: refusing to open local CLI state`, {
    hint: "remove the symbolic link (or non-regular path) under .agboss/, or pass --ephemeral",
  });

const stateUnsafeError = (command: string, shown: string, reason: string): CliError =>
  usageError(command, "run.state-unsafe", `${shown} ${reason}: refusing to open local CLI state`, {
    hint: "make .agboss/ and cli.sqlite yours alone (chmod go-w, chown to the current user), or pass --ephemeral",
  });

const NO_UID = -1;

/**
 * Whether an opened entry is `uid`'s (the current user's; `NO_UID` where there are no user ids) and writable
 * by nobody else: `fstat` of its descriptor, so what was checked is what is opened.
 */
export function assertOwnedPrivate(
  command: string,
  shown: string,
  fd: number,
  uid: number = userInfo().uid,
): void {
  const stat = fstatSync(fd);
  if (uid !== NO_UID && stat.uid !== uid) {
    throw stateUnsafeError(command, shown, "is owned by another user");
  }
  if ((stat.mode & 0o022) !== 0) {
    throw stateUnsafeError(command, shown, "is writable by its group or by others");
  }
}

/** Opens `path` without following a link and checks its descriptor (`fstat`): the user's, private. */
function checkedOpen(command: string, shown: string, path: string, flags: number): void {
  let fd: number;
  try {
    fd = openSync(path, flags | constants.O_NOFOLLOW);
  } catch {
    throw stateLinkError(command, shown, "cannot be opened safely (a link, or not readable)");
  }
  try {
    assertOwnedPrivate(command, shown, fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Verifies `.agboss` and `cli.sqlite*` are no symbolic link or non-regular entry (by `lstat`), then opens
 * each without following links and checks the opened descriptor (`fstat`): the current user's, and not
 * writable by its group or by others.
 */
function assertSafeCliSqlitePath(command: string, stateDir: string, dbFile: string): void {
  const dirStat = lstatSync(stateDir, { throwIfNoEntry: false });
  if (dirStat !== undefined) {
    if (dirStat.isSymbolicLink()) {
      throw stateLinkError(command, CLI_STATE_FOLDER, "is a symbolic link");
    }
    if (!dirStat.isDirectory()) {
      throw stateLinkError(command, CLI_STATE_FOLDER, "is not a directory");
    }
    checkedOpen(command, CLI_STATE_FOLDER, stateDir, constants.O_RDONLY | constants.O_DIRECTORY);
  }
  for (const suffix of SQLITE_SIDE_FILES) {
    const file = `${dbFile}${suffix}`;
    const shown = `${CLI_STATE_FOLDER}/${CLI_SQLITE_FILENAME}${suffix}`;
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (stat === undefined) continue;
    if (stat.isSymbolicLink()) throw stateLinkError(command, shown, "is a symbolic link");
    if (!stat.isFile()) throw stateLinkError(command, shown, "is not a regular file");
    checkedOpen(command, shown, file, constants.O_RDONLY);
  }
}

const NO_UMASK = -1;

/** Sets the process umask and gives the old one; `NO_UMASK` where it cannot be set (worker threads). */
export function swapUmask(mask: number): number {
  try {
    return process.umask(mask);
  } catch {
    return NO_UMASK;
  }
}

/**
 * Runs `work` with a private umask (0077): the `.agboss` folder and `cli.sqlite` that SQLite creates while
 * the application is built are the user's alone, whatever the shell's umask (SQLite gives its `-wal` and
 * `-shm` files the main file's permissions). The umask is restored when `work` ends. Where it cannot be set
 * (an in-process run in a worker thread) nothing changes, and the next run's check still refuses a folder
 * or file that is not private.
 */
export async function underPrivateUmask<T>(
  work: () => Promise<T>,
  swap: (mask: number) => number = swapUmask,
): Promise<T> {
  const previous = swap(0o077);
  try {
    return await work();
  } finally {
    if (previous !== NO_UMASK) swap(previous);
  }
}

/** The `.agboss/cli.sqlite` path for `run` / `chat`, or `undefined` when `--ephemeral` is set. */
export function cliSqlitePathOf(context: CommandContext): string | undefined {
  if (flagOption(context.values, "ephemeral")) return undefined;
  const root = cliStateRootOf(context.io.cwd, context.io.env.HOME);
  const stateDir = join(root, CLI_STATE_FOLDER);
  const dbFile = join(stateDir, CLI_SQLITE_FILENAME);
  assertSafeCliSqlitePath(context.command, stateDir, dbFile);
  return dbFile;
}
