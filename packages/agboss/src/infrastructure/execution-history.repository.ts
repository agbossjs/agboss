import { erasing, erasedHistory } from "./in-memory-erase.js";
import type { DataMap } from "./data-map.js";
import { EXECUTION_HISTORY_DATA_MAP } from "./service-data-maps.js";
import { Injectable } from "../components/decorators.js";
import type { ErrorRecord } from "../core/error-record.js";
import type { WorkflowRecord } from "../flow/context/execution-context.js";
import type { ExecutionRecord } from "../flow/runtime/execution-record.js";
import type { ComponentRecord } from "../flow/runtime/records.js";
import type { ExecutionAuditEventRecord } from "./execution-audit-log.repository.js";
import type { OutboundCallRecord } from "./outbound-call.repository.js";
import type { Page } from "../app/page.js";
import {
  matchesSearch,
  pageOfSearch,
  type ExecutionHistorySearch,
} from "./execution-history-search.js";
import { compactRecords, markedRecordOf } from "./execution-history-compaction.js";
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

/** How a kept execution stands: moving, resting at a pause, or ended. */
export enum ExecutionHistoryStatus {
  /** Started and moving: its header row, written before its first step (#1030). */
  Running = "running",
  Paused = "paused",
  Finished = "finished",
  Failed = "failed",
  Stopped = "stopped",
  Cancelled = "cancelled",
}

/** The application instance that wrote a record. */
export interface ApplicationRecord {
  readonly name: string;
  readonly version: string;
  readonly instanceId: string;
}

/** The context values an execution ran with (#261), masked: its tenant and its execution fields. */
export interface ExecutionContextRecord {
  readonly tenant: Readonly<Record<string, unknown>>;
  readonly execution: Readonly<Record<string, unknown>>;
}

/**
 * One piece of feedback on an execution (#1030): what a user or an operator said of it, its free
 * text masked by the workflow's PII policies before it is kept.
 */
export interface ExecutionFeedbackEntry {
  /** When it was given (ISO 8601, the application's `Clock`). */
  readonly recordedAt: string;
  /** How good the execution was: from -1 (bad) to 1 (good). */
  readonly score: number;
  /** Who gave it or how, in the caller's words (`thumbs`, `operator-review`). */
  readonly kind: string;
  /** Free-text tags, masked. */
  readonly tags: readonly string[];
  /** Free text, masked. */
  readonly comment?: string;
  /** What came of it for the person (`resolved`, `escalated`), in the caller's words. */
  readonly outcome?: string;
}

/** A mark that an execution is worth keeping whole: a payload compaction leaves it alone. */
export interface ExecutionAnomalyMark {
  /** Why it was marked, in a code. */
  readonly code: string;
  /** When (ISO 8601, the application's `Clock`). */
  readonly markedAt: string;
}

/** One root execution as the history keeps it: its record and its identity. */
export interface ExecutionHistoryRecord extends ExecutionRecord {
  readonly executionId: string;
  /** Its tree's root: its own id (only roots are kept; its children are in `children`). */
  readonly rootExecutionId: string;
  /** The execution it was launched by; none for a root (a mesh caller is its `origin`). */
  readonly parentExecutionId?: string;
  readonly threadId: string;
  readonly tenantId: string;
  readonly application: ApplicationRecord;
  readonly workflow: WorkflowRecord;
  readonly status: ExecutionHistoryStatus;
  /** When it started and, once it ended, when it ended (ISO 8601, the application's `Clock`). */
  readonly startedAt: string;
  readonly endedAt?: string;
  /** Where it started and with what (its start's input). */
  readonly start: ComponentRecord;
  readonly input: unknown;
  /** Where it finished and with what; none unless it finished. */
  readonly finish?: ComponentRecord;
  readonly output?: unknown;
  /** Its context values — a field marked `sensitive` hidden. */
  readonly contexts: ExecutionContextRecord;
  /** What failed or cancelled it; none otherwise. */
  readonly error?: ErrorRecord;
  /**
   * `true` when its checkpoint could not be unsealed (#1401) as it was stopped (#1458: `app.stop` overrides
   * the framework's hold when the key is lost for good): the record is the header only — ids, status, times —
   * and carries no path, scope, spend or contexts. Absent otherwise.
   */
  readonly checkpointUnreadable?: true;
  /**
   * Its tree's rows of the audit log (#501) when the record was saved, oldest first: who took its
   * lease over and which of its steps were handed over. None in a record saved before #501.
   */
  readonly auditLog?: readonly ExecutionAuditEventRecord[];
  /**
   * Every call its tree made that left the system (#505), in the order recorded, masked like the
   * record — so `agboss executions export` carries them. None in a record saved before #505.
   */
  readonly outboundCalls?: readonly OutboundCallRecord[];
  /**
   * What people said of it (#1030), oldest first. Written only by `appendFeedback`: a `save` keeps
   * the entries the row already has, so none is lost to a save of the same execution.
   */
  readonly feedback: readonly ExecutionFeedbackEntry[];
  /** Its anomaly marks; a `save` keeps those the row already has. */
  readonly anomalies: readonly ExecutionAnomalyMark[];
  /**
   * `true` when a payload compaction (#865, `compactPayloadsBefore`) stripped its heavy payloads: the
   * record is the header, the path, the spend, the error, the finish, `feedback` and `anomalies` only —
   * no input or output, no scope, steps, tool calls, retrievals, children, pauses, contexts, audit rows
   * or outbound calls. A trace promotion (`--from-execution`) and `mine-traces` refuse it.
   * Absent otherwise.
   */
  readonly payloadCompacted?: true;
}

