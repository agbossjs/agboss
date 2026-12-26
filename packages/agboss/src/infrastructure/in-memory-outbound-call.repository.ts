import { inMemoryProbing, outboundCallRows } from "./in-memory-tree-probe.js";
import { erasing, tombstonedOutboundCalls } from "./in-memory-erase.js";
import type { ActorKeyring } from "./actor-keys.js";
import type { ActorAnonymisation } from "./execution-erasure.js";
import type { DataMap } from "./data-map.js";
import { OUTBOUND_CALL_DATA_MAP } from "./service-data-maps.js";
import type { EffectKey } from "./fenced-effect.repository.js";
import { Injectable } from "../components/decorators.js";
import { OutboundCallStatus } from "./outbound-call-status.js";
import { OutboundCallRepository } from "./outbound-call.repository.js";
import { StoreClock, lazyLoad } from "./clock.js";
import { ExecutionLeaseRepository, type StoreDescriptor } from "./execution-lease.repository.js";
import {
  checkInMemoryFence,
  inMemoryLeaseMismatch,
  raiseInMemoryMark,
} from "./in-memory-fenced-effect.repository.js";
import { pendingOutboundCallOf } from "./fenced-effect-key.js";
import { callsOfTree, changedIn, foundFor, recordedIn } from "./in-memory-outbound-call-rows.js";
import { inMemoryPageOf, type OutboundCallStatusQuery } from "./outbound-call-pages.js";
import type { Page } from "../app/page.js";
import {
  checkInMemoryCancel,
  IN_MEMORY_DATABASE,
  type InMemoryDatabase,
} from "./in-memory-database.js";
import { prunedCallsAt } from "./in-memory-effect-expiry.js";
import { markedCall, reliedCall } from "./in-memory-effect-undo.js";
import type { RelianceRequest, UndoMarkAnswer, UndoMarkRequest } from "./effect-undo.js";
import type { OutboundCallLeaseState } from "./execution-audit-log.repository.js";
import type { CostCounter } from "./cost-ledger.repository.js";
import type { OutboundCallClaim, OutboundCallEnding } from "./outbound-call-record.js";
import type { OutboundCallLease, OutboundCallState } from "./outbound-call-record.js";
import type { OutboundCallFailure, OutboundCallIntent } from "./outbound-call-record.js";
import type { OutboundCallRecord, OutboundCallReliance } from "./outbound-call-record.js";
import type { OutboundCallSettling, PendingCallCost } from "./outbound-call-record.js";
import type { StalePendingCalls } from "./outbound-call-record.js";

/**
 * The built-in default (#505): the intents in the instance's `InMemoryDatabase`, beside the
 * in-memory leases and the scopes' marks it checks — the instances of one test share them. Every
 * fenced method checks the key's lease and the scope's mark first, then raises the mark.
 */
