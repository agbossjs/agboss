import { isHandedOver } from "../handed-over.js";
import { isPause } from "../lease-stopped.js";
import type { RunContext } from "../../core/run-context.js";
import { failureBeforePauseIn } from "../../flow/runtime/run-failure.js";
import { failureTextOf } from "../../flow/runtime/remote/remote-failure.js";
import { ExecutionRecordStatus } from "../../infrastructure/execution-record.repository.js";
import { outcomeError } from "../../run/execute.js";
import type { FrameLease } from "../../flow/context/frame.js";
import { lazyLoad } from "../../infrastructure/clock.js";
import type { ExecutionLeases } from "../execution-leases.js";
import { raisedHold } from "../framework-hold.js";
import { holdReasonOf } from "../hold-reason.js";
import type { ChildRegistry } from "./child-registry.js";
import { cancelledOf, type AnnouncedPass, type ClaimedChild } from "./child-end-event.js";

/** How a queued child's pass that threw ends (#333 PR 2, #1341c, #1700). */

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
 * checkpoint. The entries only this worker knows of are kept first, for a cancelled child too.
 */
export async function heldChildTree(
  parts: { readonly registry: ChildRegistry; readonly leases: ExecutionLeases },
  lease: Pick<FrameLease, "renewNow">,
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
  // the tree's end, on another instance, reads what this worker alone knows of from the checkpoint
  const { keptEntries } = await lazyLoad(import("../compensation/kept-entries.js"));
  await keptEntries(deps, state, lease);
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
export function failedPassOf(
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
