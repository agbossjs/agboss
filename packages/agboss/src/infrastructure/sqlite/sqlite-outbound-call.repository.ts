import { scrubbingOn } from "./sqlite-scrub.js";
import { anonymisingCalls, bindingKeyring } from "./sqlite-actor-stores.js";
import { erasingOn, probingOn } from "./sqlite-erase-by-map.js";
import type { DataMap } from "../data-map.js";
import { OUTBOUND_CALL_DATA_MAP } from "../service-data-maps.js";
import type { StoreDescriptor } from "../execution-lease.repository.js";
import type { OutboundCallLeaseState } from "../execution-audit-log.repository.js";
import type { Page } from "../../app/page.js";
import { Injectable } from "../../components/decorators.js";
import { StoreClock, lazyLoad } from "../clock.js";
import type { CostCounter } from "../cost-ledger.repository.js";
import type { EffectKey } from "../fenced-effect.repository.js";
import {
  OutboundCallRepository,
  OutboundCallStatus,
  type OutboundCallStatusQuery,
} from "../outbound-call.repository.js";
import type { OutboundCallClaim, OutboundCallEnding } from "../outbound-call-record.js";
import type { OutboundCallLease, OutboundCallState } from "../outbound-call-record.js";
import type { OutboundCallFailure, OutboundCallIntent } from "../outbound-call-record.js";
import type { OutboundCallRecord, OutboundCallReliance } from "../outbound-call-record.js";
import type { OutboundCallSettling, PendingCallCost } from "../outbound-call-record.js";
import type { StalePendingCalls } from "../outbound-call-record.js";
import { pendingOutboundCallOf } from "../fenced-effect-key.js";
import { sqliteCallsOfTree, sqlitePageOf } from "./sqlite-outbound-call-pages.js";
import { recordFound } from "./sqlite-outbound-call-schema.js";
import { changedFor, insertedFor, type CallChange } from "./sqlite-outbound-call-write.js";
import { markedCall, reliedCall } from "./sqlite-effect-undo.js";
import { expiredEffects } from "./sqlite-undo-columns.js";
import type { RelianceRequest, UndoMarkAnswer, UndoMarkRequest } from "../effect-undo.js";
import { checkSqliteCancel, SqliteConnection, sqliteImplementation } from "./sqlite-connection.js";
import { checkSqliteFence, raiseSqliteMark } from "./sqlite-fenced-effect.repository.js";

/**
 * `OutboundCallRepository` on the application's SQLite file (#505): one row per intent in
 * `outbound_calls`, beside `execution_leases` and the scopes' marks of the fenced effects (#500) —
 * every fenced method is one `BEGIN IMMEDIATE` transaction on the instance's connection: the key's
 * lease and the scope's mark checked, the mark raised, then the read or the write. Listed in
 * the application's `SqliteDriver` storage (with `SqliteExecutionLeaseRepository`).
 */
@Injectable({ deps: [SqliteConnection, StoreClock] })
export class SqliteOutboundCallRepository extends OutboundCallRepository {
  /** What the store keeps of a person (#1470, ADR-0037). */
  static readonly dataMap: DataMap = OUTBOUND_CALL_DATA_MAP;

  static override readonly store: StoreDescriptor = { backend: "sqlite" };

  constructor(
    private readonly connection: SqliteConnection,
    private readonly clock: Pick<StoreClock, "now">,
  ) {
    super();
  }

  /**
   * How it changes an intent (#658), loaded when the store is made, not with the root import (its
   * module budget): long loaded by the first change.
   */
  readonly #changes = lazyLoad(import("../outbound-call-changes.js"));

  /** What reads and ends a call outside its lease (#1843), loaded so too. */
  readonly #settling = lazyLoad(import("./sqlite-outbound-call-settle.js"));