@Injectable({ deps: [StoreClock, IN_MEMORY_DATABASE, ExecutionLeaseRepository] })
export class InMemoryOutboundCallRepository extends OutboundCallRepository {
  /** What the store keeps of a person (#1470, ADR-0037). */
  static readonly dataMap: DataMap = OUTBOUND_CALL_DATA_MAP;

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
  }

  /**
   * How it changes an intent (#658), loaded when the store is made, not with the root import (its
   * module budget): long loaded by the first change.
   */
  readonly #changes = lazyLoad(import("./outbound-call-changes.js"));

  /** What settles a call outside its lease, loaded as `#changes` is. */
  readonly #settling = lazyLoad(import("./in-memory-outbound-call-settle.js"));

  /** The store's time as a record keeps it (#658: when a read by key read). */
  #now(): string {
    return this.clock.now().toISOString();
  }

  ping(): Promise<void> {
    return Promise.resolve();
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
      const { found } = foundFor(this.database, key, attemptOwner);
      // a copy of the row, read now (#658)
      return found === undefined ? undefined : { ...structuredClone(found), readAt: this.#now() };
    });
  }

  saveIfAbsent(key: EffectKey, intent: OutboundCallIntent): Promise<boolean> {
    return this.#fenced(key, () => {
      checkInMemoryCancel(this.database, key); // #909: a new intent is a new send
      const { row, found } = foundFor(this.database, key);
      if (found !== undefined) return false;
      recordedIn(this.database, row, key, pendingOutboundCallOf(key, intent, this.clock.now()));
      return true;
    });
  }

  async markPending(
    key: EffectKey,
    expected: OutboundCallState,
    claim: OutboundCallClaim,
  ): Promise<boolean> {
    const { claimedOf } = await this.#changes;
    // #909: a new attempt is a new send, refused after the tree's cancel
    return this.#changed(key, (found) => claimedOf(found, expected, claim, this.clock.now()), true);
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
    const { endedOf } = await this.#changes;
    const endedAt = this.clock.now().toISOString();
    return this.#changed(
      key,
      (found) => endedOf(found, attemptOwner, ending, endedAt),
      false,
      expiresAt?.getTime() ?? null,
    );
  }

  markUndoBegun(key: EffectKey, request: UndoMarkRequest): Promise<UndoMarkAnswer> {
    return this.#fenced(key, () => markedCall(this.database, key, request));
  }

  relyOn(key: EffectKey, request: RelianceRequest): Promise<OutboundCallReliance> {
    return this.#fenced(key, () => reliedCall(this.database, key, request, this.#now()));
  }

  async #withSettling<T>(
    work: (settling: typeof import("./in-memory-outbound-call-settle.js")) => T,
  ): Promise<T> {
    return work(await this.#settling);
  }

  findByTenantIdAndIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<OutboundCallRecord | undefined> {
    return this.#withSettling((s) =>
      structuredClone(s.inMemorySentWith(this.database, tenantId, idempotencyKey)[0]?.record),
    );
  }

  settle(settling: OutboundCallSettling): Promise<boolean> {
    return this.#withSettling((s) => s.inMemorySettled(this.database, settling, this.#now()));
  }

  pendingSince(before: Date): Promise<StalePendingCalls> {
    return this.#withSettling((s) => s.inMemoryPendingSince(this.database, before));
  }

  findAllPendingByCounters(counters: readonly CostCounter[]): Promise<readonly PendingCallCost[]> {
    return this.#withSettling((s) => s.inMemoryPendingByCounters(this.database, counters));
  }

  /** The key of the write guard: an operator who settled a call is an actor (#1471). */
  bindActorKeyring(keyring: ActorKeyring | undefined): void {
    this.database.actors.keyring = keyring;
  }

  /** Replaces an operator in the settlements of the tenant's calls (#1471). */
  async anonymiseActor(request: ActorAnonymisation): Promise<Readonly<Record<string, number>>> {
    const { inMemoryCallsAnonymised } = await this.#settling;
    return inMemoryCallsAnonymised(this.database, request);
  }

  findAllByTenantIdAndRootExecutionId(
    tenantId: string,
    rootExecutionId: string,
  ): Promise<readonly OutboundCallRecord[]> {
    return Promise.resolve(callsOfTree(this.database, tenantId, rootExecutionId));
  }

  findAllByTenantIdAndStatus(query: OutboundCallStatusQuery): Promise<Page<OutboundCallRecord>> {
    return inMemoryPageOf(this.database, query);
  }

  async leaseStateOf(lease: OutboundCallLease): Promise<OutboundCallLeaseState> {
    const { inMemoryLeaseStateOf } = await lazyLoad(import("./live-lease.js"));
    return inMemoryLeaseStateOf(this.database, lease, this.clock.now());
  }

  deleteExpired(now: Date): Promise<number> {
    return Promise.resolve(prunedCallsAt(this.database, now.getTime()));
  }

  /**
   * A fenced change of the key's intent, written under the key's lease and token; none recorded, or
   * `change` declines (`undefined`) → nothing, `false`.
   */
  #changed(
    key: EffectKey,
    change: (found: OutboundCallRecord) => OutboundCallRecord | undefined,
    isSend: boolean,
    expiresAt?: number | null,
  ): Promise<boolean> {
    return this.#fenced(key, () => {
      if (isSend) checkInMemoryCancel(this.database, key);
      return changedIn(this.database, key, change, expiresAt);
    });
  }

  /** `work` after the fencing checks (the mark raised): one synchronous step, nothing in between. */
  #fenced<TValue>(key: EffectKey, work: () => TValue): Promise<TValue> {
    const mismatch = inMemoryLeaseMismatch(this, this.leases);
    if (mismatch !== undefined) return Promise.reject(mismatch);
    return new Promise((resolve) => {
      checkInMemoryFence(this.database, this.clock, key);
      raiseInMemoryMark(this.database, this.clock, key);
      resolve(work());
    });
  }

  /** Executes the data map's erasure for the scope (#1471, ADR-0037). */
  readonly eraseData = erasing(() => this.database, tombstonedOutboundCalls);

  /** Whether the store holds data of an ended tree (#1689): the rows its erasure selects, by the same keys. */
  readonly holdsDataOf = inMemoryProbing(() => this.database, outboundCallRows);
}
