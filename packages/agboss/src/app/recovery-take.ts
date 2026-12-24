import { LeaseTakeoverReason } from "../infrastructure/execution-audit-log.repository.js";
import type { InterruptedRun } from "../run/continue-agent.js";
import type { LeaseTaken } from "./head-checkpoint.js";
import { rootTakeOf, type HeldExecutionLease, type LeaseTake } from "./execution-leases.js";
import type { TreeCall } from "./live-runs.js";
import { recordEndedOf, type RecoveryPass } from "./recovery-pass.js";
import type { AdmitRecovery, TreeMoveParts, TreeState } from "./tree-move-types.js";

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

/** The tree a recovery moves: its interrupted run, the call of its passes and the state its events are made of. */
interface AdmittedTree {
  readonly interrupted: InterruptedRun;
  readonly call: TreeCall;
  readonly state: TreeState;
}

/**
 * This build's admission to the tree under the lease just taken, with what is read of the tree only then (#1614); a refusal,
 * like a store that fails, gives the lease back and rejects.
 */
export async function admittedUnder(
  lease: Pick<HeldExecutionLease, "release">,
  found: AdmittedTree,
  admit: AdmitRecovery | undefined,
): Promise<AdmittedTree> {
  if (admit === undefined) return found;
  const { interrupted, call, state } = found;
  try {
    const { origin, contexts, ownerId } = await admit();
    const own = {
      ...(origin === undefined ? {} : { origin }),
      ...(contexts === undefined ? {} : { contexts }),
    };
    return {
      interrupted: { ...interrupted, ...own },
      call: { ...call, ownerId },
      state: { ...state, ...own },
    };
  } catch (error) {
    await lease.release();
    throw error;
  }
}
