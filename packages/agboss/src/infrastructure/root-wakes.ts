import type { WakeAnswered } from "../app/answered-wake.js";
import type { Turn } from "../turns/index.js";
import { ms, seconds, type Milliseconds } from "../units/index.js";
import { waitOf, type Clock } from "./clock.js";
import {
  ExecutionRecordStatus,
  type ExecutionRecordRepository,
} from "./execution-record.repository.js";
import { WakeQueue, type WakeEntry } from "./wake-queue.js";

/**
 * The trees this instance is asked to continue now (#1614): `app.enqueueResume` recorded an answer here, or the store told of
 * one recorded elsewhere, and the instance also runs the recovery sweep, so the tree does not wait up to `SWEEP_EVERY` for its
 * next look. A tree is continued exactly as the sweep continues it: under its lease, within the free step slots, once.
 *
 * Every worker of a pool is told of every answer, so a look is made cheap and rare. Nothing is read while no step slot is free or
 * `atOnce` looks are at work; one tree has one wake-up, however often it is told of; a signal waits a random moment and the
 * trees are taken in no common order, so the workers of a pool do not all try the same one. A tree there is no room for is kept
 * and looked at when a recovery or a look here ends, never left behind while a slot is idle.
 */

/** The root of a tree with an answer nobody took yet. */
export interface AnsweredRoot {
  readonly tenantId: string;
  readonly rootExecutionId: string;
}

/**
 * How soon a tree whose lease was held is looked at once more: its holder may have been between its last look for answers and
 * the release of its lease. After that the tree is its holder's, or the sweep's. It is also how often the free step slots are
 * asked again while a tree waits for one: a step that is no recovery frees its slot without a word.
 */
export const WAKE_RECHECK = seconds(1);

/** The longest random wait before a tree the store told of is looked at: each worker of a pool draws its own. */
export const WAKE_SPREAD = ms(100);

/** The recovery of a record: the one just started, or the one that was at work already. */
export interface StartedRecovery {
  /** Resolves once the tree's lease is held and it moves, or with `done`. */
  readonly settled: Promise<void>;
  readonly done: Promise<void>;
  /** Whether the lease was taken here. */
  readonly isTaken: () => boolean;
  readonly isJoined: boolean;
}

export interface RootWakeSources {
  readonly records: Pick<ExecutionRecordRepository, "findByTenantIdAndRunId">;
  readonly clock: Pick<Clock, "sleep">;
  /** Aborted at the first step of the instance's stop. */
  readonly stopped: AbortSignal;
  /** Each workflow's wake of a `paused` root beside an untaken answer (#1187), by bundle. */
  readonly wakes?: ReadonlyMap<string, WakeAnswered> | undefined;
  /** How many recoveries may start now: the free step slots less those about to be taken. Asks no store. */
  readonly room: () => number;
  /** How many trees are looked at and tried for at once, `@Application({ executionLimits: { maxAnswerTakes } })`. */
  readonly atOnce: number;
  /** The record's recovery; `undefined`: the record is another application's. */
  readonly recover: (record: Turn) => StartedRecovery | undefined;
  /** Where a wake-up that failed is told. */
  readonly report: (root: AnsweredRoot, error: unknown) => void;
  /** From 0 to below 1; default `Math.random`. */
  readonly random?: (() => number) | undefined;
}

const RUNNING: string = ExecutionRecordStatus.Running;
const RESTING: string = ExecutionRecordStatus.Paused;

/** What a look at a tree found. */
enum Look {
  /** Nothing is left to do here. */
  Over,
  /** Its lease was held: once more a second later. */
  Held,
  /** The step slots filled while its record was read: it waits for one. */
  NoRoom,
  /** A recovery that was at work may have looked for answers before this one: at once again. */
  Again,
}

/** The wake-ups of one instance. */
export class RootWakes {
  readonly #queue: WakeQueue;
  readonly #atWork = new Set<Promise<void>>();
  /** The looks that still hold a place of `atOnce`: until the tree moves here, or the look ended. */
  #looking = 0;
  /** The looks whose recovery is not started yet: each is about to take a place of `room`. */
  #reading = 0;
  #isWaitingForRoom = false;

  constructor(private readonly sources: RootWakeSources) {
    this.#queue = new WakeQueue(sources.random ?? Math.random);
  }

  /** The tree of an answer recorded here: continued at once; a failure is told, never thrown. */
  wake(root: AnsweredRoot): void {
    // bounded by MAX_WAKES, and look() / #lookLater() both guard on stopped.aborted
    this.#queue.wake(root);
    this.look();
  }

