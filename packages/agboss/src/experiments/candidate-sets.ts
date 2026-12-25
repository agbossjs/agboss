import { minutes, type Milliseconds } from "../units/index.js";
import { ExperimentInvalidError } from "./errors.js";

/** How long a worker takes no root of a profile it could not build, before it tries once more: a missing key does not come back by the second. */
export const UNAVAILABLE_FOR: Milliseconds = minutes(1);

/**
 * How long a set no open experiment uses is kept after the last use of it: the trees of an ended variant go on on their profile, and
 * every recovery sweep (30 s) and queued child of one uses its set again.
 */
export const UNUSED_FOR: Milliseconds = minutes(2);

/** What makes, checks and closes the workflow set of a candidate profile. */
export interface CandidateSetSource<TSet> {
  /** Assembles the application under `profile` and throws what is wrong with it; nothing is started. */
  readonly check: (profile: string) => Promise<void>;
  readonly build: (profile: string) => Promise<TSet>;
  readonly close: (set: TSet) => Promise<void>;
  /** The profiles the open experiments use; `undefined` when they cannot all be told: nothing is evicted then. */
  readonly inUse: () => Promise<ReadonlySet<string> | undefined>;
  readonly now: () => Date;
  /** Waits until the next look at the sets nobody uses, or until `signal` aborts. */
  readonly sleep: (signal: AbortSignal) => Promise<void>;
  /** Told of a set that could not be closed and of a look that failed. */
  readonly warn: (text: string) => void;
}

/** No set of the profile can be used here now: it could not be built, or the instance is closed. */
export class CandidateUnavailableError extends Error {
  override name = "CandidateUnavailableError";
}

/** A set and how much work runs on it now. */
interface Entry<TSet> {
  readonly building: Promise<TSet>;
  uses: number;
  /** When the last use of it began or ended. */
  usedAt: number;
  /** Set once the entry left the cache: its set closes with the last use. */
  closing?: { readonly promise: Promise<void>; readonly settle: () => void } | undefined;
}

/** A promise and what settles it. */
function deferred(): { readonly promise: Promise<void>; readonly settle: () => void } {
  let settle = (): void => undefined;
  const promise = new Promise<void>((resolve) => {
    settle = resolve;
  });
  return { promise, settle };
}

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * The workflow sets of an instance's candidate profiles (#1665, ADR-0048), by profile name: built when the first root needs one
 * — concurrent callers share the build, a failed one is tried again by the next —, kept while an open experiment uses the
 * profile, while a run is on it and `UNUSED_FOR` after it, and closed then.
 */
export class CandidateSets<TSet> {
  readonly #entries = new Map<string, Entry<TSet>>();
  /** The sets that left the cache and are not closed yet. */
  readonly #leaving = new Set<Promise<void>>();
  /** The profiles whose last build failed, and when. */
  readonly #failed = new Map<string, number>();
  readonly #closed = new AbortController();
  #looking: Promise<void> | undefined;

  constructor(private readonly source: CandidateSetSource<TSet>) {}

