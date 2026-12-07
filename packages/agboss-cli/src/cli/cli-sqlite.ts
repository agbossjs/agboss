import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  type Stats,
} from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { flagOption, type CommandContext } from "./context.js";
import { type CliError, usageError } from "./errors.js";

/**
 * #998 PR 2 AC2, Decision 53: zero-config local CLI persistence in `.agboss/cli.sqlite` for default
 * in-memory applications, disableable via `--ephemeral`. Refuses symbolic links or non-regular files
 * at `.agboss` or `cli.sqlite*` so a cloned repository cannot redirect writes outside the project.
 */

export const CLI_STATE_FOLDER = ".agboss";
export const CLI_SQLITE_FILENAME = "cli.sqlite";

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

const NO_UID = -1;

const stateLinkError = (command: string, shown: string, reason: string): CliError =>
  usageError(command, "run.state-link", `${shown} ${reason}: refusing to open local CLI state`, {
    hint: "remove the symbolic link (or non-regular path) under .agboss/, or pass --ephemeral",
  });

const stateUnsafeError = (command: string, shown: string, reason: string): CliError =>
  usageError(command, "run.state-unsafe", `${shown} ${reason}: refusing to open local CLI state`, {
    hint: "make the project folder yours and not world-writable (chmod o-w), and .agboss/ and cli.sqlite yours alone (chmod go-w, chown to the current user), or pass --ephemeral",
  });

/** Whether `dir` exists and is owned by `uid` (`NO_UID`: a system without user ids owns everything). */
const isOwnedBy = (dir: string, uid: number): boolean =>
  uid === NO_UID || lstatSync(dir).uid === uid;

/**
 * The folder `.agboss/cli.sqlite` lives under: the nearest ancestor of `cwd` whose `package.json`
 * declares `"agboss"`, else `resolve(cwd)`. The walk never goes above `home` (when `cwd` is outside it, it
 * stays at `cwd`) and stops at the first folder `uid` does not own: a `package.json` of a parent the user
 * does not own is never trusted.
 */
export function cliStateRootOf(
  cwd: string,
  home: string = homedir(),
  uid: number = userInfo().uid,
): string {
  const start = resolve(cwd);
  const homeDir = resolve(home);
  const ceiling = start.startsWith(`${homeDir}${sep}`) ? homeDir : start;
  for (let dir = start; ;) {
    if (!isOwnedBy(dir, uid)) break;
    if (hasAgbossField(join(dir, "package.json"))) return dir;
    if (dir === ceiling) break;
    dir = dirname(dir);
  }
  return start;
}

/**
 * Whether an opened entry is `uid`'s (the current user's; `NO_UID` where there are no user ids) and writable
 * by nobody else (for the project root: by nobody outside its group): `fstat` of its descriptor, so what was
 * checked is what is opened.
 */
export function assertOwnedPrivate(
  command: string,
  shown: string,
  fd: number,
  uid: number = userInfo().uid,
  isRoot = false,
): Stats {
  const stat = fstatSync(fd);
  if (uid !== NO_UID && stat.uid !== uid) {
    throw stateUnsafeError(command, shown, "is owned by another user");
  }
  // the project root may be group-writable (umask 002); `.agboss` and its files may not
  if (isRoot && (stat.mode & 0o002) !== 0) {
    throw stateUnsafeError(command, shown, "is writable by others");
  }
  if (!isRoot && (stat.mode & 0o022) !== 0) {
    throw stateUnsafeError(command, shown, "is writable by its group or by others");
  }
  return stat;
}

/** What identifies an entry on its disk: the same `dev` and `ino` is the same object. */
export interface Identity {
  readonly dev: number;
  readonly ino: number;
}

const identityOf = (stat: Stats): Identity => ({ dev: stat.dev, ino: stat.ino });
export const isSame = (a: Identity, b: Identity): boolean => a.dev === b.dev && a.ino === b.ino;

const DIR_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY;

/**
 * An existing entry: no link and of the right kind by `lstat`, then opened without following links and
 * checked on the descriptor (`fstat`); its identity is the descriptor's.
 */
function checkedEntry(
  command: string,
  shown: string,
  path: string,
  flags: number,
  afterLstat: (path: string) => void,
  isRoot = false,
): Identity {
  const stat = lstatSync(path);
  afterLstat(path);
  if (stat.isSymbolicLink()) throw stateLinkError(command, shown, "is a symbolic link");
  const isDir = (flags & constants.O_DIRECTORY) !== 0;
  if (isDir && !stat.isDirectory()) throw stateLinkError(command, shown, "is not a directory");
  if (!isDir && !stat.isFile()) throw stateLinkError(command, shown, "is not a regular file");
  let fd: number;
  try {
    fd = openSync(path, flags | constants.O_NOFOLLOW);
  } catch {
    throw stateLinkError(command, shown, "cannot be opened safely (a link, or not readable)");
  }
  try {
    const checked = identityOf(assertOwnedPrivate(command, shown, fd, userInfo().uid, isRoot));
    if (!isSame(checked, identityOf(stat))) {
      throw stateLinkError(command, shown, "was replaced while it was checked");
    }
    return checked;
  } finally {
    closeSync(fd);
  }
}

