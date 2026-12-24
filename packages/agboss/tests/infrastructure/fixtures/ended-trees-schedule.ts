/**
 * The schedule of one seed of the search over ended trees (#1689): its random numbers, its own time, and the gate every store
 * call waits at until the schedule lets it — or the process it belongs to — go on.
 */
import type { VirtualClock } from "../../../src/testing/clock.js";

/** Lets the calls that may go on reach their next store call. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

export class Schedule {
  /** How many waiting calls belong to a process that died there. */
  crashes = 0;
  /** What happened, for a failure's message. */
  readonly log: string[] = [];
  /** What went wrong. */
  readonly problems: string[] = [];
  readonly #waiting: { readonly go: () => void; readonly isCrashable: boolean }[] = [];
  readonly #running = new Set<Promise<unknown>>();
  // above 0 every call goes through (the harness's own reads); a count: such reads overlap
  #open = 0;
  #state: number;
  #offset = 0;

  constructor(
    seed: number,
    readonly clock: VirtualClock,
  ) {
    this.#state = seed >>> 0;
    // time moves without waiting for the calls the schedule holds: the virtual clock's own advance would
    const now = clock.now.bind(clock);
    clock.now = () => new Date(now().getTime() + this.#offset);
  }

  /** The next random number of the seed (mulberry32). */
  random(): number {
    this.#state = (this.#state + 0x6d2b79f5) >>> 0;
    let mixed = this.#state;
    mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  }

  pick<T>(first: T, ...others: readonly T[]): T {
    return [first, ...others][Math.floor(this.random() * (others.length + 1))] ?? first;
  }

  advance(by: number): void {
    this.#offset += by;
  }

  /** Waits for the schedule; a crashable wait may never end: its process died there. */
  gate(isCrashable: boolean): Promise<void> {
    if (this.#open > 0) return Promise.resolve();
    return new Promise((go) => this.#waiting.push({ go, isCrashable }));
  }

  /** `store` with every call waiting for the schedule first. */
  gated<T extends object>(store: T, isCrashable = false): T {
    return new Proxy(store, {
      get: (target, name): unknown => {
        const member: unknown = Reflect.get(target, name);
        if (typeof member !== "function") return member;
        return async (...args: unknown[]): Promise<unknown> => {
          await this.gate(isCrashable);
          return Reflect.apply(member, target, args);
        };
      },
    });
  }

  /** The harness's own read or write: no call waits meanwhile. */
  async atOnce<T>(work: () => Promise<T>): Promise<T> {
    this.#open += 1;
    try {
      return await work();
    } finally {
      this.#open -= 1;
    }
  }

  /** Starts `work` beside the others; an error that is no refusal is a problem. */
  start(work: Promise<unknown>): void {
    const done = work
      .catch((error: unknown) => {
        const text = error instanceof Error ? `${error.name} ${error.message}` : String(error);
        if (!/Erasure|Erased|Fenced|Job/u.test(text)) this.problems.push(`unexpected: ${text}`);
      })
      .finally(() => this.#running.delete(done));
    this.#running.add(done);
  }

  /** Lets up to four waiting calls go on, in a random order. */
  async step(): Promise<void> {
    for (let count = 0; count < 4 && this.#waiting.length > 0; count += 1) {
      const [next] = this.#waiting.splice(Math.floor(this.random() * this.#waiting.length), 1);
      if (next?.isCrashable === true && this.random() < 0.02) this.crashes += 1;
      else next?.go();
      await settle();
    }
  }

  /** Lets everything run to its end; from here on nothing waits. */
  async quiet(): Promise<void> {
    this.#open += 1;
    for (let round = 0; round < 200 && this.#running.size > 0; round += 1) {
      for (const { go } of this.#waiting.splice(0)) go();
      await settle();
    }
  }
}
