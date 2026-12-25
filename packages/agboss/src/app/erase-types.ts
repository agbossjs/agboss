import type { Milliseconds } from "../units/index.js";

/**
 * What `app.eraseData` takes and gives (#1471, ADR-0037): one operation, three selectors that erase — a
 * whole tenant, one owner of a tenant, one thread of a tenant — behind the cancel fence, and a report of
 * what was erased, kept and out of reach. Ids and counts only, never a payload.
 */

/** Which data a call erases: the tenant's (`tenantId` alone), one owner's or one thread's — or an actor's identity (`actorId`), anonymised. */
export type EraseSelection =
  | ActorSelection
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

/**
 * Anonymises one actor of a tenant (#1471, #1453 decisions 46, 118, 122): `actorId` is who answered a pause, who was
 * assigned, who gave a command — a name the application gave, not an owner. Nothing is deleted and no start is
 * blocked: the identity becomes one deterministic, tenant-scoped, one-way pseudonym in every store that names it. This
 * is keyed pseudonymisation (GDPR Art. 4(5), Decision 129): while an instance holds the `anonymisationSecret` /
 * `piiSecret`, a low-entropy id can be checked by brute force; it is irreversible only once the key is rotated out
 * and destroyed.
 */
export interface ActorSelection {
  readonly tenantId?: string | undefined;
  readonly actorId: string;
  readonly ownerId?: undefined;
  readonly threadId?: undefined;
}

/** One execution tree or thread an erasure reaches, as the provenance manifest names it: ids only. */
export interface ProvenanceEntry {
  readonly kind: "execution" | "thread";
  readonly tenantId: string;
  readonly id: string;
}

/** Where the provenance manifest goes: called once per tree root and per thread, in the order met, before anything is erased. */
export type ProvenanceSink = (entry: ProvenanceEntry) => void | Promise<void>;

/** What a call does besides selecting. */
export interface EraseOptions {
  /** Reports what the scope reaches and changes nothing (no job, no block). */
  readonly dryRun?: boolean | undefined;
  /**
   * Go on when an undo has not drained within `undoDrainTimeout`, or a tree could not be cancelled or read by then: those trees are
   * erased with their undo unfinished, and the report lists them. Default: fail closed, the stuck trees returned (a failed
   * one named by `erasure.trees-failed`) and nothing erased.
   */
  readonly abandonUndo?: boolean | undefined;
  /** How long live trees may take to cancel and undo (default 30 s). */
  readonly undoDrainTimeout?: Milliseconds | undefined;
  /**
   * Streams every execution tree and thread the request reaches (not the report's bounded sample) to the caller, before
   * anything is erased: what `agboss erase --provenance-manifest-out` writes, so promoted eval cases in git can be found.
   * A sink that throws stops the request before it changes anything. Not kept in the job: a resuming instance has none.
   */
  readonly provenanceManifest?: ProvenanceSink | undefined;
  /**
   * An actor request only: also replace the `orgId` of the actor's `PauseActor` by a one-way pseudonym (default: the
   * organisation stays). Once a request asked for it, the actor's later writes follow.
   */
  readonly anonymiseOrgId?: boolean | undefined;
  /**
   * An actor request only: the assignee an open pause moves to when the actor is its one assignee — without it such a
   * pause (nobody else could answer it once the actor is a pseudonym) refuses the request and names the pauses.
   */
  readonly reassignOpenPausesTo?: string | undefined;
}

/** Where a request is. */
export enum EraseStatus {
  /** Nothing was changed: a dry run. */
  DryRun = "dry-run",
  /** A tree's undo did not drain in time and `abandonUndo` was not given: the block stays, nothing is erased. */
  BlockedByUndo = "blocked-by-undo",
  /** Another instance is running this request: call again for its report. */
  Running = "running",
  /**
   * The selector's own data is erased; a fork made of it (`forks`, #1621) is not yet: it still runs, its store cannot be read, or
   * another instance is erasing it. The block stays, and the recovery sweep ends the request once the last fork is erased.
   */
  WaitingForForks = "waiting-for-forks",
  /** Everything ran; the report is final. */
  Completed = "completed",
  /**
   * Everything ran and the report is final, but bytes of an erased value may remain in a file: its write-ahead log could not be
   * truncated, or the file not rewritten (another connection held it, the disk was full, or it is larger than
   * `SqliteDriver({ maxErasureRewrite })`). `residue` names the files, `notices` say what to do.
   */
  CompletedWithResidue = "completed-with-residue",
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
  /** An actor request: rows whose actor identity was replaced, by collection. */
  readonly anonymised?: EraseCounts | undefined;
  /** Collections the selector's keys cannot reach. */
  readonly notSelected: readonly string[];
}

/** What stays after an erasure, and why. */
export interface KeptReport {
  readonly store: string;
  readonly collection: string;
  readonly why: string;
}

/** The thread of a live fork an erasure follows (#1621): erased whole, by a request of its own. */
export interface ForkErasure {
  readonly threadId: string;
  /** Its request (`agboss erase status <jobId>`); absent before one is opened: a dry run, or an undo that has not drained. */
  readonly jobId?: string | undefined;
  /** Whether its data is erased, as this request last saw it. */
  readonly isErased: boolean;
}

/** The erasure report: one per request, the same on every call. */
export interface EraseReport {
  readonly jobId: string;
  readonly status: EraseStatus;
  readonly selector: {
    readonly tenantId: string;
    readonly ownerId?: string | undefined;
    readonly threadId?: string | undefined;
    /** An actor request: the pseudonym that replaced the actor — never the id. */
    readonly actorPseudonym?: string | undefined;
  };
  /**
   * The execution trees in scope; how many of them the request cancelled: every one that had begun and was not erased
   * before, whether it still ran or was over (a cancel changes nothing of a tree that is over); and — for an owner or a thread — how many trees of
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
  /** Status `completed-with-residue`: the files that still may hold erased bytes, in their unused space or their write-ahead log. */
  readonly residue?: readonly string[] | undefined;
  /**
   * Roots whose undo was abandoned (`abandonUndo`), or — a request not finished — that keep it from going on: their undo
   * has not drained, or they could not be cancelled, read or marked erased.
   */
  readonly unfinishedUndo: readonly string[];
  /**
   * The threads of the live forks made of what is erased, over forks of forks, whoever owns them (#1621): a fork holds a copy of
   * its source's data, so its whole thread goes too. Not the ones the selector reaches itself.
   */
  readonly forks: readonly ForkErasure[];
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
   * A request that marked a tree answers no earlier than one lease (30 s) after its last mark, whatever its options: once no
   * instance can hold a lease of an erased tree. A body that already runs and ignores `executionContext.signal` is not
   * waited for. A request that reaches no tree, an actor's and a dry run do not wait.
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