/** The local CLI state of one `run` / `chat`: where it is, and the checks around its use. */
export interface CliState {
  /** The `cli.sqlite` path the application's database is opened on. */
  readonly path: string;
  /** Creates `cli.sqlite` (0600, `O_EXCL`, no links) when missing: called once the CLI store is used. */
  readonly prepare: () => void;
  /** Compares what is on disk with what was checked (`lstat` against the checked descriptors); fails closed. */
  readonly verify: () => void;
}

/** One `cli.sqlite*` file after use: unchanged since it was checked, or checked now when it is new. */
function verifyFile(
  command: string,
  shown: string,
  isDatabase: boolean,
  now: Stats | undefined,
  was: Identity | undefined,
  checkNew: () => void,
): void {
  if (now === undefined) {
    if (isDatabase && was !== undefined) {
      throw stateLinkError(command, shown, "vanished while it was in use");
    }
    return;
  }
  if (was === undefined) checkNew();
  else if (!isSame(was, identityOf(now))) {
    throw stateLinkError(command, shown, "was replaced while it was in use");
  }
}

const SIDE_FILES = ["-wal", "-shm", "-journal"] as const;

/**
 * The `.agboss/cli.sqlite` state for `run` / `chat`, or `undefined` when `--ephemeral` is set. Checks the
 * project root and `.agboss` (the user's, private, no link; `.agboss` is created 0700 when missing) and each
 * `cli.sqlite*` that exists; `prepare` creates the database file when the CLI store is used, and `verify`
 * (after the application opened it, and again after the run) refuses a path whose `dev` / `ino` changed.
 * `afterLstat` is a test's hook between the `lstat` and the open of each entry.
 */
export function cliStateOf(
  context: CommandContext,
  afterLstat: (path: string) => void = () => undefined,
): CliState | undefined {
  if (flagOption(context.values, "ephemeral")) return undefined;
  const { command } = context;
  const root = cliStateRootOf(context.io.cwd, context.io.env.HOME);
  const stateDir = join(root, CLI_STATE_FOLDER);
  const dbFile = join(stateDir, CLI_SQLITE_FILENAME);
  checkedEntry(command, ".", root, DIR_FLAGS, afterLstat, true);
  if (lstatSync(stateDir, { throwIfNoEntry: false }) === undefined) {
    mkdirSync(stateDir, { mode: 0o700 });
  }
  const dirId = checkedEntry(command, CLI_STATE_FOLDER, stateDir, DIR_FLAGS, afterLstat);
  const known = new Map<string, Identity>();
  const shownOf = (suffix: string): string => `${CLI_STATE_FOLDER}/${CLI_SQLITE_FILENAME}${suffix}`;
  const check = (suffix: string): void => {
    const file = `${dbFile}${suffix}`;
    if (lstatSync(file, { throwIfNoEntry: false }) === undefined) return;
    known.set(suffix, checkedEntry(command, shownOf(suffix), file, constants.O_RDONLY, afterLstat));
  };
  for (const suffix of ["", ...SIDE_FILES]) check(suffix);
  return {
    path: dbFile,
    prepare: () => {
      if (known.has("")) return;
      const fd = openSync(
        dbFile,
        constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
        0o600,
      );
      closeSync(fd);
      check("");
    },
    verify: () => {
      const nowDir = lstatSync(stateDir, { throwIfNoEntry: false });
      if (nowDir === undefined || !isSame(identityOf(nowDir), dirId)) {
        throw stateLinkError(command, CLI_STATE_FOLDER, "was replaced while it was in use");
      }
      for (const suffix of ["", ...SIDE_FILES]) {
        const file = `${dbFile}${suffix}`;
        const now = lstatSync(file, { throwIfNoEntry: false });
        verifyFile(command, shownOf(suffix), suffix === "", now, known.get(suffix), () => {
          check(suffix);
        });
      }
    },
  };
}

/** The `.agboss/cli.sqlite` path for `run` / `chat`, or `undefined` when `--ephemeral` is set. */
export function cliSqlitePathOf(context: CommandContext): string | undefined {
  return cliStateOf(context)?.path;
}
