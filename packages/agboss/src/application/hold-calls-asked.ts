import {
  askLiftedOf,
  asksOf,
  keptAsk,
  markAskLifted,
  MAX_ASKS,
  type CallAsks,
  type HeldSince,
} from "../app/calls-asked.js";
import { finishLatchedLift } from "../app/hold-changes.js";
import { stillUnknown } from "../app/held-effects.js";
import {
  isToSettle,
  unknownEffectsOf,
  type KeptEffect,
} from "../flow/runtime/compensation/unknown-effects.js";
import { HoldReason, type HeldTree } from "../infrastructure/execution-hold.js";
import { hours, minutes, type Milliseconds } from "../units/index.js";
import { NOTICE_RETRY_AFTER, retryAt } from "./hold-action-plan.js";
import {
  dueAtOf,
  isLeftAlone,
  isReadyUnderLease,
  isResumingEpoch,
  liftOutcomeOf,
  pendingRowsOf,
  policyLiftSeqOf,
} from "./hold-calls-pending.js";
import {
  counted,
  HOLD_POLICY_ACTOR,
  HoldPolicyAction,
  subjectOf,
  surfaceOf,
  type HoldPolicySources,
  type Looked,
} from "./hold-policy-actions.js";

/**
 * A tree held for calls whose actions can ask the other system what became of them (`recovery` with a lookup, #1843): the
 * framework lets the step run again, a bounded number of times, so that an answer that came late to the other system ends the
 * hold with nobody called. An answer lets the step go on, a "not executed" lets `sendOnce` send, as after a crash; still
 * unknown is the same hold again, told to nobody a second time.
 *
 * Clocks: `heldAt` and `attemptStartedAt`/`recordedAt` are stamped by the store's clock and compared against `looked.now`
 * (`infrastructure.clock`), and each sender's lease is judged by `outboundCalls.leaseStateOf`. On stores whose `leaseStateOf`
 * checks expiry against the polling instance's clock (in-memory and SQLite), an instance whose clock runs ahead can close a
 * live sender's lease early and lift early: keep instances' clocks synced.
 */

/** How long after the tree was held (again) the first, the second and the third ask come. */
export const ASK_AFTER: readonly Milliseconds[] = [minutes(1), minutes(10), hours(1)];

/** What the look found of a tree's calls to ask about. */
export interface Asking {
  /** The tree was lifted for an ask: nothing else is to be done this tick. */
  readonly isLifted: boolean;
  /** Since when, and by which epoch, people know of this hold. */
  readonly since: HeldSince;
  /** The next ask (ms); none: a person's to settle. */
  readonly askAt?: number | undefined;
}

/** A call the tree is held for, and how often it was asked about. */
interface Asked {
  readonly callId: string;
  readonly asks: CallAsks;
}

/** The calls of `effects`, when each of them can be asked about by running its step again; else none. */
async function askedOf(
  sources: HoldPolicySources,
  tree: HeldTree,
  effects: readonly KeptEffect[],
): Promise<readonly Asked[]> {
  const at = { trees: sources.infrastructure.executionTrees, tree };
  const calls = effects.flatMap(({ callId, isAskable }) =>
    callId === undefined || isAskable !== true ? [] : [callId],
  );
  if (calls.length < effects.length || !effects.every(isToSettle)) return [];
  return Promise.all(calls.map(async (callId) => ({ callId, asks: await asksOf(at, callId) })));
}

/**
 * The hold people know of: the one before the last ask only when the framework itself confirmed lifting `holdEpoch - 1`
 * and every call in `asked` was asked at that epoch; else this hold (an operator's lift never silences the next hold).
 */
async function sinceOf(
  sources: HoldPolicySources,
  tree: HeldTree,
  asked: readonly Asked[],
): Promise<HeldSince> {
  const { heldAt, holdEpoch } = tree.hold;
  const own = { heldAt, holdEpoch };
  if (asked.length === 0) return own;
  const at = { trees: sources.infrastructure.executionTrees, tree };
  const lifted = await askLiftedOf(at, holdEpoch - 1);
  if (lifted === undefined) return own;
  const everyAsked = asked.every(({ asks: { last } }) => last?.liftedEpoch === holdEpoch - 1);
  return everyAsked ? lifted : own;
}

/** Records any uncounted call asks for `holdEpoch`, then returns whether all succeeded. */
async function countedEpochAsks(
  at: { readonly trees: ReturnType<typeof surfaceOf>["trees"]; readonly tree: HeldTree },
  asked: readonly Asked[],
  ask: { readonly askedAt: number; readonly liftedEpoch: number; readonly since: HeldSince },
): Promise<boolean> {
  for (const { callId, asks } of asked) {
    if (asks.last?.liftedEpoch === ask.liftedEpoch) continue;
    if (!(await keptAsk(at, callId, asks.times, ask))) return false;
  }
  return true;
}

