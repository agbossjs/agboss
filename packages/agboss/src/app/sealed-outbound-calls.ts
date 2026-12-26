import { StoreError } from "../core/error-families/store-errors.js";
import type { CostCounter } from "../infrastructure/cost-ledger.repository.js";
import type { OutboundCallLeaseState } from "../infrastructure/execution-audit-log.repository.js";
import type { EffectKey } from "../infrastructure/fenced-effect.repository.js";
import {
  Reliance,
  type RelianceRequest,
  type UndoMarkAnswer,
  type UndoMarkRequest,
} from "../infrastructure/effect-undo.js";
import {
  OutboundCallRepository,
  OutboundCallStatus,
  type OutboundCallClaim,
  type OutboundCallEnding,
  type OutboundCallFailure,
  type OutboundCallIntent,
  type OutboundCallLease,
  type OutboundCallRecord,
  type OutboundCallReliance,
  type OutboundCallSettling,
  type OutboundCallState,
  type OutboundCallStatusQuery,
  type PendingCallCost,
  type StalePendingCalls,
} from "../infrastructure/outbound-call.repository.js";
import { PiiKeyPurpose, purposeKeyOf } from "../pii/key-hierarchy.js";
import {
  openedCallOf,
  plainOf,
  sealedText,
  unreadableCallOf,
  type SealSite,
} from "./outbound-call-envelope.js";
import type { Page } from "./page.js";
import { damagedCall } from "./hold-reason.js";
import { CheckpointUnsealError, type SealKeys } from "./sealed-checkpointer.js";
import { fronts } from "./store-call-bound.js";

/**
 * A row the store itself cannot read (`StoreError.UnreadableRecord`: it is no JSON, a field is missing) says as little
 * of what the call did as one no key opens: the same refusal, so the execution is held and nothing takes its place.
 */
async function readable<T>(call: Promise<T>): Promise<T> {
  try {
    return await call;
  } catch (error) {
    throw error instanceof StoreError.UnreadableRecord ? damagedCall(error) : error;
  }
}

/**
 * The application's outbound calls sealed at rest (#1763): with a `piiSecret` each call's `request`, `result` and
 * `failure.message` — an error's text often quotes the request — are AES-256-GCM under the key derived for them (`PiiKeyPurpose.OutboundCallSeal`), bound to the call's tenant, tree,
 * name and idempotency key, before they reach the store — any `OutboundCallRepository`, which keeps them in the text columns it has. They
 * are opened on every read, with the current key, then the previous one. Nothing else is read under a key — an
 * envelope neither opens, one that was cut, a text that is not sealed at all — nor, with no `piiSecret` any more, any
 * envelope: none is handed on as if it were the call's request, result or error. `findByKey`, which decides whether a
 * call is made, throws a `CheckpointUnsealError`, as it does for a row its store cannot read; a listing marks a row that
 * does not open `unreadable` and shows the others. An empty text is one an erasure left: it reads empty.
 */
export class SealingOutboundCallsRepository extends OutboundCallRepository {
  /** The keys a read tries, the one a write seals under first; none: nothing is sealed. */
  readonly #keys: readonly Buffer[];

  constructor(
    readonly calls: OutboundCallRepository,
    keys: SealKeys | undefined,
  ) {
    super();
    const roots = keys === undefined ? [] : [keys.key, keys.previousKey];
    this.#keys = roots
      .filter((root) => root !== undefined)
      .map((root) => purposeKeyOf(root, PiiKeyPurpose.OutboundCallSeal));
    // an erasure, its data map and the file's scrub are the store's own (`targetOf`)
    fronts(this, calls);
  }

  ping(): Promise<void> {
    return this.calls.ping();
  }

  async findByKey(key: EffectKey): Promise<OutboundCallRecord | undefined> {
    const found = await readable(this.calls.findByKey(key));
    return found === undefined ? undefined : this.#opened(found);
  }
  async findByKeyAndAttemptOwner(
    key: EffectKey,
    attemptOwner: string,
  ): Promise<OutboundCallRecord | undefined> {
    const found = await readable(this.calls.findByKeyAndAttemptOwner(key, attemptOwner));
    return found === undefined ? undefined : this.#opened(found);
  }

  async saveIfAbsent(key: EffectKey, intent: OutboundCallIntent): Promise<boolean> {
    const { tenantId, name } = key;
    const site: SealSite = {
      tenantId,
      rootExecutionId: intent.rootExecutionId,
      name,
      idempotencyKey: intent.idempotencyKey,
      part: "request",
    };
    const request = this.#sealed(site, intent.request);
    return readable(this.calls.saveIfAbsent(key, { ...intent, request }));
  }

  async markPending(
    key: EffectKey,
    expected: OutboundCallState,
    claim: OutboundCallClaim,
  ): Promise<boolean> {
    if (claim.request !== undefined) {
      // the row the claim is compared with, as the store finds it
      const request = await this.#sealedOf(key, expected.attemptOwner, "request", claim.request);
      if (request === undefined) return false;
      return readable(this.calls.markPending(key, expected, { ...claim, request }));
    }
    return readable(this.calls.markPending(key, expected, claim));
  }

