import { closeSync, constants, fstatSync, lstatSync, openSync, type Stats } from "node:fs";
import { userInfo } from "node:os";
import { type CliError, usageError } from "./errors.js";

/** The trust checks of one entry under the local CLI state (#998): owner, mode, kind, identity. */

export const NO_UID = -1;

export const stateLinkError = (command: string, shown: string, reason: string): CliError =>
  usageError(command, "run.state-link", `${shown} ${reason}: refusing to open local CLI state`, {
    hint: "remove the symbolic link (or non-regular path) under .agboss/, or pass --ephemeral",
  });

const stateUnsafeError = (command: string, shown: string, reason: string): CliError =>
  usageError(command, "run.state-unsafe", `${shown} ${reason}: refusing to open local CLI state`, {
    hint: "make the project folder yours and not world-writable (chmod o-w), and .agboss/ and cli.sqlite yours alone (chmod go-w, chown to the current user), or pass --ephemeral",
  });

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

export const identityOf = (stat: Stats): Identity => ({ dev: stat.dev, ino: stat.ino });
export const isSame = (a: Identity, b: Identity): boolean => a.dev === b.dev && a.ino === b.ino;

export const DIR_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY;

/** Why an `lstat` is no entry of the wanted kind (a directory or a regular file, never a link). */
function kindRefusalOf(stat: Stats, wantsDirectory: boolean): string | undefined {
  if (stat.isSymbolicLink()) return "is a symbolic link";
  if (wantsDirectory) return stat.isDirectory() ? undefined : "is not a directory";
  return stat.isFile() ? undefined : "is not a regular file";
}

/** A checked entry: its identity, and its descriptor, kept open so the inode cannot be reused. */
export interface HeldEntry {
  readonly identity: Identity;
  readonly fd: number;
}

/**
 * An existing entry: no link and of the right kind by `lstat`, then opened without following links and
 * checked on the descriptor (`fstat`); its identity is the descriptor's. The descriptor stays open (the
 * caller closes it): an inode that is open cannot be freed, so a path swapped for a new object (unlink and
 * create, which a filesystem such as ext4 or tmpfs may give the very same inode number) is still told
 * apart by the `lstat` of the path after the open. `afterOpen` is a test's hook for that window.
 */
export function checkedEntry(
  command: string,
  shown: string,
  path: string,
  flags: number,
  afterOpen: (path: string) => void,
  isRoot = false,
): HeldEntry {
  const refusal = kindRefusalOf(lstatSync(path), (flags & constants.O_DIRECTORY) !== 0);
  if (refusal !== undefined) throw stateLinkError(command, shown, refusal);
  let fd: number;
  try {
    fd = openSync(path, flags | constants.O_NOFOLLOW);
  } catch {
    throw stateLinkError(command, shown, "cannot be opened safely (a link, or not readable)");
  }
  try {
    const checked = identityOf(assertOwnedPrivate(command, shown, fd, userInfo().uid, isRoot));
    afterOpen(path);
    const now = lstatSync(path, { throwIfNoEntry: false });
    if (now === undefined || !isSame(checked, identityOf(now))) {
      throw stateLinkError(command, shown, "was replaced while it was checked");
    }
    return { identity: checked, fd };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}
