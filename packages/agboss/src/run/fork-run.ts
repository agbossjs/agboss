import type { DryRunReplay } from "../app/dry-run-scope.js";
import { systemClock } from "../infrastructure/clock.js";
import { newPiiKey } from "../pii/tokens.js";
import type { AgentExecutionDeps } from "./types.js";
import type { ForkRehydrated } from "../app/fork-types.js";
import type { StatusContext } from "../turns/index.js";
import type { ForkOrigin } from "../infrastructure/execution-erasure.js";
import type { ExecutionStateUpdate } from "../flow/runtime/state.js";
import type { Usd } from "../units/index.js";
import type { MemoryOfRun } from "./compact-before-run.js";
import type { ThreadMemory } from "./thread.js";

/**
 * The fork a run is (#1621): carried in the call's `configurable` under `FORK_RUN_KEY` to the root run, which starts
 * from the state rebuilt before the visit instead of its start's input. Only an instance of `ForkRun` is one — a
 * caller's own `configurable` value never is.
 */
export const FORK_RUN_KEY = "agboss.fork-run";

/** What a fork is besides the state it starts from. */
export interface ForkRunParts {
  /** What its agents remember of the source's thread; none: nothing. */
  readonly memory?: ThreadMemory | undefined;
  /** The transcriptions the source paid for, by cache key. */
  readonly fileTranscripts?: Readonly<Record<string, string>>;
  /** The most it may spend. */
  readonly cap?: {
    readonly maxSpendUsd?: Usd | undefined;
    readonly maxTokens?: number | undefined;
  };
  /** The source's own answers, for a dry run that replays them. */
  readonly replay?: DryRunReplay | undefined;
  /** Who asked for it: named on the first row of the fork's own status history, where an erasure or an anonymisation finds them. */
  readonly actor?: string | undefined;
  /** The tree a live fork is kept with, so an erasure of the source finds it; none in a dry run, which keeps nothing. */
  readonly forkedFrom?: ForkOrigin | undefined;
  /**
   * Refuses the fork when what it is made of was erased while it was prepared. Asked once its id is claimed and before
   * anything else of it is written: an erasure after that finds the fork by its owner. It is told the fork's id, and leaves
   * the audit row a live fork has.
   */
  readonly confirm?: ((executionId: string) => Promise<void>) | undefined;
}

export class ForkRun {
  constructor(
    /** The execution the fork was made from: what the new run's record says it replays. */
    readonly sourceExecutionId: string,
    readonly state: ForkRehydrated,
    private readonly parts: ForkRunParts = {},
  ) {}

  async confirm(executionId: string): Promise<void> {
    await this.parts.confirm?.(executionId);
  }

  /** What the new run's turn says it replays. */
  get origin(): { readonly replayOf: string } {
    return { replayOf: this.sourceExecutionId };
  }

  get forkedFrom(): ForkOrigin | undefined {
    return this.parts.forkedFrom;
  }

  get cap(): ForkRunParts["cap"] {
    return this.parts.cap;
  }

  get replay(): DryRunReplay | undefined {
    return this.parts.replay;
  }

  /** What the fork's own record says of its start. */
  startContext(): Pick<StatusContext, "actor" | "reason"> {
    const { actor } = this.parts;
    const reason = `fork of ${this.sourceExecutionId}`;
    return actor === undefined ? { reason } : { actor, reason };
  }

  /** The memory the run reads instead of its (new, empty) thread's; nothing was compacted or paid for it. */
  memoryOfRun(): MemoryOfRun | undefined {
    const { memory } = this.parts;
    return memory && { ...memory, usage: [], compacted: [] };
  }

  /** The channels of the initial `ExecutionState` the fork starts with: everything the earlier steps left. */
  initialState(): ExecutionStateUpdate {
    const { state, parts } = this;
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
      ...(parts.fileTranscripts === undefined ? {} : { fileTranscripts: parts.fileTranscripts }),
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

/** When a root execution starts (#401: its history's start), on the application's clock. */
const startedAtOf = <TName extends string>(deps: AgentExecutionDeps<TName>): string =>
  (deps.clock ?? systemClock).now().toISOString();

/** The state a run starts from: its own values, and a fork's over them (#1621). */
export const initialOf = <TName extends string, TValues extends object>(
  deps: AgentExecutionDeps<TName>,
  values: TValues,
  fork: ReturnType<typeof forkRunOf>,
): TValues & ExecutionStateUpdate => ({
  ...values,
  // no application key: the execution's own, kept in its checkpoint for every instance (#334)
  piiKey: deps.pii?.isInstanceKey === true ? newPiiKey() : null,
  startedAt: startedAtOf(deps),
  ...fork?.initialState(),
});
