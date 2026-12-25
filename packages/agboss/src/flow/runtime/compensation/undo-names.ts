import { createHash } from "node:crypto";
import type {
  ExecutionTree,
  ExecutionTreeRepository,
} from "../../../infrastructure/execution-tree.repository.js";
import { UndoScope, type UndoRequest } from "../../../infrastructure/execution-undo.js";
import { CompensationReason, type CompensationEntry } from "../../compensation.js";
import { FailedAt } from "./failed-at.js";
import {
  causeOfMark,
  isReason,
  markFromStore,
  markValueOf,
  unwindingMarkOf,
} from "./unwinding-marks.js";

/**
 * What an undo is called on its tree's fence row, and what the tree's store keeps of the undo of a part (a failed join, step
 * or child, the undo step a limit held back): the entries it covers and the failure that began it. Written before the undo is
 * asked for on the row (`beginUndo`). The failure binds whoever runs the step again: what was undone for it is gone, so the
 * step fails once more with it and never goes on as if nothing had happened.
 */

/** Which undo it is: every part of its name is in the checkpoint or the entry, so the next holder makes the same id. */
export enum UndoKind {
  Tree = "tree",
  Child = "child",
  Join = "join",
  /** The branches a quorum went on without. */
  Quorum = "quorum",
  /** What a failed step's finished children left open to it. */
  Step = "step",
  /** The undo step of a side path that a limit held back. */
  SidePath = "side-path",
  /** What the children of a tree that finishes left undone. */
  Left = "left",
  /** An action that returned after the undo of its part ended. */
  Late = "late",
}

/** The undo `kind` of what `names` say: a digest, so the row holds no text of the application. */
export const undoOf = (kind: UndoKind, ...names: readonly string[]): UndoRequest => ({
  undoId: createHash("sha256")
    .update(JSON.stringify([kind, ...names]))
    .digest("hex"),
  scope: kind === UndoKind.Tree ? UndoScope.Tree : UndoScope.Part,
});

/** What the tree's store keeps of the undo of a part. */
export interface PartMark {
  /** The keys of the entries it covers. */
  readonly entries: readonly string[];
  /** The execution whose lease it runs under. */
  readonly leaseExecutionId: string;
  readonly failedAt: FailedAt;
  /** Why it undoes, as its records say. */
  readonly reason: CompensationReason;
  /** A limit held the step back before it ran. */
  readonly isHeldBack: boolean;
  /** The branches a quorum went on without, by index. */
  readonly excluded: readonly number[];
  /** The failure, rebuilt as `.onError` routes it; none for a quorum that went on. */
  readonly failure: Error | undefined;
}

/** What of a part's mark its undo knows. */
export type PartFacts = Partial<Pick<PartMark, "failedAt" | "isHeldBack" | "excluded">> & {
  readonly cause: unknown;
  readonly reason: CompensationReason;
};

type Trees = ExecutionTreeRepository | undefined;

const partKeyOf = (undoId: string): string => `@agboss/undo/${undoId}`;

/** Keeps the mark of a part; one already there stays: the first failure binds. */
export async function markPart(
  trees: Trees,
  tree: ExecutionTree,
  undoId: string,
  part: PartFacts & {
    readonly entries: readonly CompensationEntry[];
    readonly leaseExecutionId: string;
  },
): Promise<void> {
  await trees?.saveIfAbsentInTree(tree, partKeyOf(undoId), {
    entries: part.entries.map((entry) => entry.key),
    leaseExecutionId: part.leaseExecutionId,
    reason: part.reason,
    failedAt: part.failedAt ?? FailedAt.Step,
    isHeldBack: part.isHeldBack === true,
    excluded: [...(part.excluded ?? [])],
    ...(part.cause === undefined ? {} : { failure: markValueOf(unwindingMarkOf(part.cause)) }),
  });
}

const listOf = <T>(value: unknown, isOne: (each: unknown) => each is T): readonly T[] =>
  Array.isArray(value) ? value.filter(isOne) : [];

const isText = (value: unknown): value is string => typeof value === "string";
const isIndex = (value: unknown): value is number => Number.isInteger(value);

/** The mark of the part `undoId`; `undefined` when its undo never began. */
export async function partMarkOf(
  trees: Trees,
  tree: ExecutionTree,
  undoId: string,
): Promise<PartMark | undefined> {
  const value: unknown = await trees?.findByIdInTree(tree, partKeyOf(undoId));
  if (typeof value !== "object" || value === null) return undefined;
  const kept = value as Readonly<Record<string, unknown>>;
  const failure = markFromStore(kept.failure);
  return {
    entries: listOf(kept.entries, isText),
    leaseExecutionId: isText(kept.leaseExecutionId) ? kept.leaseExecutionId : tree.rootExecutionId,
    failedAt: kept.failedAt === FailedAt.Dispatch ? FailedAt.Dispatch : FailedAt.Step,
    reason: isReason(kept.reason) ? kept.reason : CompensationReason.ExecutionFailed,
    isHeldBack: kept.isHeldBack === true,
    excluded: listOf(kept.excluded, isIndex),
    failure: failure === undefined ? undefined : causeOfMark(failure),
  };
}
