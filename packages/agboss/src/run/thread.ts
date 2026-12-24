import { ComponentKind } from "../flow/runtime/records.js";
import { ExecutionError } from "../core/error-families/run-errors.js";
import { keyTextRuleOf } from "../core/errors.js";
import type { HistoryTurn, ReaderMemory } from "../flow/runtime/history.js";
import type { Summary, Turn, TurnRecords, TurnStore } from "../turns/index.js";
import { isTurn, toTurns } from "./turns.js";
import { CUSTOM_COMPACTION, type UncompactedTurns } from "../memory/memory.decorator.js";
import { TurnLimit } from "../config/types.js";
import {
  memoryPlanOf,
  readerOf,
  type CompactionInUse,
  type MemoryPlan,
  type MemoryReader,
} from "../memory/plan.js";
import { summaryTextsOf } from "../memory/stored-summaries.js";
import type { AgentExecutionDeps } from "./types.js";

/**
 * A thread id a caller may pick (#262 Q4): a key's text (#538, `keyTextRuleOf`) — the rule of a
 * business key too (#508).
 */
export function isThreadId(threadId: string): boolean {
  return keyTextRuleOf(threadId) === undefined;
}

/** The refusal of a thread that is another owner's: it names neither owner. */
export const notTheOwner = (threadId: string): ExecutionError.ThreadOwnerMismatch =>
  new ExecutionError.ThreadOwnerMismatch({
    message: `Thread "${threadId}" belongs to another owner`,
    details: { thread: threadId },
  });

/**
 * A thread as a caller names it (#261): its key is the tenant and the thread id — the same id in
 * two tenants is two threads — and `ownerId` the access key inside the tenant.
 */
export interface ThreadAccess {
  readonly tenantId: string;
  readonly threadId: string;
  readonly ownerId: string | undefined;
  /** An audited operator's override (#1624): the thread's owner is not compared. */
  readonly anyOwner?: true;
}

/** A thread `execute` creates: the caller's own id, or none — then one is made. */
export interface NewThreadAccess extends Omit<ThreadAccess, "threadId" | "anyOwner"> {
  readonly threadId: string | undefined;
  /** The execution it is created for (`NewThread.rootExecutionId`): never brought back for a tree that was erased. */
  readonly rootExecutionId?: string | undefined;
}

/**
 * A thread is used only by the owner it was created for (`ExecutionOptions.ownerId`): a different
 * owner, or none for an owned thread (and the other way round), fails before anything runs. The
 * message names neither owner. A thread the store does not know is left to the caller's own check.
 */
export async function checkThreadOwner(
  turns: Pick<TurnStore, "threadOwner">,
  bundle: string,
  access: ThreadAccess,
): Promise<void> {
  const thread = await turns.threadOwner(bundle, access.tenantId, access.threadId);
  if (thread === undefined || thread.owner === access.ownerId) return;
  throw notTheOwner(access.threadId);
}

/**
 * `execute` with a thread id (#262 Q4): an id the tenant has must belong to the caller's owner; an
 * id it does not have yet is the caller's own new thread — `true`, created once the budgets pass
 * (a refused execution creates nothing). An id that cannot be one is `ExecutionError.InvalidThreadId`.
 */
export async function isNewThread(
  turns: Pick<TurnStore, "threadOwner">,
  bundle: string,
  access: ThreadAccess,
): Promise<boolean> {
  const rule = keyTextRuleOf(access.threadId);
  if (rule !== undefined) throw new ExecutionError.InvalidThreadId({ rule });
  const thread = await turns.threadOwner(bundle, access.tenantId, access.threadId);
  if (thread === undefined) return true;
  if (thread.owner !== access.ownerId) throw notTheOwner(access.threadId);
  // a swept thread (#1303c) is its owner's to restart: created again, once the budgets pass
  return thread.isSwept === true;
}

/** No such thread in the tenant — with no hint whether another tenant has the id. */
const unknownThread = (bundle: string, threadId: string): ExecutionError.UnknownThread =>
  new ExecutionError.UnknownThread({ message: `Unknown thread "${threadId}" for "${bundle}"` });

/**
 * `execute` or `cancel` on a given thread: it must exist in the caller's tenant for this workflow —
 * another tenant's thread does not exist for it — and belong to the caller's owner.
 */
export async function checkThreadAccess(
  turns: Pick<TurnStore, "threadOwner">,
  bundle: string,
  access: ThreadAccess,
): Promise<void> {
  const thread = await turns.threadOwner(bundle, access.tenantId, access.threadId);
  if (thread === undefined) throw unknownThread(bundle, access.threadId);
  if (access.anyOwner !== true && thread.owner !== access.ownerId)
    throw notTheOwner(access.threadId);
}

/** Whether `error` says that the caller may not use the thread: it is not there for this workflow, or it is another owner's. */
export const isThreadRefusal = (error: unknown): boolean =>
  error instanceof ExecutionError.UnknownThread ||
  error instanceof ExecutionError.ThreadOwnerMismatch;

/** A window as a count of turns: `TurnLimit.All` is every one. */
const depthOf = (window: UncompactedTurns): number =>
  window === TurnLimit.All ? Number.MAX_SAFE_INTEGER : window;

/** What one compaction holds of the thread: its turns not yet summarised, its latest summaries. */
interface CompactionState {
  readonly uncovered: readonly Turn[];
  readonly summaries: readonly Summary[];
}

