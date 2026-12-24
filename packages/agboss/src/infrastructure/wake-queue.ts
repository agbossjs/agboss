import type { AnsweredRoot } from "./root-wakes.js";

/**
 * The trees an instance was told have an answer (#1614), one entry each: it waits for its moment, is ready to be looked at, or is
 * looked at now. Their number is bounded: past it a tree is left to the recovery sweep, which reads every running record.
 */

/** How many waiting trees are kept at most, those at work not counted: about 1 MB of ids at the longest, and more than a pool starts between two sweeps. */
export const MAX_WAKES = 1000;

/** Of how many of the oldest ready trees the next one is drawn: far enough apart for a pool, near enough to stay in order. */
export const DRAWN_FROM = 64;

export interface WakeEntry {
  readonly root: AnsweredRoot;
  /** Counts its changes of state: a wait that ends after one is over. */
  turn: number;
  isAtWork: boolean;
  isReady: boolean;
  /** Told of again while it was looked at. */
  isAskedAgain: boolean;
  /** Its lease was held once already. */
  isLastLook: boolean;
}

const keyOf = ({ tenantId, rootExecutionId }: AnsweredRoot): string =>
  JSON.stringify([tenantId, rootExecutionId]);

export class WakeQueue {
  readonly #entries = new Map<string, WakeEntry>();
  /** Ready trees whose answer was recorded here: nobody else was asked first, so they are taken in order. */
  readonly #own: WakeEntry[] = [];
  /** Ready trees every worker was told of. */
  readonly #told: WakeEntry[] = [];

  #atWork = 0;

  constructor(private readonly random: () => number) {}

  /** The tree is ready now, one that waits for its moment included. */
  wake(root: AnsweredRoot): void {
    const entry = this.#askedOf(root) ?? this.#added(root);
    if (entry !== undefined && !entry.isAtWork) this.#readied(entry, this.#own);
  }

  /** The new tree, whose moment the caller sets; `undefined`: it is known already, or there are too many. */
  hear(root: AnsweredRoot): WakeEntry | undefined {
    return this.#askedOf(root) === undefined ? this.#added(root) : undefined;
  }

  hasReady(): boolean {
    return this.#own.length + this.#told.length > 0;
  }

  /** The next tree to look at, at work from now on. */
  next(): WakeEntry | undefined {
    const drawn = Math.floor(this.random() * Math.min(this.#told.length, DRAWN_FROM));
    const entry = this.#own.shift() ?? this.#told.splice(drawn, 1)[0];
    if (entry === undefined) return undefined;
    entry.turn += 1;
    entry.isReady = false;
    entry.isAtWork = true;
    this.#atWork += 1;
    entry.isAskedAgain = false;
    return entry;
  }

  /** Ready once more, beside the trees every worker knows. */
  ready(entry: WakeEntry): void {
    this.#readied(entry, this.#told);
  }

  /** Ready at once for another answer, as if it was told of for the first time. */
  again(entry: WakeEntry): void {
    entry.isLastLook = false;
    this.#readied(entry, this.#told);
  }

  /** Not at work, and not ready before the caller says so: its next look is its last. */
  rest(entry: WakeEntry): void {
    this.#left(entry);
    entry.isLastLook = true;
  }

  over(entry: WakeEntry): void {
    this.#left(entry);
    this.#entries.delete(keyOf(entry.root));
  }

  #left(entry: WakeEntry): void {
    if (entry.isAtWork) this.#atWork -= 1;
    entry.isAtWork = false;
  }

  /** The tree when it is known: its new answer has all its looks before it. */
  #askedOf(root: AnsweredRoot): WakeEntry | undefined {
    const entry = this.#entries.get(keyOf(root));
    if (entry === undefined) return undefined;
    entry.isLastLook = false;
    entry.isAskedAgain = entry.isAtWork;
    return entry;
  }

  #added(root: AnsweredRoot): WakeEntry | undefined {
    if (this.#entries.size - this.#atWork >= MAX_WAKES) return undefined;
    const states = { isAtWork: false, isReady: false, isAskedAgain: false, isLastLook: false };
    const entry: WakeEntry = { root, turn: 0, ...states };
    this.#entries.set(keyOf(root), entry);
    return entry;
  }

  #readied(entry: WakeEntry, list: WakeEntry[]): void {
    if (entry.isReady) return;
    entry.turn += 1;
    this.#left(entry);
    entry.isReady = true;
    list.push(entry);
  }
}