  get #db() {
    return this.connection.database;
  }

  /** The store's time as a record keeps it (#658: when a read by key read). */
  #now(): string {
    return this.clock.now().toISOString();
  }

  ping(): Promise<void> {
    return this.connection.ping();
  }

  findByKey(key: EffectKey): Promise<OutboundCallRecord | undefined> {
    return this.#read(key);
  }

  findByKeyAndAttemptOwner(
    key: EffectKey,
    attemptOwner: string,
  ): Promise<OutboundCallRecord | undefined> {
    return this.#read(key, attemptOwner);
  }

  #read(key: EffectKey, attemptOwner?: string): Promise<OutboundCallRecord | undefined> {
    return this.#fenced(key, () => {
      const found = recordFound(this.connection.database, key, attemptOwner);
      // read now (#658), on the store's clock
      return found === undefined ? undefined : { ...structuredClone(found), readAt: this.#now() };
    });
  }

  saveIfAbsent(key: EffectKey, intent: OutboundCallIntent): Promise<boolean> {
    return this.#fenced(key, () => {
      checkSqliteCancel(this.connection.database, key); // #909: a new intent is a new send
      // recorded already — under the key, or under the digest of a secret since rotated
      if (recordFound(this.connection.database, key) !== undefined) return false;
      const record = pendingOutboundCallOf(key, intent, this.clock.now());
      return insertedFor(this.connection.database, key, record);
    });
  }

  async markPending(
    key: EffectKey,
    expected: OutboundCallState,
    claim: OutboundCallClaim,
  ): Promise<boolean> {
    // the store's changes load on first use (#658: the root import stays within its budget)
    const startedAt = this.clock.now();
    const { claimedOf } = await this.#changes;
    // #909: a new attempt is a new send, refused after the tree's cancel; after the await the
    // gate no longer covers this call: its transaction is served again (sqlite-served.ts)
    return this.connection.serve(() =>
      this.#changed(key, expected.attemptOwner, {
        change: (found) => claimedOf(found, expected, claim, startedAt),
        isSend: true,
      }),
    );
  }

  markCompleted(
    key: EffectKey,
    attemptOwner: string,
    result: string,
    expiresAt: Date | null,
  ): Promise<boolean> {
    const ending = { status: OutboundCallStatus.Completed, result } as const;
    return this.#ended(key, attemptOwner, ending, expiresAt);
  }

  markFailed(
    key: EffectKey,
    attemptOwner: string,
    failure: OutboundCallFailure,
    expiresAt: Date | null,
  ): Promise<boolean> {
    const ending = { status: OutboundCallStatus.Failed, failure: { ...failure } } as const;
    return this.#ended(key, attemptOwner, ending, expiresAt);
  }

  /** The attempt of `attemptOwner` ended as `ending`, now: `false` when a newer one owns it. */
  async #ended(
    key: EffectKey,
    attemptOwner: string,
    ending: OutboundCallEnding,
    expiresAt: Date | null,
  ): Promise<boolean> {
    const endedAt = this.clock.now().toISOString();
    const { endedOf } = await this.#changes;
    // after the await: served again, never inside another's open runOnce (sqlite-served.ts)
    return this.connection.serve(() =>
      this.#changed(key, attemptOwner, {
        change: (found) => endedOf(found, attemptOwner, ending, endedAt),
        isSend: false,
        expiresAt: expiresAt?.getTime() ?? null,
      }),
    );
  }

  markUndoBegun(key: EffectKey, request: UndoMarkRequest): Promise<UndoMarkAnswer> {
    return this.#fenced(key, () => markedCall(this.connection.database, key, request));
  }

  relyOn(key: EffectKey, request: RelianceRequest): Promise<OutboundCallReliance> {
    return this.#fenced(key, () => reliedCall(this.connection.database, key, request, this.#now()));
  }

  async #withSettling<T>(
    work: (settling: typeof import("./sqlite-outbound-call-settle.js")) => T,
  ): Promise<T> {
    const settling = await this.#settling;
    return this.connection.serve(() => work(settling));
  }

  findByTenantIdAndIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<OutboundCallRecord | undefined> {
    return this.#withSettling((s) => s.sentWith(this.#db, tenantId, idempotencyKey)[0]?.record);
  }

  settle(settling: OutboundCallSettling): Promise<boolean> {
    return this.#withSettling((s) =>
      this.connection.transaction(() => s.settledInFile(this.#db, settling, this.#now())),
    );
  }

  pendingSince(before: Date): Promise<StalePendingCalls> {
    return this.#withSettling((s) => s.pendingInFile(this.#db, before));
  }

  findAllPendingByCounters(counters: readonly CostCounter[]): Promise<readonly PendingCallCost[]> {
    return this.#withSettling((s) => s.pendingByCountersInFile(this.#db, counters));
  }

  findAllByTenantIdAndRootExecutionId(
    tenantId: string,
    rootExecutionId: string,
  ): Promise<readonly OutboundCallRecord[]> {
    return Promise.resolve(sqliteCallsOfTree(this.connection.database, tenantId, rootExecutionId));
  }

  /**
   * A page of a tenant's calls in `status` (#825): keyset on `seq`, the row's declared rowid — kept
   * while it lives, through a `VACUUM` or a restore, and never given again. The cursor is the page's
   * last `seq`, as text.
   */
  findAllByTenantIdAndStatus(query: OutboundCallStatusQuery): Promise<Page<OutboundCallRecord>> {
    return sqlitePageOf(this.connection.database, query);
  }

  async leaseStateOf(lease: OutboundCallLease): Promise<OutboundCallLeaseState> {
    const { sqliteLeaseStateOf } = await lazyLoad(import("../live-lease.js"));
    return this.connection.serve(() =>
      sqliteLeaseStateOf(this.connection.database, lease, this.clock.now()),
    );
  }

  deleteExpired(now: Date): Promise<number> {
    return Promise.resolve(
      this.connection.transaction(() => expiredEffects(this.#db, "outbound_calls", now.getTime())),
    );
  }

  /** A fenced change of the intent `attemptOwner` owns under the key. Synchronous: the caller serves it (`connection.serve`). */
  #changed(key: EffectKey, attemptOwner: string, change: CallChange): boolean {
    return this.#inFence(key, () =>
      changedFor(this.connection.database, key, attemptOwner, change),
    );
  }

  /** `work` after the fencing checks, the mark raised, in one transaction (a rejection when it throws). */
  #fenced<TValue>(key: EffectKey, work: () => TValue): Promise<TValue> {
    return new Promise((resolve) => {
      resolve(this.#inFence(key, work));
    });
  }

  /** `work` after the fencing checks, the mark raised, in one transaction: synchronous. */
  #inFence<TValue>(key: EffectKey, work: () => TValue): TValue {
    return this.connection.transaction(() => {
      const now = this.clock.now().getTime();
      checkSqliteFence(this.connection.database, key, now);
      raiseSqliteMark(this.connection.database, key, now);
      return work();
    });
  }

  /** Executes the data map's erasure for the scope (#1471, ADR-0037). */
  readonly eraseData = erasingOn(() => this.connection, OUTBOUND_CALL_DATA_MAP);

  /** The operators who settled a call (#1843) are actors: the key of the write guard, and their anonymisation. */
  readonly bindActorKeyring = bindingKeyring(() => this.connection);
  readonly anonymiseActor = anonymisingCalls(() => this.connection);

  /** Whether the file still holds data of an ended tree (#1689): its data map's keys, one read. */
  readonly holdsDataOf = probingOn(() => this.connection, OUTBOUND_CALL_DATA_MAP);

  /** Clears the file's write-ahead log of what an erasure overwrote (#1471 AC7). */
  readonly scrubStorage = scrubbingOn(() => this.connection);
}

sqliteImplementation(SqliteOutboundCallRepository);