/** A compaction's stored summaries as readers see them: a custom one's record is its whole list (#382). */
const readableSummaries = (compaction: CompactionInUse, stored: readonly Summary[]): Summary[] =>
  compaction.strategy === CUSTOM_COMPACTION
    ? stored.flatMap((summary) =>
        summaryTextsOf(summary.text).map((text) => ({ ...summary, text })),
      )
    : [...stored];

async function compactionStatesOf(
  turns: TurnRecords,
  thread: Pick<ThreadAccess, "tenantId" | "threadId">,
  plan: MemoryPlan,
): Promise<ReadonlyMap<string, CompactionState>> {
  const { tenantId, threadId } = thread;
  const states = await Promise.all(
    plan.compactions.map(async (compaction): Promise<[string, CompactionState]> => [
      compaction.name,
      {
        uncovered: (await turns.uncovered(tenantId, threadId, compaction.name)).filter(isTurn),
        summaries: readableSummaries(
          compaction,
          await turns.latestSummaries(
            tenantId,
            threadId,
            compaction.name,
            compaction.summaryQueueLength,
          ),
        ),
      },
    ]),
  );
  return new Map(states);
}

/**
 * How many of the thread's last turns a reader sees in full: its window — and, with a compaction
 * that writes summaries, at least every turn that compaction has not summarised yet, so no turn
 * is lost between two compactions.
 */
const rawDepthOf = (reader: MemoryReader, state: CompactionState | undefined): number =>
  Math.max(depthOf(reader.window), state?.uncovered.length ?? 0);

/** One reader's memory over the loaded turns: how many it sees, and the summaries they do not cover. */
function readerMemory(
  turns: readonly Turn[],
  depth: number,
  state: CompactionState | undefined,
): ReaderMemory {
  const raw = depth === 0 ? [] : turns.slice(-depth);
  const seen = new Set(raw.map((turn) => turn.id));
  const summaries = (state?.summaries ?? [])
    .filter((summary) => !seen.has(summary.fromTurnId))
    .map((summary) => summary.text);
  return { turns: raw.length, summaries };
}

/**
 * The thread's last `count` turns, oldest first: records are read in growing pages until enough of
 * them are turns (a failed or paused record is not one) or the thread has no more.
 */
async function lastTurnsOf(
  turns: TurnRecords,
  thread: Pick<ThreadAccess, "tenantId" | "threadId">,
  count: number,
): Promise<readonly Turn[]> {
  if (count === 0) return [];
  for (let page = count; ; page = Math.min(page * 2, Number.MAX_SAFE_INTEGER)) {
    const records = await turns.lastTurns(thread.tenantId, thread.threadId, page);
    const found = records.filter(isTurn);
    const isAll = records.length < page || page === Number.MAX_SAFE_INTEGER;
    if (found.length >= count || isAll) return found.slice(-count);
  }
}

/** Every reader of the graph: the plan's, and any router it does not list (the workflow's window). */
function readersOf<TName extends string>(
  deps: AgentExecutionDeps<TName>,
  plan: MemoryPlan,
): readonly (readonly [string, MemoryReader])[] {
  const routers = [...deps.graph.nodes.values()].flatMap((node) =>
    node.kind === ComponentKind.Router && !plan.readers.has(node.id) ? [node.id] : [],
  );
  return [...plan.readers, ...routers.map((name) => [name, readerOf(plan, name)] as const)];
}

/**
 * The thread's memory for an execution (#120 PR 3): its last turns, as deep as the deepest reader
 * needs, and what each agent and model router remembers of them — its window over the turns and
 * its compaction's latest summaries (`summaryQueueLength`, one for a single summary).
 */
export async function threadMemoryOf<TName extends string>(
  deps: AgentExecutionDeps<TName>,
  thread: Pick<ThreadAccess, "tenantId" | "threadId">,
): Promise<ThreadMemory> {
  const plan = memoryPlanOf(deps.config, deps.memories);
  const states = await compactionStatesOf(deps.turns, thread, plan);
  const readers = readersOf(deps, plan);
  const depths = new Map(
    readers.map(([name, reader]) => [
      name,
      rawDepthOf(reader, states.get(reader.compaction?.name ?? "")),
    ]),
  );
  const deepest = Math.max(0, depthOf(plan.fallback.window), ...depths.values());
  const turns = await lastTurnsOf(deps.turns, thread, deepest);
  const memory = Object.fromEntries(
    readers.map(([name, reader]) => [
      name,
      readerMemory(turns, depths.get(name) ?? 0, states.get(reader.compaction?.name ?? "")),
    ]),
  );
  return { history: toTurns(turns), memory };
}

/** What an execution loads of its thread: the turns and each reader's memory of them. */
export interface ThreadMemory {
  readonly history: HistoryTurn[];
  readonly memory: Record<string, ReaderMemory>;
}

/** A new thread remembers nothing. */
export const NO_THREAD_MEMORY: ThreadMemory = { history: [], memory: {} };

/**
 * First contact → a new thread; a given id must exist in the tenant for this workflow (no calls).
 * Its memory is read later, once its compactions due have run (#120 S132).
 */
export async function openThread<TName extends string>(
  deps: AgentExecutionDeps<TName>,
  tenantId: string,
  requested: string | undefined,
  rootExecutionId?: string,
): Promise<{ readonly threadId: string }> {
  const bundle = deps.config.name;
  if (requested === undefined) {
    return {
      threadId: await deps.turns.createThread({ workflow: bundle, tenantId, rootExecutionId }),
    };
  }
  if (!(await deps.turns.hasThread(bundle, tenantId, requested))) {
    throw unknownThread(bundle, requested);
  }
  return { threadId: requested };
}
