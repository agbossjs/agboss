import { CostSource, NO_PROVIDER, ZERO_USAGE, type UsageRecord } from "../finops/usage.js";
import { usd } from "../units/index.js";
import type { Clock } from "../infrastructure/clock.js";
import type { ExecutionTreeRepository } from "../infrastructure/execution-tree.repository.js";
import type { AppDeps } from "./app-deps.js";
import { executionEventAt } from "./run-events.js";
import { treeOf, WITHOUT_RECOVERY_KEY } from "./tree-ends.js";
import type { TreeState } from "./tree-move-types.js";
import { checkpointStateOf, type RecordedState } from "./execution-history.js";
import { joinedSpend } from "../finops/pass-spend.js";
import { lostSpendOf } from "../flow/runtime/lost-spend-store.js";
import { unfinishedSpendOf } from "../run/paused.js";
import { readingGraphOf } from "../run/run-budgets.js";

/**
 * The lost pass of a run no recovery continues (#860 D1, as #853 records a lost pass): an instance
 * that takes its lease over ends it without a pass, so its holder's pass was lost mid-run — for a
 * run that can call a model, one call of unknown cost, no amount (`CostSource.Unknown`), in the
 * spend of its kept record (`spend.unknownCalls`, what `agboss executions export` writes) and counted
 * by the instance's tally, under the run's own ledger key: one per run, whoever ends it. No budget
 * counter is written: the amount is none, and a budget's `maxSpend()` is read inside an execution
 * only.
 */

/** The ledger id of a lost run's call of unknown cost: one per run, ever. */
export const lostRunLedgerIdOf = (state: Pick<TreeState, "tenantId" | "runId">): string =>
  `unknown:lost-run:${state.tenantId}:${state.runId}`;

/** The mark's word on models; a mark of another shape reads as one that can (fail closed). */
const callsModel = (mark: unknown): boolean =>
  !(typeof mark === "object" && mark !== null && Reflect.get(mark, "callsModel") === false);

/**
 * The call of unknown cost of a run no recovery continues whose lease was taken over, read before
 * its tree's keys go; none for any other tree, or a run that calls no model.
 */
export async function lostRunUsageOf(
  parts: {
    readonly deps: AppDeps;
    readonly trees: Pick<ExecutionTreeRepository, "findByIdInTree">;
    readonly clock: Clock;
  },
  state: TreeState,
): Promise<readonly UsageRecord[]> {
  const { deps, trees, clock } = parts;
  const mark = await trees.findByIdInTree(treeOf(state), WITHOUT_RECOVERY_KEY);
  if (mark === undefined || !callsModel(mark)) return [];
  const workflow = executionEventAt(state, deps).workflow.name;
  const record: UsageRecord = {
    ...ZERO_USAGE,
    caller: `lost-pass:${workflow}`,
    model: "unknown",
    provider: NO_PROVIDER,
    costUsd: usd(0),
    costSource: CostSource.Unknown,
    ledgerKey: { id: lostRunLedgerIdOf(state), madeAt: clock.now() },
  };
  return [record];
}

/** Counts a lost run's calls of unknown cost in the instance's tally, once its record is ended. */
export function tallyLostRun(deps: AppDeps, state: TreeState, usage: readonly UsageRecord[]): void {
  if (usage.length === 0) return;
  const workflow = executionEventAt(state, deps).workflow.name;
  deps.observer.unknownCosts?.recorded(workflow, usage.length);
}

/**
 * What the tree spent and its root's state does not hold (#1872): of the steps that have not finished, at any depth,
 * and of the calls its passes were stopped in. A store that fails here is a warning: what the state holds is reported all the same.
 */
async function spentBesideOf(deps: AppDeps, state: TreeState): Promise<readonly UsageRecord[]> {
  try {
    const unfinished = await unfinishedSpendOf(readingGraphOf(deps), state);
    return [...unfinished, ...(await lostSpendOf(deps.compensation?.trees, treeOf(state)))];
  } catch (error) {
    const text = `what the stopped and waiting steps of execution ${state.runId} spent could not be read, its report shows less than the ledger: ${String(error)}`;
    deps.log.warn("cost.lost-spend-unread", text, {
      executionId: state.runId,
      tenantId: state.tenantId,
    });
    return [];
  }
}

/** The root's last checkpoint state with all the tree spent: what a record or an output of the tree is made of. */
export async function spentStateOf(deps: AppDeps, state: TreeState): Promise<RecordedState> {
  const values = await checkpointStateOf(deps, state);
  return { ...values, usage: joinedSpend(values.usage, await spentBesideOf(deps, state)) };
}
