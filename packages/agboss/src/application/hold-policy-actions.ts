import { cancelHeldIn, liftedTree } from "../app/hold-changes.js";
import type { HoldSurface } from "../app/hold-commands.js";
import { HeldChangeOutcome, type HeldChange } from "../app/hold-types.js";
import type { OwnBuild } from "../app/own-build.js";
import type { ChannelSender } from "../channels/channel-sender.js";
import type { Class } from "../components/injection.js";
import type { Infrastructure } from "../infrastructure/contracts.js";
import { leasingOf } from "../infrastructure/contracts.js";
import type { HeldTree } from "../infrastructure/execution-hold.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import type { StartedBuild } from "../manifest/build-status.js";
import type { Turn } from "../turns/index.js";
import { autoLiftRefusalOf, type HoldProbe } from "./hold-auto-lift.js";
import type { NoticeLease } from "./hold-notices.js";
import { HOLD_POLICY_ACTOR, type HoldPolicy, type ResolvedHoldPolicy } from "./hold-policy.js";

/**
 * What the hold policy's look does to one held tree (#1552), besides telling somebody: the automatic lift — proven by
 * `hold-auto-lift.ts`, then done under the tree's own lease so two instances never both lift it — and the opt-in timed
 * cancel, fail closed on a blocked undo. Both go through the operator's own commands (`liftedTree`, `cancelHeldIn`),
 * attributed to `system:hold-policy`: the same history row, audit and pause-deadline shift.
 */

/** The code a cancel reports for a held tree whose undo cannot run (`ExecutionError.HoldUndoBlocked`). */
const HOLD_UNDO_BLOCKED = "execution.hold-undo-blocked";
// who the history names for an automatic lift or cancel: kept beside the policy, where a lift tells it from an operator (#1571)
export { HOLD_POLICY_ACTOR };

/** What the look does with a held tree, as `agboss.instance.holds.policy_actions` counts it. */
export enum HoldPolicyAction {
  AutoLift = "auto-lift",
  TtlCancel = "ttl-cancel",
  Escalation = "escalation",
  AskAgain = "ask-again",
}

/** One counted action: its workflow, reason, action and outcome (each a bounded word). */
export interface HoldPolicyActionRecord {
  readonly workflow: string;
  readonly reason: string;
  readonly action: HoldPolicyAction;
  readonly outcome: string;
}

/** How the look cancels a held tree: as an operator, bound to the hold it saw. */
type HeldCancelOptions = Parameters<Parameters<typeof cancelHeldIn>[2]>[1];

/** One workflow of the instance, as the look needs it. */
export interface HoldPolicyWorkflow {
  readonly holdPolicy?: HoldPolicy | undefined;
  /** Reads the tree's checkpoint, changing nothing: whether it opens and whether its values fit this build. */
  readonly probe: (tree: HeldTree, record: Turn) => Promise<HoldProbe>;
  /** `app.cancel` of the workflow: the undo of a held tree, fail closed. */
  readonly cancel: (
    threadId: string,
    options: HeldCancelOptions,
  ) => Promise<{ readonly cancelled: boolean }>;
  /** The application's instance of a channel class. */
  readonly channelOf: (channel: Class) => ChannelSender;
}

/** What the look is made of. */
export interface HoldPolicySources {
  readonly own: OwnBuild;
  readonly build?: StartedBuild | undefined;
  readonly infrastructure: Infrastructure;
  readonly log: FrameworkLog;
  readonly application?: HoldPolicy | undefined;
  /** The workflows of this build by name. */
  readonly workflows: ReadonlyMap<string, HoldPolicyWorkflow>;
  /** The `configHash` of every workflow of this build. */
  readonly configHashes: ReadonlySet<string>;
  /** Whether this instance may move the tree (#1665); absent: nothing is pinned. */
  readonly canMove?: ((tree: HeldTree) => Promise<boolean>) | undefined;
  /** The tree's lease when it is free now (its takeover recorded); `undefined` while another holds it. */
  readonly takeLease: (tree: HeldTree) => Promise<NoticeLease | undefined>;
  /** Counts an action (`agboss.instance.holds.policy_actions`); none without a meter. */
  readonly onAction?: ((record: HoldPolicyActionRecord) => void) | undefined;
}

