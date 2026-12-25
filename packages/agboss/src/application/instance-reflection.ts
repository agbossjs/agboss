import { lazyLoad } from "../infrastructure/clock.js";
import { businessClockOf, type Infrastructure } from "../infrastructure/contracts.js";
import type { ExecutionHistoryRecord } from "../infrastructure/execution-history-types.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import type { AssembledApplication } from "./assemble.js";
import type { ReflectionRecorder } from "../reflection/recorder.js";
import type { LateRunFacts } from "../reflection/run-facts.js";
import type { RepeatParts } from "../reflection/repeat-ended.js";
import { ms } from "../units/index.js";

/** The reflection recorder of an instance from its start to its stop (#1664): the kept runs repeated, what waits written. */

/** What the recorder's instance gives it. */
export interface ReflectionLifeParts {
  /** Absent when the application records nothing. */
  readonly reflection?: ReflectionRecorder | undefined;
  readonly infrastructure: Pick<
    Infrastructure,
    "executionHistory" | "records" | "pausedExecutions"
  > &
    Parameters<typeof businessClockOf>[0];
  readonly log: FrameworkLog;
}

/** What the instance's stop ends. */
export interface ReflectionLife {
  /** Writes the rollups that wait, until `deadline` aborts. */
  close(deadline: AbortSignal): Promise<void>;
}

/** What a kept run's record does not say: its thread's owner, and its pauses as their store keeps them; without those the run still counts. */
async function lateFactsOf(
  { records, pausedExecutions }: ReflectionLifeParts["infrastructure"],
  { workflow, tenantId, threadId, executionId, endedAt }: ExecutionHistoryRecord,
  now: Date,
): Promise<LateRunFacts> {
  const { ownerFactsOf } = await lazyLoad(import("../app/reflection-hook.js"));
  const { pauseMomentsOf } = await lazyLoad(import("../reflection/pause-events.js"));
  const run = { workflow: workflow.name, tenantId, threadId };
  const stored = await pausedExecutions
    .findAllByTenantIdAndRootExecutionId(tenantId, executionId)
    .catch(() => []);
  return {
    ...(await ownerFactsOf({ turns: records }, run)),
    pauseMoments: pauseMomentsOf(stored, endedAt === undefined ? now : new Date(endedAt)),
  };
}

/** Hands the runs that ended lately to the recorder again: one a crash left out is counted, one that was counted is not twice. */
async function repeated(
  recorder: ReflectionRecorder,
  { infrastructure, log }: ReflectionLifeParts,
  application: string,
  signal: AbortSignal,
): Promise<void> {
  const { executionHistory: history } = infrastructure;
  try {
    const { repeatEndedRuns, repeatLater } = await lazyLoad(
      import("../reflection/repeat-ended.js"),
    );
    if (signal.aborted) return;
    const clock = businessClockOf(infrastructure);
    const now = clock.now();
    const repeatAfterMs = ms(recorder.settings.repeatAfterMs);
    const parts: RepeatParts = {
      repeatAfterMs,
      history,
      recorder,
      application,
      signal,
      // the ends were stamped by it
      now,
      lateOf: (record) => () => lateFactsOf(infrastructure, record, now),
    };
    const { tooRecent } = await repeatEndedRuns(parts);
    await repeatLater(parts, tooRecent, clock);
  } catch {
    // never the error's text (a connection string is not a log line)
    log.warn(
      "reflection.failed",
      "the kept runs could not be recorded again: the next start tries",
    );
  }
}

/** The application whose kept runs a start repeats, by its name; none when it keeps no records to repeat them from. */
export const repeatedOf = ({
  name,
  executionRecordRetention,
}: Pick<AssembledApplication, "name" | "executionRecordRetention">): string | undefined =>
  executionRecordRetention === undefined ? undefined : name;

/** The recorder at work from now on; the kept runs of `application` are repeated in the background, no start waits for them. */
export function reflectionLifeOf(
  parts: ReflectionLifeParts,
  application: string | undefined,
): ReflectionLife | undefined {
  const { reflection: recorder } = parts;
  if (recorder === undefined) return undefined;
  const closing = new AbortController();
  if (application !== undefined) void repeated(recorder, parts, application, closing.signal);
  return {
    close: async (deadline) => {
      // the repeat adds nothing more; a history that does not answer keeps no close waiting
      closing.abort();
      await recorder.flush(deadline);
    },
  };
}