  async markCompleted(
    key: EffectKey,
    attemptOwner: string,
    result: string,
    expiresAt: Date | null,
  ): Promise<boolean> {
    const sealed = await this.#sealedOf(key, attemptOwner, "result", result);
    if (sealed === undefined) return false;
    return readable(this.calls.markCompleted(key, attemptOwner, sealed, expiresAt));
  }

  async markFailed(
    key: EffectKey,
    attemptOwner: string,
    failure: OutboundCallFailure,
    expiresAt: Date | null,
  ): Promise<boolean> {
    const message = await this.#sealedOf(key, attemptOwner, "failure", failure.message);
    if (message === undefined) return false;
    return readable(this.calls.markFailed(key, attemptOwner, { ...failure, message }, expiresAt));
  }

  markUndoBegun(key: EffectKey, request: UndoMarkRequest): Promise<UndoMarkAnswer> {
    return readable(this.calls.markUndoBegun(key, request));
  }

  async relyOn(key: EffectKey, request: RelianceRequest): Promise<OutboundCallReliance> {
    const answer = await readable(this.calls.relyOn(key, request));
    return answer.reliance === Reliance.Relied
      ? { ...answer, record: this.#opened(answer.record) }
      : answer;
  }

  /** What an operator reads: a row no key opens is marked, as in a listing, for its outcome can be told all the same. */
  async findByTenantIdAndIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<OutboundCallRecord | undefined> {
    const found = await readable(
      this.calls.findByTenantIdAndIdempotencyKey(tenantId, idempotencyKey),
    );
    return found === undefined ? undefined : this.#listed(found);
  }

  /** The end is sealed as an attempt's own is: every row sent with one key is of one step, so of one tree and one name. */
  async settle(settling: OutboundCallSettling): Promise<boolean> {
    const { tenantId, idempotencyKey, ending } = settling;
    const found = await readable(
      this.calls.findByTenantIdAndIdempotencyKey(tenantId, idempotencyKey),
    );
    if (found === undefined) return false;
    return readable(this.calls.settle({ ...settling, ending: this.#sealedEnding(found, ending) }));
  }

  async pendingSince(before: Date): Promise<StalePendingCalls> {
    const { count, oldest } = await readable(this.calls.pendingSince(before));
    return { count, ...(oldest === undefined ? {} : { oldest: this.#listed(oldest) }) };
  }

  findAllPendingByCounters(counters: readonly CostCounter[]): Promise<readonly PendingCallCost[]> {
    return readable(this.calls.findAllPendingByCounters(counters));
  }

  async findAllByTenantIdAndRootExecutionId(
    tenantId: string,
    rootExecutionId: string,
  ): Promise<readonly OutboundCallRecord[]> {
    const found = await this.calls.findAllByTenantIdAndRootExecutionId(tenantId, rootExecutionId);
    return found.map((record) => this.#listed(record));
  }

  async findAllByTenantIdAndStatus(
    query: OutboundCallStatusQuery,
  ): Promise<Page<OutboundCallRecord>> {
    const page = await this.calls.findAllByTenantIdAndStatus(query);
    return { ...page, items: page.items.map((record) => this.#listed(record)) };
  }

  deleteExpired(now: Date): Promise<number> {
    return this.calls.deleteExpired(now);
  }

  leaseStateOf(lease: OutboundCallLease): Promise<OutboundCallLeaseState> {
    return this.calls.leaseStateOf(lease);
  }

  /**
   * What an attempt starts or ended with, sealed; `undefined` when `attemptOwner` owns no call of `key`. It is bound to the tree
   * of the row that attempt owns (#1868), which another execution may have recorded: read first. A row's tree never changes,
   * and an attempt is owned in one row only, so the store's compare-and-set still decides.
   */
  async #sealedOf(
    key: EffectKey,
    attemptOwner: string,
    part: SealSite["part"],
    text: string,
  ): Promise<string | undefined> {
    if (this.#keys.length === 0) return plainOf(text);
    const found = await readable(this.calls.findByKeyAndAttemptOwner(key, attemptOwner));
    return found === undefined ? undefined : this.#sealed({ ...found, part }, text);
  }

  #sealedEnding(row: OutboundCallRecord, ending: OutboundCallEnding): OutboundCallEnding {
    if (ending.status === OutboundCallStatus.Completed)
      return { ...ending, result: this.#sealed({ ...row, part: "result" }, ending.result) };
    const message = this.#sealed({ ...row, part: "failure" }, ending.failure.message);
    return { ...ending, failure: { ...ending.failure, message } };
  }

  #sealed(site: SealSite, text: string): string {
    const [current] = this.#keys;
    return current === undefined ? plainOf(text) : sealedText(current, site, text);
  }

  /** A row of a listing: one that no key opens hides no other from an operator. */
  #listed(record: OutboundCallRecord): OutboundCallRecord {
    try {
      return this.#opened(record);
    } catch (error) {
      if (error instanceof CheckpointUnsealError) return unreadableCallOf(record);
      throw error;
    }
  }

  #opened(record: OutboundCallRecord): OutboundCallRecord {
    return openedCallOf(this.#keys, record);
  }
}
