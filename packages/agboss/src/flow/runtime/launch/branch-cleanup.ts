import { extractRunContext } from "../../../core/run-context.js";
import { passWaitOf } from "../../../run/pass-wait.js";
import { rootFactsOf, type FrameSpec } from "../../context/frame.js";
import { cleanupsRan } from "../interrupt-wait.js";
import type { StepEntry } from "../step-entries.js";
import type { BranchRun } from "./branch-runner.js";

const matchesBranch =
  (frame: FrameSpec) =>
  (entry: StepEntry): boolean =>
    entry.executionId === frame.execution.executionId &&
    entry.nodeId === frame.step.nodeId &&
    entry.visitNumber === frame.step.visitNumber &&
    entry.itemIndex === frame.step.itemIndex;

/** Waits for nested tool-call cleanups if an agent branch loop rejected early on abort (#1341). */
export async function branchCleanupsRan(run: BranchRun): Promise<void> {
  const frame = run.visited?.().frame;
  if (frame === undefined || run.deps.stepEntries === undefined) return;
  await cleanupsRan({
    tree: {
      tenantId: frame.execution.tenant.tenantId,
      rootExecutionId: rootFactsOf(frame.execution).executionId,
    },
    stepEntries: run.deps.stepEntries,
    timeout: run.deps.compensation?.interruptTimeout,
    clock: extractRunContext(run.config, run.state.runId).clock,
    bound: passWaitOf(run.config)?.cleanupBound,
    lost: frame.execution.lease?.signal,
    matches: matchesBranch(frame),
  });
}
