import { HoldReason } from "../infrastructure/execution-hold.js";
import type {
  ExecutionTree,
  ExecutionTreeRepository,
} from "../infrastructure/execution-tree.repository.js";
import type { DeathKind } from "./takeover-owed.js";

/**
 * How often an execution was taken over at one position (#1878): its holder died, or hung past its lease, and the next one found nothing
 * finished since the last time. Kept in the tree's keys, which can only be added: one key per takeover, one per lift. The keys of an earlier
 * position are never read again. At one position there are at most ten times the limit (`takeover-limit.ts`); in all there are as many as
 * takeovers, at most one per lease length and only while holders keep dying: an orderly stop, a pause and a wait add none, so a tree that
 * lives a year with a crash a day has 365. `forgetTree` and an erasure of the tree remove them with its other keys.
 */

/** The two calls of the tree's keys the counts need. */
export type TakeoverKeys = Pick<ExecutionTreeRepository, "findByIdInTree" | "saveIfAbsentInTree">;

const lift = (index: number): string => `@agboss/takeover-lift/${String(index)}`;

/** How many times the tree's hold was lifted: each begins every count of the tree anew. */
export async function liftsOf(
  trees: Pick<ExecutionTreeRepository, "findByIdInTree">,
  tree: ExecutionTree,
): Promise<number> {
  let lifts = 0;
  while ((await trees.findByIdInTree(tree, lift(lifts))) !== undefined) lifts += 1;
  return lifts;
}

/** The takeovers at one position since the last lift: those that count, and those an outage of a store explains (#1878). */
export interface TakeoverStreak {
  readonly counted: number;
  readonly spared: number;
  /** Those of the counted whose holder gave the tree up because the work of a fenced effect was too slow; absent: none. */
  readonly slow?: number | undefined;
}

/** The streak with one takeover more. */
export const added = (streak: TakeoverStreak, kind: DeathKind): TakeoverStreak => {
  if (kind === "spared") return { ...streak, spared: streak.spared + 1 };
  const counted = { ...streak, counted: streak.counted + 1 };
  return kind === "slow" ? { ...counted, slow: (streak.slow ?? 0) + 1 } : counted;
};

/**
 * With those an outage explains there are this many times the limit at most (#1878): a step that itself brings a store down for everybody
 * would else be started without end.
 */
const CEILING = 10;
export const mostTakeovers = (max: number): number => max * CEILING;

/** Whether the tree is held at this streak. */
export const isAtLimit = ({ counted, spared }: TakeoverStreak, max: number): boolean =>
  counted >= max || counted + spared >= mostTakeovers(max);

/** What a key says of its takeover: whether it counts, and the claim it ended. */
const valueOf = (kind: DeathKind, claim: string | undefined): string => `${kind} ${claim ?? ""}`;
const KINDS: readonly DeathKind[] = ["counted", "slow", "spared"];
const kindIn = (value: string): DeathKind =>
  KINDS.find((kind) => value.startsWith(`${kind} `)) ?? "counted";

/**
 * Writes a takeover of `executionId` at `digest` down, durable once this resolves; how many there were there since the last lift. `claim`:
 * the claim whose worker died, which is written once — whoever wrote it may die before it queues the child again, and the next one finds it
 * here as it was judged then.
 */
export async function countedTakeover(
  trees: TakeoverKeys,
  tree: ExecutionTree,
  at: {
    readonly executionId: string;
    readonly digest: string;
    readonly claim?: string | undefined;
    /** A spared one is kept, and not counted. */
    readonly kind: DeathKind;
  },
): Promise<TakeoverStreak> {
  const lifts = await liftsOf(trees, tree);
  const position = `@agboss/takeover/${at.executionId}/${at.digest}/${String(lifts)}`;
  const { claim, kind } = at;
  const own = valueOf(kind, claim);
  const known = KINDS.map((one) => valueOf(one, claim));
  let streak: TakeoverStreak = { counted: 0, spared: 0 };
  for (let index = 1; ; index += 1) {
    const key = `${position}/${String(index)}`;
    const isNew = await trees.saveIfAbsentInTree(tree, key, own);
    const found = isNew ? own : await trees.findByIdInTree(tree, key);
    const value = typeof found === "string" ? found : "";
    streak = added(streak, kindIn(value));
    if (isNew || (claim !== undefined && known.includes(value))) return streak;
  }
}

/** Whether the hold is one of an execution taken over too often (#1878). */
export const isOfTakeovers = (reason: HoldReason): boolean =>
  reason === HoldReason.TakeoverLimit || reason === HoldReason.TakeoverCeiling;

const heldKey = (lifts: number, index: number): string =>
  `@agboss/takeover-held/${String(lifts)}/${String(index)}`;

type ReadKeys = Pick<ExecutionTreeRepository, "findByIdInTree">;

/** The last thing said of the hold at `lifts`, and where the next one goes: more than one only when a hold could not be written. */
async function heldDetails(
  trees: ReadKeys,
  tree: ExecutionTree,
  lifts: number,
): Promise<{ readonly last: unknown; readonly next: number }> {
  let last: unknown;
  let next = 0;
  for (;;) {
    const detail = await trees.findByIdInTree(tree, heldKey(lifts, next));
    if (detail === undefined) return { last, next };
    last = detail;
    next += 1;
  }
}

/** Keeps why the takeovers hold the tree now, in words: which step, how many deaths. */
export async function keptHeldDetail(
  trees: TakeoverKeys,
  tree: ExecutionTree,
  detail: string,
): Promise<void> {
  const lifts = await liftsOf(trees, tree);
  const { last, next } = await heldDetails(trees, tree, lifts);
  if (last !== detail) await trees.saveIfAbsentInTree(tree, heldKey(lifts, next), detail);
}

/** Why the takeovers hold the tree, in words; `undefined` once its lift began. */
export async function heldDetailOf(
  trees: ReadKeys,
  tree: ExecutionTree,
): Promise<string | undefined> {
  const { last } = await heldDetails(trees, tree, await liftsOf(trees, tree));
  return typeof last === "string" ? last : undefined;
}

/** The hold of epoch `holdEpoch` is being lifted: every execution of the tree gets its attempts anew. A repeated lift adds nothing. */
export async function forgottenTakeovers(
  trees: TakeoverKeys,
  tree: ExecutionTree,
  holdEpoch: number,
): Promise<void> {
  const lifts = await liftsOf(trees, tree);
  if (lifts > 0 && (await trees.findByIdInTree(tree, lift(lifts - 1))) === holdEpoch) return;
  await trees.saveIfAbsentInTree(tree, lift(lifts), holdEpoch);
}
