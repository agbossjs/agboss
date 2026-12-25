import type { ExpectationRecorder } from "../application/expectation-reservoir.js";
import { lazyLoad } from "../infrastructure/clock.js";
import type { ReflectionRecorder } from "../reflection/recorder.js";
import type { NotComparedReason } from "../experiments/shadow-run.js";
import type { QueuedRootExecution } from "../infrastructure/root-execution-queue.repository.js";
import { ExecutionHistoryStatus } from "../infrastructure/execution-history-types.js";
import type { AppDeps } from "./app-deps.js";
import type { Ended, EndedParts } from "./ended-expectations.js";
import type { HistoryEnd } from "./execution-history.js";
import type { RecordedState } from "./recorded-state.js";
import type { TreeState } from "./tree-move-types.js";

/** What an instance tells of a run that ended or rests at a pause, besides its history record. */
export interface EndedRunObservers {
  /** The instance's window of ended executions and its soft limits (#1550); absent for a workflow on its own. */
  readonly expectations?: ExpectationRecorder | undefined;
  /** Records what an ended run adds to the reflection rollups (#1664); absent when the instance does not record. */
  readonly reflection?: ReflectionRecorder | undefined;
}

/** The parts of an instance a workflow takes only when it has them: its expectations (#1550), its reflection recorder (#1664), its stream recording (#1613), its takeover limit (#1878). */
type OptionalParts = Pick<
  AppDeps,
  "expectations" | "reflection" | "streamRecording" | "takeoverLimit"
>;

export const optionalPartsOf = (parts: OptionalParts): OptionalParts => ({
  ...(parts.takeoverLimit === undefined ? {} : { takeoverLimit: parts.takeoverLimit }),
  ...(parts.expectations === undefined ? {} : { expectations: parts.expectations }),
  ...(parts.reflection === undefined ? {} : { reflection: parts.reflection }),
  ...(parts.streamRecording === undefined ? {} : { streamRecording: parts.streamRecording }),
});

/**
 * Hands the ended run to the reflection recorder (#1664), when the instance records: its module loads on the first one. It never
 * throws — a rollup is worth no failed run — and reads no store: the recorder writes in the background.
 */
export async function reflected(
  deps: AppDeps,
  state: TreeState,
  values: RecordedState,
  end: HistoryEnd,
): Promise<void> {
  const clock = deps.executionHistory?.clock ?? deps.businessClock ?? deps.clock;
  if (deps.reflection === undefined || clock === undefined) return;
  try {
    const { reflectEnded } = await lazyLoad(import("./reflection-hook.js"));
    reflectEnded(deps, state, values, end, clock.now());
  } catch {
    const text = `the rollup of execution ${state.runId} could not be made`;
    deps.log.warn("reflection.failed", text, {
      executionId: state.runId,
      tenantId: state.tenantId,
    });
  }
}

/** Hands the recorder a shadow that is no comparison with control (#1665), when the instance records; it never throws. */
export async function reflectedNotCompared(
  deps: AppDeps,
  row: QueuedRootExecution,
  reason: NotComparedReason,
): Promise<void> {
  const clock = deps.executionHistory?.clock ?? deps.businessClock ?? deps.clock;
  if (deps.reflection === undefined || clock === undefined) return;
  const { reflectNotCompared } = await lazyLoad(import("./reflection-hook.js"));
  reflectNotCompared(deps, row, reason, clock.now());
}

/** The ended tree's summary and what tells the instance of it: the module loads on the first ended execution, never with the root. */
export async function endedOf(
  deps: AppDeps,
  state: TreeState,
  parts: EndedParts,
): Promise<Ended | undefined> {
  if (deps.expectations === undefined || parts.end.status === ExecutionHistoryStatus.Paused)
    return undefined;
  return (await lazyLoad(import("./ended-expectations.js"))).endedOf(deps, state, parts);
}
