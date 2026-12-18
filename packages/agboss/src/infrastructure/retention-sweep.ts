import { treeKeyOf } from "./in-memory-database.js";
import type { ExecutionTree } from "./execution-tree.repository.js";
import type { Expiry } from "./expiry.js";
import type { PausedExecutionRepository } from "./paused-execution.repository.js";
import type { PauseAnswerLog } from "./pause-answer-log.js";
import { removeClosedPauses } from "./pause-log-repair.js";
import type { MeshRequestRepository } from "./mesh-request.repository.js";
import type { FencedEffectRepository } from "./fenced-effect.repository.js";
import type { ExecutionAuditLogRepository } from "./execution-audit-log.repository.js";
import type { OutboundCallRepository } from "./outbound-call.repository.js";
import type { ExecutionHistoryRepository } from "./execution-history.repository.js";
import type { CostLedgerRepository } from "./cost-ledger.repository.js";
import type { ExecutionRecordRepository } from "./execution-record.repository.js";
import type { Clock } from "./clock.js";
import type { FrameworkLog } from "./logger.js";
import { pauseKeyOf } from "./pause-record.js";
import { endedOrSweptTreeOf, endedTreeOf } from "./ended-tree.js";
import { runningHeadersExpiry } from "./running-headers.js";
import type { Milliseconds } from "../units/index.js";
import { observedFailureOf, type ObservedFailure } from "../flow/observers/failure.js";
import { endedTreesExpiry, type EndedTreeSources } from "./ended-tree-gc.js";

/**
 * What every look of the recovery sweep removes once its retention is over, on the `Clock`: the
 * resolved pause records (#267 S107), the trusted mesh requests' answers (#398 PR 2), the kept
 * executions that ended (#401 PR 1), the idempotent effects' results and marks and the ended
 * outbound calls, each at its own `expires_at` (#1317), the lease log's rows (#501) and the
 * ledger's entries (#771). A store that fails is reported and asked again at the next look.
 */

/** The stores the sweep removes old rows from, and how long each keeps them. */
export interface RetentionSources {
  readonly clock: Clock;
  /** The application's pause records: the resolved ones are removed after their retention. */
  readonly pauses: PausedExecutionRepository;
  /** Where a mailbox nobody delivers is reported (`pause.notice-recipient-unknown`, #940). */
  readonly log?: FrameworkLog | undefined;
  /** Where a closed pause's answer is logged: a lost entry is written before its record goes (#939). */
  readonly answers?: PauseAnswerLog | undefined;
  /** `@Application({ retention: { pauseRecords } })`: how long a resolved pause record is kept. */
  readonly pauseRecordRetention: Milliseconds;
  /** The trusted mesh requests' answers (#398 PR 2): each removed once its own `expiresAt` has passed and it has an answer. */
  readonly meshRequests?: MeshRequestRepository | undefined;
  /**
   * The kept root executions (#401 PR 1) and `@Application({ retention: { executionRecords } })`: a record
   * that ended longer ago than it is removed; none set → nothing is kept, nothing removed.
   */
  readonly executionHistory?: ExecutionHistoryRepository | undefined;
  readonly executionRecordRetention?: Milliseconds | undefined;
  /** `@Application({ retention: { fullPayloadGraceWindow } })` (#865): unset (`Ttl.Forever`) = never compacted. */
  readonly fullPayloadGraceWindow?: Milliseconds | undefined;
  /** The idempotent effects' results and marks (#500), each removed once its `expires_at` has come (#1317). */
  readonly fencedEffects?: FencedEffectRepository | undefined;
  /**
   * The audit log (#501) and its retention (`auditLogTtl`): older rows of trees that ended are
   * removed — never a row of a live or paused tree, whose takeover reads them (#853).
   */
  readonly auditLog?: ExecutionAuditLogRepository | undefined;
  /** The root records the sweep reads to tell whether a tree ended: none, no audit row is removed. */
  readonly treeRecords?: Pick<ExecutionRecordRepository, "findByTenantIdAndRunId"> | undefined;
  readonly auditLogRetention?: Milliseconds | undefined;
  /**
   * The idle threads of the workflows whose `@Memory` has a `ttl` (#1303), by workflow name: the
   * records remove the ones idle for longer, never a thread of a live or paused tree. A workflow with
   * `Ttl.Forever`, or none, is not listed.
   */
  readonly threadTtls?: ReadonlyMap<string, Milliseconds> | undefined;
  readonly threadRecords?:
    Pick<ExecutionRecordRepository, "deleteIdleThreads" | "findByTenantIdAndRunId"> | undefined;
  /** The metadata of trees that ended (#1661): the lease, fence and execution ids, and the build identity of each. */
  readonly endedTrees?: EndedTreeSources | undefined;
  /** How long one look may keep draining rows past their retention (`retention.sweepBudgetPerTick`, #1661); default 2 s. */
  readonly sweepBudgetPerTick?: Milliseconds | undefined;
  /** More kinds of rows, each with its own removal (#807: the finished A2A tasks). */
  readonly expiries?: readonly Expiry[] | undefined;
  /** The ended outbound calls (#505), each removed once its `expires_at` has come (#1317); never a pending one. */
  readonly outboundCalls?: OutboundCallRepository | undefined;
  /** The ledger (#771) and `@Application({ retention: { costLedgerEntries } })`: older entries pruned. */
  readonly ledger?: CostLedgerRepository | undefined;
  readonly ledgerEntryRetention?: Milliseconds | undefined;
}

