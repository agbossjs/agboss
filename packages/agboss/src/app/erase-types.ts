import type { Milliseconds } from "../units/index.js";

/**
 * What `app.eraseData` takes and gives (#1471, ADR-0037): one operation, three selectors that erase — a
 * whole tenant, one owner of a tenant, one thread of a tenant — behind the cancel fence, and a report of
 * what was erased, kept and out of reach. Ids and counts only, never a payload.
 */

/** Which data a call erases: the tenant's (`tenantId` alone), one owner's or one thread's. */
export type EraseSelection =
  | {
      readonly tenantId?: string | undefined;
      readonly ownerId?: undefined;
      readonly threadId?: undefined;
    }
  | {
      readonly tenantId?: string | undefined;
      readonly ownerId: string;
      readonly threadId?: undefined;
    }
  | {
      readonly tenantId?: string | undefined;
      readonly ownerId?: undefined;
      readonly threadId: string;
    };

/** What a call does besides selecting. */
export interface EraseOptions {
  /** Reports what the scope reaches and changes nothing (no job, no block). */
  readonly dryRun?: boolean | undefined;
  /**
   * Go on when an undo has not drained within `undoDrainTimeout`: those trees are erased with their undo
   * unfinished, and the report lists them. Default: fail closed, the stuck trees returned and nothing erased.
   */
  readonly abandonUndo?: boolean | undefined;
  /** How long live trees may take to cancel and undo (default 30 s). */
  readonly undoDrainTimeout?: Milliseconds | undefined;
}

/** Where a request is. */
export enum EraseStatus {
  /** Nothing was changed: a dry run. */
  DryRun = "dry-run",
  /** A tree's undo did not drain in time and `abandonUndo` was not given: the block stays, nothing is erased. */
  BlockedByUndo = "blocked-by-undo",
  /** Another instance is running this request: call again for its report. */
  Running = "running",
  /** Everything ran; the report is final. */
  Completed = "completed",
  /** Called off in phase 1 (`app.cancelErasure`): nothing was erased and the block is released. */
  Cancelled = "cancelled",
}

/** Rows by collection of a store. */
export type EraseCounts = Readonly<Record<string, number>>;

/** What one store did. */
export interface StoreReport {
  readonly erased: EraseCounts;
  readonly tombstoned: EraseCounts;
  readonly cleared: EraseCounts;
  /** Collections the selector's keys cannot reach. */
  readonly notSelected: readonly string[];
}

/** What stays after an erasure, and why. */
export interface KeptReport {
  readonly store: string;
  readonly collection: string;
  readonly why: string;
}

/** The erasure report: one per request, the same on every call. */
export interface EraseReport {
  readonly jobId: string;
  readonly status: EraseStatus;
  readonly selector: {
    readonly tenantId: string;
    readonly ownerId?: string | undefined;
    readonly threadId?: string | undefined;
  };
  /**
   * The execution trees in scope, how many were cancelled live, and — for an owner or a thread — how many trees of
   * the tenant no key and no record ties to the selector (`notSelected`, kept: only a tenant erasure reaches them).
   */
  readonly trees: {
    readonly total: number;
    readonly cancelled: number;
    readonly notSelected: number;
  };
  /** By store (the infrastructure's name for it): what it erased, tombstoned and cleared. */
  readonly stores: Readonly<Record<string, StoreReport>>;
  readonly kept: readonly KeptReport[];
  /** Roots whose undo was abandoned (`abandonUndo`), or — status `blocked-by-undo` — that have not drained. */
  readonly unfinishedUndo: readonly string[];
  /** Said when an owner is erased: an actor's traces in other owners' executions are another selector's. */
  readonly notices: readonly string[];
  readonly outOfReach: {
    readonly tracingBackend: true;
    readonly logs: true;
    readonly backups: true;
    readonly inFlightObjectStoragePuts: true;
    readonly gitEvalCases: {
      readonly selector: string;
      readonly erasedExecutionCount: number;
      readonly erasedThreadCount: number;
      readonly sampleExecutionIds: readonly string[];
      readonly sampleThreadIds: readonly string[];
      readonly truncated: boolean;
    };
  };
}

/** `app.eraseData` — a member of `App`. */
export interface EraseCommands {
  /**
   * Erases by key behind the cancel fence (#1471, ADR-0037): a tenant, an owner or a thread. Every request is
   * a durable job: it blocks new starts for the selector, cancels the live trees and drains their undo
   * (`undoDrainTimeout`), marks each tree erased (irreversible: no instance writes for it afterwards) and then
   * every store executes its data map. A crash is finished by calling it again (or the recovery sweep) and
   * returns the same report. An unknown owner returns a report of zeros. The report says what is out of reach.
   */
  eraseData(selection: EraseSelection, options?: EraseOptions): Promise<EraseReport>;

  /**
   * Calls a request off while it is in phase 1 (its status `blocked-by-undo`: an undo that does not drain, or a
   * request made by mistake): atomically sets the job `cancelled` and releases its block, so new starts for the
   * selector are accepted again. The trees it already cancelled stay cancelled. Once phase 2 began (`erased_at`
   * is irreversible) or after completion it fails closed: `ErasureCannotCancelError` (`erasure.cannot-cancel`);
   * an id no request has: `ErasureError`. Asking for a request already cancelled returns its report again.
   */
  cancelErasure(jobId: string): Promise<EraseReport>;

  /**
   * Where a request is, by its id (what `agboss erase status <jobId>` shows): the final report once completed,
   * the progress so far otherwise; `undefined` for an id no request has.
   */
  erasureStatus(jobId: string): Promise<EraseReport | undefined>;
}
