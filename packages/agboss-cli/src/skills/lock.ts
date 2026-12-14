import {
  lstatSync,
  lutimesSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { TEMP_PREFIX } from "./status.js";
import {
  clearEmpty,
  dropOwner,
  isAlive,
  isReused,
  isStale,
  REUSE_CHECK_MS,
  newOwner,
  OWNER_PREFIX,
  readHolder,
  SKEW_MS,
  sweepStray,
  type Holder,
  type LockOwner,
} from "./lock-owner.js";
import { ageOf, unlinkEntry } from "./lock-files.js";
import { observedMs, renewOwner } from "./lock-watch.js";
import { realClock, type LockClock } from "./lock-clock.js";

/**
 * The lock that serialises the skills syncs of one project (#983 D3, #1013): a `dev` pass beside
 * `npm install` run the same sync, and two of them swapping the folder at once make the loser fail
 * on a state that ends up correct. The lock is `.agents/.agboss-skills-lock/` holding the owner's
 * file (`lock-owner.ts`). It is made complete beside it and renamed into place: a rename onto a
 * folder that has an owner fails, so exactly one waiter wins and a lock is never without its
 * owner. Its name starts with the temporary folders' prefix, so `.gitignore`'s
 * `.agents/.agboss-skills-*` covers it.
 *
 * A live holder keeps its lock however long it takes; only a dead one (its pid is gone on this
 * host) is taken over, at once. A lock from another host, or with an unreadable owner, ages out
 * after `staleMs`, counted from when this waiter first saw it if its time lies a minute or more in
 * the future (#1105). A holder releases only a lock that is still its own, and Ctrl-C releases it.
 */

/** The lock folder's name, in `.agents/`. */
export const LOCK_NAME = `${TEMP_PREFIX}lock`;

/** How long a waiting sync tries, and how old a lock of an unknown owner must be to be stale. */
export interface LockOptions {
  readonly waitMs: number;
  readonly staleMs: number;
  /** The clocks; a test's fake one lets the real defaults run without waiting (#1235). */
  readonly clock?: LockClock;
}

export const DEFAULT_LOCK: LockOptions = { waitMs: 12_000, staleMs: 10 * 60_000 };

const POLL_MS = 25;

/**
 * How long one wait keeps `ps`'s answer on a holder's start (#1635). `ps -o etime=` counts whole
 * seconds, so asking at every 25 ms poll learned nothing new and spawned a process 480 times a wait
 * — two thousand synchronous spawns in a test of a few checks, half a minute of a held event loop on
 * a loaded CI runner. Whether the pid is alive is still asked at every poll: a holder that dies is
 * taken at once as before; a pid reused within the second is seen at the next ask.
 */
const REUSE_RECHECK_MS = 1_000;

/** Whether a live pid on this host is no longer the holder's process (`isReused`). */
type ReuseCheck = (owner: LockOwner) => boolean;

/** `isReused` for one wait: `ps` is asked about one holder at most once per `REUSE_RECHECK_MS` of the monotonic clock. */
function reuseCheckOf(clock: LockClock): ReuseCheck {
  const asked = new Map<string, { readonly atMs: number; readonly reused: boolean }>();
  return (owner) => {
    const key = `${String(owner.pid)}:${String(owner.procStart)}`;
    const now = clock.mono();
    const last = asked.get(key);
    if (last !== undefined && now - last.atMs < REUSE_RECHECK_MS) return last.reused;
    const reused = isReused(owner);
    asked.set(key, { atMs: now, reused });
    return reused;
  };
}

/** The errors of a rename onto a folder that is someone's (POSIX and Windows spell it differently). */
const HELD = new Set(["ENOTEMPTY", "EEXIST", "EPERM"]);

/** Makes the lock with `owner`; false when someone holds it. Other errors are thrown. */
function tryMake(agents: string, lock: string, owner: LockOwner): boolean {
  const fresh = join(agents, `${LOCK_NAME}-new-${randomBytes(4).toString("hex")}`);
  mkdirSync(fresh);
  try {
    writeFileSync(join(fresh, `${OWNER_PREFIX}${owner.token}`), JSON.stringify(owner));
    renameSync(fresh, lock);
    return true;
  } catch (error) {
    rmSync(fresh, { recursive: true, force: true });
    if (error instanceof Error && "code" in error && HELD.has(String(error.code))) return false;
    throw error;
  }
}

/**
 * Takes a dead holder's lock away (at most one waiter's `unlink` wins); a live one is left. The
 * winner also sweeps what else the folder holds (a `.DS_Store`, a 0.1.0 `owner`): the holder just
 * proved abandoned, and dropping its file refreshed the folder's mtime, so judging the rest by age
 * would wait `staleMs` again (#1106). While any entry stands no new lock can be renamed in, and a
 * sweep never removes an `owner-` file, so a lock made meanwhile is safe.
 */
function clearIfStale(lock: string, staleMs: number, clock: LockClock, reused: ReuseCheck): void {
  const seen = readHolder(lock, clock.wall());
  if (seen === undefined) return;
  if (seen.isLinked === true && seen.token !== undefined) {
    // the owner entry is a link, not a file: not followed, removed itself; the lock is unknown
    // from here and ages out by the folder's age (the removal made it new), as an empty one does
    unlinkEntry(join(lock, `${OWNER_PREFIX}${seen.token}`));
    return;
  }
  const holder = withObserved(lock, seen, clock, reused);
  if (holder.token === undefined) {
    clearEmpty(lock);
    if (holder.ageMs > staleMs) sweepStray(lock);
  } else if (isStale(holder, staleMs) && dropOwner(lock, holder.token)) sweepStray(lock);
}

/**
 * A lock whose age on disk cannot be trusted is not judged by it (#1105): its age is how long this
 * waiter has watched it unchanged. A live pid on this host whose start time fits is never judged
 * by time. One whose start does not fit (a reused pid, or a clock stepped under a holder) is
 * unknown, not dead: only the watch can take it, and a holder that refreshes its owner file
 * restarts it. A lock dated in the future is watched the same way; a dead pid is taken at once.
 */
function withObserved(lock: string, holder: Holder, clock: LockClock, reused: ReuseCheck): Holder {
  const { owner } = holder;
  if (owner?.host === hostname() && isAlive(owner.pid)) {
    if (holder.ageMs <= REUSE_CHECK_MS || !reused(owner)) return holder;
    return { ...holder, isUnknown: true, ageMs: observedMs(lock, holder.token, clock) };
  }
  if (!holder.isFuture) return holder;
  return { ...holder, ageMs: Math.max(holder.ageMs, observedMs(lock, holder.token, clock)) };
}

/**
 * The `-new-` folders of a crash between the lock's `mkdir` and its rename, once they are stale. One
 * dated more than a clock skew ahead (a holder killed while its clock ran ahead, #1258) is not aged
 * by that date, as a lock is not (#1105): it is dated now, on first sight, and then ages out like any
 * other, `staleMs` of this clock later.
 */
function sweepCrashed(agents: string, staleMs: number, now: number): void {
  for (const name of readdirSync(agents)) {
    if (!name.startsWith(`${LOCK_NAME}-new-`)) continue;
    const path = join(agents, name);
    try {
      const age = ageOf(path, now);
      if (age === undefined) continue;
      const stamp = new Date(Math.round(now));
      if (age < -SKEW_MS) lutimesSync(path, stamp, stamp);
      else if (age > staleMs) rmSync(path, { recursive: true, force: true });
    } catch {
      // gone meanwhile: nothing to sweep
    }
  }
}

/** The lock folder is never a link (a cloned project can ship one): nothing is written through it. */
function refuseLinkedLock(lock: string): void {
  if (lstatSync(lock, { throwIfNoEntry: false })?.isSymbolicLink() === true)
    throw new Error(
      `${lock} is a link — the skills sync lock is not taken through it; remove it and run npx agboss skills sync`,
    );
}

const SIGNALS = ["SIGINT", "SIGTERM"] as const;

/**
 * Listeners for Ctrl-C while the lock is held. The sync is synchronous, so a signal is handled
 * after it: the lock is released by then, and the process dies of the signal as it would have. The
 * listeners stay for two ticks, so a signal that came in during the work still finds them.
 */
function guardSignals(): () => void {
  const hooks = SIGNALS.map((signal) => {
    const hook = (): void => {
      for (const [name, one] of hooks) process.removeListener(name, one);
      if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
    };
    process.on(signal, hook);
    return [signal, hook] as const;
  });
  return () => {
    setImmediate(() => {
      setImmediate(() => {
        for (const [name, hook] of hooks) process.removeListener(name, hook);
      });
    });
  };
}

/**
 * Runs `work` holding the project's sync lock (it calls `renew` between its steps: a long sync shows it is alive); undefined when the lock stayed with a live holder
 * for `waitMs`. `.agents/` is made when it is not there.
 */
export function withSyncLock<T>(
  root: string,
  work: (renew: () => void) => T,
  options: LockOptions = DEFAULT_LOCK,
): { readonly value: T } | undefined {
  const agents = join(root, ".agents");
  mkdirSync(agents, { recursive: true });
  const lock = join(agents, LOCK_NAME);
  const owner = newOwner();
  const clock = options.clock ?? realClock;
  const until = clock.mono() + options.waitMs;
  const reused = reuseCheckOf(clock);
  refuseLinkedLock(lock);
  while (!tryMake(agents, lock, owner)) {
    refuseLinkedLock(lock);
    clearIfStale(lock, options.staleMs, clock, reused);
    if (clock.mono() >= until) return undefined;
    clock.sleep(POLL_MS);
  }
  const unguard = guardSignals();
  try {
    sweepCrashed(agents, options.staleMs, clock.wall());
    return {
      value: work(() => {
        renewOwner(lock, owner.token);
      }),
    };
  } finally {
    dropOwner(lock, owner.token);
    unguard();
  }
}
