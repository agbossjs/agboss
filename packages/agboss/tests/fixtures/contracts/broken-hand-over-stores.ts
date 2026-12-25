import { AmbientBuffer, bufferOfWork, withBuffer } from "./ambient-buffer.js";
import { markedOver, reliedOver } from "./undo-over-results.js";
import type {
  EffectReliance,
  EffectUndoFacts,
  RelianceRequest,
  UndoMarkAnswer,
  UndoMarkRequest,
} from "../../../src/infrastructure/effect-undo.js";
import type { StoreDescriptor } from "../../../src/infrastructure/execution-lease.repository.js";
/**
 * A fenced-effect store whose lease check takes no lock and is not made again at its commit
 * (#695) — the way a port to a database whose transactions read without locking (MongoDB: a read
 * in a transaction locks nothing) gets it wrong. Its calls on one step (whatever lease runs it,
 * #1868) or business key are serialized, its result is one row per key, so the zombie's race of the same key passes; only a
 * hand-over **while** its work runs — the new holder writing nothing — shows the write landing after
 * the take. Its work may wait (its rows' insert is asynchronous).
 */
import { InMemoryExecutionLeaseRepository } from "../../../src/infrastructure/execution-lease.repository.js";
import { replayWriterOf } from "../../../src/infrastructure/fenced-effect-writer.js";
import { storedKeyFactsOf } from "../../../src/infrastructure/fenced-effect-key.js";
import { stepIdentityOf } from "../../../src/infrastructure/step-rows.js";
import {
  FencedEffectRepository,
  IdempotencyRunStatus,
  type EffectKey,
  type IdempotencyRunOutcome,
  type FencedEffectWork,
} from "../../../src/infrastructure/fenced-effect.repository.js";
import {
  checkInMemoryFence,
  raiseInMemoryMark,
} from "../../../src/infrastructure/in-memory-fenced-effect.repository.js";
import { checkInMemoryCancel } from "../../../src/infrastructure/in-memory-database.js";
import { prunedFencedAt } from "../../../src/infrastructure/in-memory-effect-expiry.js";
import type { FencedEffectTarget } from "../../../src/testing/contracts/index.js";
import {
  sharedInMemory,
  type InstanceSeam,
  type StoreFactory,
} from "../../infrastructure/contracts/store-kinds.js";

/** Its transaction: the business rows, applied at the commit. */
export { AmbientBuffer as DeferredTransaction };

export interface Stored extends EffectUndoFacts {
  readonly token: number;
  readonly storedAt: number;
  readonly expiresAt: number | null;
  readonly result: string;
  readonly fingerprint?: string;
  readonly origin?: unknown;
}

/** The tail of each lock's queue: one transaction at a time per step or business key. */
const queues = new WeakMap<object, Map<string, Promise<unknown>>>();

export class UnlockedCheckEffects extends FencedEffectRepository {
  static override readonly store: StoreDescriptor = { backend: "in-memory" };

  constructor(
    private readonly seam: InstanceSeam,
    private readonly results: Map<string, Stored>,
  ) {
    super();
  }

  ping(): Promise<void> {
    return Promise.resolve();
  }

  deleteExpired(now: Date): Promise<number> {
    let removed = 0;
    for (const [row, stored] of this.results)
      if (stored.expiresAt !== null && stored.expiresAt <= now.getTime()) {
        if (stored.undoState === undefined) this.results.delete(row);
        else this.results.set(row, { ...stored, result: "", expiresAt: null });
        removed += 1;
      }
    // the scopes' marks, kept in the database as every store's (the latest expiry of a scope's results)
    return Promise.resolve(removed + prunedFencedAt(this.seam.database, now.getTime()));
  }

  async markUndoBegun(key: EffectKey, request: UndoMarkRequest): Promise<UndoMarkAnswer> {
    await Promise.resolve();
    checkInMemoryFence(this.seam.database, this.seam.storeClock, key);
    raiseInMemoryMark(this.seam.database, this.seam.storeClock, key);
    return markedOver(this.results, key, request);
  }

  async relyOn(
    key: EffectKey,
    request: RelianceRequest,
  ): Promise<EffectReliance<IdempotencyRunOutcome<unknown>>> {
    await Promise.resolve();
    checkInMemoryFence(this.seam.database, this.seam.storeClock, key);
    raiseInMemoryMark(this.seam.database, this.seam.storeClock, key);
    return reliedOver(this.results, key, request);
  }

  protected runInTransaction<TResult>(
    key: EffectKey,
    work: FencedEffectWork<TResult>,
  ): Promise<IdempotencyRunOutcome<TResult>> {
    const lock = stepIdentityOf(key);
    const tails = queues.get(this.results) ?? new Map<string, Promise<unknown>>();
    queues.set(this.results, tails);
    const call = Promise.allSettled([tails.get(lock)]).then(() => this.#transaction(key, work));
    tails.set(
      lock,
      call.catch(() => undefined),
    );
    return call;
  }

  async #transaction<TResult>(
    key: EffectKey,
    work: FencedEffectWork<TResult>,
  ): Promise<IdempotencyRunOutcome<TResult>> {
    // the lease checked once, before the work — a read that locks nothing
    checkInMemoryFence(this.seam.database, this.seam.storeClock, key);
    raiseInMemoryMark(this.seam.database, this.seam.storeClock, key);
    const row = stepIdentityOf(key);
    const found = this.results.get(row);
    if (found !== undefined) {
      const writer = replayWriterOf(key, found);
      return {
        status: IdempotencyRunStatus.Replayed,
        result: JSON.parse(found.result) as TResult,
        token: found.token,
        ...writer,
      };
    }
    checkInMemoryCancel(this.seam.database, key); // #909: the cancel is checked as the real store does
    const transaction = new AmbientBuffer();
    const text = this.storedResultOf(key, await withBuffer(transaction, work));
    // the commit: the lease is not checked again (the cancel is, #909: this store breaks the lease's lock only)
    checkInMemoryCancel(this.seam.database, key);
    const storedAt = this.seam.storeClock.now().getTime();
    this.results.set(row, {
      token: key.token,
      storedAt,
      expiresAt: key.expiresAt?.getTime() ?? null,
      result: text,
      ...storedKeyFactsOf(key),
    });
    for (const write of transaction.writes) write();
    return {
      status: IdempotencyRunStatus.Ran,
      result: JSON.parse(text) as TResult,
      token: key.token,
    };
  }
}

/** The business rows both instances of a case share, inserted asynchronously, applied at the commit. */
export const unlockedRowsOf = (seam: InstanceSeam): FencedEffectTarget["rows"] => {
  const committed = sharedInMemory(seam, "unlocked-rows", (): string[] => []);
  return {
    insert: async (row) => {
      await Promise.resolve();
      bufferOfWork().onCommit(() => committed.push(row));
    },
    committed: () => Promise.resolve([...committed]),
  };
};

/** The results both instances share, one row per key. */
export const unlockedResultsOf = (seam: InstanceSeam): Map<string, Stored> =>
  sharedInMemory<Map<string, Stored>>(seam, "unlocked-results", () => new Map());

/** The store set of one instance on the unlocked-check effects, its rows inserted asynchronously. */
export const unlockedCheckEffects: StoreFactory<FencedEffectTarget> = (seam) => ({
  effects: new UnlockedCheckEffects(seam, unlockedResultsOf(seam)),
  leases: new InMemoryExecutionLeaseRepository(seam.storeClock, seam.application, seam.database),
  rows: unlockedRowsOf(seam),
});
