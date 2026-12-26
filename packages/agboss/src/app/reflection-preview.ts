import { ExecutionHistoryStatus } from "../infrastructure/execution-history-types.js";
import { historyInputOf } from "../pii/final-output-mask.js";
import { boundedPreviewJson, sealedPreviewOf } from "../reflection/preview-seal.js";
import type { EndedRunFacts, LateRunFacts } from "../reflection/run-facts.js";
import type { AppDeps } from "./app-deps.js";
import { withFailedVisit, type HistoryEnd } from "./history-end.js";
import { finishPartOf } from "./history-finish.js";
import { heldValuesHidden } from "./history-flow-part.js";
import type { RecordedState } from "./recorded-state.js";
import type { TreeState } from "./tree-move-types.js";

/** Whether an ended run is likely to leave an anomaly sample: avoids masking clean runs. */
export const isAnomalyCandidate = (run: EndedRunFacts, pauses: LateRunFacts["pauses"]): boolean =>
  run.status === ExecutionHistoryStatus.Failed ||
  run.error !== undefined ||
  run.steps.some((step) => step.error !== undefined) ||
  (pauses?.some((pause) => pause.isCorrected || pause.isAbandoned) ?? false);

/** Builds the bounded, PII-masked (and sealed when `piiSecret` is set) input/output preview; fails closed to `null`. */
export async function maskedPreviewOf(
  deps: AppDeps,
  state: TreeState,
  kept: RecordedState,
  end: HistoryEnd,
): Promise<string | null> {
  try {
    const values = withFailedVisit(kept, end.failedVisit);
    const hide = heldValuesHidden(deps, values, end.error, state.contexts);
    const input =
      hide(historyInputOf(deps, values.start, values.startInput, state.tenantId)) ?? null;
    const finish = finishPartOf(deps, values, state.tenantId);
    const raw = "output" in finish ? { input, output: hide(finish.output) } : { input };
    const masked =
      deps.pii === undefined ? raw : ((await deps.pii.observability.value(raw)) as typeof raw);
    return sealedPreviewOf(
      deps.steering.seal,
      { tenantId: state.tenantId, executionId: state.runId },
      boundedPreviewJson(masked),
    );
  } catch {
    const text = `the masked preview of execution ${state.runId} could not be made: keeping no preview`;
    deps.log.warn("reflection.failed", text, {
      executionId: state.runId,
      tenantId: state.tenantId,
    });
    return null;
  }
}
