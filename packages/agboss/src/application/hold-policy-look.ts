import { heldEffectsOf } from "../app/hold-commands.js";
import { HoldEscalationStage } from "../channels/hold-targets.js";
import { leasingOf } from "../infrastructure/contracts.js";
import { HoldReason, type HeldTree } from "../infrastructure/execution-hold.js";
import { noticeKeyOf, sentNotice, NoticeOutcome } from "./hold-notices.js";
import { treeKeyOf } from "../infrastructure/in-memory-database.js";
import { resolvedHoldPolicy } from "./hold-policy.js";
import { nextHoldActionAt, retryAt, type LookedOutcome } from "./hold-action-plan.js";
import {
  autoLifted,
  counted,
  HoldPolicyAction,
  isStillHeld,
  subjectOf,
  ttlCancelled,
  TtlOutcome,
  type HoldPolicySources,
  type HoldPolicyWorkflow,
  type Looked,
} from "./hold-policy-actions.js";
import type { HoldProbe } from "./hold-auto-lift.js";
import type { Turn } from "../turns/index.js";

export {
  HOLD_POLICY_ACTOR,
  HoldPolicyAction,
  type HoldPolicyActionRecord,
  type HoldPolicySources,
  type HoldPolicyWorkflow,
} from "./hold-policy-actions.js";

/**
 * The hold policy's look of the pause timers (#1552): each tick it reads a page of the held trees
 * (`HOLD_POLICY_PAGE`, a cursor carried across ticks) and, per tree, by its root workflow's policy over the
 * application's: lifts it onto this build when the strict proof of `hold-auto-lift.ts` passes; cancels it with its undo
 * once its opt-in `ttl` passed (`ExecutionError.HoldUndoBlocked` keeps it held, fail closed, and escalates at once); and
 * tells somebody — the `initial` notice, then the `escalated` one after `escalateAfter` — once across the cluster
 * (`hold-notices.ts`). Every automatic lift and cancel goes through the operator's own commands (`liftedTree`,
 * `cancelHeldIn`), attributed to `system:hold-policy`: the same history row, audit and pause-deadline shift. An instance
 * that registered no build (an operator's read) changes nothing. One tree's failure is logged and the others go on.
 */

/** Held trees one tick reads. */
export const HOLD_POLICY_PAGE = 50;
/** The stages due now: the first always, the second once `escalateAfter` passed (or at once when forced). */
function stagesDue(looked: Looked, isForced: boolean): readonly HoldEscalationStage[] {
  const age = looked.now - looked.tree.hold.heldAt;
  const isLate = isForced || age >= looked.policy.escalation.escalateAfter;
  return isLate
    ? [HoldEscalationStage.Initial, HoldEscalationStage.Escalated]
    : [HoldEscalationStage.Initial];
}

/** Another instance is telling it, or it failed: told again later. */
const OWED: ReadonlySet<NoticeOutcome> = new Set([NoticeOutcome.Busy, NoticeOutcome.Failed]);
/** Told now, or failed now: counted; told before, by another, busy or no longer this hold: not. */
const UNCOUNTED: ReadonlySet<NoticeOutcome> = new Set([
  NoticeOutcome.Already,
  NoticeOutcome.Busy,
  NoticeOutcome.Gone,
]);

/** Nothing is left to do for the notice: told, or given up. */
const SETTLED: ReadonlySet<NoticeOutcome> = new Set([
  NoticeOutcome.Sent,
  NoticeOutcome.Logged,
  NoticeOutcome.Already,
]);
/** How many settled notices an instance remembers: one it forgot costs one take of the tree's lease, never a second notice. */
const SETTLED_KEPT = 10_000;

/**
 * The notices this instance found settled, by the hold (tree and epoch) and the stage. Without them every tick of every instance would take
 * the lease of every held tree, a new token each time, only to read under it that the notice was told long ago.
 */
export class SettledNotices {
  readonly #keys = new Set<string>();

  constructor(private readonly kept = SETTLED_KEPT) {}

  has(key: string): boolean {
    return this.#keys.has(key);
  }

