import { AGBossError, type MessageErrorOptions } from "../core/errors.js";
import { Command } from "../langchain-adapter/graph.js";
import { ExecutionStatus } from "../app/types.js";
import type { ExecutionDeadline } from "../budgets/execution-deadline.js";
import type { ExecutionBudgetRecord } from "../budgets/execution-budgets.js";
import type { ExecutionStateType } from "../flow/runtime/state.js";
import { continueRun, type ContinueOptions } from "./continue-run.js";
import { drainRun } from "./execute.js";
import { settledAfterGraph } from "./pass-wait.js";
import { isWaiting, pausedLoopsOf, pausedUsageOf, runConfig } from "./paused.js";
import { openPausesOf } from "./waiting-pauses.js";
import type { ExecutionContextValues } from "../flow/context/context-values.js";
import { spendNotIn } from "../finops/pass-spend.js";
import type { UsageRecord } from "../finops/usage.js";
import { readingGraphOf } from "./run-budgets.js";
import type { TreeResume } from "./resume-map.js";
import type { AgentExecutionOutput, AgentExecutionDeps } from "./types.js";

/** `resume` of a run that is not waiting for a decision. */
export class NotPausedError extends AGBossError {
  static override readonly code = "run.not-paused" as const;
  declare readonly code: typeof NotPausedError.code;
  override name = "NotPausedError";

  constructor(options: MessageErrorOptions) {
    super(options.message, options);
  }
}

/** What a paused run is: what it spent so far (every paused loop's), and the budgets it keeps. */
interface PausedRunState {
  readonly spent: readonly UsageRecord[];
  /** What of it the run's own state does not hold yet (#1872). */
  readonly waiting: readonly UsageRecord[];
  readonly budgets: readonly ExecutionBudgetRecord[] | undefined;
  /** Its deadline (#398 PR 2): a resume after it fails. */
  readonly deadline: ExecutionDeadline | undefined;
  readonly contexts: ExecutionContextValues | undefined;
}

/** What a run that is really waiting for an approval spent so far, and its budgets. */
async function pausedRun<TName extends string>(
  paused: AgentExecutionOutput,
  resume: TreeResume,
  deps: AgentExecutionDeps<TName>,
): Promise<PausedRunState> {
  const pause = deps.pause;
  if (paused.status !== ExecutionStatus.Paused || pause === undefined) {
    throw new NotPausedError({
      message: `Run ${paused.runId} was not paused or the pause seam is off`,
    });
  }
  const graph = readingGraphOf(deps);
  const loops = (await isWaiting(graph, paused))
    ? await pausedLoopsOf(
        graph,
        pause.checkpointer,
        paused,
        await openPausesOf(
          pause.pauses,
          { tenantId: paused.tenantId, runId: paused.runId },
          { answering: new Set(resume.pauseIds) },
        ),
      )
    : [];
  if (loops.length === 0) {
    throw new NotPausedError({ message: `Run ${paused.runId} is not waiting for an approval` });
  }
  const snapshot = await graph.getState(runConfig(paused.runId, paused.tenantId));
  // LangGraph boundary: a checkpoint's values are the flow's own state
  const { budgets, usage, contexts } = snapshot.values as Partial<ExecutionStateType>;
  // reading a free-text reply (#267 PR 3) is in the ledger already: its step adds it to the spend
  const replies = resume.taken.flatMap((pause) => pause.answer?.usage ?? []);
  const spent = [...pausedUsageOf(usage ?? [], loops), ...replies];
  // Stryker disable next-line ArrayDeclaration: equivalent: a stand-in string has no ledgerId or ledgerKey.id, so spendNotIn matches no UsageRecord with it
  const waiting = spendNotIn(spent, usage ?? []);
  return { spent, waiting, budgets, deadline: contexts?.deadline, contexts };
}

/**
 * Continues a paused run with the answers its pauses have (`TreeResume`, #267 S35) — same run id,
 * same Turn, same budget. Spend recorded before the pause is not recorded again.
 */
export async function resumeAgent<TName extends string>(
  paused: AgentExecutionOutput,
  resume: TreeResume,
  deps: AgentExecutionDeps<TName>,
  options: ContinueOptions = {},
): Promise<AgentExecutionOutput> {
  const { spent, waiting, budgets, deadline, contexts } = await pausedRun(paused, resume, deps);
  // the same budgets — the amounts read at its start — their counters read anew
  const takenPauseIds = new Set(resume.taken.map((pause) => pause.pauseId));
  const run = { ...paused, budgets, spent, waiting, takenPauseIds, deadline, contexts };
  return continueRun(run, deps, options, async (moving, streaming, record) =>
    settledAfterGraph(streaming, async () =>
      drainRun(
        await moving.stream(new Command({ resume: resume.values }), streaming),
        record,
        spent,
        paused.runId,
      ),
    ),
  );
}
