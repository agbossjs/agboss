import type { BudgetMeter } from "../budgets/execution-budgets.js";
import { ExecutionLeaseLostError } from "../app/lease-lost.js";
import { ExecutionError } from "../core/error-families/run-errors.js";
import { ledgerMarkOf, LedgerState } from "../finops/ledger-mark.js";
import { joinedSpend, spendNotIn } from "../finops/pass-spend.js";
import type { UsageRecord } from "../finops/usage.js";
import { executionScopeOf } from "../flow/runtime/carried-scope.js";
import { carrySpend, takeSpend, unrecordedSpendOf } from "../flow/runtime/carried-spend.js";
import { undrained } from "../flow/runtime/drained.js";
import { keepLostSpend, readLostSpend } from "../flow/runtime/lost-spend-store.js";
import { systemClock } from "../infrastructure/clock.js";
import { recordFailure } from "./execute.js";
import { unfinishedSpendOf } from "./paused.js";
import { readingGraphOf } from "./run-budgets.js";
import type { AgentExecutionDeps } from "./types.js";

/**
 * What a pass that failed or was stopped spent and no state of it holds (#1872): a cancel ends the run before its steps
 * end, and a step it stopped gives its spend to none.
 */

/** The pass as its end finds it. */
export interface EndingPass {
  readonly runId: string;
  readonly tenantId: string;
  /** The root of its tree, when it is a child on any instance; the run itself otherwise. */
  readonly rootExecutionId?: string | undefined;
  readonly meter: BudgetMeter;
  /** What its states held, as recorded; what they do not hold is added. */
  readonly spent: UsageRecord[];
  /** What the state it began from held, already recorded. */
  readonly held?: readonly UsageRecord[];
  /** What of `held` that state did not hold itself: what its waiting steps had spent. */
  readonly waiting?: readonly UsageRecord[] | undefined;
  /** What passes before it lost and that state did not hold. */
  readonly lostBefore?: readonly UsageRecord[];
  /** The error its graph ended with, and the one the run ends with. */
  readonly thrown: unknown;
  readonly cause: unknown;
}

/** What the pass made that neither its states nor an earlier pass's keys hold. */
const lostIn = ({ meter, spent, held = [], lostBefore = [] }: EndingPass): readonly UsageRecord[] =>
  meter.made.notIn([...held, ...lostBefore, ...spent]);

/**
 * What the tree spent and no state of the run holds: what every pass lost, and what the steps that have not finished
 * did, a child on any instance among them (#1872). What cannot be read is told in the log, never the run's failure.
 */
async function besideIn<TName extends string>(
  deps: AgentExecutionDeps<TName>,
  { runId, tenantId }: EndingPass,
): Promise<readonly UsageRecord[]> {
  const lost = await readLostSpend(deps, { tenantId, rootExecutionId: runId });
  try {
    return [...lost, ...(await unfinishedSpendOf(readingGraphOf(deps), { runId, tenantId }))];
  } catch (error) {
    const text = `what the unfinished steps of execution ${runId} spent could not be read, its record may show less than the ledger: ${String(error)}`;
    deps.log?.warn("cost.lost-spend-unread", text, { executionId: runId, tenantId });
    return lost;
  }
}

/** Records the lost spend as the run's, and puts it on what the run ends with, for its output and its kept history. */
async function recordLostSpend<TName extends string>(
  deps: AgentExecutionDeps<TName>,
  pass: EndingPass,
): Promise<void> {
  const { meter, spent, lostBefore = [], thrown, cause } = pass;
  const scope = executionScopeOf(pass.runId);
  // Stryker disable next-line ArrayDeclaration: equivalent: a stand-in string has no ledgerId or ledgerKey.id, so spendNotIn matches no UsageRecord with it
  const held = pass.held ?? [];
  const known = [...held, ...lostBefore, ...spent];
  const ofTree = spendNotIn(await besideIn(deps, pass), known);
  const lost = joinedSpend(lostIn(pass), ofTree);
  spent.push(...lost);
  await meter.record(lost);
  const failure = undrained(thrown);
  const carried = failure === cause ? [] : takeSpend(failure, scope);
  carrySpend(cause, [...lostBefore, ...carried, ...lost], scope);
}

/** Whether another instance may hold the tree by now: it counts this pass as lost, with no amount (#853). */
const isTakenOver = (cause: unknown): boolean =>
  cause instanceof ExecutionLeaseLostError || cause instanceof ExecutionError.Fenced;

/** `record` as the ledger holds it once it was recorded off a failure: under an id nobody knows, unless it was counted as it was made. */
const recordedOff = (record: UsageRecord): UsageRecord =>
  ledgerMarkOf(record) === undefined
    ? { ...record, ledger: { state: LedgerState.RecordedElsewhere } }
    : record;

/** Keeps `usage` in the tree's keys, once `written` says it is in the ledger; a store that fails is told in the log, never the run's failure. */
export async function keptInTree<TName extends string>(
  deps: AgentExecutionDeps<TName>,
  run: Pick<EndingPass, "runId" | "tenantId" | "rootExecutionId">,
  usage: readonly UsageRecord[],
  written: () => Promise<void>,
): Promise<void> {
  const { runId, tenantId, rootExecutionId = runId } = run;
  const trees = deps.compensation?.trees;
  if (trees === undefined || usage.length === 0) return;
  try {
    await written();
    const madeAt = (deps.clock ?? systemClock).now();
    const lost = { executionId: runId, usage };
    await keepLostSpend(trees, { tenantId, rootExecutionId }, lost, madeAt);
  } catch (error) {
    const text = `the spend of the stopped steps of execution ${runId} could not be kept, its record will show less than the ledger: ${String(error)}`;
    deps.log?.warn("cost.lost-spend-unkept", text, { executionId: runId, tenantId });
  }
}

/** Keeps the lost spend for the pass that goes on. */
export async function leaveLostSpend<TName extends string>(
  deps: AgentExecutionDeps<TName>,
  pass: EndingPass,
): Promise<void> {
  const { runId, meter } = pass;
  // what the step's failure took up on its way was recorded off it, and is in no state either
  const risen = unrecordedSpendOf(undrained(pass.thrown), executionScopeOf(runId)).map(recordedOff);
  const lost = joinedSpend([...(pass.waiting ?? []), ...lostIn(pass)], risen);
  if (isTakenOver(pass.cause)) return;
  await keptInTree(deps, pass, lost, () => meter.settled());
}

/**
 * Ends the pass as `recordFailure` does and returns the error to throw: `write` records the run with all it spent, once
 * its undo ended; a run handed over or parked writes nothing, and leaves what it lost to the next pass.
 */
export async function endedPass<TName extends string>(
  deps: AgentExecutionDeps<TName>,
  pass: EndingPass,
  write: (ended: unknown) => Promise<unknown>,
  hasRecord = true,
): Promise<unknown> {
  // Stryker disable next-line ObjectLiteral: equivalent: isBegun is only read as a truth value in !record.isBegun, where missing is undefined (falsy)
  const record = { isBegun: false };
  try {
    return await recordFailure(
      pass.cause,
      async (ended) => {
        record.isBegun = true;
        await recordLostSpend(deps, pass);
        return write(ended);
      },
      hasRecord ? deps.compensation?.rootUnwind : undefined,
    );
  } finally {
    if (!record.isBegun) await leaveLostSpend(deps, pass);
  }
}
