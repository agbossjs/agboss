import type { ExecutionTree } from "../../../infrastructure/execution-tree.repository.js";
import type { CompensationEntry, VisitCompensationSite } from "../../compensation.js";
import type { StepRecord } from "../../context/execution-context.js";
import { rootFactsOf } from "../../context/frame.js";
import { stepRecordOf } from "../../observers/execution-event.js";

/** What the entries of a visit say of the visit itself: its step, its tree, its branch and its place in the undo order. */

/** A visit as its entries name it: its step, execution and tree. */
export interface VisitFacts {
  readonly step: StepRecord;
  readonly executionId: string;
  readonly tree: ExecutionTree;
}

export const factsOf = ({ frame }: VisitCompensationSite): VisitFacts => ({
  step: stepRecordOf(frame.step),
  executionId: frame.execution.executionId,
  tree: {
    tenantId: frame.execution.tenant.tenantId,
    rootExecutionId: rootFactsOf(frame.execution).executionId,
  },
});

/** Which branch of which launch the visit is, if any. */
export const branchOf = ({ branch }: VisitCompensationSite): Partial<CompensationEntry> =>
  branch === undefined
    ? {}
    : {
        launchId: branch.launchId,
        ...(branch.branchIndex === undefined ? {} : { branchIndex: branch.branchIndex }),
      };

/** The entry's place in the order the tree's undoable actions succeeded in. */
export function sequenceOf(
  { entries, parts, sequence }: VisitCompensationSite,
  tree: ExecutionTree,
): number {
  const floor = Math.max(0, ...entries.map((entry) => entry.sequence));
  return sequence ?? parts?.registry.nextSequence(tree, floor) ?? floor + 1;
}
