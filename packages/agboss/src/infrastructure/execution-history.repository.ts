import type { StoreDescriptor } from "./execution-lease-contract.js";
import { inMemoryProbing, historyRows } from "./in-memory-tree-probe.js";
import { refusedIfGoneInMemory } from "./in-memory-erasure-late.js";
import { stepOf } from "./in-memory-step.js";
import { erasing, erasedHistory } from "./in-memory-erase.js";
import type { DataMap } from "./data-map.js";
import * as actors from "./in-memory-history-actors.js";
import type { AnonymisableStore } from "./execution-erasure.js";
import { EXECUTION_HISTORY_DATA_MAP } from "./service-data-maps.js";
import { Injectable } from "../components/decorators.js";
import {
  ExecutionHistoryStatus,
  type ExecutionAnomalyMark,
  type ExecutionFeedbackEntry,
  type ExecutionHistoryRecord,
  type ExecutionSteerEntry,
  type OwedEffectsReport,
} from "./execution-history-types.js";

export {
  ExecutionHistoryStatus,
  ExecutionSteerStatus,
  type ExecutionSteerEntry,
  type ApplicationRecord,
  type ExecutionAnomalyMark,
  type ExecutionContextRecord,
  type ExecutionFailedStep,
  type ExecutionFeedbackEntry,
  type ExecutionHistoryRecord,
  type ExecutionTreeSummary,
  type OwedEffect,
  type OwedEffectsReport,
} from "./execution-history-types.js";
import type { Page } from "../app/page.js";
import {
  matchesSearch,
  pageOfSearch,
  type ExecutionHistorySearch,
} from "./execution-history-search.js";
import {
  compactRecords,
  markedRecordOf,
  savedOverStored,
  steeredRecordOf,
} from "./execution-history-compaction.js";
import { owedRecordOf } from "./execution-history-owed.js";
import { copyOf, recordsWhere, removedExpired } from "./in-memory-history-rows.js";
import { IN_MEMORY_DATABASE, type InMemoryDatabase } from "./in-memory-database.js";

/**
 * Infrastructure (#401 PR 1, S2 Q2 / Q3): the history of an application's root executions — one
 * `ExecutionHistoryRecord` each, its `ExecutionRecord` with who and what it was, PII-masked as its
 * traces are. Kept only when `@Application({ retention: { executionRecords } })` says how long (unset →
 * nothing is kept), saved when its tree rests or ends and removed by the recovery sweep on the
 * `Clock` once it ended longer ago than that. Listed only in `@Application({ providers })`; the
 * built-in default is in memory, `SqliteExecutionHistoryRepository` keeps it in the application's
 * SQLite file. `agboss executions export` reads it.
 */

export abstract class ExecutionHistoryRepository {
  /** The store's backend and whether it sweeps by workflow (`sweepsByWorkflow`, #1318); undeclared by default. */
  static readonly store: StoreDescriptor = { backend: undefined };

  /** Whether the store answers (#300): one fast round trip. */
  abstract ping(): Promise<void>;

  /**
   * Saves a record, replacing the one of its tenant and execution — atomically, keeping what the
   * stored row holds and a record never carries: its `feedback` entries, its `anomalies` and the
   * `startedAt` it first had (the keyset position of the row never moves). A row that is not there
   * yet is written as given. So feedback appended while an execution runs or rests is never lost
   * to the save that finishes it, in either order of the two.
   */
  abstract save(record: ExecutionHistoryRecord): Promise<void>;

  /** The record of one execution of a tenant; `undefined` when none is kept. */
  abstract findByTenantIdAndExecutionId(
    tenantId: string,
    executionId: string,
  ): Promise<ExecutionHistoryRecord | undefined>;

  /** The records of one execution id, whatever its tenant (an operator's lookup, `agboss generate`). */
  abstract findAllByExecutionId(executionId: string): Promise<ExecutionHistoryRecord[]>;

  /** The records of a thread — its turns —, oldest start first. */
  abstract findAllByTenantIdAndThreadId(
    tenantId: string,
    threadId: string,
  ): Promise<ExecutionHistoryRecord[]>;

  /**
   * The records a search reads, oldest start first (then tenant, then execution id), a page of
   * them by a keyset cursor: the filters run in the store, over its indexes. A cursor no page of
   * this query gave is a `RangeError`.
   */
  abstract query(search: ExecutionHistorySearch): Promise<Page<ExecutionHistoryRecord>>;

  /**
   * Appends one piece of feedback to the record of `(tenantId, executionId)` in one atomic step,
   * whatever its status — moving, paused or ended; `false`, and nothing written, when the
   * store has no such record.
   */
  abstract appendFeedback(
    tenantId: string,
    executionId: string,
    entry: ExecutionFeedbackEntry,
  ): Promise<boolean>;

