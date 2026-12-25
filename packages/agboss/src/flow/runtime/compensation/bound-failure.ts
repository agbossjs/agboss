import type { ExecutionTree } from "../../../infrastructure/execution-tree.repository.js";
import type { CompensationEntry } from "../../compensation.js";
import type { FrameSpec } from "../../context/frame.js";
import type { RuntimeNode } from "../graph-model.js";
import type { ScopeRecords } from "../records.js";
import { hasHeldEntries, treeOfFrame } from "./held-entries.js";
import { owedEntryOf } from "./held-undo.js";
import type { CompensationParts } from "./registry.js";
import { FailedAt } from "./failed-at.js";
import { partMarkOf, undoOf, UndoKind, type PartMark } from "./undo-names.js";

/**
 * A failure that began an undo binds (`undo-names.ts`): the holder that runs the step again after a crash raises it once
 * more, whatever the step or the launch would do now. Read from the tree's store, also when the row no longer names the undo.
 */

/** A step about to run, and the entries open before it. */
export interface BoundSite {
  readonly node: RuntimeNode;
  readonly entries: readonly CompensationEntry[];
  /** What the step reads its values from: they name the entry an undo action owes. */
  readonly scope: ScopeRecords;
  readonly frame: FrameSpec;
  readonly parts: CompensationParts | undefined;
}

/** A failure an earlier pass undid for. */
export interface BoundFailure {
  readonly failure: Error;
  readonly isHeldBack: boolean;
}

const boundIn = (mark: PartMark | undefined, at: FailedAt): BoundFailure | undefined =>
  mark?.failure === undefined || mark.failedAt !== at
    ? undefined
    : { failure: mark.failure, isHeldBack: mark.isHeldBack };

/** The failure the step ended with in an earlier pass that undid for it; `undefined` when none did. */
export async function boundFailureOf(
  site: BoundSite,
  at: FailedAt,
): Promise<BoundFailure | undefined> {
  const { frame, parts, entries } = site;
  const tree = treeOfFrame(frame);
  if (hasHeldEntries(entries, frame.execution.executionId)) {
    const { undoId } = undoOf(UndoKind.Step, frame.step.idempotencyKey);
    const bound = boundIn(await partMarkOf(parts?.trees, tree, undoId), at);
    if (bound !== undefined) return bound;
  }
  const owed = at === FailedAt.Step ? owedEntryOf(site) : undefined;
  if (owed === undefined) return undefined;
  const { undoId } = undoOf(UndoKind.SidePath, owed.key);
  return boundIn(await partMarkOf(parts?.trees, tree, undoId), at);
}

/** What an earlier pass decided about a launch it undid for: its failure, or the branches its quorum left out. */
export interface BoundLaunch {
  readonly failure?: Error;
  readonly excluded: ReadonlySet<number>;
}

/** The mark of the launch's join; `frame` is the launching step's. */
export async function boundLaunchOf(site: {
  readonly launchId: string;
  readonly frame: FrameSpec;
  readonly parts: CompensationParts | undefined;
}): Promise<BoundLaunch> {
  const { launchId, frame, parts } = site;
  const tree: ExecutionTree = treeOfFrame(frame);
  const { executionId } = frame.execution;
  const markOf = (kind: UndoKind, ...names: readonly string[]) =>
    partMarkOf(parts?.trees, tree, undoOf(kind, ...names).undoId);
  const failure =
    (await markOf(UndoKind.Join, executionId, launchId))?.failure ??
    (await markOf(UndoKind.Step, frame.step.idempotencyKey))?.failure;
  if (failure !== undefined) return { failure, excluded: new Set() };
  const quorum = await markOf(UndoKind.Quorum, executionId, launchId);
  return { excluded: new Set(quorum?.excluded ?? []) };
}
