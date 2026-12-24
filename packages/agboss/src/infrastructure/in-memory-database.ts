import {
  cancelFencedOf,
  erasedFencedOf,
  pauseFencedOf,
  stopFencedOf,
} from "../app/cancel-fenced.js";
import { InjectionToken } from "../components/injection.js";
import { InterruptMode } from "../app/interrupt-types.js";
import type { EffectKey } from "./effect-key.js";
import { cancelTreeOf } from "./issued-keys.js";
import { OutboundMasking } from "../app/outbound-masking.js";
import type { StoredKeyFacts } from "./fenced-effect-key.js";
import type { ThreadStatusTransition } from "../turns/index.js";
import type { ExecutionLease } from "./execution-lease.repository.js";
import type { HoldReason } from "./execution-hold.js";
import type { ExecutionTree, ExecutionTreeValue } from "./execution-tree.repository.js";
import type { RateLimitLease } from "./rate-limit.repository.js";
import type { MeshRequestRecord } from "./mesh-request.repository.js";
import type { A2AMessageRecord, A2ATaskRecord } from "./a2a-task.repository.js";
import type { FileOwnerCompletion, NewFile } from "./file.repository.js";
import type { A2ADirectMessageRecord } from "./a2a-direct-message.repository.js";
import type { ExecutionHistoryRecord } from "./execution-history.repository.js";
import type { QueuedChildExecution } from "./child-execution-queue.repository.js";
import type { QueuedRootExecution } from "./root-execution-queue.repository.js";
import type { ExecutionAuditEventRecord } from "./execution-audit-log.repository.js";
import type { InMemoryStream } from "./execution-stream.repository.js";
import type { ErasureJob } from "./execution-erasure.js";
import type { OutboundCallRecord } from "./outbound-call.repository.js";
import type { PendingSteer } from "./execution-steer.js";
import { InMemoryActors } from "./in-memory-actors.js";
import type { PauseRecord } from "./pause-record.js";
import type { StoredRefusal } from "./in-memory-wake-refusals.js";
import type { DemandRecords } from "./in-memory-demand-records.js";

/**
 * The rows of the in-memory defaults of the shared contracts (#265): leases, tree keys and
 * rate-limit slots, windows and pauses. One per application instance in production (in memory nothing is shared
 * between instances); the instances of one test share one (`testWith(App, { instances: 2 })`), so
 * the framework's own implementations are tested across instances. Never written to disk.
 */
