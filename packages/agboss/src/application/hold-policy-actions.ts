import { cancelHeldIn, liftedTree } from "../app/hold-changes.js";
import { AGBossError } from "../core/errors.js";
import type { HoldSurface } from "../app/hold-commands.js";
import { HeldChangeOutcome } from "../app/hold-types.js";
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
import type { HoldPolicy, ResolvedHoldPolicy } from "./hold-policy.js";

/**
 * What the hold policy's look does to one held tree (#1552), besides telling somebody: the automatic lift — proven by
 * `hold-auto-lift.ts`, then done under the tree's own lease so two instances never both lift it — and the opt-in timed
 * cancel, fail closed on a blocked undo. Both go through the operator's own commands (`liftedTree`, `cancelHeldIn`),
 * attributed to `system:hold-policy`: the same history row, audit and pause-deadline shift.
 */

/** The hold a timed cancel was decided on is gone (lifted, ended, or held again under another epoch): nothing is cancelled. */
class HoldMovedOn extends AGBossError {
  static override readonly code: string = "hold.moved-on";
}

/** The code a cancel reports for a held tree whose undo cannot run (`ExecutionError.HoldUndoBlocked`). */
const HOLD_UNDO_BLOCKED = "execution.hold-undo-blocked";
/** Who the history names for an automatic lift or cancel. */
export const HOLD_POLICY_ACTOR = "system:hold-policy";

/** What the look does with a held tree, as `agboss.instance.holds.policy_actions` counts it. */
export enum HoldPolicyAction {
  AutoLift = "auto-lift",
  TtlCancel = "ttl-cancel",
  Escalation = "escalation",
}

/** One counted action: its workflow, reason, action and outcome (each a bounded word). */
export interface HoldPolicyActionRecord {
  readonly workflow: string;
  readonly reason: string;
  readonly action: HoldPolicyAction;
  readonly outcome: string;
}