  /**
   * Adds one anomaly mark to the record of `(tenantId, executionId)` in one atomic step, whatever its
   * status, so a payload compaction never strips it (#865); `false`, and nothing written, when the
   * store has no such record. A mark with a `code` the record already has is kept once (the first
   * `markedAt` stays): marking again is not an error.
   */
  abstract markAnomaly(
    tenantId: string,
    executionId: string,
    mark: ExecutionAnomalyMark,
  ): Promise<boolean>;

  /**
   * Merges one operator directive into the record of `(tenantId, executionId)` by its `steerId` in one
   * atomic step, whatever its status (#1529, `steeredRecordOf`: a settled directive never moves again);
   * `false`, and nothing written, when the store has no such record. A `save` keeps the row's directives
   * and a payload compaction keeps them too.
   */
  abstract recordSteer(
    tenantId: string,
    executionId: string,
    entry: ExecutionSteerEntry,
  ): Promise<boolean>;

  /**
   * Writes what one wait of an ending tree still owes (`owedEffects`, #1850) into the record of `(tenantId, executionId)` in
   * one atomic step, `owedRecordOf`: in place of what that wait reported before; an empty report takes it away. `false`, and
   * nothing written, when the store has no such record, when the execution has ended, and when a holder of a later token of
   * the same lease has reported: the token is compared in the step that writes. The next `save` drops what is owed, and keeps
   * the tokens while the execution has not ended (`savedOverStored`). The list is a report, never a guarantee: a holder that
   * dies leaves it as it was until the next one reports or the tree ends. Nothing may decide by it.
   */
  abstract recordOwedEffects(
    tenantId: string,
    executionId: string,
    report: OwedEffectsReport,
  ): Promise<boolean>;

  /**
   * Strips the heavy payloads (`compactedRecordOf`, in `execution-history-compaction.ts`) of up to `limit` records (every
   * matching record when `limit` is omitted) that ended before `cutoff`, have
   * no feedback and no anomaly mark and are not compacted yet, each in one atomic step with its check,
   * and gives the number compacted. A record with feedback or a mark is never stripped, whichever of
   * the compaction and the `appendFeedback` or `markAnomaly` comes first: one that came first is seen
   * by the check, one that comes after finds the record compacted and adds to it.
   * (The recovery sweep, `now - fullPayloadGraceWindow`, bounded batches per look.)
   */
  abstract compactPayloadsBefore(cutoff: Date, limit?: number): Promise<number>;

  /**
   * Removes the header row of an execution that is still `Running` (the sweep reconciling a row a
   * crash left behind): `true` when it was removed; a row of any other status stays.
   */
  abstract deleteRunning(tenantId: string, executionId: string): Promise<boolean>;

  /**
   * Removes every record that ended before `cutoff` (the recovery sweep, `now - retention`), or before the
   * cutoff of its workflow in `cutoffsByWorkflow` (by the record's `workflow.name`: a `@Workflow({ historyTtl })`
   * shorter than the application's retention, #1318), and gives the number removed (`onTtlSweep`'s count). A
   * workflow's cutoff only shortens: it never keeps a record the general one removes. A store that reads the map
   * declares `static store = { backend, sweepsByWorkflow: true }`; an application that needs it does not
   * assemble on one that does not (`[store.history-ttl-unsupported]`).
   */
  abstract deleteExpired(
    cutoff: Date,
    cutoffsByWorkflow?: ReadonlyMap<string, Date>,
  ): Promise<number>;
}

/** The row key of a record (`\u0000` never occurs in an id). */
export const historyKeyOf = (tenantId: string, executionId: string): string =>
  `${tenantId}\u0000${executionId}`;

/** The built-in default: the records in this instance's memory, a copy of each. */
@Injectable({ deps: [IN_MEMORY_DATABASE] })
export class InMemoryExecutionHistoryRepository extends ExecutionHistoryRepository {
  /** What the store keeps of a person (#1470, ADR-0037). */
  static readonly dataMap: DataMap = EXECUTION_HISTORY_DATA_MAP;
  static override readonly store: StoreDescriptor = {
    backend: "in-memory",
    sweepsByWorkflow: true,
  };

  constructor(private readonly database: InMemoryDatabase) {
    super();
  }

  ping(): Promise<void> {
    return Promise.resolve();
  }

  readonly bindActorKeyring = actors.bound(() => this.database);
  readonly anonymiseActor: AnonymisableStore["anonymiseActor"] = (r) =>
    Promise.resolve(actors.anonymised(this.database, r));

