import { z } from "zod";
import { ms, type Milliseconds } from "../../units/index.js";
import { systemClock } from "../clock.js";
import type { ChildExecutionQueueWatch } from "../child-queue-results.js";
import { ExecutionRecordStatus } from "../execution-record.repository.js";
import type { SqliteConnection } from "./sqlite-connection.js";
import { outsideSqliteOperation } from "./sqlite-served.js";

/**
 * How often a SQLite queue's watch looks at the file (#1555): one read of `PRAGMA data_version`, a
 * counter SQLite keeps per connection that moves when another connection — another process, or
 * another connection of this one — commits. An idle file costs one such read per period and nothing
 * else; a child queued in another process is seen within one period, against the claimers' 30 s sweep.
 */
export const QUEUE_WATCH_EVERY: Milliseconds = ms(100);

/** The one row `PRAGMA data_version` answers. */
const Version = z.object({ data_version: z.number() });

/** How the watch waits between two looks: `Clock.sleep`'s shape, resolving at once when `signal` aborts. */
export type WatchSleep = (delay: Milliseconds, signal: AbortSignal) => Promise<void>;

/** The watch of a database that has one connection: nobody to wake it, nothing to poll, closed at once. */
const NO_WATCH: ChildExecutionQueueWatch = { close: () => Promise.resolve() };

/**
 * The wait between two looks by default: the host's own clock, as the lock wait's (`whileBusy`) —
 * another process commits in real time, so a framework clock a test drives by hand has no say in when
 * it is noticed.
 */
const hostSleep: WatchSleep = (delay, signal) => systemClock.sleep(delay, signal);

/**
 * The wake-up of a SQLite file's child queue (#1555, `ChildExecutionQueueRepository.watchQueued`):
 * the instances of one machine share one file, and a child queued — or queued again, a release of a
 * claim — by another process reaches no listener of this one. The watch polls `PRAGMA data_version`:
 * when it moved since the last look and a `queued` row exists, `onQueued` is called. It is a
 * **hint** with the contract's guarantees:
 *
 * - nothing is lost: the version is read *before* the queue, and is remembered only after the queue
 *   was read, so a commit after the read moves the version again at the next look, and a look that
 *   failed is made again — a child is woken for at least once after the commit that queued it, and a
 *   wake-up missed anyway (the process was stopped, the file locked) leaves the child `Queued` for
 *   the claimers' sweep;
 * - it never loops: every look is one `sleep(every)` after the last, and it is unref'd — a watch
 *   does not keep the process alive;
 * - it changes nothing and decides nothing: a spurious wake-up costs the woken claimer one atomic
 *   claim that finds nothing.
 *
 * The first reading is made when the watch opens, before the claimers' first look, so a commit in
 * between is seen by the look or by the watch, never by neither.
 */
export class SqliteQueueWatch implements ChildExecutionQueueWatch {
  readonly #closed = new AbortController();
  readonly #loop: Promise<void>;
  #seen: number;

  /**
   * Opens the watch: reads the file's version now — so it is made inside a served group, a gated
   * method of the store — and looks at it every `every` after.
   */
  constructor(
    private readonly connection: SqliteConnection,
    private readonly onQueued: () => void,
    private readonly every: Milliseconds = QUEUE_WATCH_EVERY,
    private readonly sleep: WatchSleep = hostSleep,
    private readonly table:
      "child_execution_queue" | "root_execution_queue" = "child_execution_queue",
  ) {
    this.#seen = this.#versionNow();
    // opened inside a gated method, it is not that method's continuation: its wake-ups run outside it
    this.#loop = outsideSqliteOperation(() => this.#run());
  }

  async close(): Promise<void> {
    this.#closed.abort();
    await this.#loop;
  }

  async #run(): Promise<void> {
    while (!this.#isClosed() && this.connection.database.isOpen) {
      await this.sleep(this.every, this.#closed.signal);
      if (this.#isClosed()) return;
      try {
        if (await this.connection.serve(() => this.#moved())) this.onQueued();
      } catch {
        // a look that fails (the file locked for longer than the wait, a closing connection) wakes
        // nobody and remembers nothing: the next look reads again, and the sweep claims meanwhile
      }
    }
  }

  /** Whether `close` was called: read afresh, a wait may have ended by it. */
  #isClosed(): boolean {
    return this.#closed.signal.aborted;
  }

  /** The version of the file as this connection sees it now. */
  #versionNow(): number {
    return Version.parse(this.connection.database.prepare("PRAGMA data_version").get())
      .data_version;
  }

  /** Whether the file changed since the last look and a child waits in the queue. */
  #moved(): boolean {
    const version = this.#versionNow();
    if (version === this.#seen) return false;
    const isQueued =
      this.connection.database
        .prepare(`SELECT 1 FROM ${this.table} WHERE status = ? LIMIT 1`)
        .get(ExecutionRecordStatus.Queued) !== undefined;
    // remembered only once the queue was read: a failed read is made again at the next look
    this.#seen = version;
    return isQueued;
  }
}

/**
 * The watch `watchQueued` answers: `onQueued` is woken by other connections' commits (an in-memory
 * database has one connection and nobody to wake it: no poll). Called inside a served group.
 */
export const openedWatch = (
  connection: SqliteConnection,
  onQueued: () => void,
  table?: ConstructorParameters<typeof SqliteQueueWatch>[4],
): ChildExecutionQueueWatch =>
  connection.path === ":memory:"
    ? NO_WATCH
    : new SqliteQueueWatch(connection, onQueued, QUEUE_WATCH_EVERY, hostSleep, table);
