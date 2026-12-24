import { lazyLoad } from "../infrastructure/clock.js";
import { businessClockOf, type Infrastructure } from "../infrastructure/contracts.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import type { AssembledApplication } from "./assemble.js";
import type { ReflectionRecorder } from "../reflection/recorder.js";

/** The reflection recorder of an instance from its start to its stop (#1664): the kept runs repeated, what waits written. */

/** What the recorder's instance gives it. */
export interface ReflectionLifeParts {
  /** Absent when the application records nothing. */
  readonly reflection?: ReflectionRecorder | undefined;
  readonly infrastructure: Pick<Infrastructure, "executionHistory" | "records"> &
    Parameters<typeof businessClockOf>[0];
  readonly log: FrameworkLog;
}

/** What the instance's stop ends. */
export interface ReflectionLife {
  /** Writes the rollups that wait, until `deadline` aborts. */
  close(deadline: AbortSignal): Promise<void>;
}

/** Hands the runs that ended lately to the recorder again: one a crash left out is counted, one that was counted is not twice. */
async function repeated(
  recorder: ReflectionRecorder,
  { infrastructure, log }: ReflectionLifeParts,
  signal: AbortSignal,
): Promise<void> {
  const { executionHistory: history, records } = infrastructure;
  try {
    const { repeatEndedRuns } = await lazyLoad(import("../reflection/repeat-ended.js"));
    const { ownerFactsOf } = await lazyLoad(import("../app/reflection-hook.js"));
    if (signal.aborted) return;
    await repeatEndedRuns({
      history,
      recorder,
      signal,
      // the ends were stamped by it
      now: businessClockOf(infrastructure).now(),
      lateOf:
        ({ workflow, tenantId, threadId }) =>
        () =>
          ownerFactsOf({ turns: records }, { workflow: workflow.name, tenantId, threadId }),
    });
  } catch {
    // never the error's text (a connection string is not a log line)
    log.warn(
      "reflection.failed",
      "the kept runs could not be recorded again: the next start tries",
    );
  }
}

/** Whether the application keeps the records its runs can be repeated from. */
export const keepsHistory = (assembled: AssembledApplication): boolean =>
  assembled.executionRecordRetention !== undefined;

/** The recorder at work from now on; with `isRepeating` the kept runs are repeated in the background, no start waits for them. */
export function reflectionLifeOf(
  parts: ReflectionLifeParts,
  isRepeating: boolean,
): ReflectionLife | undefined {
  const { reflection: recorder } = parts;
  if (recorder === undefined) return undefined;
  const closing = new AbortController();
  if (isRepeating) void repeated(recorder, parts, closing.signal);
  return {
    close: async (deadline) => {
      // the repeat adds nothing more; a history that does not answer keeps no close waiting
      closing.abort();
      await recorder.flush(deadline);
    },
  };
}
