import { McpError } from "../../core/error-families/remote-errors.js";
import { systemClock, type Clock } from "../../infrastructure/clock.js";
import { untilAborted } from "../../models/calls/per-attempt.js";
import { minutes } from "../../units/index.js";

/** The most sessions kept of one server beside the application's own: a tenant more ends the one idle longest, or waits. */
export const MAX_POOLED_SESSIONS = 100;

/** How long a session is kept with no call in it: well within an AGBoss listener's own 30 minutes. */
const IDLE_TIMEOUT = minutes(5);

/** What the pool does with a session. */
interface Pooled {
  /** Ends it on the server too: no call works in it. */
  readonly end: () => Promise<void>;
  /** Closes it here only: ending it would cancel what its calls still run on the server. */
  readonly close: () => Promise<void>;
}

interface Entry<S> {
  readonly session: S;
  calls: number;
  /** Stops the idle clock. */
  release: () => void;
}

/**
 * The sessions of one MCP server by whom they are opened for (#1609): an AGBoss listener ties a session to the identity that
 * opened it, so the calls of one tenant never go in the session of another.
 */
export class SessionPool<S extends Pooled> {
  /** The longest unused first: an entry moves to the end when its last call ends. */
  readonly #entries = new Map<string, Entry<S>>();
  #waiting: (() => void)[] = [];
  #isClosed = false;

  constructor(
    private readonly make: (key: string) => S,
    private readonly clock: Clock = systemClock,
  ) {}

  /** `work` in the session of `key`; waits for room until `signal` aborts when every session is at work. */
  async using<T>(key: string, signal: AbortSignal, work: (session: S) => Promise<T>): Promise<T> {
    let entry = this.#entryOf(key);
    while (entry === undefined) {
      const freed = new Promise<void>((resolve) => this.#waiting.push(resolve));
      await untilAborted(freed, signal);
      entry = this.#entryOf(key);
    }
    entry.calls += 1;
    entry.release();
    try {
      return await work(entry.session);
    } finally {
      entry.calls -= 1;
      if (entry.calls === 0) this.#rested(key, entry);
    }
  }

  async close(): Promise<void> {
    this.#isClosed = true;
    const entries = [...this.#entries.values()];
    this.#entries.clear();
    this.#wake();
    await Promise.all(
      entries.map(({ calls, release, session }) => {
        release();
        return calls === 0 ? session.end() : session.close();
      }),
    );
  }

  /** The entry of `key`, made when there is room; `undefined`: every session is at work. */
  #entryOf(key: string): Entry<S> | undefined {
    if (this.#isClosed) throw new McpError.Unavailable({ isNotExecuted: true });
    const known = this.#entries.get(key);
    if (known !== undefined) return known;
    if (this.#entries.size >= MAX_POOLED_SESSIONS) {
      const idle = [...this.#entries].find(([, { calls }]) => calls === 0);
      if (idle === undefined) return undefined;
      this.#end(...idle);
    }
    const made: Entry<S> = { session: this.make(key), calls: 0, release: () => undefined };
    this.#entries.set(key, made);
    return made;
  }

  /** The last call of a session ended: its idle clock starts, and a call that waits for room may take its place. */
  #rested(key: string, entry: Entry<S>): void {
    if (this.#isClosed) return;
    this.#entries.delete(key);
    this.#entries.set(key, entry);
    const released = new AbortController();
    entry.release = () => {
      released.abort();
    };
    void this.clock.sleep(IDLE_TIMEOUT, released.signal).then(() => {
      if (!released.signal.aborted) this.#end(key, entry);
    });
    this.#wake();
  }

  #end(key: string, entry: Entry<S>): void {
    entry.release();
    this.#entries.delete(key);
    void entry.session.end();
  }

  #wake(): void {
    for (const wake of this.#waiting.splice(0)) wake();
  }
}