export class InMemoryDatabase {
  /**
   * The latest lease of each tree, by `tenantId` + `rootExecutionId` (released ones kept: the epoch).
   * The tree's marks are not on it: a lease's renewal never meets a fence check (#1336, `treeFences`).
   */
  readonly executionLeases = new Map<string, ExecutionLeaseRow>();
  /**
   * The fence of each tree, by `tenantId` + `rootExecutionId` (#1336, ADR-0037): the in-memory
   * `agboss_tree_fences` — the cancel mark (#909), the stop and the external pause, `fencedThroughToken`
   * and the irreversible `erasedAt`. No lease operation and no retention writes it away; a tree
   * cancelled before its first acquire has this row and no lease row (its first acquire is token 1).
   */
  readonly treeFences = new Map<string, TreeFenceRow>();
  /** The anonymised actors and the key the in-memory stores' write guard works under (#1471, `agboss_actor_rewrites`). */
  readonly actors = new InMemoryActors();
  /** The erasure requests by job id (#1471, `agboss_erasure_jobs`). */
  readonly erasureJobs = new Map<string, ErasureJobRow>();
  /** Every execution id handed out (#591), by the id alone, with the root of its tree (#1471): never removed, never given twice. */
  readonly executionIds = new Map<string, string>();
  /** The tenant of each tree whose root an id was claimed for (#1471): what a tenant erasure reads where a tree has no fence row. */
  readonly rootTenants = new Map<string, string>();
  /** The status history of each thread (#1341d), by `tenantId` + `threadId`, oldest first. */
  readonly statusTransitions = new Map<string, ThreadStatusTransition[]>();
  /** The root records (#786), set by the in-memory record store: what the wake demand reads beside the rows here. */
  demandRecords?: DemandRecords;
  /** Whether a pause of the tree is pending or resolved (#786), set by the in-memory pause store. */
  hasOpenPause?: (tree: ExecutionTree) => boolean;
  /** The pauses and mailboxes a refusal names (#786), set by the in-memory pause store. */
  pauseRows?: {
    readonly pauseOf: (
      tenantId: string,
      pauseId: string,
    ) => Pick<PauseRecord, "expiresAt" | "nextPollAt" | "askedAt"> | undefined;
    /** By the row id of a notice (`noticeRowId`). */
    readonly headWrittenAt: (tenantId: string, rowId: string) => Date | undefined;
  };
  /** The work a worker refused (#786, `agboss_wake_refusals`). */
  readonly wakeRefusals = new Map<string, StoredRefusal>();
  /** The keys of each tree, by `tenantId` + `rootExecutionId`. */
  readonly executionTrees = new Map<string, Map<string, ExecutionTreeValue>>();
  /** The slots taken under each key. */
  readonly rateLimitSlots = new Map<string, readonly RateLimitLease[]>();
  /** What is counted under each key of a sliding window (a provider's per-minute calls, tokens). */
  readonly rateLimitWindows = new Map<string, readonly WindowEntry[]>();
  /** Until when each key is paused (a provider's queue after a 429, an open breaker). */
  readonly rateLimitPauses = new Map<string, Date>();
  /** The trusted mesh requests by their key (#398 PR 2). */
  readonly meshRequests = new Map<string, MeshRequestRecord>();
  /** The A2A tasks by `tenantId` + `taskId` (#807). */
  readonly a2aTasks = new Map<string, A2ATaskRecord>();
  /** The accepted A2A messages by `tenantId` + `ownerId` + `messageId` (#807). */
  readonly a2aMessages = new Map<string, A2AMessageRecord>();
  /** The direct A2A messages by `tenantId` + `ownerId` + `messageId` (#860). */
  readonly a2aDirectMessages = new Map<string, A2ADirectMessageRecord>();
  /** The A2A files by `tenantId` + `fileId` (#859), each kept as saved. */
  readonly a2aFiles = new Map<string, NewFile>();
  /** The owners of files whose execution has ended, by `tenantId` + `ownerId` (#1316). */
  readonly fileCompletions = new Map<string, FileOwnerCompletion>();
  /** The kept root executions by `tenantId` + `executionId` (#401 PR 1). */
  readonly executionHistory = new Map<string, ExecutionHistoryRecord>();
  /** The queued children by `tenantId` + `executionId` (#333 PR 2), in the order queued. */
  readonly childQueue = new Map<string, QueuedChildExecution>();
  /** The queued roots by `tenantId` + `executionId` (#1614), in the order queued. */
  readonly rootQueue = new Map<string, QueuedRootExecution>();
  /** The wake-ups of the root queue's watchers (#1614): every instance of the test's one database hears an `enqueue`. */
  readonly rootQueueWatchers = new Set<() => void>();
  /** The high-water mark of each lease scope (#500), by `scopeKey`. */
  readonly fencedEffectMarks = new Map<string, FencedEffectMarkRow>();
  /** The stored results of fenced effects (#500), by scope, idempotency key and name. */
  readonly fencedEffectResults = new Map<string, FencedEffectResultRow>();
  /** The tail of each scope's fenced-effect transactions (#500): one at a time per scope. */
  readonly fencedEffectLocks = new Map<string, Promise<void>>();
  /** The execution streams (#1613) by `tenantId` + `rootExecutionId`: the head and the ring buffer of each tree. */
  readonly executionStreams = new Map<string, InMemoryStream>();
  /** Who is woken when a tree's stream moves (#1613, `watchTree`), by `tenantId` + `rootExecutionId`. */
  readonly executionStreamWatchers = new Map<string, Set<() => void>>();
  /** The audit log (#501), in the order saved. */
  readonly executionAuditLog: ExecutionAuditEventRecord[] = [];
  /** The intents of calls that leave the system (#505), by scope, idempotency key and name, in the order recorded. */
  readonly outboundCalls = new Map<string, OutboundCallRecord>();
  /**
   * Each intent's place in the record order (#825: what a page's cursor names), by its row key — a
   * number counted up, never reused, so a pruned intent leaves no gap a cursor could fall into.
   */
  readonly outboundCallOrder = new Map<string, number>();
  /** Where an erasure finds each intent (#1471, by its row key): its owner and thread, and whether it was erased. */
  readonly outboundCallScopes = new Map<
    string,
    { readonly ownerId?: string; readonly threadId?: string; readonly isErased?: true }
  >();
  /** The highest place given in that order (#825): counted up here, never given again. */
  readonly outboundCallPlaces = { highest: 0 };
  /**
   * When each ended intent may be removed (ms; `null` = never), by its row key: set when it ended
   * (`markCompleted` / `markFailed`), cleared when a new attempt claims it. A pending intent has no
   * entry — it is never removed.
   */
  readonly outboundCallExpiries = new Map<string, number | null>();
}

