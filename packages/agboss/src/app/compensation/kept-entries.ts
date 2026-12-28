import { CompensationEntryStatus, type CompensationEntry } from "../../flow/compensation.js";
import {
  COMPENSATIONS,
  entriesInCheckpoint,
} from "../../flow/runtime/compensation/checkpoint-entries.js";
import { holderOf } from "../../flow/runtime/compensation/held-entries.js";
import { errorRecordOf } from "../../core/error-record.js";
import { classifyLateWriteError, LATE_WRITE_MAX_RETRIES } from "../../run/late-write-flush.js";
import { runConfig } from "../../run/paused.js";
import type { FrameLease } from "../../flow/context/frame.js";
import type { BaseCheckpointSaver } from "../../langchain-adapter/checkpoints.js";
import type { RunnableConfig } from "../../langchain-adapter/runnables.js";
import type { AppDeps } from "../app-deps.js";
import { treeOf } from "../tree-ends.js";
import type { TreeState } from "../tree-move-types.js";

/** The task the writes are kept under: no node's, so no pass ever takes them for a step's result. */
const HELD_UNDO_TASK = "agboss-held-undo";

/** The next of those tasks at a checkpoint: a store keeps the first write of a task, and a later hold there has its own. */
async function nextTaskAt(saver: BaseCheckpointSaver, at: RunnableConfig): Promise<string> {
  // Stryker disable next-line ArrayDeclaration: "Stryker was here"[0] is "S", which does not start with HELD_UNDO_TASK
  const writes = (await saver.getTuple(at))?.pendingWrites ?? [];
  const kept = new Set(writes.map(([task]) => task).filter((id) => id.startsWith(HELD_UNDO_TASK)));
  // of one width: a store that reads writes by their task's id reads them in the order they were made
  return `${HELD_UNDO_TASK}-${String(kept.size).padStart(6, "0")}`;
}

/**
 * Whether the checkpoint does not know this of an entry yet. One closed there is never opened again: this instance may have
 * run one child of a tree whose other steps were closed, committed or undone elsewhere.
 */
const isNews = (
  stored: CompensationEntryStatus | undefined,
  status: CompensationEntryStatus,
): boolean =>
  stored === undefined || (stored === CompensationEntryStatus.Open && status !== stored);

/** The entries written that the checkpoint missed; the open ones of an execution it does not know, which have no place in it. */
async function writeMissing(
  saver: BaseCheckpointSaver,
  state: TreeState,
  mirrored: readonly CompensationEntry[],
): Promise<readonly CompensationEntry[]> {
  const config = runConfig(state.runId, state.tenantId);
  const found = await entriesInCheckpoint(saver, config, state.runId);
  for (const { executionId, entries, at } of found) {
    const stored = new Map(entries.map((entry) => [entry.key, entry.status]));
    const missing = mirrored.filter(
      (entry) => holderOf(entry) === executionId && isNews(stored.get(entry.key), entry.status),
    );
    if (missing.length === 0) continue;
    await saver.putWrites(at, [[COMPENSATIONS, missing]], await nextTaskAt(saver, at));
  }
  const known = new Set(found.map((each) => each.executionId));
  return openOf(mirrored).filter((entry) => !known.has(holderOf(entry)));
}

const openOf = (entries: readonly CompensationEntry[]): readonly CompensationEntry[] =>
  entries.filter((entry) => entry.status === CompensationEntryStatus.Open);

/** Says which undoable actions may stay undone: their entries are not in the checkpoint. */
export function tellNotKept(
  deps: Pick<AppDeps, "log">,
  state: Pick<TreeState, "runId" | "tenantId">,
  open: readonly Pick<CompensationEntry, "action">[],
  why: string,
): void {
  if (open.length === 0) return;
  deps.log.error(
    "execution.undo-not-kept",
    `what is left to undo of execution ${state.runId} is not in its checkpoint (${why}): check ${open.map((entry) => entry.action).join(", ")} by hand — it may never be undone`,
    { executionId: state.runId, tenantId: state.tenantId },
  );
}

/**
 * The undoable actions this instance knows of a tree, kept in its checkpoint before a hold ends the instance's work on it
 * (#1763). A step a cancel aborted is not checkpointed, so its action is known to this instance's registry only, which goes
 * with the pass: the undo a lift or a second cancel finishes — here or on another instance — would not know there is
 * something to undo. Written as pending writes of the newest checkpoint of the execution that holds each entry, sealed as
 * every checkpoint value; an entry that is there as it stands is not written again. Made before the hold is raised, which
 * fences the lease. Never rejects: what may stay undone is told, and given back.
 */
function onKeptError(
  deps: Pick<AppDeps, "log">,
  state: TreeState,
  mirrored: readonly CompensationEntry[],
  attempt: number,
  error: unknown,
): readonly CompensationEntry[] | "retry" {
  const kind = classifyLateWriteError(error);
  if (kind === "erased") {
    deps.log.warn(
      "execution.late-write-refused",
      `late compensation entries of execution ${state.runId} were refused because the tree is erased: nothing stored`,
      { executionId: state.runId, tenantId: state.tenantId },
    );
    return [];
  }
  if (kind === "transient" && attempt <= LATE_WRITE_MAX_RETRIES) return "retry";
  const open = openOf(mirrored);
  tellNotKept(deps, state, open, errorRecordOf(error).code);
  return open;
}

async function saveAttempt(
  deps: AppDeps,
  state: TreeState,
  saver: BaseCheckpointSaver,
  mirrored: readonly CompensationEntry[],
  lease: Pick<FrameLease, "renewNow"> | undefined,
): Promise<readonly CompensationEntry[]> {
  await lease?.renewNow();
  const homeless = await writeMissing(saver, state, mirrored);
  tellNotKept(deps, state, homeless, "its execution has no checkpoint");
  return homeless;
}

export async function keptEntries(
  deps: AppDeps,
  state: TreeState,
  /** The lease to write under, when `deps` are not its pass's own. */
  lease?: Pick<FrameLease, "renewNow">,
): Promise<readonly CompensationEntry[]> {
  const mirrored = deps.compensation?.registry.entriesOf(treeOf(state), () => true) ?? [];
  const saver = deps.pause?.checkpointer;
  if (mirrored.length === 0 || saver === undefined) return [];
  for (let attempt = 1; attempt <= LATE_WRITE_MAX_RETRIES + 1; attempt += 1) {
    try {
      return await saveAttempt(deps, state, saver, mirrored, lease);
    } catch (error) {
      const decision = onKeptError(deps, state, mirrored, attempt, error);
      if (decision !== "retry") return decision;
      if (attempt === 1) await new Promise<void>(setImmediate);
    }
  }
  return openOf(mirrored);
}

/** The open entries this instance knows of that the checkpoint has in no form: what a lost lease kept from being written. */
export async function entriesNotKept(
  deps: AppDeps,
  state: TreeState,
): Promise<readonly CompensationEntry[]> {
  const mirrored = deps.compensation?.registry.entriesOf(treeOf(state), () => true) ?? [];
  const saver = deps.pause?.checkpointer;
  if (mirrored.length === 0 || saver === undefined) return [];
  const found = await entriesInCheckpoint(
    saver,
    runConfig(state.runId, state.tenantId),
    state.runId,
  );
  const stored = new Set(found.flatMap((each) => each.entries.map((entry) => entry.key)));
  return openOf(mirrored).filter((entry) => !stored.has(entry.key));
}