/**
 * The retention of rows that carry their own expiry (#1317: `expires_at`): none after it — the
 * cutoff of the look is the `Clock`'s now, and the store removes what is due by then.
 */
const DUE_NOW = 0;

/** How many mailboxes of unknown receivers one look sets aside. */
const UNKNOWN_PER_LOOK = 200;

/** How many unflagged ended execution records one look compacts (#865 AC1, decision 114). */
export const PAYLOAD_COMPACTION_PER_LOOK = 500;

/** How many idle threads of one workflow the store removes in one ask (`THREADS_PER_LOOK` of the Turn store). */
const IDLE_THREADS_PER_LOOK = 100;

/**
 * A mailbox whose head notice is older than the retention and that no instance claims (a listener
 * a deploy removed, a rolling deploy's channel) is set aside and reported — the one way it ends:
 * then its pause goes with the retention (#940 V2, I11).
 */
async function setAsideUnknown(sources: RetentionSources, cutoff: Date): Promise<void> {
  const { pauses, clock, log } = sources;
  const asides = await pauses.setAsideStaleNoticesBefore(
    cutoff,
    clock.now(),
    "recipient-unknown",
    UNKNOWN_PER_LOOK,
  );
  for (const { tenantId, pauseId, recipient } of asides)
    log?.warn(
      "pause.notice-recipient-unknown",
      `the notices of pause ${pauseKeyOf(tenantId, pauseId)} to ${recipient} were set aside: no instance knows that receiver`,
      { tenantId },
    );
}

/** The unflagged ended execution payloads (#865 AC1, decision 114): stripped in bounded batches per look. */
const payloadCompactionExpiry = ({
  executionHistory,
  fullPayloadGraceWindow,
}: RetentionSources): Expiry => ({
  what: "the unflagged execution payloads",
  batch: PAYLOAD_COMPACTION_PER_LOOK,
  remove:
    executionHistory &&
    ((cutoff) => executionHistory.compactPayloadsBefore(cutoff, PAYLOAD_COMPACTION_PER_LOOK)),
  retention: fullPayloadGraceWindow,
});

/** The audit log's old rows of the trees that ended; with no records to tell it by, none (#1321b). */
const auditLogExpiry = ({
  auditLog,
  treeRecords,
  auditLogRetention,
  clock,
}: RetentionSources): Expiry => ({
  what: "the audit log's old rows",
  remove:
    auditLog &&
    treeRecords &&
    ((cutoff) =>
      auditLog.deleteExpired(cutoff, endedOrSweptTreeOf(treeRecords, auditLog, clock, cutoff))),
  retention: auditLogRetention,
});

