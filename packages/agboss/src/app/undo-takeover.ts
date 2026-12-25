import { createHash } from "node:crypto";
import type { FrameLease } from "../flow/context/frame.js";
import { CompensationEntryStatus, type CompensationEntry } from "../flow/compensation.js";
import { interruptCauseOf, isStop } from "./interrupt-requests.js";
import type { HeldExecutionLease } from "./execution-leases.js";
import { undoHeld } from "./held-undo.js";
import type { LeaseTaken } from "./head-checkpoint.js";
import type { ReadingNote } from "./takeover-reading.js";
import { countedAt, readingLimitReached, unreadTreeOf } from "./takeover-limit.js";
import { treeOf } from "./tree-ends.js";
import { withoutCheckpoint } from "./unread-tree.js";
import type { TreeMoveParts, TreeState } from "./tree-move-types.js";

/**
 * An undo that takes its process down each time (#1878): the passes that finish a tree's undo count like those that run its steps. At the
 * limit the tree is held with its owed undos kept (`held-undo.ts`); it is never given up and never ended as cancelled. A stop undoes nothing
 * and is not counted: it ends such a tree.
 */
type UndoParts = Pick<TreeMoveParts, "deps" | "trees" | "leases">;

/** The lease an end is made under: a caller that holds no lease of a take has nothing to count. */
export type EndLease = FrameLease & Pick<HeldExecutionLease, "reading" | "taken">;

/**
 * The parts a tree is ended with, asked before anything of it is read. When its holders died one after another while they read it, a stop
 * ends it with its checkpoint closed, for it undoes nothing; any other end holds the tree and rejects.
 */
export async function readableParts<P extends UndoParts>(
  parts: P,
  state: TreeState,
  lease: EndLease,
  /** Why the tree ends, when the caller knows it. */
  cause?: Error,
): Promise<P> {
  const tree = treeOf(state);
  const taken = { tree, executionId: state.runId };
  const unread =
    (await unreadTreeOf(parts, tree)) ?? (await readingLimitReached(parts, taken, lease.reading));
  if (unread === undefined) return parts;
  const why = cause ?? (await interruptCauseOf(parts, tree, state.threadId).catch(() => undefined));
  return isStop(why) ? withoutCheckpoint(parts) : undoHeld(parts, state, lease, unread);
}

/** What the undo of a tree under a lease just taken tells of its takeover. */
export interface UndoTakeover {
  /** Counts the takeover at the undos still open, once the tree is read; it throws the hold of the limit. */
  readonly counted: (entries: readonly CompensationEntry[]) => Promise<void>;
}

export const undoTakeoverOf = (
  parts: UndoParts,
  state: TreeState,
  {
    taken,
    reading,
  }: { readonly taken?: LeaseTaken | undefined; readonly reading?: ReadingNote | undefined },
): UndoTakeover => ({
  counted: async (entries) => {
    await reading?.read();
    const open = entries.filter(({ status }) => status === CompensationEntryStatus.Open);
    const [next] = open.toSorted((first, second) => second.sequence - first.sequence);
    if (next === undefined || taken?.previousToken === undefined) return;
    const keys = open.map(({ key }) => key).sort();
    const digest = createHash("sha256").update(JSON.stringify(keys)).digest("base64url");
    const { runId, threadId } = state;
    const at = { tree: treeOf(state), executionId: runId, own: [runId, threadId] };
    const reached = await countedAt(parts, at, taken.previousToken, {
      kind: "undo",
      // never the digest of a position of its steps
      digest: `undo-${digest.slice(0, 22)}`,
      steps: [next.compensator],
    });
    if (reached !== undefined) throw reached;
  },
});