/** One held tree as the look reads it. */
export interface Looked {
  readonly tree: HeldTree;
  readonly record?: Turn | undefined;
  readonly workflow?: HoldPolicyWorkflow | undefined;
  /** The checkpoint probe of the root's workflow on this build; none when its record is gone or this build has no such workflow. */
  readonly probe?: (() => Promise<HoldProbe>) | undefined;
  readonly policy: ResolvedHoldPolicy;
  readonly now: number;
}

/** Counts one action of the look, when the instance has a meter. */
export const counted = (
  sources: HoldPolicySources,
  looked: Looked,
  action: HoldPolicyAction,
  outcome: string,
): void =>
  sources.onAction?.({
    workflow: looked.record?.workflow ?? "unknown",
    reason: looked.tree.hold.reason,
    action,
    outcome,
  });

/** The ids a log entry of the look names. */
export const subjectOf = (tree: HeldTree): { executionId: string; tenantId: string } => ({
  executionId: tree.rootExecutionId,
  tenantId: tree.tenantId,
});

/** What the lift and the cancel read and write: the operator's commands' own surface (the proof checked the rank already). */
export const surfaceOf = (sources: HoldPolicySources): HoldSurface => ({
  leases: leasingOf(sources.infrastructure).repository,
  pauses: sources.infrastructure.pausedExecutions,
  trees: sources.infrastructure.executionTrees,
  calls: sources.infrastructure.outboundCalls,
  costLedger: sources.infrastructure.costLedger,
  log: sources.log,
  records: sources.infrastructure.records,
  clock: sources.infrastructure.clock,
});

/**
 * Whether the tree is still held under the very hold it was listed with: the same epoch and reason, and no lift begun
 * by another. A tree lifted and held again since (a new epoch, maybe another reason) is another hold: not this one's.
 */
export async function isStillHeld(sources: HoldPolicySources, tree: HeldTree): Promise<boolean> {
  const { hold } = await leasingOf(sources.infrastructure).repository.pauseOf(tree);
  return (
    hold?.holdEpoch === tree.hold.holdEpoch &&
    // Stryker disable next-line ConditionalExpression: a hold's reason is set once per epoch (a raise on a held tree keeps the first reason and the epoch), so the epoch alone tells it; kept as the statement of what "this hold" is
    hold.reason === tree.hold.reason &&
    hold.liftAt === null
  );
}

/** Whether the strict proof of `hold-auto-lift.ts` lets this instance lift the tree. */
async function isProven(sources: HoldPolicySources, looked: Looked): Promise<boolean> {
  const { tree, record, policy, probe } = looked;
  const refusal = await autoLiftRefusalOf(
    {
      own: sources.own,
      build: sources.build,
      configHashes: sources.configHashes,
      canMove: sources.canMove,
      pausedExecutions: sources.infrastructure.pausedExecutions,
    },
    { tree, record, policy, now: looked.now, probe },
  );
  return refusal === undefined;
}

/** Lifts the tree under its own lease, once `before` agrees there; `false`: not lifted, or taken by another. */
export async function liftedUnderLease(
  sources: HoldPolicySources,
  looked: Looked,
  operatorReason: string,
  before?: () => Promise<boolean>,
): Promise<boolean> {
  const { tree } = looked;
  // one instance lifts a tree at a time, under the tree's own lease: another that proved it too finds it busy
  const lease = await sources.takeLease(tree);
  if (lease === undefined) return false;
  try {
    if (!(await isStillHeld(sources, tree)) || (await before?.()) === false) return false;
    return await liftedTree(surfaceOf(sources), tree, {
      ownerId: HOLD_POLICY_ACTOR,
      operatorReason,
    });
  } finally {
    await lease.release();
  }
}

