import { CheckpointUnsealError, UnsealReason } from "../core/unseal-error.js";
import { ExecutionError } from "../core/error-families/run-errors.js";
import { BaseCheckpointSaver, type CheckpointTuple } from "../langchain-adapter/checkpoints.js";
import type { ExecutionTree } from "../infrastructure/execution-tree.repository.js";
import { HoldReason } from "../infrastructure/execution-hold.js";
import type { RunnableConfig } from "../langchain-adapter/runnables.js";
import type { AppDeps } from "./app-deps.js";
import { liftsOf, type TakeoverKeys, type TakeoverStreak } from "./takeover-streak.js";

/**
 * A tree whose checkpoint takes down whoever reads it (#1878). Once its holders died of that often enough the tree says so in its own keys,
 * until a lift: a cancel is refused before it reads, and a stop ends the tree as one whose checkpoint no key opens.
 */

const unreadKey = (lifts: number): string => `@agboss/takeover-unread/${String(lifts)}`;

/** Why and after how many deaths a tree is not read any more. */
export interface UnreadTree {
  readonly reason: HoldReason.TakeoverLimit | HoldReason.TakeoverCeiling;
  readonly streak: TakeoverStreak;
}

/** Writes down that nobody reads the tree any more, until a lift. */
export async function keptUnread(
  trees: TakeoverKeys,
  tree: ExecutionTree,
  { reason, streak }: UnreadTree,
): Promise<void> {
  const { counted, spared } = streak;
  const value = { reason, counted, spared };
  await trees.saveIfAbsentInTree(tree, unreadKey(await liftsOf(trees, tree)), value);
}

/** What `keptUnread` wrote since the last lift. */
export async function unreadOf(
  trees: Pick<TakeoverKeys, "findByIdInTree">,
  tree: ExecutionTree,
): Promise<UnreadTree | undefined> {
  const value = await trees.findByIdInTree(tree, unreadKey(await liftsOf(trees, tree)));
  if (typeof value !== "object" || value === null) return undefined;
  const { reason, counted, spared } = value as Partial<Record<string, unknown>>;
  return {
    reason:
      reason === HoldReason.TakeoverCeiling ? HoldReason.TakeoverCeiling : HoldReason.TakeoverLimit,
    streak: { counted: Number(counted), spared: Number(spared) },
  };
}

/** A cancel of a tree nobody reads any more is refused before its checkpoint is asked for. */
export async function assertRead(
  trees: Pick<TakeoverKeys, "findByIdInTree">,
  tree: ExecutionTree,
): Promise<void> {
  if ((await unreadOf(trees, tree)) === undefined) return;
  throw new ExecutionError.HoldUndoBlocked({
    message: `execution ${tree.rootExecutionId} cannot be cancelled: reading its checkpoint took its processes down, so its undo cannot be read — repair that, lift the hold and cancel again, or stop it (app.stop)`,
  });
}

const closed = (): CheckpointUnsealError =>
  new CheckpointUnsealError({
    reason: UnsealReason.Malformed,
    cause: new Error("reading it took its processes down"),
  });

type PutArguments = Parameters<BaseCheckpointSaver["put"]>;
type PutWritesArguments = Parameters<BaseCheckpointSaver["putWrites"]>;

/** The application's checkpointer with every read refused: what it stores is deleted unopened. */
export class ClosedCheckpointSaver extends BaseCheckpointSaver {
  constructor(private readonly saver: BaseCheckpointSaver) {
    super(saver.serde);
  }

  getTuple(): Promise<CheckpointTuple | undefined> {
    return Promise.reject(closed());
  }

  list(): AsyncGenerator<CheckpointTuple> {
    throw closed();
  }

  put(...putArguments: PutArguments): Promise<RunnableConfig> {
    return this.saver.put(...putArguments);
  }

  putWrites(...putWritesArguments: PutWritesArguments): Promise<void> {
    return this.saver.putWrites(...putWritesArguments);
  }

  deleteThread(threadId: string): Promise<void> {
    return this.saver.deleteThread(threadId);
  }
}

/** The parts a tree is ended with, its checkpoint closed: every look at it finds what no key opens. */
export function withoutCheckpoint<P extends { readonly deps: AppDeps }>(parts: P): P {
  const { deps } = parts;
  if (deps.pause === undefined) return parts;
  const checkpointer = new ClosedCheckpointSaver(deps.pause.checkpointer);
  return { ...parts, deps: { ...deps, pause: { ...deps.pause, checkpointer } } };
}

/** The parts for a tree that is over already: its checkpoint may be there still, and nobody may open it. */
export const partsOfEnded = async <
  P extends { readonly deps: AppDeps; readonly trees: Pick<TakeoverKeys, "findByIdInTree"> },
>(
  parts: P,
  tree: ExecutionTree,
): Promise<P> =>
  (await unreadOf(parts.trees, tree)) === undefined ? parts : withoutCheckpoint(parts);
