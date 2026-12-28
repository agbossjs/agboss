import { HeldStepError } from "../flow/runtime/hold-errors.js";
import { HoldReason } from "../infrastructure/execution-hold.js";
import type { ExecutionGraph } from "../flow/runtime/build.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import type { ExecutionTree } from "../infrastructure/execution-tree.repository.js";
import { readingGraphOf } from "../run/run-budgets.js";
import { pendingPausesOf } from "../run/waiting-pauses.js";
import type { LeaseTaken } from "./head-checkpoint.js";
import { errorOfClass } from "./handed-over-error.js";
import { GivenUpWhy, whyGivenUp } from "./lease-abandon.js";
import type { StoreOutages } from "./store-outages.js";
import { positionOf, type PositionSources } from "./takeover-position.js";
import { lostText, READING, type TakeoverPlace } from "./takeover-text.js";
import { deathKindOf, isFirstLease, owedDeathOf, type OwedDeath } from "./takeover-owed.js";
import type { ReadingNote } from "./takeover-reading.js";
import { keptUnread, unreadOf } from "./unread-tree.js";
import {
  countedTakeover,
  keptHeldDetail,
  mostTakeovers,
  type TakeoverStreak,
} from "./takeover-streak.js";
import type { TreeMoveParts } from "./tree-move-types.js";

/** `@Application({ recovery: { maxTakeovers } })` and what this instance saw its stores fail at (#1878). */
export interface TakeoverLimit {
  readonly max: number;
  readonly outages?: Pick<StoreOutages, "explains"> | undefined;
}

/** An execution was taken over too often without progress: whether its last step took effect is not known, so it is held, never failed. */
export class TakeoverLimitError extends HeldStepError {
  static override readonly code: string = "execution.hold.takeover-limit";
  readonly executionId: string;
  /** How often its process died or hung there, `spared` included. */
  readonly takeovers: number;
  /** Those an outage of a store explains (#1878). */
  readonly spared: number;
  /** Where the process died each time, as the hold is told with it. */
  readonly place: TakeoverPlace;

  constructor(
    reason: HoldReason.TakeoverLimit | HoldReason.TakeoverCeiling,
    executionId: string,
    streak: TakeoverStreak,
    place: TakeoverPlace,
  ) {
    super(
      reason,
      `${lostText(executionId, streak, place)} — it is held${place.kind === "reading" ? "" : `, its last ${place.kind} may have taken effect`}`,
    );
    this.executionId = executionId;
    this.takeovers = streak.counted + streak.spared;
    this.spared = streak.spared;
    this.place = place;
  }
}

/** Whether `error` holds a tree that takes down whoever reads it: its hold is raised and told without another look at it. */
export const isHeldUnread = (error: unknown): boolean =>
  errorOfClass(error, TakeoverLimitError)?.place.kind === "reading";

/** Why the tree is held now, when it is. */
function reachedOf(
  { counted, spared }: TakeoverStreak,
  max: number,
): HoldReason.TakeoverLimit | HoldReason.TakeoverCeiling | undefined {
  if (counted >= max) return HoldReason.TakeoverLimit;
  return counted + spared >= mostTakeovers(max) ? HoldReason.TakeoverCeiling : undefined;
}

/** The execution taken over: a root, or a child. */
export interface TakenExecution {
  readonly tree: ExecutionTree;
  readonly executionId: string;
  /** The thread its records are under. */
  readonly threadId: string;
  /** The thread its checkpoints are under, never the conversation's: a root's is its run id. */
  readonly checkpointThread: string;
  /** The graph `checkpointThread` is a thread of; absent: the root's. */
  readonly graph?: ExecutionGraph | undefined;
  /** The claim of a child whose worker died: it counts once, however often its reclaim is begun. */
  readonly claim?: string | undefined;
}

/** The error of a tree nobody reads any more (`keptUnread`), whoever asks and however it took the lease. */
export async function unreadTreeOf(
  { trees }: Pick<LimitParts, "trees">,
  tree: ExecutionTree,
): Promise<TakeoverLimitError | undefined> {
  const kept = await unreadOf(trees, tree);
  if (kept === undefined) return undefined;
  return new TakeoverLimitError(kept.reason, tree.rootExecutionId, kept.streak, READING);
}

async function sourcesOf(
  deps: TreeMoveParts["deps"],
  tree: ExecutionTree,
): Promise<PositionSources> {
  const { tenantId, rootExecutionId: runId } = tree;
  const pauses = deps.pause?.pauses;
  const isPending =
    // Stryker disable next-line ArrowFunction: equivalent — positionOf only passes isPending to Array.prototype.some, where undefined and false are both falsy
    pauses === undefined ? () => false : await pendingPausesOf(pauses, { tenantId, runId });
  return { tenantId, isPending, queue: deps.remoteChildren?.queue };
}

/** Every takeover that is not the first is told, and each one that an outage explains or that holds the tree. */
function logged(
  log: FrameworkLog,
  taken: Pick<TakenExecution, "tree" | "executionId">,
  streak: TakeoverStreak,
  told: { readonly place: TakeoverPlace; readonly isSpared: boolean; readonly max: number },
): void {
  const { counted } = streak;
  const { place, isSpared, max } = told;
  const ids = { executionId: taken.executionId, tenantId: taken.tree.tenantId };
  const lost = lostText(taken.executionId, streak, place);
  if (isSpared)
    log.warn(
      "execution.takeover-spared",
      `${lost}; this one is not counted, for a store could not be reached; it is held at ${String(mostTakeovers(max))} in all`,
      ids,
    );
  // also at the limit: a child's hold is raised on its tree, whose own log line names the root only
  else if (counted > 1 || counted >= max)
    log.warn("execution.taken-over-again", `${lost}; it is held at ${String(max)}`, ids);
}

