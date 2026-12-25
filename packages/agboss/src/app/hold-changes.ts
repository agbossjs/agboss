import type { PauseActor } from "../channels/pause-contexts.js";
import { HOLD_POLICY_ACTOR } from "../application/hold-policy.js";
import { DEFAULT_TENANT_ID } from "../flow/context/tenant-context.js";
import { operatorCallerOf } from "./operator-caller.js";
import { AGBossError } from "../core/errors.js";
import { StatusTrigger, ThreadStatus, type NewStatusTransition } from "../turns/index.js";
import { HoldReason, type FrameworkHold, type HeldTree } from "../infrastructure/execution-hold.js";
import type { ExecutionTree } from "../infrastructure/execution-tree.repository.js";
import {
  askLiftedKeyOf,
  isClosedUnanswered,
  PauseStatus,
  type PauseRecord,
} from "../infrastructure/pause-record.js";
import { forgottenTakeovers } from "./takeover-streak.js";
import type { HeldCancelBinding } from "./cancel-paused.js";
import {
  HeldChangeOutcome,
  type HeldChange,
  type HeldChangeOutput,
  type HeldCommand,
  type HeldExecution,
} from "./hold-types.js";
import {
  HoldLiftRefused,
  limitOf,
  selectedPage,
  shownOf,
  type HoldSurface,
} from "./hold-commands.js";

/**
 * The bulk changes over the executions the framework holds (#1458, ADR-0040): `app.liftHold` and `app.cancelHeld`.
 * A lift is crash-safe: `lift_at` is latched first (a retry reuses it), every open pause's deadlines move once per
 * hold epoch, the pauses that had closed unanswered are marked, and only then is the hold cleared.
 */

/** Who the history names: the operator when one is given (#1624), else `ownerId`. */
const auditOf = (command: HeldCommand): string | undefined => command.actor?.id ?? command.ownerId;

/** The history row a lift writes: the thread rests `Paused` (a business rest or a parked tree) until its holder moves it. */
const liftTransitionOf = (
  thread: { readonly tenantId: string; readonly threadId: string },
  command: HeldCommand,
): NewStatusTransition => ({
  tenantId: thread.tenantId,
  threadId: thread.threadId,
  toStatus: ThreadStatus.Paused,
  trigger: StatusTrigger.LiftHold,
  ...(auditOf(command) === undefined ? {} : { actor: auditOf(command) }),
  ...(command.operatorReason === undefined ? {} : { reason: command.operatorReason }),
});

/**
 * Marks every pause of the tree that closed unanswered before this lift (#1571): an ask for a missing input whose pause is
 * marked is spent, its next visit asks again. Kept once with the tree's keys, so a retried lift changes nothing.
 */
async function markSpentAsks(
  surface: HoldSurface,
  tree: ExecutionTree,
  pauses: readonly PauseRecord[],
  holdEpoch: number,
): Promise<void> {
  for (const pause of pauses)
    if (isClosedUnanswered(pause))
      await surface.trees.saveIfAbsentInTree(tree, askLiftedKeyOf(pause.pauseId), { holdEpoch });
}

/**
 * Completes a lift whose `lift_at` is already latched: shifts every open pause once for the epoch, marks spent asks for
 * an operator's lift, runs `beforeClear` (when given) and clears the hold only if it agrees.
 */
export async function finishLatchedLift(
  surface: HoldSurface,
  tree: HeldTree,
  latched: FrameworkHold & { readonly liftAt: number },
  command: HeldCommand = {},
  beforeClear?: () => Promise<boolean>,
): Promise<boolean> {
  const tenantOfTree = { tenantId: tree.tenantId, rootExecutionId: tree.rootExecutionId };
  const shift = {
    delta: latched.liftAt - latched.heldAt,
    heldAt: new Date(latched.heldAt),
    holdEpoch: latched.holdEpoch,
  };
  const pauses = await surface.pauses.findAllByTenantIdAndRootExecutionId(
    tree.tenantId,
    tree.rootExecutionId,
  );
  for (const pause of pauses)
    if (pause.status === PauseStatus.Pending)
      await surface.pauses.shiftForHoldByTenantIdAndPauseId(tree.tenantId, pause.pauseId, shift);
  if (auditOf(command) !== HOLD_POLICY_ACTOR)
    await markSpentAsks(surface, tenantOfTree, pauses, latched.holdEpoch);
  if (beforeClear !== undefined && !(await beforeClear())) return false;
  const record = await surface.records.findByTenantIdAndRunId(tree.tenantId, tree.rootExecutionId);
  // before the hold is cleared (#1616): a holder may take the tree at once
  await forgottenTakeovers(surface.trees, tenantOfTree, latched.holdEpoch);
  await surface.leases.clearFrameworkHold(
    tenantOfTree,
    record === undefined
      ? undefined
      : liftTransitionOf({ tenantId: tree.tenantId, threadId: record.threadId }, command),
    latched.holdEpoch,
  );
  return true;
}

/**
 * One tree's lift, crash-safe: `lift_at` latched (the first call's instant, kept by every retry), every open
 * pause shifted once for the hold's epoch by `liftAt - heldAt`, an operator's lift — never the hold policy's own —
 * marked on the pauses that had closed unanswered, then the hold cleared. Only the hold `tree` was read with, by its epoch: `false` when it is gone, held anew or not.
 */
