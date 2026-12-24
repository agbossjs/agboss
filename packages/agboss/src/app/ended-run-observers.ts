import type { ExpectationRecorder } from "../application/expectation-reservoir.js";
import { lazyLoad } from "../infrastructure/clock.js";
import type { ReflectionRecorder } from "../reflection/recorder.js";
import type { AppDeps } from "./app-deps.js";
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

/** Hands the ended run to the reflection recorder (#1664), when the instance records: its module loads on the first one. */
export async function reflected(
  deps: AppDeps,
  state: TreeState,
  values: RecordedState,
  end: HistoryEnd,
): Promise<void> {
  const clock = deps.executionHistory?.clock ?? deps.businessClock ?? deps.clock;
  if (deps.reflection === undefined || clock === undefined) return;
  const { reflectEnded } = await lazyLoad(import("./reflection-hook.js"));
  await reflectEnded(deps, state, values, end, clock.now());
}