  /** A tree the store told of (#1614), to every worker: looked at after a random moment, unless `wake` asks for it meanwhile. */
  hear(root: AnsweredRoot): void {
    if (this.sources.stopped.aborted) return;
    const entry = this.#queue.hear(root);
    if (entry !== undefined) this.#readyAfter(entry, WAKE_SPREAD, 0);
  }

  /** Looks at as many of the waiting trees as there is room for; asked whenever a recovery ends. */
  look(): void {
    const { stopped, room, atOnce } = this.sources;
    while (!stopped.aborted && this.#looking < atOnce && room() > this.#reading) {
      const entry = this.#queue.next();
      if (entry === undefined) return;
      this.#track(this.#looked(entry));
    }
    if (this.#queue.hasReady()) this.#lookLater();
  }

  /** Resolves when the wake-ups at work have ended. */
  async settled(): Promise<void> {
    while (this.#atWork.size > 0) await Promise.all(this.#atWork);
  }

  #track(work: Promise<void>): void {
    const tracked = work.finally(() => {
      this.#atWork.delete(tracked);
    });
    this.#atWork.add(tracked);
  }

  /** The free step slots asked again a moment later, once for every tree that waits. */
  #lookLater(): void {
    if (this.#isWaitingForRoom || this.sources.stopped.aborted) return;
    this.#isWaitingForRoom = true;
    const asked = this.sources.clock.sleep(WAKE_RECHECK, this.sources.stopped).then(() => {
      this.#isWaitingForRoom = false;
      this.look();
    });
    this.#track(asked);
  }

  /** The tree is ready to be looked at after `least` and a random part of `spread`, unless it became so meanwhile. */
  #readyAfter(entry: WakeEntry, spread: Milliseconds, least: number): void {
    const { clock, stopped, random = Math.random } = this.sources;
    const wait = waitOf(least + Math.floor(random() * spread));
    const turn = entry.turn;
    const waited = clock.sleep(wait, stopped).then(() => {
      if (entry.turn !== turn) return;
      this.#queue.ready(entry);
      this.look();
    });
    this.#track(waited);
  }

  async #looked(entry: WakeEntry): Promise<void> {
    this.#looking += 1;
    this.#reading += 1;
    const place = { isReading: true, isLooking: true };
    const read = (): void => {
      if (place.isReading) this.#reading -= 1;
      place.isReading = false;
    };
    const leave = (): void => {
      read();
      if (place.isLooking) this.#looking -= 1;
      place.isLooking = false;
    };
    const found = await this.#lookAt(entry.root, read, leave).catch((error: unknown) => {
      this.sources.report(entry.root, error);
      return Look.Over;
    });
    leave();
    this.#goOn(entry, found);
    this.look();
  }

  /** What follows a look: a signal that came during it asks for another, whatever it found. */
  #goOn(entry: WakeEntry, found: Look): void {
    if (found === Look.NoRoom) this.#queue.ready(entry);
    else if (entry.isAskedAgain || found === Look.Again) this.#queue.again(entry);
    else if (found === Look.Held && !entry.isLastLook) {
      this.#queue.rest(entry);
      this.#readyAfter(entry, WAKE_SPREAD, WAKE_RECHECK);
    } else this.#queue.over(entry);
  }

  /** `read`: the record is read and its recovery counts itself. `leave`: the tree moves here, so the next one is tried for. */
  async #lookAt(root: AnsweredRoot, read: () => void, leave: () => void): Promise<Look> {
    const record = await this.#runningRecordOf(root);
    if (record === undefined) return Look.Over;
    if (record.status !== RUNNING) return Look.Held;
    if (this.sources.stopped.aborted) return Look.Over;
    if (this.sources.room() <= 0) return Look.NoRoom;
    const recovery = this.sources.recover(record);
    read();
    if (recovery === undefined) return Look.Over;
    await recovery.settled;
    leave();
    this.look();
    await recovery.done;
    if (recovery.isJoined) return Look.Again;
    return recovery.isTaken() ? Look.Over : Look.Held;
  }

  /**
   * The root's record; one that rests beside the answer (its first pass came to rest while the answer was recorded) is marked
   * `running` under its lease first. `undefined`: it ended, or there is none.
   */
  async #runningRecordOf(root: AnsweredRoot): Promise<Turn | undefined> {
    const record = await this.#recordOf(root);
    if (record?.status === RUNNING) return record;
    if (record?.status !== RESTING) return undefined;
    const isWoken = await this.sources.wakes?.get(record.workflow)?.(record);
    return isWoken === true ? this.#recordOf(root) : record;
  }

  #recordOf({ tenantId, rootExecutionId }: AnsweredRoot): Promise<Turn | undefined> {
    return this.sources.records.findByTenantIdAndRunId(tenantId, rootExecutionId);
  }
}
