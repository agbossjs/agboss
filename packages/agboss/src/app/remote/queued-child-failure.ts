import { isHandedOver } from "../handed-over.js";
import { isPause } from "../lease-stopped.js";
import type { RunContext } from "../../core/run-context.js";
import { failureBeforePauseIn } from "../../flow/runtime/run-failure.js";
import { failureTextOf } from "../../flow/runtime/remote/remote-failure.js";
import type { QueuedChildExecution } from "../../infrastructure/child-execution-queue.repository.js";
import { ExecutionRecordStatus } from "../../infrastructure/execution-record.repository.js";
import { outcomeError } from "../../run/execute.js";
import { lazyLoad } from "../../infrastructure/clock.js";
import type { AppDeps } from "../app-deps.js";
import type { ExecutionLeases, HeldExecutionLease } from "../execution-leases.js";
import { raisedHold } from "../framework-hold.js";
import { holdReasonOf } from "../hold-reason.js";
import type { ChildRegistry } from "./child-registry.js";
import type { LossParts } from "./child-losses.js";
import type { FrameworkLog } from "../../infrastructure/logger.js";
import { cancelledOf, type AnnouncedPass, type ClaimedChild } from "./child-end-event.js";

/** How a queued child's pass that threw ends (#333 PR 2, #1341c, #1700). */

/** What a claimed child's run needs from its instance. */
export interface QueuedChildParts extends LossParts {
  readonly registry: ChildRegistry;
  /** Runs `work` on the registry of the tree's variant (#1665), else on `own`; `"left"` when it cannot be run here; absent = always `registry`. */
  readonly onTreeRegistry?:
    | (<T>(
        tree: { readonly tenantId: string; readonly rootExecutionId: string },
        own: ChildRegistry,
        work: (registry: ChildRegistry) => Promise<T>,
      ) => Promise<T | "left">)
    | undefined;
  readonly log: FrameworkLog;
  /** Where a child's hold is raised on its tree (#1763). */
  readonly leases: ExecutionLeases;
  /** The instance's stop past its timeout: a stopped child's steps are waited for no longer (#1850). */
  readonly interruption: AbortSignal;
}

/** A claimed child whose row or registry does not let it run. */
export class QueuedChildError extends Error {
  override name = "QueuedChildError";
}

/** Whether the pass ended because its tree was paused (#1341c): the error says so, or so does the abort of the worker's watch. */
const isParked = (error: unknown, signal: AbortSignal): boolean =>
  isPause(error) || (signal.aborted && isPause(signal.reason));

/** The run context of a child whose pass failed before it ran: it kept no failure. */
const NOT_RUN: object = Object.freeze({});

/**
 * Whether a child's pass met a hold (#1458, #1763), raised on its tree here: a sealed value no key opens is no failure of
 * the child, whose parent would take its side path and do the work again. The row stays `Running`, as when its tree is
 * paused: the parent's holder finds the hold and parks the tree, and once it is lifted a worker takes the child from its
 * checkpoint. The entries only this worker knows of are kept before (`child-effects-kept.ts`), for a cancelled child too.
 */
export async function heldChildTree(
  parts: { readonly registry: ChildRegistry; readonly leases: ExecutionLeases },
  error: unknown,
  signal: AbortSignal,
  claimed: ClaimedChild | undefined,
): Promise<boolean> {
  const reason = holdReasonOf(error);
  if (reason === undefined || claimed === undefined) return false;
  const { row, run } = claimed;
  const root = parts.registry.rootOf(row.rootWorkflow);
  if (root === undefined) return false;
  const { deps } = root;
  const state = {
    tenantId: row.tenantId,
    threadId: run.threadId,
    runId: row.rootExecutionId,
    startedVersion: deps.config.version,
  };
  // a cancel ends the child: the tree's own undo meets the hold, and raises it
  if (signal.aborted) return false;
  await raisedHold({ deps, leases: parts.leases }, state, reason, error);
  return true;
}

/**
 * How a child pass that threw ends: `undefined` when it was handed over or parked by its tree's pause
 * (the row stays `Running`); else failed — with the failure its run had before a pause aborted it
 * (#1700), never parked to run that step again.
 */
function failedPassOf(
  error: unknown,
  signal: AbortSignal,
  ran: { readonly claimed: ClaimedChild | undefined; readonly context: RunContext | undefined },
): AnnouncedPass | undefined {
  const isPaused = isParked(error, signal);
  // #1700: a step that failed before the tree's pause aborted the run: the child ends with that
  // failure, never parked (an unpaused parent's wait would have the failed step run again)
  const failed = failureBeforePauseIn(ran.context ?? NOT_RUN, isPaused);
  const cause = outcomeError(error, signal, failed);
  if (isHandedOver(cause)) return undefined;
  // parked by the tree's pause (#1341c): nothing is ended or recorded — the row stays `Running`,
  // its lease is released, and the unpaused parent's wait has a worker take it from its checkpoint
  if (isPaused && failed === undefined) return undefined;
  const end = { status: ExecutionRecordStatus.Failed, failure: failureTextOf(cause) } as const;
  const { claimed } = ran;
  return { end, cancelled: claimed === undefined ? undefined : cancelledOf(claimed, cause) };
}

/** A pass of a claimed child that threw, on its worker. */
interface ThrownPass {
  readonly row: QueuedChildExecution;
  readonly error: unknown;
  readonly signal: AbortSignal;
  readonly lease: HeldExecutionLease;
  readonly claimed: ClaimedChild | undefined;
  /** The deps of the tree's root under the lease. */
  readonly rootDeps: AppDeps | undefined;
  readonly context: RunContext | undefined;
}

/**
 * A child this worker cannot even read ends failed and never runs again: when a worker was lost while it ran the child, what
 * that one had under way is unknown for good. It is named under the tree's keys, for which the tree is held when it ends,
 * and told at once: the child's parent may go on without it.
 */
async function namedUnread(parts: QueuedChildParts, row: QueuedChildExecution): Promise<void> {
  const { lostEffectsOf } = await lazyLoad(import("./child-losses.js"));
  const effects = await lostEffectsOf(parts, row);
  if (effects.length === 0) return;
  const { tenantId, rootExecutionId, executionId, workflow } = row;
  const { keepUnknownEffects } = await lazyLoad(
    import("../../flow/runtime/compensation/unknown-effects.js"),
  );
  const at = { trees: parts.trees, tree: { tenantId, rootExecutionId } };
  await keepUnknownEffects(at, executionId, effects);
  parts.log.error(
    "execution.undo-not-kept",
    `the worker of child execution ${executionId} was lost and the next one cannot read it: check what ${workflow} did by hand, it may never be undone`,
    { executionId: rootExecutionId, tenantId },
  );
}

/** What the worker does with it: what its steps did is kept first (#1850), then its tree held, or the child ended as `failedPassOf` says. */
export async function thrownPassOf(
  parts: QueuedChildParts,
  { row, error, signal, lease, claimed, rootDeps, context }: ThrownPass,
): Promise<AnnouncedPass | undefined> {
  if (claimed !== undefined && rootDeps !== undefined) {
    const { childEffectsKept } = await lazyLoad(import("./child-effects-kept.js"));
    const { interruption } = parts;
    await childEffectsKept({ parts, claimed, rootDeps, lease, signal, interruption });
    // lost while its steps returned: the row is the next holder's to complete
    if (lease.signal.aborted) return undefined;
  }
  if (claimed === undefined) await namedUnread(parts, row);
  if (await heldChildTree(parts, error, signal, claimed)) return undefined;
  return failedPassOf(error, signal, { claimed, context });
}
