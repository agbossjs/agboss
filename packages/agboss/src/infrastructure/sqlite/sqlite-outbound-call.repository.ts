import { scrubbingOn } from "./sqlite-scrub.js";
import { anonymisingCalls, bindingKeyring } from "./sqlite-actor-stores.js";
import { erasingOn } from "./sqlite-erase-by-map.js";
import type { DataMap } from "../data-map.js";
import { OUTBOUND_CALL_DATA_MAP } from "../service-data-maps.js";
import type { StoreDescriptor } from "../execution-lease.repository.js";
import type { OutboundCallLeaseState } from "../execution-audit-log.repository.js";
import type { Page } from "../../app/page.js";
import { Injectable } from "../../components/decorators.js";
import { StoreClock, lazyLoad } from "../clock.js";
import type { EffectKey } from "../fenced-effect.repository.js";
import {
  OutboundCallRepository,
  OutboundCallStatus,
  type OutboundCallStatusQuery,
  type OutboundCallLease,
  type OutboundCallFailure,
  type OutboundCallIntent,
  type OutboundCallRecord,
  type OutboundCallClaim,
  type OutboundCallEnding,
  type OutboundCallSettling,
  type OutboundCallState,
  type StalePendingCalls,
} from "../outbound-call.repository.js";
import { pendingOutboundCallOf } from "../fenced-effect-key.js";
import { sqlitePageOf } from "./sqlite-outbound-call-pages.js";
import { OUTBOUND_CALL_COLUMNS, recordFound, recordOf } from "./sqlite-outbound-call-schema.js";
import { writtenOver } from "./sqlite-outbound-call-write.js";
import {
  checkSqliteCancel,
  oneRowChanged,
  SqliteConnection,
  sqliteImplementation,
} from "./sqlite-connection.js";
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

  /** The store's time as a record keeps it (#658: when a read by key read). */
  #now(): string {
    return this.clock.now().toISOString();
  }

  ping(): Promise<void> {
    return this.connection.ping();
  }

  findByKey(key: EffectKey): Promise<OutboundCallRecord | undefined> {
    return this.#fenced(key, () => {
      const found = this.#found(key);
      // read now (#658), on the store's clock
      return found === undefined ? undefined : { ...structuredClone(found), readAt: this.#now() };
    });
  }

  saveIfAbsent(key: EffectKey, intent: OutboundCallIntent): Promise<boolean> {
    return this.#fenced(key, () => {
      checkSqliteCancel(this.connection.database, key); // #909: a new intent is a new send
      // recorded already — under the key, or under the digest of a secret since rotated
      if (this.#found(key) !== undefined) return false;
      const record = pendingOutboundCallOf(key, intent, this.clock.now());
      const { changes } = this.connection.database
        .prepare(
          `INSERT OR IGNORE INTO outbound_calls (${OUTBOUND_CALL_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`,
        )
        .run(
          key.scopeKey,
          key.idempotencyKey,
          key.name,
          key.tenantId,
          intent.rootExecutionId,
          record.status,
          JSON.stringify(record),
          key.businessKey ?? null,
          key.ownerId ?? null,
          key.threadId ?? null,
        );
      // the row was read absent in this transaction, so the insert cannot be ignored
      return oneRowChanged(changes);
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
      this.#changed(key, (found) => claimedOf(found, expected, claim, startedAt), true),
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
      this.#changed(
        key,
        (found) => endedOf(found, attemptOwner, ending, endedAt),
        false,
        expiresAt?.getTime() ?? null,
      ),
    );
  }

  async findByTenantIdAndIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<OutboundCallRecord | undefined> {
    const { sentWith } = await this.#settling;
    return this.connection.serve(
      () => sentWith(this.connection.database, tenantId, idempotencyKey)?.record,
    );
  }

  async settle(settling: OutboundCallSettling): Promise<boolean> {
    const { settledInFile } = await this.#settling;
    return this.connection.serve(() =>
      this.connection.transaction(() =>
        settledInFile(this.connection.database, settling, this.#now()),
      ),
    );
  }

  async pendingSince(before: Date): Promise<StalePendingCalls> {
    const { pendingInFile } = await this.#settling;
    return this.connection.serve(() => pendingInFile(this.connection.database, before));
  }

  findAllByTenantIdAndRootExecutionId(
    tenantId: string,
    rootExecutionId: string,
  ): Promise<readonly OutboundCallRecord[]> {
    const rows = this.connection.database
      .prepare(
        "SELECT record FROM outbound_calls WHERE tenant_id = ? AND root_execution_id = ? ORDER BY seq",
      )
      .all(tenantId, rootExecutionId);
    return Promise.resolve(rows.map(recordOf));
  }

  /**
   * A page of a tenant's calls in `status` (#825): keyset on `seq`, the row's declared rowid — kept
   * while it lives, through a `VACUUM` or a restore, and never given again. The cursor is the page's
   * last `seq`, as text.
   */
  findAllByTenantIdAndStatus(query: OutboundCallStatusQuery): Promise<Page<OutboundCallRecord>> {
    return sqlitePageOf(this.connection.database, query, recordOf);
  }

  async leaseStateOf(lease: OutboundCallLease): Promise<OutboundCallLeaseState> {
    const { sqliteLeaseStateOf } = await lazyLoad(import("../live-lease.js"));
    return this.connection.serve(() =>
      sqliteLeaseStateOf(this.connection.database, lease, this.clock.now()),
    );
  }

  deleteExpired(now: Date): Promise<number> {
    const { changes } = this.connection.database
      .prepare("DELETE FROM outbound_calls WHERE expires_at IS NOT NULL AND expires_at <= ?")
      .run(now.getTime());
    return Promise.resolve(Number(changes));
  }

  #found(key: EffectKey): OutboundCallRecord | undefined {
    return recordFound(this.connection.database, key);
  }

  /**
   * A fenced change of the key's intent, written under the key's token; none recorded → nothing.
   * Synchronous: the caller serves it (`connection.serve`).
   */
  #changed(
    key: EffectKey,
    change: (found: OutboundCallRecord) => OutboundCallRecord | undefined,
    isSend: boolean,
    expiresAt: number | null = null,
  ): boolean {
    return this.#inFence(key, () => {
      if (isSend) checkSqliteCancel(this.connection.database, key);
      const found = this.#found(key);
      if (found === undefined) return false;
      const changed = change(found);
      return (
        changed !== undefined &&
        writtenOver(this.connection.database, key, { changed, found, expiresAt })
      );
    });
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

  /** Clears the file's write-ahead log of what an erasure overwrote (#1471 AC7). */
  readonly scrubStorage = scrubbingOn(() => this.connection);
}

sqliteImplementation(SqliteOutboundCallRepository);
