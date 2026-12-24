import { LeaseTakeoverReason } from "../infrastructure/execution-audit-log.repository.js";
import type { InterruptedRun } from "../run/continue-agent.js";
import type { LeaseTaken } from "./head-checkpoint.js";
import { rootTakeOf, type LeaseTake } from "./execution-leases.js";
import { recordEndedOf, type RecoveryPass } from "./recovery-pass.js";
import type { TreeMoveParts, TreeState } from "./tree-move-types.js";

/**
 * How a recovery takes the lease of an interrupted tree: the take of its root (`Recovered`), over once the
 * turn's record has ended, and the facts of the take (#1611) it keeps for the pass that continues the tree.
 */
export function recoveryTakeOf(
  parts: Pick<TreeMoveParts, "deps">,
  interrupted: InterruptedRun,
  state: TreeState,
): { readonly take: LeaseTake; readonly taken: { at?: LeaseTaken } } {
  const taken: { at?: LeaseTaken } = {};
  const take = {
    ...rootTakeOf(parts.deps.pause, state, LeaseTakeoverReason.Recovered, true),
    isOver: recordEndedOf(parts.deps.turns, interrupted.turnId),
    onTaken: (at: LeaseTaken) => {
      taken.at = at;
    },
  };
  return { take, taken };
}

/**
 * Warns of a tree somebody lost: it continues from its last checkpoint, or its holder's lease ran out. A recorded answer taken
 * from a tree at rest is the ordinary work of a sweep and of a wake-up (#1614): nothing went wrong, nothing is said.
 */
export function warnedOfRecovery(
  deps: Pick<TreeMoveParts["deps"], "log">,
  { runId, tenantId }: TreeState,
  { resume }: RecoveryPass,
  taken: LeaseTaken | undefined,
): void {
  if (resume !== undefined && taken?.previousToken === undefined) return;
  const text = `execution ${runId} is recovered: it continues from its last checkpoint`;
  deps.log.warn("execution.recovered", text, { executionId: runId, tenantId });
}