  /** The profiles whose set is kept now. */
  get profiles(): readonly string[] {
    return [...this.#entries.keys()];
  }

  /** The profiles this instance could not build within the last `UNAVAILABLE_FOR`: their queued roots are left to another. */
  get unavailable(): readonly string[] {
    const since = this.#now() - UNAVAILABLE_FOR;
    return [...this.#failed].filter(([, at]) => at > since).map(([profile]) => profile);
  }

  /**
   * The profiles this instance cannot run, as it tells the others: the last build of each failed. While an open experiment uses one
   * the instance tries it again by itself, however busy it is, so what it says is never an old failure.
   */
  get refused(): readonly string[] {
    return [...this.#failed.keys()];
  }

  /** Throws `ExperimentInvalidError` for the first of `profiles` that does not assemble. */
  async validate(profiles: Iterable<string>): Promise<void> {
    for (const profile of new Set(profiles)) {
      try {
        await this.source.check(profile);
      } catch (error) {
        throw new ExperimentInvalidError({
          message: `[experiment.invalid] the profile "${profile}" cannot be run: ${messageOf(error)}`,
          cause: error,
        });
      }
    }
  }

  /** `work` on the set of `profile`, built first when there is none; the set stays open until `work` ended. */
  async use<T>(profile: string, work: (set: TSet) => Promise<T>): Promise<T> {
    if (this.#closed.signal.aborted)
      throw new CandidateUnavailableError(
        `the instance is closed: the profile "${profile}" is not run`,
      );
    const entry = this.#entries.get(profile) ?? this.#opened(profile);
    entry.uses += 1;
    entry.usedAt = this.#now();
    try {
      return await work(await entry.building);
    } finally {
      entry.uses -= 1;
      entry.usedAt = this.#now();
      if (entry.uses === 0) entry.closing?.settle();
    }
  }

  /** Every set the instance has built and not closed yet. */
  async each(visit: (set: TSet) => void): Promise<void> {
    for (const { building } of [...this.#entries.values()]) {
      const set = await building.catch(() => undefined);
      if (set !== undefined) visit(set);
    }
  }

  /** Closes the sets no open experiment uses, no work runs on and none used for `UNUSED_FOR`; tries the failed ones again. */
  async evictUnused(): Promise<void> {
    const inUse = await this.source.inUse();
    if (inUse === undefined) return;
    this.#tryAgain(inUse);
    const since = this.#now() - UNUSED_FOR;
    for (const [profile, { uses, usedAt }] of [...this.#entries])
      if (!inUse.has(profile) && uses === 0 && usedAt <= since) this.#leave(profile);
  }

  /** No set is used again; resolves once every set closed, each after the last run on it. */
  async close(): Promise<void> {
    this.#closed.abort();
    for (const profile of this.profiles) this.#leave(profile);
    await this.#looking;
    await Promise.all(this.#leaving);
  }

  /** Builds again, in the background, what failed `UNAVAILABLE_FOR` ago; a failure nobody met again since, of no open experiment, is forgotten. */
  #tryAgain(inUse: ReadonlySet<string>): void {
    const since = this.#now() - UNAVAILABLE_FOR;
    for (const [profile, at] of [...this.#failed]) {
      if (at > since || this.#entries.has(profile)) continue;
      if (inUse.has(profile))
        // one that fails as before is kept as failed now, and tried at a later look
        void this.use(profile, () => Promise.resolve()).catch(() => undefined);
      else this.#failed.delete(profile);
    }
  }

  #now(): number {
    return this.source.now().getTime();
  }

  #opened(profile: string): Entry<TSet> {
    const building = this.source.build(profile).catch((error: unknown) => {
      throw new CandidateUnavailableError(
        `the profile "${profile}" could not be started: ${messageOf(error)}`,
        { cause: error },
      );
    });
    const entry: Entry<TSet> = { building, uses: 0, usedAt: this.#now() };
    this.#entries.set(profile, entry);
    building.then(
      () => this.#failed.delete(profile),
      () => {
        // not kept: the next caller builds again
        this.#failed.set(profile, this.#now());
        if (this.#entries.get(profile) === entry) this.#entries.delete(profile);
      },
    );
    this.#looking ??= this.#looks().finally(() => {
      this.#looking = undefined;
    });
    return entry;
  }

  #leave(profile: string): void {
    const entry = this.#entries.get(profile);
    if (entry === undefined) return;
    this.#entries.delete(profile);
    const closing = deferred();
    entry.closing = closing;
    if (entry.uses === 0) closing.settle();
    const left = this.#closeAfter(profile, entry, closing.promise).finally(() => {
      this.#leaving.delete(left);
    });
    this.#leaving.add(left);
  }

  async #closeAfter(profile: string, entry: Entry<TSet>, unused: Promise<void>): Promise<void> {
    await unused;
    try {
      await this.source.close(await entry.building);
    } catch (error) {
      this.source.warn(`the set of the profile "${profile}" was not closed: ${messageOf(error)}`);
    }
  }

  /** Looks at the sets while there is one, or one that failed. */
  async #looks(): Promise<void> {
    const { signal } = this.#closed;
    while (this.#entries.size > 0 || this.#failed.size > 0) {
      await this.source.sleep(signal);
      if (signal.aborted) return;
      await this.evictUnused().catch((error: unknown) => {
        this.source.warn(`the unused profile sets were not looked for: ${messageOf(error)}`);
      });
    }
  }
}
