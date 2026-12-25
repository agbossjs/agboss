import type {
  ExperimentQuery,
  ExperimentRecord,
  ExperimentReplaceOutcome,
  PinSource,
  StickyPin,
  StickyPinKey,
  StickyPinOutcome,
} from "../experiments/record.js";

export type * from "../experiments/record.js";

/**
 * Infrastructure (#1665, ADR-0048): the online experiments — `1 control + 1..N canary variants`, their ring of slots —
 * and the sticky assignments that keep a conversation on its variant while the weights move. Every write that changes an
 * experiment is a compare-and-set on its `version`, so an operator's reweight and a guardrail's rollback racing on two
 * instances never overwrite each other: the loser reads the winner's record and decides again. A pin is written once, by
 * whoever is first, and every instance reads that one answer. Listed only in `@Application({ providers })`; the built-in
 * default is in memory, `SqliteExperimentRepository` keeps it in the application's SQLite file.
 */
export abstract class ExperimentRepository {
  /** Resolves when the store is reachable (one fast round trip), rejects with why not (#300). */
  abstract ping(): Promise<void>;

  /** Saves a new experiment (its `version` must be `1`); `false` — nothing written — when the id is taken. */
  abstract create(record: ExperimentRecord): Promise<boolean>;

  /** The experiment by its id; `undefined` when it is not (or no longer) kept. */
  abstract find(experimentId: string): Promise<ExperimentRecord | undefined>;

  /**
   * The experiments `query` selects — those of the tenant and of `"*"`, of a workflow, in one of `statuses`, behind `after` — oldest first, ties by id,
   * at most `limit` (a whole number of 1 or more, else the call rejects).
   */
  abstract list(query: ExperimentQuery): Promise<readonly ExperimentRecord[]>;

  /**
   * Stores `next` in one atomic step, only while the stored record's `version` is `expectedVersion`: it is then kept as
   * `expectedVersion + 1`, whatever `next.version` says. Otherwise nothing is written and the outcome carries the record
   * that is stored (`undefined` when none is).
   */
  abstract replace(
    next: ExperimentRecord,
    expectedVersion: number,
  ): Promise<ExperimentReplaceOutcome>;

  /**
   * Keeps `pin` unless its key already has one, in one atomic step; the pin that is kept — the first writer's, so two
   * instances routing one thread at once both learn one variant. `erased`, and nothing written, when the source's tree was
   * erased, its fence row is being or was collected (#1689), or an unfinished erasure covers the source's tenant, owner or thread (the ones given, and the ones its tree was
   * started for): the check and the write are one transaction, so no pin is left behind an erasure that completed.
   */
  abstract pin(pin: StickyPin, source: PinSource): Promise<StickyPinOutcome>;

  /** The pin of a subject; `undefined` when it has none. */
  abstract findPin(key: StickyPinKey): Promise<StickyPin | undefined>;

  /** Removes the experiments whose `expiresAt` is before `cutoff` and their pins; how many experiments went. */
  abstract deleteExpiredBefore(cutoff: Date): Promise<number>;
}