/**
 * The cancel check of the in-memory stores (#909): the key's tree — its fence row — carries the
 * cancel mark (never lifted) and the key is not an undo's — `ExecutionError.CancelFenced`, nothing
 * written or sent. After the lease and mark checks and, for an effect, after the key's lookup (a
 * stored result replays).
 */
export function checkInMemoryCancel(database: InMemoryDatabase, key: EffectKey): void {
  const tree = cancelTreeOf(key);
  const row = database.treeFences.get(treeKeyOf(tree.tenantId, tree.rootExecutionId));
  checkFence(database, row, key, tree);
  // a cancelled tree's undo runs; a stopped one (`Immediate`) has none, and nothing of it is written
  if (row?.cancelRequestedAt === undefined && row?.stopMode === InterruptMode.Immediate)
    throw stopFencedOf(key);
  if (key.isCompensation === true) return;
  if (row?.cancelRequestedAt !== undefined) throw cancelFencedOf(key);
}

/**
 * The erasure check of the in-memory stores (#1336, ADR-0037), for every fenced operation, an undo's
 * and a call's ending too: the key's tree is erased (`erasedAt`, irreversible) —
 * `ExecutionError.Erased`, nothing written. Before every other check of a write.
 */
export function checkInMemoryErased(database: InMemoryDatabase, key: EffectKey): void {
  const tree = cancelTreeOf(key);
  const row = database.treeFences.get(treeKeyOf(tree.tenantId, tree.rootExecutionId));
  if (row?.erasedAt !== undefined) throw erasedFencedOf(key);
}

/**
 * A pause fenced the root lease through a token (#1341c): its holder at or below it is stale, and so
 * is every child of the tree while the root's current token is the fenced one — a child's own token
 * says nothing of the pause, the root's lease row is where every write of the tree looks. A lease
 * taken at a higher token (an unpause, a cancel's unwind) is not fenced.
 */
function checkFence(
  database: InMemoryDatabase,
  row: TreeFenceRow | undefined,
  key: EffectKey,
  tree: { readonly tenantId: string; readonly rootExecutionId: string },
): void {
  if (row?.fencedThroughToken === undefined) return;
  const fenced = row.fencedThroughToken;
  const rootToken =
    database.executionLeases.get(treeKeyOf(tree.tenantId, tree.rootExecutionId))?.lease.token ?? 0;
  const isStale =
    key.leaseExecutionId === tree.rootExecutionId ? key.token <= fenced : fenced >= rootToken;
  if (isStale) throw pauseFencedOf(key);
}

/** Whether an expiry (ms; `null` = never) has come at `now`: `null` never has. */
const isDue = (expiresAt: number | null | undefined, now: number): boolean =>
  typeof expiresAt === "number" && expiresAt <= now;