/**
 * The idle threads of the workflows' memories: each older than its `ttl` by the `Clock`; the count removed (#1303).
 * The thread's trees go with it, and so do their audit rows: a tree whose record the sweep removed
 * would read as live to the audit sweep (no record counts as live) and keep its rows for good.
 */
const idleThreadsExpiry = ({ threadRecords, threadTtls, auditLog }: RetentionSources): Expiry => ({
  what: "the idle memory threads",
  batch: IDLE_THREADS_PER_LOOK,
  remove:
    threadRecords === undefined || threadTtls === undefined || threadTtls.size === 0
      ? undefined
      : async (now) => {
          const ended = endedTreeOf(threadRecords);
          const asked = new Map<string, ExecutionTree>();
          const removed = await threadRecords.deleteIdleThreads(
            new Map([...threadTtls].map(([workflow, ttl]) => [workflow, cutoffOf(now, ttl)])),
            async (tree) => {
              const isEnded = await ended(tree);
              if (isEnded) asked.set(treeKeyOf(tree.tenantId, tree.rootExecutionId), tree);
              return isEnded;
            },
          );
          if (removed > 0 && auditLog !== undefined)
            await removeAuditOfGone(auditLog, threadRecords, asked, now);
          return removed;
        },
  retention: DUE_NOW,
});

/** The audit rows of the ended trees whose record is now gone: their thread was removed, nothing else reads them. */
async function removeAuditOfGone(
  auditLog: ExecutionAuditLogRepository,
  records: Pick<ExecutionRecordRepository, "findByTenantIdAndRunId">,
  asked: ReadonlyMap<string, ExecutionTree>,
  now: Date,
): Promise<void> {
  const gone = new Set<string>();
  for (const [key, { tenantId, rootExecutionId }] of asked)
    if ((await records.findByTenantIdAndRunId(tenantId, rootExecutionId)) === undefined)
      gone.add(key);
  if (gone.size === 0) return;
  // every row of those trees, whenever it was written (up to this look's `now`)
  await auditLog.deleteExpired(new Date(now.getTime() + 1), ({ tenantId, rootExecutionId }) =>
    Promise.resolve(gone.has(treeKeyOf(tenantId, rootExecutionId))),
  );
}

const cutoffOf = (now: Date, ttl: Milliseconds): Date => new Date(now.getTime() - ttl);

const expiriesOf = (sources: RetentionSources): readonly Expiry[] => {
  const { pauses, meshRequests, executionHistory, fencedEffects, outboundCalls } = sources;
  return [
    {
      what: "the notices of a receiver no instance knows",
      remove: (cutoff) => setAsideUnknown(sources, cutoff),
      retention: sources.pauseRecordRetention,
    },
    {
      what: "the resolved pause records",
      remove: (cutoff) =>
        sources.answers === undefined
          ? pauses.deleteByResolvedAtBefore(cutoff)
          : removeClosedPauses(pauses, sources.answers, cutoff),
      retention: sources.pauseRecordRetention,
    },
    {
      what: "the mesh requests' answers",
      remove: meshRequests && ((now) => meshRequests.deleteExpired(now)),
      retention: DUE_NOW,
    },
    {
      what: "the kept execution records",
      remove: executionHistory && ((cutoff) => executionHistory.deleteExpired(cutoff)),
      retention: sources.executionRecordRetention,
    },
    payloadCompactionExpiry(sources),
    runningHeadersExpiry(sources),
    {
      what: "the idempotent effects' expired results",
      remove: fencedEffects && ((now) => fencedEffects.deleteExpired(now)),
      retention: DUE_NOW,
    },
    auditLogExpiry(sources),
    idleThreadsExpiry(sources),
    endedTreesExpiry(sources),
    {
      what: "the expired outbound calls",
      remove: outboundCalls && ((now) => outboundCalls.deleteExpired(now)),
      retention: DUE_NOW,
    },
    {
      what: "the ledger's old entries",
      remove: sources.ledger?.deleteByMadeAtBefore.bind(sources.ledger),
      retention: sources.ledgerEntryRetention,
    },
    // Stryker disable next-line ArrayDeclaration: an entry that is a string has no `remove`, and `removeExpired` skips an entry with none
    ...(sources.expiries ?? []),
  ];
};

