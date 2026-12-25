import { currentDryRunScope } from "../app/dry-run-scope.js";
import type { Clock } from "../infrastructure/clock.js";
import type { ExecutionRecordRepository } from "../infrastructure/execution-record.repository.js";
import type { PauseRecord } from "../infrastructure/pause-record.js";
import type { PauseTally } from "../pause/pause-tally.js";
import type { RunSlice } from "../reflection/bucket-key.js";
import type { PauseMoments } from "../reflection/pause-events.js";
import type { ReflectionRecorder } from "../reflection/recorder.js";
import type { ReflectionSettings } from "../reflection/run-facts.js";

/** What tells the reflection recorder of an instance's pauses (#1664): the tally each applied change is told to, and the looks. */

/** The pauses an instance opened, closed or found stalled. */
export interface PauseReflection extends Required<Pick<PauseTally, "opened" | "closed">> {
  /** `pause` has been open since longer than its reminder, or the policy's threshold, allows: it passed that at `at`. */
  readonly stalled: (pause: PauseRecord, at: Date) => void;
  readonly stalledAfterMs: number;
}

/** What the instance's pauses are recorded with. */
export interface PauseReflectionParts {
  readonly recorder: Pick<ReflectionRecorder, "recordPause">;
  readonly settings: Pick<ReflectionSettings, "stalledPauseAfterMs">;
  readonly records: Pick<ExecutionRecordRepository, "findByTenantIdAndRunId">;
  /** The build and profile the instance runs. */
  readonly identity: Pick<RunSlice, "buildId" | "profile">;
  readonly clock: Pick<Clock, "now">;
}

/** The workflow of the pause's root: the pause names the one it waits in, which may be a child. */
async function rootWorkflowOf(
  { records }: PauseReflectionParts,
  { tenantId, rootExecutionId, executionId, workflow }: PauseRecord,
): Promise<string> {
  if (executionId === rootExecutionId) return workflow;
  const root = await records.findByTenantIdAndRunId(tenantId, rootExecutionId);
  if (root === undefined) throw new TypeError("the pause's root has no record");
  return root.workflow;
}

export function pauseReflectionOf(parts: PauseReflectionParts): PauseReflection {
  const { recorder, settings, identity, clock } = parts;
  const tell = (pause: PauseRecord, more: Pick<PauseMoments, "stalledAt" | "closedAt">): void => {
    // a dry run's pause is in its overlay, and its rollup would be in the instance's own store
    if (currentDryRunScope() !== undefined) return;
    const { tenantId, rootExecutionId, pauseId, askedAt } = pause;
    recorder.recordPause(
      { tenantId, rootExecutionId, pauseId, askedAt, ...more },
      clock.now(),
      async () => ({
        tenantId,
        ...identity,
        workflow: await rootWorkflowOf(parts, pause),
        isShadowDryRun: false,
      }),
    );
  };
  return {
    stalledAfterMs: settings.stalledPauseAfterMs,
    opened: (pause) => {
      tell(pause, {});
    },
    closed: (pause) => {
      tell(pause, { closedAt: pause.resolvedAt ?? clock.now() });
    },
    stalled: (pause, stalledAt) => {
      tell(pause, { stalledAt });
    },
  };
}