export abstract class ExecutionHistoryRepository {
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
   * Strips the heavy payloads (`compactedRecordOf`, in `execution-history-compaction.ts`) of every record that ended before `cutoff`, has
   * no feedback and no anomaly mark and is not compacted yet, each in one atomic step with its check,
   * and gives the number compacted. A record with feedback or a mark is never stripped, whichever of
   * the compaction and the `appendFeedback` or `markAnomaly` comes first: one that came first is seen
   * by the check, one that comes after finds the record compacted and adds to it.
   * (The recovery sweep, `now - fullPayloadGraceWindow`.)
   */
  abstract compactPayloadsBefore(cutoff: Date): Promise<number>;

  /**
   * Removes the header row of an execution that is still `Running` (the sweep reconciling a row a
   * crash left behind): `true` when it was removed; a row of any other status stays.
   */
  abstract deleteRunning(tenantId: string, executionId: string): Promise<boolean>;

  /**
   * Removes every record that ended before `cutoff` (the recovery sweep, `now - retention`) and gives
   * the number removed (`onTtlSweep`'s count).
   */
  abstract deleteExpired(cutoff: Date): Promise<number>;
}

/** The row key of a record (`\u0000` never occurs in an id). */
export const historyKeyOf = (tenantId: string, executionId: string): string =>
  `${tenantId}\u0000${executionId}`;

/** Oldest start first; one start: by execution id. */
const byStart = (left: ExecutionHistoryRecord, right: ExecutionHistoryRecord): number =>
  left.startedAt.localeCompare(right.startedAt) ||
  left.executionId.localeCompare(right.executionId);

/** A copy of a kept record. */
const copyOf = (record: ExecutionHistoryRecord): ExecutionHistoryRecord => structuredClone(record);

/** The built-in default: the records in this instance's memory, a copy of each. */
@Injectable({ deps: [IN_MEMORY_DATABASE] })
export class InMemoryExecutionHistoryRepository extends ExecutionHistoryRepository {
  /** What the store keeps of a person (#1470, ADR-0037). */
  static readonly dataMap: DataMap = EXECUTION_HISTORY_DATA_MAP;

  constructor(private readonly database: InMemoryDatabase) {
    super();
  }

  ping(): Promise<void> {
    return Promise.resolve();
  }

  save(record: ExecutionHistoryRecord): Promise<void> {
    const key = historyKeyOf(record.tenantId, record.executionId);
    const stored = this.database.executionHistory.get(key);
    this.database.executionHistory.set(
      key,
      structuredClone(
        stored === undefined
          ? record
          : {
              ...record,
              startedAt: stored.startedAt,
              feedback: stored.feedback,
              anomalies: stored.anomalies,
            },
      ),
    );
    return Promise.resolve();
  }

  appendFeedback(
    tenantId: string,
    executionId: string,
    entry: ExecutionFeedbackEntry,
  ): Promise<boolean> {
    const key = historyKeyOf(tenantId, executionId);
    const stored = this.database.executionHistory.get(key);
    if (stored === undefined) return Promise.resolve(false);
    this.database.executionHistory.set(key, {
      ...stored,
      feedback: [...stored.feedback, structuredClone(entry)],
    });
    return Promise.resolve(true);
  }

  markAnomaly(tenantId: string, executionId: string, mark: ExecutionAnomalyMark): Promise<boolean> {
    const key = historyKeyOf(tenantId, executionId);
    const stored = this.database.executionHistory.get(key);
    if (stored === undefined) return Promise.resolve(false);
    this.database.executionHistory.set(key, markedRecordOf(stored, structuredClone(mark)));
    return Promise.resolve(true);
  }

  compactPayloadsBefore(cutoff: Date): Promise<number> {
    return Promise.resolve(compactRecords(this.database.executionHistory, cutoff));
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

  deleteExpired(cutoff: Date): Promise<number> {
    let removed = 0;
    for (const [key, record] of this.database.executionHistory)
      if (record.endedAt !== undefined && Date.parse(record.endedAt) < cutoff.getTime()) {
        this.database.executionHistory.delete(key);
        removed += 1;
      }
    return Promise.resolve(removed);
  }

  /** The records that match, oldest start first, copies. */
  #where(matches: (record: ExecutionHistoryRecord) => boolean): Promise<ExecutionHistoryRecord[]> {
    const found = [...this.database.executionHistory.values()].filter(matches).sort(byStart);
    return Promise.resolve(found.map(copyOf));
  }

  /** Executes the data map's erasure for the scope (#1471, ADR-0037). */
  readonly eraseData = erasing(() => this.database, erasedHistory);
}