/**
 * Counts the ask first, then latches, clears, and marks lifted only when history confirms the hold policy cleared it.
 * If history cannot be read, skips `markAskLifted` so the next hold tells people rather than silencing them.
 */
async function performAskedLift(
  sources: HoldPolicySources,
  { tree, now }: Looked,
  asked: readonly Asked[],
  since: HeldSince,
): Promise<boolean> {
  const surface = surfaceOf(sources);
  const at = { trees: surface.trees, tree };
  const ask = { askedAt: now, liftedEpoch: tree.hold.holdEpoch, since };
  if (!(await countedEpochAsks(at, asked, ask))) return false;
  const latched = await surface.leases.latchHoldLift(tree, tree.hold.holdEpoch);
  if (latched === undefined || latched.liftAt === null) return false;
  if (!(await isLeftAlone(sources, tree))) return false;
  const beforeLift = await policyLiftSeqOf(sources, tree);
  const command = {
    ownerId: HOLD_POLICY_ACTOR,
    operatorReason: "auto-lift: its outbound calls are asked about",
  };
  const beforeClear = async (): Promise<boolean> => {
    const { hold } = await surface.leases.pauseOf(tree);
    return hold?.holdEpoch === tree.hold.holdEpoch && (await isLeftAlone(sources, tree));
  };
  const isCleared = await finishLatchedLift(
    surface,
    tree,
    { ...latched, liftAt: latched.liftAt },
    command,
    beforeClear,
  );
  if (!isCleared) return false;
  if (!beforeLift.isKnown) return true;
  const outcome = liftOutcomeOf(beforeLift, await policyLiftSeqOf(sources, tree));
  if (outcome === "operator") return false;
  if (outcome === "policy") await markAskLifted(at, tree.hold.holdEpoch, since);
  return true;
}

/** Counts and lifts the tree under its lease; `false`: not now. */
async function liftedToAsk(
  sources: HoldPolicySources,
  looked: Looked,
  asked: readonly Asked[],
  since: HeldSince,
  wait: number,
): Promise<boolean> {
  const lease = await sources.takeLease(looked.tree);
  if (lease === undefined) return false;
  try {
    if (!(await isReadyUnderLease(sources, looked, asked, wait))) return false;
    return await performAskedLift(sources, looked, asked, since);
  } finally {
    await lease.release();
  }
}

/** When the tree's calls are asked about next; none: never by itself. */
async function dueOf(
  sources: HoldPolicySources,
  { tree, workflow }: Looked,
  asked: readonly Asked[],
  resuming: boolean,
): Promise<{ readonly at: number; readonly wait: number } | undefined> {
  if (
    workflow === undefined ||
    // Stryker disable next-line ConditionalExpression: equivalent: when asked is empty, Math.max() is -Infinity so ASK_AFTER[-Infinity] is undefined on the next line
    asked.length === 0
  )
    return undefined;
  const wait = resuming ? 0 : ASK_AFTER[Math.max(...asked.map(({ asks }) => asks.times))];
  if (wait === undefined) return undefined;
  const calls = await pendingRowsOf(
    sources,
    tree,
    asked.map(({ callId }) => callId),
  );
  if (calls === undefined) return undefined;
  const at = dueAtOf(tree.hold.heldAt, wait, calls);
  return at === undefined ? undefined : { at, wait };
}

/** Lets the step of a tree held for such calls ask about them again, when the time for it has come. */
export async function callsAskedAgain(sources: HoldPolicySources, looked: Looked): Promise<Asking> {
  const { tree, now } = looked;
  const { heldAt, holdEpoch, reason } = tree.hold;
  if (reason !== HoldReason.EffectOutcomeUnknown)
    return { isLifted: false, since: { heldAt, holdEpoch } };
  const surface = surfaceOf(sources);
  const { effects } = await unknownEffectsOf({ trees: surface.trees, tree });
  const asked = await askedOf(sources, tree, await stillUnknown(surface, tree.tenantId, effects));
  const since = await sinceOf(sources, tree, asked);
  const resuming = isResumingEpoch(holdEpoch, asked);
  const due = await dueOf(sources, looked, asked, resuming);
  if (due === undefined || !(await isLeftAlone(sources, tree))) return { isLifted: false, since };
  if (due.at > now) return { isLifted: false, since, askAt: due.at };
  if (!(await liftedToAsk(sources, looked, asked, since, due.wait)))
    return { isLifted: false, since, askAt: retryAt(looked, NOTICE_RETRY_AFTER) };
  counted(sources, looked, HoldPolicyAction.AskAgain, "lifted");
  const maxTimes = Math.max(...asked.map(({ asks }) => asks.times));
  const time = resuming ? maxTimes : maxTimes + 1;
  sources.log.info(
    "hold.calls-asked-again",
    `execution ${tree.rootExecutionId} runs its step again to ask what became of its outbound calls (${String(time)} of ${String(MAX_ASKS)})`,
    subjectOf(tree),
  );
  return { isLifted: true, since };
}
