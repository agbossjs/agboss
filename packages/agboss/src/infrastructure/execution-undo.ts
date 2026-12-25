/**
 * The undos of a tree on its fence row, beside its stop: which one began and which one is finished. One transaction on one row
 * puts the beginning of an undo and an accepted `app.stop` in an order, so a stop accepted first keeps what was finished, and
 * an undo begun first is ended by whoever holds the tree.
 */

/** What an undo covers. */
export enum UndoScope {
  /** Everything of the tree: the tree ends with it. */
  Tree = "tree",
  /** A failed join, step or child: the tree would go on. */
  Part = "part",
}

/** How far an undo is. */
export enum UndoState {
  Begun = "begun",
  Finished = "finished",
}

/** One undo as the row keeps it. */
export interface TreeUndoMark {
  /** A digest the core makes: never a text of the application, no personal data. */
  readonly undoId: string;
  readonly scope: UndoScope;
  readonly state: UndoState;
}

/** The undo a caller begins. */
export type UndoRequest = Pick<TreeUndoMark, "undoId" | "scope">;

/** The caller's own lease: the root's, or a child's a worker runs. */
export interface UndoLease {
  /** The execution the lease is of. */
  readonly leaseExecutionId: string;
  readonly token: number;
  readonly holderInstanceId: string;
}

/** What `beginUndo` answers. */
export enum BeginUndoAnswer {
  /** The undo may run: it is recorded, now or before. */
  Begun = "begun",
  /** A stop was accepted first: nothing is undone. */
  Stopped = "stopped",
  /** The caller's lease is over: another holder decides. */
  LeaseLost = "lease-lost",
}

/** What of the row decides about an undo and a stop. */
export interface UndoFence {
  readonly undos: readonly TreeUndoMark[];
  /** A stop was accepted while the tree was held: final. */
  readonly isHeldStop: boolean;
  readonly isStopped: boolean;
  readonly isCancelled: boolean;
  /** Held by the framework with no lift latched. */
  readonly isHeld: boolean;
}

/** The answer to a new or repeated beginning; `undos` when the row has to be written. */
export function begunUndoOf(
  fence: UndoFence,
  request: UndoRequest,
): { readonly answer: BeginUndoAnswer; readonly undos?: readonly TreeUndoMark[] } {
  if (fence.isHeldStop) return { answer: BeginUndoAnswer.Stopped };
  if (fence.undos.some((undo) => undo.undoId === request.undoId))
    return { answer: BeginUndoAnswer.Begun };
  if (fence.isStopped && !fence.isCancelled) return { answer: BeginUndoAnswer.Stopped };
  const begun: TreeUndoMark = {
    undoId: request.undoId,
    scope: request.scope,
    state: UndoState.Begun,
  };
  return { answer: BeginUndoAnswer.Begun, undos: [...fence.undos, begun] };
}

/** The undos once `undoId` is finished; `undefined` when nothing has to be written. */
export function finishedUndoOf(
  fence: UndoFence,
  undoId: string,
): readonly TreeUndoMark[] | undefined {
  const undo = fence.undos.find((each) => each.undoId === undoId);
  if (fence.isHeldStop || undo?.state !== UndoState.Begun) return undefined;
  const others = fence.undos.filter((each) => each !== undo);
  // a part of a tree nobody stopped is over: the tree goes on, and many parts leave the row empty
  if (undo.scope === UndoScope.Part && !fence.isStopped) return others;
  return [...others, { ...undo, state: UndoState.Finished }];
}

/** Whether a stop is refused: the undo of the whole tree has begun, and no hold gives a way out. */
export const refusesStop = (fence: UndoFence): boolean =>
  !fence.isHeld && fence.undos.some((undo) => undo.scope === UndoScope.Tree);

/** Whether an undo's write is one of an undo the row records as begun. */
export const isBegunUndo = (fence: Pick<UndoFence, "undos">, undoId: string | undefined): boolean =>
  undoId !== undefined &&
  fence.undos.some((undo) => undo.undoId === undoId && undo.state === UndoState.Begun);

/**
 * Whether a stop refuses a write of the tree: an `Immediate` one (`isStopped`: with no cancel beside it) every write but those of an undo
 * that began before it; one accepted while the tree was held every undo's, whatever cancel the tree carries.
 */
export const stopRefusesWrite = (
  fence: Pick<UndoFence, "undos" | "isHeldStop" | "isStopped">,
  write: { readonly isUndo: boolean; readonly undoId: string | undefined },
): boolean => {
  if (!write.isUndo) return fence.isStopped;
  return fence.isHeldStop || (fence.isStopped && !isBegunUndo(fence, write.undoId));
};

/** The undos and the held stop as `markedOf` names them: absent when there is none. */
export const undoMarksOf = (
  fence: Pick<UndoFence, "undos" | "isHeldStop">,
): { readonly undos?: readonly TreeUndoMark[]; readonly isHeldStop?: true } => ({
  ...(fence.undos.length === 0 ? {} : { undos: fence.undos }),
  ...(fence.isHeldStop ? { isHeldStop: true } : {}),
});

/** The refusal of the whole tree's undo under a child's lease: a mistake of the caller. */
export const assertTreeUndoByRoot = (
  rootExecutionId: string,
  lease: UndoLease,
  scope: UndoScope,
): void => {
  if (scope === UndoScope.Tree && lease.leaseExecutionId !== rootExecutionId)
    throw new TypeError("the undo of a whole tree begins under the lease of its root only");
};