export async function liftedTree(
  surface: HoldSurface,
  tree: HeldTree,
  command: HeldCommand = {},
): Promise<boolean> {
  const tenantOfTree = { tenantId: tree.tenantId, rootExecutionId: tree.rootExecutionId };
  await assertLiftingBuildRanksAbove(surface, tree);
  const latched = await surface.leases.latchHoldLift(tenantOfTree, tree.hold.holdEpoch);
  if (latched === undefined || latched.liftAt === null) return false;
  return finishLatchedLift(surface, tree, { ...latched, liftAt: latched.liftAt }, command);
}

/**
 * A hold raised because no build could continue the execution is lifted only by a build whose rank is not below the
 * one that took it last: otherwise the lift would hand it to a build that refuses it again (ADR-0043, decision 69).
 */
async function assertLiftingBuildRanksAbove(surface: HoldSurface, tree: HeldTree): Promise<void> {
  if (tree.hold.reason !== HoldReason.NoCompatibleBuild || surface.build === undefined) return;
  const latest = await surface.build.latestRank(tree.tenantId, tree.rootExecutionId);
  if (latest === undefined || (await surface.build.rank()) >= latest) return;
  throw new HoldLiftRefused(
    `no build alive has the rank of the one that took ${tree.rootExecutionId} last (${String(latest)}): run agboss snapshots activate --build <buildId> for the build that can continue it, then lift`,
  );
}

const changeOf = (held: HeldExecution, outcome: HeldChangeOutcome, code?: string): HeldChange => ({
  executionId: held.executionId,
  tenantId: held.tenantId,
  ...(held.threadId === undefined ? {} : { threadId: held.threadId }),
  outcome,
  ...(code === undefined ? {} : { code }),
});

/** The error code a failed change reports: the error's own `code`, never its message. */
const codeOf = (error: unknown): string => (error instanceof AGBossError ? error.code : "unknown");

/** What a bulk call does to each held execution it selected. */
type Change = (held: HeldExecution, tree: HeldTree) => Promise<HeldChange>;

async function changedAll(
  surface: HoldSurface,
  command: HeldCommand & { readonly tenantId?: string; readonly allTenants?: true },
  change: Change,
): Promise<HeldChangeOutput> {
  const limit = limitOf(command.limit);
  // #1624: the operator is named by a key's text, before any store is read (a bulk call writes it into every history)
  operatorCallerOf("HeldCommand", command.tenantId ?? DEFAULT_TENANT_ID, {
    ownerId: command.ownerId,
    actor: command.actor,
  });
  const { trees, next } = await selectedPage(surface, { ...command, limit }, limit);
  const items: HeldChange[] = [];
  for (const tree of trees) {
    const held = await shownOf(surface, tree);
    if (command.dryRun === true) {
      items.push(changeOf(held, HeldChangeOutcome.Would));
      continue;
    }
    try {
      items.push(await change(held, tree));
    } catch (error) {
      items.push(changeOf(held, HeldChangeOutcome.Failed, codeOf(error)));
    }
  }
  // a dry run's items are all `Would`, a real run's never: what changed (or would) is each that is not Gone or Failed
  const changed = items.filter(
    (item) =>
      item.outcome === HeldChangeOutcome.Would ||
      item.outcome === HeldChangeOutcome.Lifted ||
      item.outcome === HeldChangeOutcome.Cancelled,
  ).length;
  return {
    dryRun: command.dryRun === true,
    matched: trees.length,
    changed,
    hasMore: next !== undefined,
    items,
  };
}

/** `app.liftHold`: every selected hold lifted, each tree continuing from the step it was held at. */
export function liftHeldIn(
  surface: HoldSurface,
  command: HeldCommand & { readonly tenantId?: string; readonly allTenants?: true } = {},
): Promise<HeldChangeOutput> {
  return changedAll(surface, command, async (held, tree) =>
    changeOf(
      held,
      (await liftedTree(surface, tree, command))
        ? HeldChangeOutcome.Lifted
        : HeldChangeOutcome.Gone,
    ),
  );
}

/**
 * `app.cancelHeld`: every selected held execution cancelled through `cancel` — its undo runs now; one whose undo
 * is blocked (`ExecutionError.HoldUndoBlocked`) fails closed, its hold standing. `cancel` is the application's
 * own `app.cancel`, routed to the workflow of the thread.
 */
export function cancelHeldIn(
  surface: HoldSurface,
  command: HeldCommand & { readonly tenantId?: string; readonly allTenants?: true } = {},
  cancel: (
    threadId: string,
    options: {
      tenantId: string;
      ownerId?: string;
      actor?: PauseActor;
      anyOwner?: true;
      reason?: string;
      heldBy: HeldCancelBinding;
    },
  ) => Promise<{ readonly cancelled: boolean }>,
): Promise<HeldChangeOutput> {
  return changedAll(surface, command, async (held, tree) => {
    if (held.threadId === undefined) return changeOf(held, HeldChangeOutcome.Gone);
    // #1552: bound to the hold it was selected under — a tree lifted or held again since is not cancelled
    const { cancelled } = await cancel(held.threadId, {
      tenantId: held.tenantId,
      ...(command.actor === undefined
        ? command.ownerId === undefined
          ? {}
          : { ownerId: command.ownerId }
        : { actor: command.actor, anyOwner: true as const }),
      ...(command.operatorReason === undefined ? {} : { reason: command.operatorReason }),
      heldBy: { rootExecutionId: tree.rootExecutionId, holdEpoch: tree.hold.holdEpoch },
    });
    return changeOf(held, cancelled ? HeldChangeOutcome.Cancelled : HeldChangeOutcome.Gone);
  });
}
