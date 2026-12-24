import type { ForkRehydrated } from "../app/fork-types.js";
import type { ExecutionStateUpdate } from "../flow/runtime/state.js";

/**
 * The fork a run is (#1621): carried in the call's `configurable` under `FORK_RUN_KEY` to the root run, which starts
 * from the state rebuilt before the visit instead of its start's input. Only an instance of `ForkRun` is one — a
 * caller's own `configurable` value never is.
 */
export const FORK_RUN_KEY = "agboss.fork-run";

export class ForkRun {
  constructor(
    /** The execution the fork was made from: what the new run's record says it replays. */
    readonly sourceExecutionId: string,
    readonly state: ForkRehydrated,
    /** The transcriptions the source paid for, by cache key. */
    private readonly fileTranscripts: Readonly<Record<string, string>> = {},
  ) {}

  /** The channels of the initial `ExecutionState` the fork starts with: everything the earlier steps left. */
  initialState(): ExecutionStateUpdate {
    const { state } = this;
    return {
      forkEntry: state.target.nodeId,
      scope: state.scope,
      outdatedValues: [...state.outdatedValues],
      path: [...state.path],
      visits: { ...state.visits },
      steps: state.steps,
      lastError: state.lastError,
      sidePath: state.sidePath,
      handledErrors: [...state.handledErrors],
      stepRecords: [...state.stepRecords],
      fileTranscripts: this.fileTranscripts,
    };
  }
}

/** The fork a call's `configurable` names; `undefined` for any other run. */
export function forkRunOf(
  configurable: Readonly<Record<string, unknown>> | undefined,
): ForkRun | undefined {
  const found = configurable?.[FORK_RUN_KEY];
  return found instanceof ForkRun ? found : undefined;
}
