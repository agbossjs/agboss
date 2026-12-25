import { inMemoryProbing, fencedEffectRows } from "./in-memory-tree-probe.js";
import { EffectErasedError } from "../core/erasure-errors.js";
import { erasing, tombstonedFencedEffects } from "./in-memory-erase.js";
import type { DataMap } from "./data-map.js";
import { FENCED_EFFECT_DATA_MAP } from "./service-data-maps.js";
import { fencedRefusalOf } from "../app/lease-lost.js";
import { cancelTreeOf } from "./issued-keys.js";
import { inMemoryLeaseMismatch } from "./in-memory-lease-match.js";
export { inMemoryLeaseMismatch } from "./in-memory-lease-match.js";
import type { StoreDescriptor } from "./execution-lease.repository.js";
import { Injectable } from "../components/decorators.js";
import { StoreClock, type Clock } from "./clock.js";
import { ExecutionLeaseRepository } from "./execution-lease.repository.js";
import {
  FencedEffectRepository,
  IdempotencyRunStatus,
  type EffectKey,
  type IdempotencyRunOutcome,
  type FencedEffectWork,
} from "./fenced-effect.repository.js";
import {
  assertBusinessKey,
  assertEffectName,
  previousIdentityOf,
  storedKeyFactsOf,
} from "./fenced-effect-key.js";
import { replayWriterOf } from "./fenced-effect-writer.js";
import { stepIdentityOf } from "./step-rows.js";
import {
  checkInMemoryCancel,
  checkInMemoryErased,
  IN_MEMORY_DATABASE,
  laterExpiry,
  treeKeyOf,
  type InMemoryDatabase,
} from "./in-memory-database.js";
import { prunedFencedAt } from "./in-memory-effect-expiry.js";
import { registerFencedUndoReader } from "./effect-undo-read.js";
import {
  inMemoryUndoStateOf,
  markedEffect,
  reliedEffect,
  storedEffectOf,
} from "./in-memory-effect-undo.js";
import type {
  EffectReliance,
  RelianceRequest,
  UndoMarkAnswer,
  UndoMarkRequest,
} from "./effect-undo.js";
import { assertFingerprintDecided } from "./fenced-effect-fingerprint.js";
import { appliedEffectWrites, inEffectWrites, inTurns } from "./in-memory-effect-writes.js";

/**
 * What a transaction of the key waits its turn for: a step's scope, and the row another lease of the same step writes (#1868); a
 * business key's one row for every scope of the tenant (#508), under both its digests while a secret is replaced (#1628).
 */
function turnsOf(key: EffectKey): readonly string[] {
  const own = stepIdentityOf(key);
  if (key.businessKey === undefined) return [key.scopeKey, own];
  const previous = previousIdentityOf(key);
  return previous === undefined ? [own] : [own, stepIdentityOf(previous)];
}

/**
 * The built-in default (#500): marks and results in the instance's `InMemoryDatabase` beside the
 * in-memory leases it checks — the instances of one test share them. One transaction at a time per
 * lease scope; the lease and the mark are checked again at commit, so a lease taken over while an
 * asynchronous `work` ran refuses its write.
 */
@Injectable({
  deps: [StoreClock, IN_MEMORY_DATABASE, ExecutionLeaseRepository],
})
export class InMemoryFencedEffectRepository extends FencedEffectRepository {
  /** What the store keeps of a person (#1470, ADR-0037). */
  static readonly dataMap: DataMap = FENCED_EFFECT_DATA_MAP;

  static override readonly store: StoreDescriptor = { backend: "in-memory" };

  /**
   * @internal The container injects the instance's in-memory database: left out of the declarations.
   */
  constructor(
    private readonly clock: Pick<StoreClock, "now">,
    private readonly database: InMemoryDatabase,
    private readonly leases: ExecutionLeaseRepository,
  ) {
    super();
    registerFencedUndoReader(this, (key) => inMemoryUndoStateOf(this.database, key));
  }

  ping(): Promise<void> {
    return Promise.resolve();
  }

  protected runInTransaction<TResult>(
    key: EffectKey,
    work: FencedEffectWork<TResult>,
  ): Promise<IdempotencyRunOutcome<TResult>> {
    const mismatch = inMemoryLeaseMismatch(this, this.leases);
    if (mismatch !== undefined) return Promise.reject(mismatch);
    return inTurns(this.database.fencedEffectLocks, turnsOf(key), () =>
      this.#transaction(key, work),
    );
  }

  markUndoBegun(key: EffectKey, request: UndoMarkRequest): Promise<UndoMarkAnswer> {
    return this.#fenced(key, () => markedEffect(this.database, key, request));
  }

  relyOn(
    key: EffectKey,
    request: RelianceRequest,
  ): Promise<EffectReliance<IdempotencyRunOutcome<unknown>>> {
    return this.#fenced(key, () => reliedEffect(this.database, key, request));
  }