type LimitParts = Pick<TreeMoveParts, "deps" | "trees">;

/**
 * The error to hold the tree with when its last holders died one after another while they read it: asked before anything of it is read. What
 * the take wrote down says so (`takeover-reading.ts`).
 */
export async function readingLimitReached(
  parts: LimitParts,
  taken: Pick<TakenExecution, "tree" | "executionId">,
  reading: ReadingNote | undefined,
): Promise<TakeoverLimitError | undefined> {
  const { deps } = parts;
  const { takeoverLimit: limit } = deps;
  const streak = reading?.streak;
  if (limit === undefined || streak === undefined) return undefined;
  logged(deps.log, taken, streak, { place: READING, isSpared: false, max: limit.max });
  return heldBy(parts, taken, streak, READING);
}

/** The error to hold the tree with when the limit is reached; what it says is kept for `app.listHeld` first. */
async function heldBy(
  { deps, trees }: LimitParts,
  { tree, executionId }: Pick<TakenExecution, "tree" | "executionId">,
  streak: TakeoverStreak,
  place: TakeoverPlace,
): Promise<TakeoverLimitError | undefined> {
  const reason =
    deps.takeoverLimit === undefined ? undefined : reachedOf(streak, deps.takeoverLimit.max);
  if (reason === undefined) return undefined;
  await keptHeldDetail(trees, tree, lostText(executionId, streak, place));
  // a child's payload is read by its worker alone: whoever ends the tree reads the root's checkpoint
  if (place.kind === "reading" && executionId === tree.rootExecutionId)
    await keptUnread(trees, tree, { reason, streak });
  return new TakeoverLimitError(reason, executionId, streak, place);
}

/** What a takeover is counted at: the digest of what is finished, and where the work goes on. */
export interface CountedPlace extends TakeoverPlace {
  readonly digest: string;
}

/**
 * Counts a takeover at `place`, durable before anything runs again; the error to hold the tree with once the limit is reached. One that an
 * outage explains is written down and spared.
 */
export async function countedAt(
  parts: LimitParts,
  taken: Pick<TakenExecution, "tree" | "executionId" | "claim"> & {
    readonly own: readonly string[];
    /** An outage explained the death to the instance that found it. */
    readonly isSpared?: boolean | undefined;
  },
  previousToken: number,
  place: CountedPlace,
): Promise<TakeoverLimitError | undefined> {
  const { deps, trees } = parts;
  const { takeoverLimit: limit } = deps;
  if (limit === undefined) return undefined;
  const { tree, executionId, claim, own } = taken;
  const holder = { tree, executionId, token: previousToken };
  const kind = taken.isSpared === true ? "spared" : await deathKindOf(trees, limit, holder, own);
  const isSpared = kind === "spared";
  const at = { executionId, digest: place.digest, claim, kind };
  const streak = await countedTakeover(trees, tree, at);
  logged(deps.log, taken, streak, { place, isSpared, max: limit.max });
  return heldBy(parts, taken, streak, place);
}

/** The death to count: of the holder this lease was taken from, else one an instance found that could not go on. */
async function deathOf(
  { trees }: Pick<LimitParts, "trees">,
  taken: TakenExecution,
  lease: LeaseTaken | undefined,
): Promise<(Partial<OwedDeath> & Pick<OwedDeath, "token">) | undefined> {
  const { tree, executionId } = taken;
  const last = lease?.previousToken;
  // its instance was stopped in good order while a step still ran (#1850): nobody died
  const isStopped =
    last !== undefined &&
    (await whyGivenUp(trees, { tree, executionId, token: last })) === GivenUpWhy.Stopped;
  const token = isStopped ? undefined : last;
  // the claim of a child tells of its dead worker itself, and nobody can have died before the first lease
  const isAsked = taken.claim === undefined && !isFirstLease(lease);
  const owed = isAsked ? await owedDeathOf(trees, taken) : undefined;
  return token === undefined ? owed : { token, paid: owed?.paid };
}

/**
 * Counts the takeover of `taken`, before anything of it runs again; `reading` is told once its position is read. The error to hold the tree
 * with once the limit is reached. Nothing is counted when the last holder gave its lease back and no death is owed (`takeover-owed.ts`),
 * when all in progress only waits, or when the position cannot be read: one attempt more is better than a healthy tree held.
 */
export async function takeoverLimitReached(
  parts: LimitParts,
  taken: TakenExecution,
  lease: LeaseTaken | undefined,
  reading?: ReadingNote,
): Promise<TakeoverLimitError | undefined> {
  const { deps } = parts;
  if (deps.takeoverLimit === undefined) return undefined;
  const died = await deathOf(parts, taken, lease);
  if (died === undefined) {
    await reading?.read();
    return undefined;
  }
  const { tree, executionId, threadId, checkpointThread } = taken;
  const graph = taken.graph ?? readingGraphOf(deps);
  const position = await positionOf(await sourcesOf(deps, tree), graph, checkpointThread);
  await reading?.read();
  if (position === undefined || position.isIdle) {
    await died.paid?.();
    return undefined;
  }
  const { digest, steps } = position;
  const own = [tree.rootExecutionId, executionId, threadId, checkpointThread];
  const place = { kind: "step", digest, steps } as const;
  const counted = { ...taken, own, isSpared: died.isSpared };
  const reached = await countedAt(parts, counted, died.token, place);
  await died.paid?.();
  return reached;
}
