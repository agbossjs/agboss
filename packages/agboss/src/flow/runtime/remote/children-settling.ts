import type { FrameLease } from "../../context/frame-lease.js";
import type { ExecutionTree } from "../../../infrastructure/execution-tree.repository.js";
import type { UnknownEffect } from "../compensation/unknown-effects.js";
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
  /** A look of the sweep other trees wait behind: it never waits, a tree that must is handed over. */
  readonly isLook?: boolean | undefined;
}

/**
 * Waits until no child of the tree can complete an effect any more (#1850): one still queued is withdrawn, one a live worker
 * runs is waited for as long as the worker holds its lease, one whose worker was lost is closed and what it had under way
 * kept as unknown. Gives the tree's unknown effects no operator has acknowledged: the caller undoes what it knows, then
 * `assertNoneUnknown` holds the tree.
 */
export type SettleChildren = (call: ChildrenSettling) => Promise<readonly UnknownEffect[]>;

/** The wait, where an application's instance has one; nothing is unknown without. */
export const settledChildrenOf = async (
  children: { readonly settled?: SettleChildren | undefined } | undefined,
  call: ChildrenSettling,
): Promise<readonly UnknownEffect[]> => (await children?.settled?.(call)) ?? [];

/** Everything known is undone; what is not known is a person's to look at before the tree is forgotten (#1850). */
export function assertNoneUnknown(effects: readonly UnknownEffect[]): void {
  if (effects.length > 0) throw new EffectOutcomeUnknownError(effects);
}
