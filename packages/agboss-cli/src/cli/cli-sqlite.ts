import {
  closeSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  type Stats,
} from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { areStoragesRead } from "@agboss/core/internal";
import { flagOption, type CommandContext } from "./context.js";
import {
  checkedEntry,
  DIR_FLAGS,
  identityOf,
  isSame,
  NO_UID,
  stateLinkError,
  type HeldEntry,
  type Identity,
} from "./cli-sqlite-entry.js";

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

/** The local CLI state of one `run` / `chat`: where it is, and the checks around its use. */
export interface CliState {
  /** The `cli.sqlite` path the application's database is opened on. */
  readonly path: string;
  /** Creates `cli.sqlite` (0600, `O_EXCL`, no links) when missing: called once the CLI store is used. */
  readonly prepare: () => void;
  /** Compares what is on disk with what was checked (`lstat` against the checked descriptors); fails closed. */
  readonly verify: () => void;
  /** Closes the descriptors held open since the check (they keep the checked inodes from being reused). */
  readonly release: () => void;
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

/** The descriptors of the checked entries, kept open by key so their inodes cannot be reused. */
class HeldEntries {
  private readonly held = new Map<string, HeldEntry>();

  has(key: string): boolean {
    return this.held.has(key);
  }

  identityOf(key: string): Identity | undefined {
    return this.held.get(key)?.identity;
  }

  hold(key: string, entry: HeldEntry): void {
    this.held.set(key, entry);
  }

  release(): void {
    for (const entry of this.held.values()) closeSync(entry.fd);
    this.held.clear();
  }
}

/**
 * The `.agboss/cli.sqlite` state for `run` / `chat`, or `undefined` when `--ephemeral` is set. Checks the
 * project root and `.agboss` (the user's, private, no link; `.agboss` is created 0700 when missing) and each
 * `cli.sqlite*` that exists; `prepare` creates the database file when the CLI store is used, and `verify`
 * (after the application opened it, and again after the run) refuses a path whose `dev` / `ino` changed.
 * The checked descriptors stay open until `release`, so a swapped path cannot get the old inode number back.
 * `afterOpen` is a test's hook between the open and the final `lstat` of each entry.
 */
export function cliStateOf(
  context: CommandContext,
  afterOpen: (path: string) => void = () => undefined,
): CliState | undefined {
  if (flagOption(context.values, "ephemeral")) return undefined;
  // a process that only reads makes no state (#1849): with none there, the stores are empty ones in memory
  if (areStoragesRead() && !existsSync(cliSqliteFileOf(context))) return undefined;
  const entries = new HeldEntries();
  try {
    return heldStateOf(context, entries, afterOpen);
  } catch (error) {
    entries.release();
    throw error;
  }
}

/** Where the state of a call is. */
const cliSqliteFileOf = ({ io }: CommandContext): string =>
  join(cliStateRootOf(io.cwd, io.env.HOME), CLI_STATE_FOLDER, CLI_SQLITE_FILENAME);

function heldStateOf(
  context: CommandContext,
  entries: HeldEntries,
  afterOpen: (path: string) => void,
): CliState {
  const { command } = context;
  const root = cliStateRootOf(context.io.cwd, context.io.env.HOME);
  const stateDir = join(root, CLI_STATE_FOLDER);
  const dbFile = join(stateDir, CLI_SQLITE_FILENAME);
  closeSync(checkedEntry(command, ".", root, DIR_FLAGS, afterOpen, true).fd);
  if (lstatSync(stateDir, { throwIfNoEntry: false }) === undefined) {
    mkdirSync(stateDir, { mode: 0o700 });
  }
  const stateEntry = checkedEntry(command, CLI_STATE_FOLDER, stateDir, DIR_FLAGS, afterOpen);
  entries.hold("/", stateEntry);
  const shownOf = (suffix: string): string => `${CLI_STATE_FOLDER}/${CLI_SQLITE_FILENAME}${suffix}`;
  const check = (suffix: string): void => {
    const file = `${dbFile}${suffix}`;
    if (lstatSync(file, { throwIfNoEntry: false }) === undefined) return;
    const flags = constants.O_RDONLY;
    entries.hold(suffix, checkedEntry(command, shownOf(suffix), file, flags, afterOpen));
  };
  for (const suffix of ["", ...SIDE_FILES]) check(suffix);
  return {
    path: dbFile,
    prepare: () => {
      if (entries.has("")) return;
      const flags =
        constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW;
      closeSync(openSync(dbFile, flags, 0o600));
      check("");
    },
    verify: () => {
      const nowDir = lstatSync(stateDir, { throwIfNoEntry: false });
      if (nowDir === undefined || !isSame(identityOf(nowDir), stateEntry.identity)) {
        throw stateLinkError(command, CLI_STATE_FOLDER, "was replaced while it was in use");
      }
      for (const suffix of ["", ...SIDE_FILES]) {
        const now = lstatSync(`${dbFile}${suffix}`, { throwIfNoEntry: false });
        const was = entries.identityOf(suffix);
        verifyFile(command, shownOf(suffix), suffix === "", now, was, () => {
          check(suffix);
        });
      }
    },
    release: () => {
      entries.release();
    },
  };
}

/** The `.agboss/cli.sqlite` path for `run` / `chat`, or `undefined` when `--ephemeral` is set. */
export function cliSqlitePathOf(context: CommandContext): string | undefined {
  const state = cliStateOf(context);
  state?.release();
  return state?.path;
}