  /** `work` in its turn under the business key, after the fencing checks, the mark raised: one synchronous step. */
  #fenced<TValue>(key: EffectKey, work: () => TValue): Promise<TValue> {
    const mismatch = inMemoryLeaseMismatch(this, this.leases);
    if (mismatch !== undefined) return Promise.reject(mismatch);
    return inTurns(this.database.fencedEffectLocks, turnsOf(key), async () => {
      checkInMemoryFence(this.database, this.clock, key);
      raiseInMemoryMark(this.database, this.clock, key);
      return Promise.resolve(work());
    });
  }

  deleteExpired(now: Date): Promise<number> {
    return Promise.resolve(prunedFencedAt(this.database, now.getTime()));
  }

  async #transaction<TResult>(
    key: EffectKey,
    work: FencedEffectWork<TResult>,
  ): Promise<IdempotencyRunOutcome<TResult>> {
    checkInMemoryFence(this.database, this.clock, key);
    const stored = storedEffectOf(this.database, key)?.[1];
    if (stored !== undefined) {
      // an erased key (#1471) keeps its mark and no payload (`result: null`): refused before any comparison
      if (stored.result === null) throw new EffectErasedError();
      const writer = replayWriterOf(key, stored);
      raiseInMemoryMark(this.database, this.clock, key);
      const result = JSON.parse(stored.result) as TResult;
      return {
        status: IdempotencyRunStatus.Replayed,
        result,
        token: stored.token,
        ...writer,
      };
    }
    // #909: no stored result — a new effect after a durable cancel is refused, the work not run
    checkInMemoryCancel(this.database, key);
    // an in-memory effect has no transaction to hand out: the writes a test's rows buffer for it
    // (`onEffectCommit`) are applied once the result is stored, and never when the work throws
    const writes = inEffectWrites();
    const text = this.storedResultOf(key, await writes.run(work));
    // the lease may have moved, or the cancel arrived, while the work ran: checked again before
    // anything is applied
    checkInMemoryFence(this.database, this.clock, key);
    checkInMemoryCancel(this.database, key);
    raiseInMemoryMark(this.database, this.clock, key);
    const storedAt = this.clock.now().getTime();
    const row = {
      scopeKey: key.scopeKey,
      token: key.token,
      storedAt,
      expiresAt: key.expiresAt?.getTime() ?? null,
      result: text,
      tenantId: key.tenantId,
      rootExecutionId: cancelTreeOf(key).rootExecutionId,
      ...(key.ownerId === undefined ? {} : { ownerId: key.ownerId }),
      ...(key.threadId === undefined ? {} : { threadId: key.threadId }),
      ...storedKeyFactsOf(key),
    };
    this.database.fencedEffectResults.set(stepIdentityOf(key), row);
    appliedEffectWrites(writes);
    return {
      status: IdempotencyRunStatus.Ran,
      result: JSON.parse(text) as TResult,
      token: key.token,
    };
  }

  /** Executes the data map's erasure for the scope (#1471, ADR-0037). */
  readonly eraseData = erasing(() => this.database, tombstonedFencedEffects);

  /** Whether the store holds data of an ended tree (#1689): the rows its erasure selects, by the same keys. */
  readonly holdsDataOf = inMemoryProbing(() => this.database, fencedEffectRows);
}

/**
 * The fencing checks of the in-memory stores (#500, #505): the key's name is valid (#508), its lease
 * is held, not expired and its epoch, its tree is not erased (#1336) and no newer token wrote the scope — else
 * `ExecutionError.Fenced`, a hand-over.
 */
export function checkInMemoryFence(
  database: InMemoryDatabase,
  clock: Pick<Clock, "now">,
  key: EffectKey,
): void {
  assertEffectName(key.name);
  assertBusinessKey(key);
  // #825: in the transaction every store of the core runs, whatever its entry was overridden with
  assertFingerprintDecided(key);
  // an erased tree writes nothing, an undo's included (#1336)
  checkInMemoryErased(database, key);
  const { scopeKey, token } = key;
  const row = database.executionLeases.get(treeKeyOf(key.tenantId, key.leaseExecutionId));
  if (!isInMemoryLeaseHeld(database, clock, key))
    throw fencedRefusalOf({ scopeKey, token, observedToken: row?.lease.token });
  const highest = database.fencedEffectMarks.get(scopeKey)?.highestToken ?? 0;
  if (token < highest) throw fencedRefusalOf({ scopeKey, token, observedToken: highest });
}

/**
 * Whether the lease of `(tenantId, leaseExecutionId)` is held at `token` now: not released, and live
 * — `expiresAt > now`, the one boundary of every lease check (#534); at its expiry it is over.
 */
export function isInMemoryLeaseHeld(
  database: InMemoryDatabase,
  clock: Pick<Clock, "now">,
  lease: Pick<EffectKey, "tenantId" | "leaseExecutionId" | "token" | "holderInstanceId">,
): boolean {
  const row = database.executionLeases.get(treeKeyOf(lease.tenantId, lease.leaseExecutionId));
  // #1689 review: the holder too, when the key names one — a token handed out again is no pass for an old holder of it
  const isHolder =
    lease.holderInstanceId === undefined || row?.lease.holderInstanceId === lease.holderInstanceId;
  return (
    row !== undefined &&
    !row.released &&
    row.lease.token === lease.token &&
    isHolder &&
    row.lease.expiresAt > clock.now()
  );
}

/** The scope's high-water mark moves up to the key's token (one mark per scope, every store's). */
export function raiseInMemoryMark(
  database: InMemoryDatabase,
  clock: Pick<Clock, "now">,
  key: EffectKey,
): void {
  const mark = database.fencedEffectMarks.get(key.scopeKey);
  database.fencedEffectMarks.set(key.scopeKey, {
    highestToken: Math.max(mark?.highestToken ?? 0, key.token),
    storedAt: clock.now().getTime(),
    // `null` (never) wins over any date, and a later date over an earlier one
    expiresAt: laterExpiry(mark?.expiresAt, key.expiresAt?.getTime() ?? null),
  });
}