/** What one look removed of one kind of rows: the stores that count give the number (`onTtlSweep`). */
export interface SweptRows {
  readonly what: string;
  readonly removed: number | undefined;
  /** Why the store could not remove them (asked again at the next look). */
  readonly failure?: ObservedFailure;
}

/** The default of `sweepBudgetPerTick` where a source names none (#1661). */
const DEFAULT_BUDGET_MS = 2_000;

/** How many looks in a row spent the whole budget without catching up (per sources). */
const saturatedLooks = new WeakMap<RetentionSources, number>();

/** The looks in a row that spend the budget before `retention.sweep-budget-saturated` is logged. */
export const SATURATED_LOOKS_BEFORE_WARNING = 5;

const yieldToLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/**
 * One kind of rows removed (#1661): asked again while it gives back a full batch and the budget of the look is left,
 * the event loop yielded between asks. Whether the budget ran out with rows still due, and what was removed in all.
 */
async function drained(
  expiry: Expiry,
  cutoff: Date,
  budget: { readonly endsAt: number; readonly now: () => number },
): Promise<{ readonly removed: number | undefined; readonly isCutShort: boolean }> {
  const remove = expiry.remove;
  if (remove === undefined) return { removed: undefined, isCutShort: false };
  let total: number | undefined;
  for (;;) {
    const removed = await remove(cutoff);
    if (typeof removed === "number") total = (total ?? 0) + removed;
    const batch = expiry.batch;
    if (batch === undefined || typeof removed !== "number" || removed < batch)
      return { removed: total, isCutShort: false };
    if (budget.now() >= budget.endsAt) return { removed: total, isCutShort: true };
    await yieldToLoop();
  }
}

/**
 * Removes every kind of rows past its retention and tells what each look removed (and which stores
 * failed, by their error's class and code: `onTtlSweep`); `report` hears of each store that failed. A kind that
 * removes in batches keeps draining within the look's budget (`sweepBudgetPerTick`); five looks in a row that
 * spend it all without catching up log `retention.sweep-budget-saturated` (#1661).
 */
export async function removeExpired(
  sources: RetentionSources,
  report: (text: string) => void,
): Promise<readonly SweptRows[]> {
  const swept: SweptRows[] = [];
  const { clock } = sources;
  const budgetMs = sources.sweepBudgetPerTick ?? DEFAULT_BUDGET_MS;
  const started = clock.now().getTime();
  const budget = { endsAt: started + budgetMs, now: () => clock.now().getTime() };
  let isCutShort = false;
  for (const expiry of expiriesOf(sources)) {
    const { what, remove, retention } = expiry;
    if (remove === undefined || retention === undefined) continue;
    try {
      const done = await drained(expiry, new Date(clock.now().getTime() - retention), budget);
      isCutShort ||= done.isCutShort;
      swept.push({ what, removed: done.removed });
    } catch (error) {
      report(`${what} could not be removed: ${String(error)}`);
      swept.push({ what, removed: undefined, failure: observedFailureOf(error) });
    }
  }
  const looks = isCutShort ? (saturatedLooks.get(sources) ?? 0) + 1 : 0;
  saturatedLooks.set(sources, looks);
  if (looks >= SATURATED_LOOKS_BEFORE_WARNING)
    sources.log?.warn(
      "retention.sweep-budget-saturated",
      `the retention sweep spent its whole budget (${String(budgetMs)} ms) in ${String(looks)} looks in a row and is still behind: raise retention.sweepBudgetPerTick or shorten the runs' retention`,
      {},
    );
  return swept;
}
