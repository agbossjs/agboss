import { CompensationEntryStatus, type CompensationEntry } from "../../flow/compensation.js";
import { NO_UNDO } from "../../flow/runtime/compensation/entry-status.js";
import type { ExecutionTree } from "../../infrastructure/execution-tree.repository.js";
import type { AppDeps } from "../app-deps.js";

/**
 * A root that reached its finish and did not end with it (#1850): a cancel was accepted before its record was written, or the
 * last look over its children failed the tree. The finish had committed what no committer of its own waits for; the tree ends
 * as cancelled or failed, so that commit is void and the entries are undone like the others.
 */

/** Whether a finish committed the entry: one with a committer, a failed step's, or one with no undo is not a finish's (#1621). */
const isKeptByFinish = ({
  status,
  committer,
  isFailedStep,
  compensator,
}: CompensationEntry): boolean =>
  status === CompensationEntryStatus.Committed &&
  committer === undefined &&
  isFailedStep !== true &&
  compensator !== NO_UNDO;

/**
 * The checkpoint entries of a tree that ends without its finish, those its finish committed open again: here and in the
 * memory of this process. A tree whose answer is recorded keeps them: the write of a finish may land and still reject.
 */
export async function withoutFinish(
  { compensation, turns }: Pick<AppDeps, "compensation" | "turns">,
  tree: ExecutionTree,
  entries: readonly CompensationEntry[],
): Promise<readonly CompensationEntry[]> {
  const mirrored = compensation?.registry.entriesOf(tree, isKeptByFinish) ?? [];
  if (mirrored.length === 0 && !entries.some(isKeptByFinish)) return entries;
  const record = await turns.findByTenantIdAndRunId(tree.tenantId, tree.rootExecutionId);
  if (record?.status === "answered") return entries;
  const reopened = (entry: CompensationEntry): CompensationEntry =>
    isKeptByFinish(entry) ? { ...entry, status: CompensationEntryStatus.Open } : entry;
  compensation?.registry.reopen(tree, mirrored.map(reopened));
  return entries.map(reopened);
}