/**
 * The later of two expiries (ms; `null` = never, which is later than any date): what a scope's
 * mark keeps when another key is written under it.
 */
export const laterExpiry = (
  known: number | null | undefined,
  given: number | null,
): number | null =>
  known === undefined ? given : known === null || given === null ? null : Math.max(known, given);

/**
 * The fenced effects' expiry: their results and marks whose `expiresAt` has come at `now` (ms); the
 * rows removed. A tree's cancel mark is never pruned (#1117): it is on the lease row, kept as the
 * lease rows are.
 */
export function prunedFencedAt(database: InMemoryDatabase, now: number): number {
  const { fencedEffectMarks: marks, fencedEffectResults: results } = database;
  let removed = 0;
  for (const [row, stored] of results)
    if (isDue(stored.expiresAt, now)) {
      results.delete(row);
      removed += 1;
    }
  for (const [scope, mark] of marks)
    if (isDue(mark.expiresAt, now)) {
      marks.delete(scope);
      removed += 1;
    }
  return removed;
}

/**
 * The outbound calls' expiry: the intents that ended and whose `expiresAt` has come at `now` (ms);
 * never a pending one (it has none), no cancel mark (#1117). The intents removed.
 */
export function prunedCallsAt(database: InMemoryDatabase, now: number): number {
  let removed = 0;
  for (const [row, expiresAt] of database.outboundCallExpiries)
    if (isDue(expiresAt, now)) {
      database.outboundCalls.delete(row);
      database.outboundCallOrder.delete(row);
      database.outboundCallExpiries.delete(row);
      removed += 1;
    }
  return removed;
}

/** A scope's high-water mark: the highest token written under it, when (the `Clock`'s ms), and until when. */
export interface FencedEffectMarkRow {
  readonly highestToken: number;
  readonly storedAt: number;
  /** The latest expiry of every key written under the scope (ms), `null` = never. */
  readonly expiresAt: number | null;
}

/** A stored fenced-effect result: its JSON, the token it was written under, when, and until when. */
export interface FencedEffectResultRow extends StoredKeyFacts {
  readonly scopeKey: string;
  readonly token: number;
  readonly storedAt: number;
  /** When it may be removed (ms), `null` = never. */
  readonly expiresAt: number | null;
  /** `null` once the row was erased (#1471): the key stays, the payload goes. */
  readonly result: string | null;
  /** Where an erasure finds the row (#1471). */
  readonly tenantId: string;
  readonly rootExecutionId: string;
  readonly ownerId?: string | undefined;
  readonly threadId?: string | undefined;
  readonly isErased?: true;
}

/** An amount counted under a window's key, at a moment (the framework clock's milliseconds). */
export interface WindowEntry {
  readonly at: number;
  readonly amount: number;
}

/** An erasure job as stored in memory, with its runner's lease (#1471). */
export interface ErasureJobRow {
  readonly job: ErasureJob;
  readonly leaseUntil: number;
}

/** A tree's lease as stored: the lease and whether its holder released it. */
export interface ExecutionLeaseRow {
  readonly lease: ExecutionLease;
  readonly released: boolean;
  /** Yielded by its holder while it waits for children on any instance (#516); still its own. */
  readonly isYielded?: boolean;
  /**
   * Released by an outbound call's check, expired at its epoch (#508), not by its holder: the next
   * take is a takeover from that holder and epoch (`takenOverFrom`), as of an expired lease.
   */
  readonly isClosedByCheck?: boolean;
  /** Retired by its holder (#520): the work under it is over, no `acquire` gets it again. */
  readonly isRetired?: boolean;
}

/**
 * A tree's fence as stored (#1336, ADR-0037): written by no lease operation — a lease's take,
 * renewal and release never touch it — and never pruned.
 */
