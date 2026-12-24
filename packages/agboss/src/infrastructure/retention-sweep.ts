import type { ExecutionObserverManager } from "../core/observer-manager.js";
import type { Expiry } from "./expiry.js";
import type { PausedExecutionRepository } from "./paused-execution.repository.js";
import type { PauseAnswerLog } from "./pause-answer-log.js";
import { removeClosedPauses } from "./pause-log-repair.js";
import type { MeshRequestRepository } from "./mesh-request.repository.js";
import type { FencedEffectRepository } from "./fenced-effect.repository.js";
import type { ExecutionAuditLogRepository } from "./execution-audit-log.repository.js";
import type { ExecutionStreamRepository } from "./execution-stream.repository.js";
import { streamsExpiry } from "./retention-streams.js";
import type { OutboundCallRepository } from "./outbound-call.repository.js";
import type { ExecutionHistoryRepository } from "./execution-history.repository.js";
import type { CostLedgerRepository } from "./cost-ledger.repository.js";
import type { ExecutionRecordRepository } from "./execution-record.repository.js";
import type { Clock } from "./clock.js";
import type { FrameworkLog } from "./logger.js";
import type { ExecutionObserverManager } from "../core/observer-manager.js";
import { pauseKeyOf } from "./pause-record.js";
import { endedOrSweptTreeOf } from "./ended-tree.js";
import { idleThreadsExpiry } from "./retention-idle-threads.js";
import { runningHeadersExpiry } from "./running-headers.js";
import type { Milliseconds } from "../units/index.js";
import { observedFailureOf, type ObservedFailure } from "../flow/observers/failure.js";
import { endedTreeExpiries, type EndedTreeSources } from "./ended-tree-gc.js";
import { budgetOf, drained, noteLook } from "./retention-drain.js";
import { isUntried } from "./unreadable-records.js";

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
  /** The executions' streams (#1613): each removed once its own `expiresAt` has passed and its tree ended. */
  readonly executionStreams?: ExecutionStreamRepository | undefined;
  /**
   * The idle threads of the workflows whose `@Memory` has a `ttl` (#1303), by workflow name: the
   * records remove the ones idle for longer, never a thread of a live or paused tree. A workflow with
   * `Ttl.Forever`, or none, is not listed.
   */
  readonly threadTtls?: ReadonlyMap<string, Milliseconds> | undefined;
  readonly threadRecords?:
    Pick<ExecutionRecordRepository, "deleteIdleThreads" | "findByTenantIdAndRunId"> | undefined;
  /** The metadata of trees that ended (#1661): the lease row and the build identity of each, and (#1689) the fence row once no store holds data it locates. */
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
    streamsExpiry(sources),
    idleThreadsExpiry(sources),
    ...endedTreeExpiries(sources),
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

/** What `report` hears beside the text of a failure. */
export interface FailedRemoval {
  /** The kind of rows and of failure: the same at every look, whatever the text names. */
  readonly about: string;
  /** Whether the look only waits to try again what an earlier one named. */
  readonly isKnown: boolean;
}

/**
 * Removes every kind of rows past its retention and tells what each look removed (and which stores
 * failed, by their error's class and code: `onTtlSweep`); `report` hears of each store that failed. A kind that
 * removes in batches keeps draining within the look's budget (`sweepBudgetPerTick`); five looks in a row that
 * spend it all without catching up log `retention.sweep-budget-saturated` (#1661).
 */
export async function removeExpired(
  sources: RetentionSources,
  report: (text: string, failed: FailedRemoval) => void,
): Promise<readonly SweptRows[]> {
  const swept: SweptRows[] = [];
  const { clock } = sources;
  const budget = budgetOf(sources);
  let isCutShort = false;
  for (const expiry of expiriesOf(sources)) {
    const { what, remove, retention } = expiry;
    if (remove === undefined || retention === undefined) continue;
    try {
      const cutoff = new Date(clock.now().getTime() - retention);
      const done = await drained({ remove, batch: expiry.batch }, cutoff, budget);
      isCutShort ||= done.isCutShort;
      swept.push({ what, removed: done.removed });
    } catch (error) {
      const failure = observedFailureOf(error);
      const about = `${what}: ${failure.code ?? failure.name}`;
      report(`${what} could not be removed: ${String(error)}`, {
        about,
        isKnown: isUntried(error),
      });
      swept.push({ what, removed: undefined, failure });
    }
  }
  noteLook(sources, isCutShort);
  return swept;
}

/** `removeExpired`, then the observers told of what it removed or failed to remove (`onTtlSweep`), when there is any. */
export async function removeAndTellExpired(
  sources: RetentionSources & {
    readonly observer?: Pick<ExecutionObserverManager, "onTtlSweep"> | undefined;
  },
  report: Parameters<typeof removeExpired>[1],
): Promise<void> {
  const { clock, observer } = sources;
  const at = clock.now();
  const swept = await removeExpired(sources, report);
  if (observer === undefined || swept.length === 0) return;
  await observer.onTtlSweep({
    at,
    durationMs: clock.now().getTime() - at.getTime(),
    categories: swept.map(({ what, removed, failure }) => ({
      category: what,
      removed,
      ...(failure === undefined ? {} : { error: failure }),
    })),
  });
}
