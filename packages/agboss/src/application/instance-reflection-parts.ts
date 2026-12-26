import { lazyLoad } from "../infrastructure/clock.js";
import { businessClockOf, type Infrastructure } from "../infrastructure/contracts.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import type { ReflectionRecorder } from "../reflection/recorder.js";
import { assignmentOf } from "../app/tree-assignment.js";
import type { AssembledApplication } from "./assemble.js";
import type { ExpectationRecorder } from "./expectation-reservoir.js";
import { previewRetentionOf } from "./history-ttl.js";
import type { PauseNoticeHub } from "./pause-notice-hub.js";
import type { PauseReflection } from "./pause-reflection.js";

/** What records the instance's ended runs and pauses for reflection (#1664). */
export interface ReflectionParts {
  readonly reflection: ReflectionRecorder | undefined;
  readonly pauseReflection: PauseReflection | undefined;
}

/** The instance's recorder, its modules loaded when the instance is built, and its pauses told to it from now on; none when the application records nothing. */
export async function reflectionOf(
  assembled: AssembledApplication,
  { infrastructure, log }: { readonly infrastructure: Infrastructure; readonly log: FrameworkLog },
  expectations: ExpectationRecorder,
  notices: Pick<PauseNoticeHub, "tallyTo">,
): Promise<ReflectionParts> {
  if (assembled.reflection === undefined)
    return { reflection: undefined, pauseReflection: undefined };
  const settings = { ...assembled.reflection, previewHistoryTtls: previewRetentionOf(assembled) };
  const { ReflectionRecorder: Recorder } = await lazyLoad(import("../reflection/recorder.js"));
  const { pauseReflectionOf } = await lazyLoad(import("./pause-reflection.js"));
  const { identityOf } = await lazyLoad(import("../app/reflection-hook.js"));
  const { executionTrees, rootQueue, reflectionRollups, records } = infrastructure;
  const recorder = new Recorder(reflectionRollups, settings, log, undefined, async (run) => {
    const tree = { tenantId: run.tenantId, rootExecutionId: run.executionId };
    const pin = await assignmentOf(executionTrees, rootQueue, tree);
    return { experimentId: pin?.experimentId, variantId: pin?.variantId };
  });
  const pauseReflection = pauseReflectionOf({
    recorder,
    settings,
    records,
    identity: identityOf({ expectations }),
    clock: businessClockOf(infrastructure),
  });
  notices.tallyTo(pauseReflection);
  return { reflection: recorder, pauseReflection };
}