/** Lifts the tree when the proof passes; `true` when nothing else is to be done this tick (lifted, or no longer this hold). */
export async function autoLifted(sources: HoldPolicySources, looked: Looked): Promise<boolean> {
  if (!(await isProven(sources, looked))) return false;
  const { tree } = looked;
  // Stryker disable next-line OptionalChaining: the look runs only on an instance whose build registered (holdPolicyLookOf returns at once otherwise)
  const buildId = sources.own.ref?.buildId;
  const reason = `auto-lift: compatible build ${String(buildId)}`;
  const isLifted = await liftedUnderLease(sources, looked, reason);
  counted(sources, looked, HoldPolicyAction.AutoLift, isLifted ? "lifted" : "gone");
  if (isLifted)
    sources.log.warn(
      "hold.auto-lifted",
      `the hold policy lifted execution ${tree.rootExecutionId} (${tree.hold.reason}, epoch ${String(tree.hold.holdEpoch)}) onto build ${String(buildId)}, which proved it can continue it`,
      subjectOf(tree),
    );
  return true;
}

/** How a timed cancel ended. */
export enum TtlOutcome {
  /** The tree ended (cancelled, or gone meanwhile), or its hold moved on: nothing more this tick. */
  Ended = "ended",
  /** It stays held: no ttl, not due, or a cancel that failed. */
  Held = "held",
  /** It stays held because its undo cannot run: escalated at once. */
  UndoBlocked = "undo-blocked",
}

/** Cancels the tree with its undo once its `ttl` passed; fail closed. */
export async function ttlCancelled(
  sources: HoldPolicySources,
  looked: Looked,
): Promise<TtlOutcome> {
  const { tree, workflow } = looked;
  const { ttl } = looked.policy;
  if (ttl === undefined || workflow === undefined || looked.now - tree.hold.heldAt < ttl)
    return TtlOutcome.Held;
  const output = await cancelHeldIn(
    surfaceOf(sources),
    {
      executionId: tree.rootExecutionId,
      tenantId: tree.tenantId,
      reason: tree.hold.reason,
      // #1926: an audited operator, whoever owns the thread; as an owner it is refused
      actor: { id: HOLD_POLICY_ACTOR },
      operatorReason: `hold-ttl-expired (${String(ttl)}ms)`,
    },
    // bound in the lease store to the hold whose ttl passed (#1552) — the look's, not the one the cancel selects: a tree
    // lifted (and maybe held again) since is not cancelled, the mark refused under the row's lock; the next tick decides
    (threadId, options) =>
      workflow.cancel(threadId, {
        ...options,
        heldBy: { rootExecutionId: tree.rootExecutionId, holdEpoch: tree.hold.holdEpoch },
      }),
  );
  return ttlOutcomeOf(sources, looked, output.items[0]);
}

/** What a timed cancel's one item says: failed (its hold stands), or ended — cancelled, gone, or moved on. */
function ttlOutcomeOf(
  sources: HoldPolicySources,
  looked: Looked,
  item: HeldChange | undefined,
): TtlOutcome {
  if (item?.outcome === HeldChangeOutcome.Failed) return ttlFailed(sources, looked, item.code);
  counted(sources, looked, HoldPolicyAction.TtlCancel, item?.outcome ?? HeldChangeOutcome.Gone);
  return TtlOutcome.Ended;
}

/** A timed cancel that failed: the tree stays held; a blocked undo is escalated at once. */
function ttlFailed(
  sources: HoldPolicySources,
  looked: Looked,
  code: string | undefined,
): TtlOutcome {
  const { tree } = looked;
  const isBlocked = code === HOLD_UNDO_BLOCKED;
  counted(sources, looked, HoldPolicyAction.TtlCancel, isBlocked ? "undo-blocked" : "failed");
  sources.log.warn(
    isBlocked ? "hold.ttl-undo-blocked" : "hold.ttl-failed",
    `the hold policy could not cancel held execution ${tree.rootExecutionId} after its ttl (${String(code)}): it stays held`,
    subjectOf(tree),
  );
  return isBlocked ? TtlOutcome.UndoBlocked : TtlOutcome.Held;
}