export interface TreeFenceRow {
  /** When the tree's cancel was requested (#909, the `Clock`'s ms): set once, never lifted. */
  readonly cancelRequestedAt?: number;
  /**
   * How the tree's stop was requested (#1341b, `app.stop`): kept like the cancel mark, escalated from
   * `AfterStep` to `Immediate`, never lowered; `Immediate` fences the tree's new writes
   * (`checkInMemoryCancel`).
   */
  readonly stopMode?: InterruptMode;
  /** Paused from outside (#1341c, `app.pause`), with its reason: set by `requestPause`, lifted by `unpause`. */
  readonly externalPause?: { readonly reason?: string; readonly mode: InterruptMode };
  /**
   * The highest token of the root lease an `Immediate` pause fenced (#1341c): only ever raised
   * (`GREATEST`), never cleared; a write at that token or below is refused (`checkInMemoryCancel`).
   */
  readonly fencedThroughToken?: number;
  /** When the tree was erased (#1471, the `Clock`'s ms): irreversible; every write of it is refused. */
  readonly erasedAt?: number;
  /** The framework's hold (#1458): its own slot beside `externalPause`, raised by `raiseFrameworkHold`. */
  readonly hold?: {
    readonly reason: HoldReason;
    readonly heldByBuildId?: string;
    readonly heldAt: number;
    readonly liftAt: number | null;
  };
  /** The owner and the thread the tree was started for (#1471): where an erasure finds its trees. */
  readonly ownerId?: string | undefined;
  readonly threadId?: string | undefined;
  /** The hold epoch (#1458): rises each time a hold is raised on the tree, never lowered, outlives a lift. */
  readonly holdEpoch?: number;
  /** When the hold's policy acts next (#786): the hold's instant at first, `null` when nothing is left for it; goes with the hold. */
  readonly holdActionAt?: number | null;
  /** The operator's pending directive (#1529, `app.steer`): no actor; cleared by an erasure of the tree. */
  readonly pendingSteer?: PendingSteer;
}

/** The row key of a tree: its tenant and its root execution (`\u0000` never occurs in an id). */
export const treeKeyOf = (tenantId: string, rootExecutionId: string): string =>
  `${tenantId}\u0000${rootExecutionId}`;

/** The tenant and the thread a status log's key names: made as a tree's key is. */
export const threadOfStatusKey = (key: string): { tenantId: string; threadId: string } => {
  const { tenantId, rootExecutionId } = treeOfKey(key);
  return { tenantId, threadId: rootExecutionId };
};

/** The tenant and the root execution a tree's row key names (the inverse of `treeKeyOf`). */
export const treeOfKey = (key: string): { tenantId: string; rootExecutionId: string } => {
  const at = key.indexOf("\u0000");
  return { tenantId: key.slice(0, at), rootExecutionId: key.slice(at + 1) };
};

/**
 * A thread as the key of an in-memory `Map` (internal, #261 S72): its tenant and its id — the
 * same id in two tenants is two threads. The one form every in-memory store of the framework uses;
 * never part of a contract (contracts name a thread by `tenantId` + `threadId`).
 */
export interface ThreadOfTenant {
  readonly tenantId: string;
  readonly threadId: string;
}

export const threadMapKeyOf = ({ tenantId, threadId }: ThreadOfTenant): string =>
  JSON.stringify([tenantId, threadId]);

/**
 * What the built-in infrastructure defaults read from their application instance besides the
 * public `Clock`, `IdGenerator` and `ApplicationContext` (internal, never exported): the memory the
 * in-memory defaults keep their rows in. The app registers it in its container; tests give one
 * database shared by the instances of a test (`testWith(App, { instances: 2 })`).
 */

/** Where the in-memory defaults keep their rows: one per instance, one per test in tests. */
export const IN_MEMORY_DATABASE = new InjectionToken<InMemoryDatabase>("IN_MEMORY_DATABASE");

/**
 * All of them, as the core values every container of an application has — with the application's
 * `OutboundMasking` (#505): whether a call's request is stored only masked.
 */
export const INFRASTRUCTURE_TOKENS = [IN_MEMORY_DATABASE, OutboundMasking];