  add(key: string): void {
    this.#keys.add(key);
    const [oldest] = this.#keys;
    if (this.#keys.size > this.kept && oldest !== undefined) this.#keys.delete(oldest);
  }
}

/** Tells the due notices, each once across the cluster; `true` when one is still owed (busy, or failed and tried again). */
async function escalated(
  sources: HoldPolicySources,
  looked: Looked,
  isForced: boolean,
  settled: SettledNotices,
): Promise<boolean> {
  const { escalation } = looked.policy;
  if (!escalation.enabled) return false;
  let isOwed = false;
  for (const stage of stagesDue(looked, isForced)) {
    const settledKey = treeKeyOf(looked.tree.tenantId, noticeKeyOf(looked.tree, stage));
    if (settled.has(settledKey)) continue;
    const isSecond = stage === HoldEscalationStage.Escalated;
    const target = isSecond ? escalation.escalateTo : escalation;
    const channelClass = target.channel;
    const channel =
      channelClass === undefined || looked.workflow === undefined
        ? undefined
        : looked.workflow.channelOf(channelClass);
    const outcome = await sentNotice(
      {
        outboundCalls: sources.infrastructure.outboundCalls,
        log: sources.log,
        now: () => sources.infrastructure.clock.now(),
        takeLease: sources.takeLease,
        isStillHeld: (held) => isStillHeld(sources, held),
        effectsOf: (held) => heldEffectsOf(sources.infrastructure.executionTrees, held),
      },
      { tree: looked.tree, record: looked.record, stage, channel, assignees: target.assignees },
    );
    isOwed ||= OWED.has(outcome);
    if (SETTLED.has(outcome)) settled.add(settledKey);
    if (!UNCOUNTED.has(outcome))
      counted(sources, looked, HoldPolicyAction.Escalation, `${stage}-${outcome}`);
  }
  return isOwed;
}

/**
 * Keeps when the policy acts on the tree next (#786), written only when it changes. A build without the tree's workflow does
 * not know its policy and keeps nothing.
 */
async function planned(
  sources: HoldPolicySources,
  looked: Looked,
  outcome: LookedOutcome,
): Promise<void> {
  const { tree, workflow } = looked;
  if (workflow === undefined) return;
  const at = nextHoldActionAt(looked, outcome);
  await kept(sources, tree, at);
}

/**
 * Writes the instant of the tree's next action, when it is another than the one kept. Never for a reason this build does not
 * know (#1851): the instant is the newer build's, whose pool at zero may have a lift or a cancel to be woken for.
 */
async function kept(sources: HoldPolicySources, tree: HeldTree, at: number | null): Promise<void> {
  if (tree.hold.reason === HoldReason.Unrecognised) return;
  if (tree.nextActionAt === at) return;
  const { holdEpoch } = tree.hold;
  await leasingOf(sources.infrastructure).repository.planHoldAction?.(tree, { holdEpoch, at });
}

/** A look that failed: the action that was due is tried again later, not at once by a pool woken for it. */
async function postponed(sources: HoldPolicySources, tree: HeldTree): Promise<void> {
  const now = sources.infrastructure.clock.now().getTime();
  if (typeof tree.nextActionAt !== "number" || tree.nextActionAt > now) return;
  try {
    await kept(sources, tree, retryAt({ tree, now }));
  } catch (error) {
    sources.log.warn(
      "hold.policy-failed",
      `the next look at held execution ${tree.rootExecutionId} could not be kept, it stays due: ${String(error)}`,
      subjectOf(tree),
    );
  }
}

/** The checkpoint probe of the root's workflow on this build; none when this build has no such workflow. */
function probeIn(
  tree: HeldTree,
  root: { readonly record: Turn; readonly workflow?: HoldPolicyWorkflow | undefined },
): (() => Promise<HoldProbe>) | undefined {
  const { record, workflow } = root;
  return workflow === undefined ? undefined : () => workflow.probe(tree, record);
}

/** One held tree: lift, else the timed cancel, else (and after a blocked undo) the notices. */
async function lookedAt(
  sources: HoldPolicySources,
  tree: HeldTree,
  settled: SettledNotices,
): Promise<void> {
  const { infrastructure } = sources;
  const record = await infrastructure.records.findByTenantIdAndRunId(
    tree.tenantId,
    tree.rootExecutionId,
  );
  const root =
    record === undefined ? undefined : { record, workflow: sources.workflows.get(record.workflow) };
  const workflow = root?.workflow;
  const looked: Looked = {
    tree,
    record,
    workflow,
    probe: root === undefined ? undefined : probeIn(tree, root),
    policy: resolvedHoldPolicy(tree.hold.reason, sources.application, workflow?.holdPolicy),
    now: infrastructure.clock.now().getTime(),
  };
  // a tree lifted now, or whose hold another lift took first, is held no more: nothing else is done
  if (await autoLifted(sources, looked)) return;
  const ttl = await ttlCancelled(sources, looked);
  if (ttl === TtlOutcome.Ended) return;
  const isNoticeOwed = await escalated(sources, looked, ttl === TtlOutcome.UndoBlocked, settled);
  await planned(sources, looked, { ttl, isNoticeOwed });
}

/** The look: a page of held trees per tick, from where the last tick stopped. */
export function holdPolicyLookOf(sources: HoldPolicySources): {
  readonly name: string;
  readonly run: () => Promise<void>;
} {
  let cursor: string | undefined;
  const settled = new SettledNotices();
  return {
    name: "hold-policy",
    run: async () => {
      // an instance that registered no build (an operator's read of the store) has no ref: it acts on nothing
      if (sources.own.ref === undefined) return;
      const page = await leasingOf(sources.infrastructure).repository.listFrameworkHolds({
        limit: HOLD_POLICY_PAGE,
        after: cursor,
      });
      cursor = page.next;
      for (const tree of page.items) {
        try {
          await lookedAt(sources, tree, settled);
        } catch (error) {
          sources.log.error(
            "hold.policy-failed",
            `the hold policy could not look at held execution ${tree.rootExecutionId}: ${String(error)}`,
            subjectOf(tree),
          );
          await postponed(sources, tree);
        }
      }
    },
  };
}
