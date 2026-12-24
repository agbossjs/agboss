import { LedgerState } from "../finops/ledger-mark.js";
import {
  CostSource,
  NO_PROVIDER,
  totalCost,
  ZERO_USAGE,
  type UsageRecord,
} from "../finops/usage.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import type { TurnStore } from "../turns/index.js";
import type { Usd } from "../units/index.js";
import { runningOutcome } from "./execute.js";

/**
 * The record of a root a worker claimed (#1614), and what earlier tries to begin the root spent (#1609). A memory compaction
 * runs before the first checkpoint and is a model call; when a store does not answer after it, or the worker dies, the root is
 * begun again. So the record is told the spend as it is made (`keptAsSpent`), and the next try starts from it.
 */
export interface QueuedTurn {
  /** The record a worker moved `queued → running`: the run keeps it, it never appends a second one. */
  readonly id: string;
  /** What earlier tries spent, in one record: none when this is the first, or when they spent nothing. */
  readonly earlier: readonly UsageRecord[];
}

/** Who the spend of earlier tries stands under in the root's costs: before the first checkpoint only a memory spends. */
export const EARLIER_TRIES = "memory:earlier-tries";

/** The record of a claimed root as a try finds it: what it holds was spent by earlier tries. */
export function queuedTurnFrom(record: {
  readonly id: string;
  readonly costUsd: Usd;
  readonly createdAt: string;
}): QueuedTurn {
  const { id, costUsd } = record;
  if (costUsd === 0) return { id, earlier: [] };
  // in the ledger already (`keptAsSpent` writes it there first): counted by every read of the budgets, never written again
  const ledger = {
    state: LedgerState.Written,
    ledgerId: `${id}:earlier-tries`,
    madeAt: new Date(record.createdAt),
  } as const;
  const names = { caller: EARLIER_TRIES, model: EARLIER_TRIES, provider: NO_PROVIDER };
  return {
    id,
    earlier: [{ ...ZERO_USAGE, ...names, costUsd, costSource: CostSource.Api, ledger }],
  };
}

/** What telling a root's record its spend needs. */
export interface KeptSpendParts {
  readonly turns: Pick<TurnStore, "completeIfStatus">;
  readonly log?: FrameworkLog | undefined;
}

/** The pass that spends: its root, what the root spent so far (`spent`, earlier tries first), its lease's signal. */
export interface SpendingPass {
  readonly executionId: string;
  readonly tenantId: string;
  readonly spent: readonly UsageRecord[];
  readonly signal?: AbortSignal | undefined;
}

const CONTEXT = { reason: "what the root spent before its first step" };

/**
 * `record`, which also tells the root's `running` record what the root spent so far, until its first checkpoint holds it. The
 * budgets' ledger is written first, so the record never holds an amount the budgets lack; then the whole amount, not what was
 * added, so a repeated write counts nothing twice. An amount the record was not told is a warning that names it, never a
 * failure: the run itself still has it, and only a root that is begun again misses it. The compare-and-set asks for the status,
 * not for whose try it is: a worker that stalled past its lease may write its own total over a later holder's. Each total is of
 * real payments, so the record may then be too low, never too high, until the run's end writes its own; the budgets are right.
 */
export function keptAsSpent(
  { turns, log }: KeptSpendParts,
  turnId: string,
  pass: SpendingPass,
  record: (records: readonly UsageRecord[]) => Promise<void>,
): (records: readonly UsageRecord[]) => Promise<void> {
  const { executionId, tenantId, spent, signal } = pass;
  const missed = (why: string): void => {
    log?.warn(
      "root-queue.spend-not-recorded",
      `root ${executionId} spent $${String(totalCost(spent))} before its first step and its record was not told (${why}): begun again, its cost misses what the record lacks`,
      { executionId, tenantId },
    );
  };
  const keep = async (): Promise<void> => {
    // the lease is over: the record may be another worker's by now
    if (signal?.aborted === true) {
      missed("the lease of its tree is over");
      return;
    }
    const outcome = runningOutcome([], totalCost(spent));
    if (!(await turns.completeIfStatus(turnId, "running", outcome, CONTEXT)))
      missed("it is not running any more");
  };
  return async (records) => {
    const isPaid = totalCost(records) > 0;
    try {
      await record(records);
    } catch (error) {
      if (isPaid) missed(`the budgets' ledger was not written: ${String(error)}`);
      throw error;
    }
    if (!isPaid) return;
    await keep().catch((error: unknown) => {
      missed(String(error));
    });
  };
}