/** One workflow of the instance, as the look needs it. */
export interface HoldPolicyWorkflow {
  readonly holdPolicy?: HoldPolicy | undefined;
  /** Reads the tree's checkpoint, changing nothing: whether it opens and whether its values fit this build. */
  readonly probe: (tree: HeldTree, record: Turn) => Promise<HoldProbe>;
  /** `app.cancel` of the workflow: the undo of a held tree, fail closed. */
  readonly cancel: (
    threadId: string,
    options: { tenantId: string; ownerId?: string; reason?: string },
  ) => Promise<unknown>;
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

/** What the lift and the cancel read and write: the operator's commands' own surface. */
const surfaceOf = (sources: HoldPolicySources): HoldSurface => {
  const { infrastructure, own } = sources;
  return {
    leases: leasingOf(infrastructure).repository,
    pauses: infrastructure.pausedExecutions,
    records: infrastructure.records,
    clock: infrastructure.clock,
    build: {
      rank: () => own.refreshedRank(true),
      latestRank: async (tenantId, rootExecutionId) =>
        (await own.records.executionBuild(tenantId, rootExecutionId))?.latest.buildSequence,
    },
  };
};

/**
 * Whether the tree is still held under the very hold it was listed with: the same epoch and reason, and no lift begun
 * by another. A tree lifted and held again since (a new epoch, maybe another reason) is another hold: not this one's.
 */
export async function isStillHeld(sources: HoldPolicySources, tree: HeldTree): Promise<boolean> {
  const { hold } = await leasingOf(sources.infrastructure).repository.pauseOf(tree);
  return (
    hold?.holdEpoch === tree.hold.holdEpoch &&
    hold.reason === tree.hold.reason &&
    hold.liftAt === null
  );
}

/** How an automatic lift went: lifted, refused by the proof, or the hold was gone (lifted by another meanwhile). */
type LiftOutcome = "lifted" | "refused" | "gone";

/** Whether the strict proof of `hold-auto-lift.ts` lets this instance lift the tree. */
async function isProven(sources: HoldPolicySources, looked: Looked): Promise<boolean> {
  const { tree, record, workflow, policy } = looked;
  if (!policy.autoLift.enabled || record === undefined) return false;
  const refusal = await autoLiftRefusalOf(
    {
      own: sources.own,
      build: sources.build,
      configHashes: sources.configHashes,
      pausedExecutions: sources.infrastructure.pausedExecutions,
    },
    {
      tree,
      record,
      policy,
      now: looked.now,
      probe: workflow === undefined ? undefined : () => workflow.probe(tree, record),
    },
  );
  return refusal === undefined;
}

/** Lifts the tree when the proof passes. */
export async function autoLifted(sources: HoldPolicySources, looked: Looked): Promise<LiftOutcome> {
  if (!(await isProven(sources, looked))) return "refused";
  const { tree } = looked;
  const buildId = sources.own.ref?.buildId ?? "";
  // one instance lifts a tree at a time, under the tree's own lease: another that proved it too finds it busy, then gone
  const lease = await sources.takeLease(tree);
  if (lease === undefined) return "gone";
  let isLifted = false;
  try {
    if (await isStillHeld(sources, tree))
      isLifted = await liftedTree(surfaceOf(sources), tree, {
        ownerId: HOLD_POLICY_ACTOR,
        operatorReason: `auto-lift: compatible build ${buildId}`,
      });
  } finally {
    await lease.release();
  }
  counted(sources, looked, HoldPolicyAction.AutoLift, isLifted ? "lifted" : "gone");
  if (isLifted)
    sources.log.warn(
      "hold.auto-lifted",
      `the hold policy lifted execution ${tree.rootExecutionId} (${tree.hold.reason}, epoch ${String(tree.hold.holdEpoch)}) onto build ${buildId}, which proved it can continue it`,
      subjectOf(tree),
    );
  return isLifted ? "lifted" : "gone";
}

/** How a timed cancel ended: the tree is gone (cancelled, or ended meanwhile), still held, or held because its undo is blocked. */
type TtlOutcome = "ended" | "held" | "undo-blocked";

/** Cancels the tree with its undo once its `ttl` passed; fail closed. */
export async function ttlCancelled(
  sources: HoldPolicySources,
  looked: Looked,
): Promise<TtlOutcome> {
  const { tree, workflow } = looked;
  const { ttl } = looked.policy;
  if (ttl === undefined || workflow === undefined || looked.now - tree.hold.heldAt < ttl)
    return "held";
  const output = await cancelHeldIn(
    surfaceOf(sources),
    {
      executionId: tree.rootExecutionId,
      tenantId: tree.tenantId,
      reason: tree.hold.reason,
      ownerId: HOLD_POLICY_ACTOR,
      operatorReason: `hold-ttl-expired (${String(ttl)}ms)`,
    },
    // bound to the hold whose ttl passed: read again right before the cancel, a tree lifted (and maybe held again
    // under a new epoch or reason) since the look is not cancelled — the next tick decides on its new hold
    async (threadId, options) => {
      if (!(await isStillHeld(sources, tree)))
        throw new HoldMovedOn(`the hold of ${tree.rootExecutionId} the ttl was decided on is gone`);
      return workflow.cancel(threadId, options);
    },
  );
  const [item] = output.items;
  if (item?.code === HoldMovedOn.code) {
    counted(sources, looked, HoldPolicyAction.TtlCancel, HeldChangeOutcome.Gone);
    return "ended";
  }
  if (item?.outcome === HeldChangeOutcome.Failed) return ttlFailed(sources, looked, item.code);
  counted(sources, looked, HoldPolicyAction.TtlCancel, item?.outcome ?? HeldChangeOutcome.Gone);
  return "ended";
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
    `the hold policy could not cancel held execution ${tree.rootExecutionId} after its ttl (${code ?? "unknown"}): it stays held`,
    subjectOf(tree),
  );
  return isBlocked ? "undo-blocked" : "held";
}
