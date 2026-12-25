import type { UsageRecord } from "../../../finops/usage.js";
import type { FrameLease } from "../../context/frame-lease.js";
import type { ExecutionTree } from "../../../infrastructure/execution-tree.repository.js";
import type { KeptEffect, UnknownEffect } from "../compensation/unknown-effects.js";
import { EffectOutcomeUnknownError } from "../hold-errors.js";

/** Which children on other instances an end waits for (#1850). */
export interface ChildrenSettling {
  readonly tree: ExecutionTree;
  /** A child given up by its parent, and what it launched; absent: every child of the tree. */
  readonly childExecutionId?: string | undefined;
  /** The waiting lease's: lost, the wait is another holder's. */
  readonly signal: AbortSignal;
  /** The waiting lease itself: what is owed meanwhile is reported at its token; absent: not reported. */
  readonly lease?: Pick<FrameLease, "leaseExecutionId" | "token"> | undefined;
  /** Every child is meant, whatever its workflow does (#1850). */
  readonly isEvery?: boolean | undefined;
  /** A look of the sweep other trees wait behind: it never waits, a tree that must is handed over. */
  readonly isLook?: boolean | undefined;
  /** The tree ends as cancelled (#1843): lost steps that recorded a pending or completed call are handled by `recordedCallsListed`. */
  readonly isCancelled?: boolean | undefined;
  /** Wall-clock deadline (ms) up to which non-undoable children are waited for (#1872 Option A); absent: unbounded. */
  readonly spendDeadlineAt?: number | undefined;
  /** Receives `child-still-running:<workflow>` unknown-cost entries when non-undoable children outlive `spendDeadlineAt`. */
  readonly onStillRunning?: ((records: readonly UsageRecord[]) => void) | undefined;
}

/**
 * Waits until no child of the tree can complete an effect any more (#1850): one still queued is withdrawn, one a live worker
 * runs is waited for as long as the worker holds its lease, one whose worker was lost is closed and what it had under way
 * kept as unknown. Gives the tree's unknown effects no operator has acknowledged: the caller undoes what it knows, then
 * `assertNoneUnknown` holds the tree.
 */
export type SettleChildren = (call: ChildrenSettling) => Promise<readonly KeptEffect[]>;

/** The wait, where an application's instance has one; nothing is unknown without. */
export const settledChildrenOf = async (
  children: { readonly settled?: SettleChildren | undefined } | undefined,
  call: ChildrenSettling,
): Promise<readonly KeptEffect[]> => (await children?.settled?.(call)) ?? [];

/** Everything known is undone; what is not known is a person's to look at before the tree is forgotten (#1850). */
export function assertNoneUnknown(effects: readonly UnknownEffect[]): void {
  if (effects.length > 0) throw new EffectOutcomeUnknownError(effects);
}
