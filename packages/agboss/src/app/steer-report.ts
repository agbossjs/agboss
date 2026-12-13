import { trace } from "@opentelemetry/api";
import type { PauseActor } from "../channels/pause-contexts.js";
import { SteerOutcome } from "../core/observability.js";
import type { ExecutionObserverManager } from "../core/observer-manager.js";
import type { ExecutionEvent } from "../flow/observers/execution-event.js";
import {
  ExecutionSteerStatus,
  type ExecutionSteerEntry,
} from "../infrastructure/execution-history-types.js";
import type { SteerSeam } from "../graph/agent-loop/steer-seam.js";

/**
 * Where an operator's directive's outcome is told (#1529): its entry of the execution history (merged by its
 * id), `onExecutionSteered`, the framework's log (`steer.recorded`, `steer.superseded`, `steer.consumed`,
 * `steer.missed-target-agent`) and an event on the active OpenTelemetry span when there is one. Opaque ids
 * and agent names only — never the instruction; the actor goes only to the history, under its write guard.
 * The audit of who steered is the status-history row the steer's own transaction wrote: a history store that
 * fails here is a warning (`steer.history-unwritten`), never the step's or the call's failure.
 */

/** What one outcome says. */
export interface SteerReport {
  readonly tenantId: string;
  readonly rootExecutionId: string;
  readonly steerId: string;
  readonly outcome: SteerOutcome;
  readonly targetAgent?: string | undefined;
  /** Who steered: only a `Recorded` report carries it, for the history. */
  readonly actor?: PauseActor | undefined;
  readonly consumedBy?: string | undefined;
  readonly consumedByExecutionId?: string | undefined;
}

const STATUS: Readonly<Record<SteerOutcome, ExecutionSteerStatus>> = {
  [SteerOutcome.Recorded]: ExecutionSteerStatus.Pending,
  [SteerOutcome.Superseded]: ExecutionSteerStatus.Superseded,
  [SteerOutcome.Consumed]: ExecutionSteerStatus.Consumed,
  [SteerOutcome.MissedTargetAgent]: ExecutionSteerStatus.MissedTargetAgent,
};

/** The history entry of a report: the recording's fields, or what settled it and when. */
function entryOf(report: SteerReport, at: string): ExecutionSteerEntry {
  const { steerId, outcome, targetAgent, actor, consumedBy, consumedByExecutionId } = report;
  return {
    steerId,
    status: STATUS[outcome],
    ...(targetAgent === undefined ? {} : { targetAgent }),
    ...(outcome === SteerOutcome.Recorded
      ? { createdAt: at, ...(actor === undefined ? {} : { actor }) }
      : { settledAt: at }),
    ...(consumedBy === undefined ? {} : { consumedBy }),
    ...(consumedByExecutionId === undefined ? {} : { consumedByExecutionId }),
  };
}

/** The opaque attributes of a report, for its span event: no actor, no instruction. */
const attributesOf = (report: SteerReport): Record<string, string> => ({
  "agboss.steer.id": report.steerId,
  "agboss.steer.outcome": report.outcome,
  ...(report.targetAgent === undefined ? {} : { "agboss.steer.target_agent": report.targetAgent }),
  ...(report.consumedBy === undefined ? {} : { "agboss.steer.consumed_by": report.consumedBy }),
});

/** The active span's event (and, for a miss, its outcome attribute); nothing without a span. */
function spanReported(report: SteerReport): void {
  const span = trace.getActiveSpan();
  if (span === undefined) return;
  span.addEvent(`agboss.steer.${report.outcome.replaceAll("-", "_")}`, attributesOf(report));
  if (report.outcome === SteerOutcome.MissedTargetAgent)
    span.setAttribute("agboss.steer.outcome", report.outcome);
}

/** The log line of a report: a miss is a warning, every other outcome information. */
function logged(seam: Pick<SteerSeam, "log">, report: SteerReport): void {
  const subject = { executionId: report.rootExecutionId, tenantId: report.tenantId };
  const target = report.targetAgent ?? "the next agent";
  if (report.outcome === SteerOutcome.MissedTargetAgent) {
    seam.log.warn(
      "steer.missed-target-agent",
      `operator directive ${report.steerId} for ${target} was never read: the execution ended without it — it was delivered to no other agent`,
      subject,
    );
    return;
  }
  seam.log.info(
    `steer.${report.outcome}`,
    `operator directive ${report.steerId} for ${target}: ${report.outcome}`,
    subject,
  );
}

/** Tells one outcome everywhere it is told; `base` is the execution the observers hear it of. */
export async function steerReported(
  seam: Pick<SteerSeam, "history" | "clock" | "log">,
  observer: Pick<ExecutionObserverManager, "onExecutionSteered"> | undefined,
  base: ExecutionEvent,
  report: SteerReport,
): Promise<void> {
  const entry = entryOf(report, seam.clock.now().toISOString());
  await seam.history.recordSteer(report.tenantId, report.rootExecutionId, entry).catch(() => {
    seam.log.warn(
      "steer.history-unwritten",
      `the execution history did not take operator directive ${report.steerId} (${report.outcome}): its status history keeps who steered`,
      { executionId: report.rootExecutionId, tenantId: report.tenantId },
    );
  });
  logged(seam, report);
  spanReported(report);
  const { steerId, outcome, targetAgent, consumedBy, consumedByExecutionId } = report;
  await observer?.onExecutionSteered({
    ...base,
    steerId,
    outcome,
    ...(targetAgent === undefined ? {} : { targetAgent }),
    ...(consumedBy === undefined ? {} : { consumedBy }),
    ...(consumedByExecutionId === undefined ? {} : { consumedByExecutionId }),
  });
}
