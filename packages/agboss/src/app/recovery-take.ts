import { LeaseTakeoverReason } from "../infrastructure/execution-audit-log.repository.js";
import type { InterruptedRun } from "../run/continue-agent.js";
import type { LeaseTaken } from "./head-checkpoint.js";
import { rootTakeOf, type HeldExecutionLease, type LeaseTake } from "./execution-leases.js";
import type { TreeCall } from "./live-runs.js";
import { recordEndedOf, type RecoveryPass } from "./recovery-pass.js";
import { treeOf } from "./tree-ends.js";
import type { AdmitRecovery, TreeMoveParts, TreeState } from "./tree-move-types.js";
import { oweDeath } from "./takeover-owed.js";
import { bookDepsTreePrices } from "./settle-price-booking.js";

/**
 * How a recovery takes the lease of an interrupted tree: the take of its root (`Recovered`), over once the
 * turn's record has ended.
 */
export function recoveryTakeOf(
  parts: Pick<TreeMoveParts, "deps" | "answerFit">,
  interrupted: InterruptedRun,
  state: TreeState,
): LeaseTake {
  const isEnded = recordEndedOf(parts.deps.turns, interrupted.turnId);
  // an answer recorded since the look's own check that this build cannot use (#1614): let go before this build is written on the execution
  const isLeft = async () => (await parts.answerFit?.isLeft(state)) === true;
  return {
    ...rootTakeOf(parts.deps.pause, state, LeaseTakeoverReason.Recovered, true),
    isOver: async () => (await isEnded()) || (await isLeft()),
    isReading: true,
  };
}

/** The lease of a root a call starts: taken once it is free, a holder that was lost before told of. */
export const heldRoot = (
  { deps, leases }: Pick<TreeMoveParts, "deps" | "leases">,
  state: TreeState,
): Promise<HeldExecutionLease> =>
  leases.hold(
    treeOf(state),
    undefined,
    rootTakeOf(deps.pause, state, LeaseTakeoverReason.Recovered),
  );

/** How a resume takes the lease of the tree it answers. */
export const resumeTakeOf = (
  pause: TreeMoveParts["deps"]["pause"],
  state: TreeState,
): LeaseTake => ({
  ...rootTakeOf(pause, state, LeaseTakeoverReason.Resumed),
  isReading: true,
});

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
 * This build's admission to the tree under the lease just taken, with what is read of the tree only then (#1614), once the
 * prices of its completed calls are booked (#1843); a refusal,
 * like a store that fails, gives the lease back and rejects. When a holder died before this one, that is written down first (#1878): the
 * next take is of a free lease, and would not know.
 */
export async function admittedUnder(
  { deps, trees }: Pick<TreeMoveParts, "deps" | "trees">,
  lease: HeldExecutionLease,
  found: AdmittedTree,
  admit: AdmitRecovery | undefined,
): Promise<AdmittedTree> {
  const { interrupted, call, state } = found;
  try {
    // what an instance lost between a call's end and the booking of its price (#1843)
    await bookDepsTreePrices(deps, treeOf(state));
    if (admit === undefined) return found;
    const { origin, contexts, ownerId } = await admit(lease);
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
    const { runId: executionId, tenantId } = interrupted;
    const token = lease.taken?.previousToken;
    const tree = { tenantId, rootExecutionId: executionId };
    // a store that fails here too costs the step one start more, never the reason of the refusal
    if (token !== undefined)
      await oweDeath(trees, deps.takeoverLimit, { tree, executionId, token }).catch(
        () => undefined,
      );
    await lease.release();
    throw error;
  }
}