  save(record: ExecutionHistoryRecord): Promise<void> {
    return stepOf(() => {
      this.#saved(actors.guarded(this.database, record));
    });
  }

  #saved(record: ExecutionHistoryRecord): void {
    refusedIfGoneInMemory(this.database, record, "saveExecutionHistory");
    const key = historyKeyOf(record.tenantId, record.executionId);
    const stored = this.database.executionHistory.get(key);
    this.database.executionHistory.set(
      key,
      structuredClone(savedOverStored({ ...record, input: record.input ?? null }, stored)),
    );
  }

  appendFeedback(
    tenantId: string,
    executionId: string,
    entry: ExecutionFeedbackEntry,
  ): Promise<boolean> {
    return this.#merged(tenantId, executionId, (stored) => ({
      ...stored,
      feedback: [...stored.feedback, structuredClone(entry)],
    }));
  }

  markAnomaly(tenantId: string, executionId: string, mark: ExecutionAnomalyMark): Promise<boolean> {
    return this.#merged(tenantId, executionId, (stored) =>
      markedRecordOf(stored, structuredClone(mark)),
    );
  }

  recordSteer(tenantId: string, executionId: string, entry: ExecutionSteerEntry): Promise<boolean> {
    return this.#merged(tenantId, executionId, (stored) =>
      actors.guarded(this.database, steeredRecordOf(stored, structuredClone(entry))),
    );
  }

  recordOwedEffects(tenantId: string, id: string, report: OwedEffectsReport): Promise<boolean> {
    return this.#merged(tenantId, id, (stored) => owedRecordOf(stored, structuredClone(report)));
  }

  /** The stored record replaced by what `next` makes of it; `false`, nothing written, without one or when it makes none. */
  #merged(
    tenantId: string,
    executionId: string,
    next: (stored: ExecutionHistoryRecord) => ExecutionHistoryRecord | undefined,
  ): Promise<boolean> {
    const key = historyKeyOf(tenantId, executionId);
    const stored = this.database.executionHistory.get(key);
    const merged = stored === undefined ? undefined : next(stored);
    if (merged !== undefined) this.database.executionHistory.set(key, merged);
    return Promise.resolve(merged !== undefined);
  }

  compactPayloadsBefore(cutoff: Date, limit?: number): Promise<number> {
    return Promise.resolve(compactRecords(this.database.executionHistory, cutoff, limit));
  }

  deleteRunning(tenantId: string, executionId: string): Promise<boolean> {
    const key = historyKeyOf(tenantId, executionId);
    if (this.database.executionHistory.get(key)?.status !== ExecutionHistoryStatus.Running)
      return Promise.resolve(false);
    this.database.executionHistory.delete(key);
    return Promise.resolve(true);
  }

  findByTenantIdAndExecutionId(
    tenantId: string,
    executionId: string,
  ): Promise<ExecutionHistoryRecord | undefined> {
    const record = this.database.executionHistory.get(historyKeyOf(tenantId, executionId));
    return Promise.resolve(record === undefined ? undefined : copyOf(record));
  }

  findAllByExecutionId(executionId: string): Promise<ExecutionHistoryRecord[]> {
    return this.#where((record) => record.executionId === executionId);
  }

  findAllByTenantIdAndThreadId(
    tenantId: string,
    threadId: string,
  ): Promise<ExecutionHistoryRecord[]> {
    return this.#where((record) => record.tenantId === tenantId && record.threadId === threadId);
  }

  query(search: ExecutionHistorySearch): Promise<Page<ExecutionHistoryRecord>> {
    // a cursor or a limit no page gave rejects the promise (a `RangeError`), it is never thrown at the call
    return Promise.resolve().then(() => {
      const found = [...this.database.executionHistory.values()].filter((record) =>
        matchesSearch(record, search),
      );
      const page = pageOfSearch(found, search);
      return { ...page, items: page.items.map(copyOf) };
    });
  }

  deleteExpired(cutoff: Date, cutoffsByWorkflow?: ReadonlyMap<string, Date>): Promise<number> {
    return Promise.resolve(
      removedExpired(this.database.executionHistory, cutoff, cutoffsByWorkflow),
    );
  }

  /** The records that match, oldest start first, copies. */
  #where(matches: (record: ExecutionHistoryRecord) => boolean): Promise<ExecutionHistoryRecord[]> {
    return Promise.resolve(recordsWhere(this.database.executionHistory, matches));
  }

  /** Executes the data map's erasure for the scope (#1471, ADR-0037). */
  readonly eraseData = erasing(() => this.database, erasedHistory);

  /** Whether the store holds data of an ended tree (#1689): the rows its erasure selects, by the same keys. */
  readonly holdsDataOf = inMemoryProbing(() => this.database, historyRows);
}
