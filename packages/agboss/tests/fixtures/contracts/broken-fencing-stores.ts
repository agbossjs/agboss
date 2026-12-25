import { AmbientBuffer, bufferOfWork, withBuffer } from "./ambient-buffer.js";
export { AmbientBuffer as BufferedTransaction };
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
 * Deliberately broken fencing stores (#526 AC3, AC6): each gets one thing wrong the way a port to
 * another database does, and `storeConformance` must catch it — a fenced effect whose lease check
 * and write are two steps (check, then write), one whose business rows land outside its
 * transaction, a `leaseStateOf` that reads, then closes in a second step, a audit log on the row
 * schema of before #508, and stores that declare no backend or another one than their leases'.
 * The `fencing-*.contract-fixture.ts` files run a store set with one of them.
 */
import {
  ExecutionAuditEventKind,
  OutboundCallEventOutcome,
  OutboundCallLeaseState,
  type ExecutionAuditEventRecord,
} from "../../../src/infrastructure/execution-audit-log.repository.js";
import { InMemoryExecutionAuditLogRepository } from "../../../src/infrastructure/in-memory-execution-audit-log.repository.js";
import {
  InMemoryExecutionLeaseRepository,
  LeaseCheck,
} from "../../../src/infrastructure/execution-lease.repository.js";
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
import { checkInMemoryCancel, treeKeyOf } from "../../../src/infrastructure/in-memory-database.js";
import { prunedFencedAt } from "../../../src/infrastructure/in-memory-effect-expiry.js";
import {
  checkInMemoryFence,
  InMemoryFencedEffectRepository,
  raiseInMemoryMark,
} from "../../../src/infrastructure/in-memory-fenced-effect.repository.js";
import { type OutboundCallLease } from "../../../src/infrastructure/outbound-call.repository.js";
import { InMemoryOutboundCallRepository } from "../../../src/infrastructure/in-memory-outbound-call.repository.js";
import type {
  FencedEffectTarget,
  OutboundCallTarget,
} from "../../../src/testing/contracts/index.js";
import {
  sharedInMemory,
  type InstanceSeam,
  type StoreFactory,
} from "../../infrastructure/contracts/store-kinds.js";

/** One real millisecond: the gap a network round trip leaves between a read and a write. */
const roundTrip = () => new Promise((resolve) => setTimeout(resolve, 1));

interface StoredResult extends EffectUndoFacts {
  readonly token: number;
  readonly storedAt: number;
  readonly expiresAt: number | null;
  readonly result: string;
  readonly fingerprint?: string;
  readonly origin?: unknown;
}

/** What both broken effect stores share: the seam, the results of the test, the replay. */
abstract class BrokenEffects extends FencedEffectRepository {
  static override readonly store: StoreDescriptor = { backend: "in-memory" };

  constructor(
    protected readonly seam: InstanceSeam,
    protected readonly results: Map<string, StoredResult>,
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
    this.check(key);
    return markedOver(this.results, key, request);
  }

  async relyOn(
    key: EffectKey,
    request: RelianceRequest,
  ): Promise<EffectReliance<IdempotencyRunOutcome<unknown>>> {
    await Promise.resolve();
    this.check(key);
    return reliedOver(this.results, key, request);
  }

  /** The stored result of `key`, replayed. */
  protected replayOf<TResult>(
    key: EffectKey,
    stored: StoredResult,
  ): IdempotencyRunOutcome<TResult> {
    const writer = replayWriterOf(key, stored);
    return {
      status: IdempotencyRunStatus.Replayed,
      result: JSON.parse(stored.result) as TResult,
      token: stored.token,
      ...writer,
    };
  }

  /** Stores `key`'s result: Ran. */
  protected stored<TResult>(key: EffectKey, result: unknown): IdempotencyRunOutcome<TResult> {
    const text = this.storedResultOf(key, result);
    this.results.set(stepIdentityOf(key), {
      token: key.token,
      storedAt: this.seam.storeClock.now().getTime(),
      expiresAt: key.expiresAt?.getTime() ?? null,
      result: text,
      ...storedKeyFactsOf(key),
    });
    return {
      status: IdempotencyRunStatus.Ran,
      result: JSON.parse(text) as TResult,
      token: key.token,
    };
  }

  protected check(key: EffectKey): void {
    checkInMemoryFence(this.seam.database, this.seam.storeClock, key);
    raiseInMemoryMark(this.seam.database, this.seam.storeClock, key);
  }
}

/**
 * Check, then write: the lease and the key are read, a round trip passes, then the work runs and
 * its rows and result are written — nothing re-checked, nothing locked. A takeover in the gap and
 * the new holder's write of the same key both land: a double charge.
 */
export class CheckThenWriteEffects extends BrokenEffects {
  protected async runInTransaction<TResult>(
    key: EffectKey,
    work: FencedEffectWork<TResult>,
  ): Promise<IdempotencyRunOutcome<TResult>> {
    this.check(key);
    const found = this.results.get(stepIdentityOf(key));
    await roundTrip();
    if (found !== undefined) return this.replayOf(key, found);
    // the cancel's check as the package's store has it (#909): the rule this store breaks is another
    checkInMemoryCancel(this.seam.database, key);
    const transaction = new AmbientBuffer(false);
    const outcome = this.stored<TResult>(key, await withBuffer(transaction, work));
    for (const write of transaction.writes) write();
    return outcome;
  }
}

/**
 * The business rows outside the transaction: each lands as the work writes it, before the lease
 * is checked again — refused or thrown, the row stays.
 */
export class RowsOutsideEffects extends BrokenEffects {
  protected async runInTransaction<TResult>(
    key: EffectKey,
    work: FencedEffectWork<TResult>,
  ): Promise<IdempotencyRunOutcome<TResult>> {
    this.check(key);
    const found = this.results.get(stepIdentityOf(key));
    if (found !== undefined) return this.replayOf(key, found);
    checkInMemoryCancel(this.seam.database, key); // #909: the rule this store breaks is another
    const result = await withBuffer(new AmbientBuffer(true), work);
    await roundTrip();
    this.check(key);
    return this.stored<TResult>(key, result);
  }
}

/** The fenced-effect stores of `Effects` over the test's database, rows applied by its transaction. */
export const brokenEffects =
  (
    Effects: new (seam: InstanceSeam, results: Map<string, StoredResult>) => BrokenEffects,
  ): StoreFactory<FencedEffectTarget> =>
  (seam) => {
    const committed = sharedInMemory(seam, "broken-rows", (): string[] => []);
    return {
      effects: new Effects(
        seam,
        sharedInMemory(seam, "broken-results", () => new Map()),
      ),
      leases: new InMemoryExecutionLeaseRepository(
        seam.storeClock,
        seam.application,
        seam.database,
      ),
      rows: {
        insert: (row) => {
          bufferOfWork().onCommit(() => committed.push(row));
        },
        committed: () => Promise.resolve([...committed]),
      },
    };
  };

/** `leaseStateOf` as a SELECT, a round trip, then the close: a renewal between them is missed. */
class SelectThenCloseCalls extends InMemoryOutboundCallRepository {
  constructor(private readonly seam: InstanceSeam) {
    const leases = new InMemoryExecutionLeaseRepository(
      seam.storeClock,
      seam.application,
      seam.database,
    );
    super(seam.storeClock, seam.database, leases);
  }

  override async leaseStateOf(lease: OutboundCallLease) {
    const { tenantId, leaseExecutionId, token, holderInstanceId } = lease;
    const rows = this.seam.database.executionLeases;
    const key = treeKeyOf(tenantId, leaseExecutionId);
    const read = rows.get(key);
    // the one fault is the close's race: a named holder is compared as the real store does (#1689)
    const isOther =
      holderInstanceId !== undefined && read?.lease.holderInstanceId !== holderInstanceId;
    if (read === undefined || read.released || read.lease.token !== token || isOther)
      return OutboundCallLeaseState.Ended;
    if (read.lease.expiresAt > this.seam.storeClock.now()) return OutboundCallLeaseState.Live;
    await roundTrip();
    const row = rows.get(key);
    if (row !== undefined) rows.set(key, { ...row, released: true, isClosedByCheck: true });
    return OutboundCallLeaseState.LeaseClosed;
  }
}

export const selectThenCloseCalls: StoreFactory<OutboundCallTarget> = (seam) => ({
  calls: new SelectThenCloseCalls(seam),
  leases: new InMemoryExecutionLeaseRepository(seam.storeClock, seam.application, seam.database),
});

/** The #508 fields the row schema before it has no column for. */
const LOST = new Set(["supersededBy", "closedLease", "replayedFrom"]);

/** The outcomes of the audit log's row schema before #508. */
const OLD_OUTCOMES = new Set<string>([
  OutboundCallEventOutcome.Recorded,
  OutboundCallEventOutcome.Sent,
  OutboundCallEventOutcome.Replayed,
  OutboundCallEventOutcome.Reconciled,
  OutboundCallEventOutcome.NotSent,
  OutboundCallEventOutcome.Unknown,
  OutboundCallEventOutcome.Failed,
  OutboundCallEventOutcome.Joined,
]);

/**
 * A audit log on the row schema of before #508, as agbossjs/postgres's was: the #508 outcomes are
 * refused (a CHECK of its column), its fields have no column and are lost.
 */
export class PreSupersedeLeaseLog extends InMemoryExecutionAuditLogRepository {
  override save(record: ExecutionAuditEventRecord): Promise<void> {
    if (record.kind === ExecutionAuditEventKind.OutboundCall && !OLD_OUTCOMES.has(record.outcome))
      return Promise.reject(
        new Error(`new row violates check constraint "outcome": ${record.outcome}`),
      );
    // the record as its schema keeps it: less the fields it has no column for
    const kept = JSON.stringify(record, (field, value: unknown) =>
      LOST.has(field) ? undefined : value,
    );
    return super.save(JSON.parse(kept) as ExecutionAuditEventRecord);
  }
}

/** A fenced-effect store on another backend than the leases it checks. */
export class ElsewhereEffects extends InMemoryFencedEffectRepository {
  static override readonly store: StoreDescriptor = { backend: "redis" };
}

/** An outbound-call store that declares no backend. */
export class UndeclaredCalls extends InMemoryOutboundCallRepository {
  static override readonly store: StoreDescriptor = { backend: undefined };
}

/** An outbound-call store that opts out of the atomic lease check: not compared. */
export class UncheckedCalls extends InMemoryOutboundCallRepository {
  static override readonly store: StoreDescriptor = {
    backend: "redis",
    leaseCheck: LeaseCheck.WithoutDoubleChargeProtection,
    leaseCheckReason: "a test fixture: the lease is read outside the write",
  };
}

/** A lease store that declares no backend. */
export class UndeclaredLeases extends InMemoryExecutionLeaseRepository {
  static override readonly store: StoreDescriptor = { backend: undefined };
}
