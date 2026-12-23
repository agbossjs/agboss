import type { ExecutionOutput, ExecutionStatus } from "../../app/types.js";
import type { TestWithOptions } from "../environment.js";
import type { VirtualClock } from "../clock.js";
import type { TestApp } from "../test-app.js";
import type { WorkflowFixtures } from "../test-with.js";

/**
 * What `verifyCrashRecovery` takes and reports (#1623): plain JSON reports, so `agboss test --chaos
 * --json` can embed them as they are.
 */

/** The variable the CLI's chaos run sets (#1625): the chaos suites of a project run when it is `1`. */
export const CHAOS_ENV_VARIABLE = "AGBOSS_CHAOS";

/** One `Idempotency` call the clean run reached. */
export interface DiscoveredSeam {
  /** Which `Idempotency` call it is. */
  readonly kind: "runOnce" | "sendOnce";
  /** The call's `name`. */
  readonly name: string;
  /** Its arrival under that name, from 1: a loop calls one name several times. */
  readonly occurrence: number;
}

/** Where the primary instance is held while the other one takes the tree over. */
export type SeamFaultPhase =
  /** `runOnce`: its effect committed, the step not yet checkpointed. */
  | "after-fenced-write-zombie-takeover"
  /** `sendOnce`: the intent recorded (`OutboundSaveIfAbsent`), `send` not yet run. */
  | "after-intent-before-send-takeover"
  /** `sendOnce`: `send` ran, its completion (`OutboundMarkCompleted`) not yet written. */
  | "after-send-before-complete-takeover";

/** What a scenario's code gets: the two instances, the clock, the scripts, a side-effect counter. */
export interface CrashRecoveryContext {
  /** The primary instance: `apps[0]`, the one frozen at the seam. */
  readonly app: TestApp;
  /** The primary and the instance that takes over. */
  readonly apps: readonly [TestApp, TestApp];
  /** The virtual clock both instances share. */
  readonly clock: VirtualClock;
  /** As `testWith`'s `mockModel`: the run's model scripts. */
  readonly mockModel: WorkflowFixtures["mockModel"];
  /** As `testWith`'s `mockAction`. */
  readonly mockAction: WorkflowFixtures["mockAction"];
  /** As `testWith`'s `mockTool`. */
  readonly mockTool: WorkflowFixtures["mockTool"];
  /** As `testWith`'s `mockService`. */
  readonly mockService: WorkflowFixtures["mockService"];
  /** As `testWith`'s `mockMcp`. */
  readonly mockMcp: WorkflowFixtures["mockMcp"];
  /**
   * Counts one side effect under `key` — call it from a fake where the effect happens. Every key is
   * checked on every scenario: no more than the clean run counted.
   */
  readonly recordSideEffect: (key: string) => void;
}

/** What `verifyCrashRecovery` takes. */
export interface VerifyCrashRecoveryOptions {
  /** `testWith`'s options for both runs (`instances` is always two). */
  readonly testOptions?: Omit<TestWithOptions, "instances">;
  /** Scripts the models and fakes; runs before every run, on its fresh instances. */
  readonly setup?: (context: CrashRecoveryContext) => Promise<void> | void;
  /** Starts the execution on `context.app`, as a test would. */
  readonly execute: (context: CrashRecoveryContext) => Promise<ExecutionOutput>;
  /** More checks on the recovered run, once its invariants held. */
  readonly assertRecovered?: (
    recovered: RecoveredOutput,
    context: CrashRecoveryContext,
  ) => Promise<void> | void;
  /** Only the seams of these names; default every seam the clean run reached. */
  readonly seams?: readonly string[];
  /** Whether a run that reaches no seam passes (default `false`: `[chaos.no-idempotency-seams]`). */
  readonly allowZeroSeams?: boolean;
}

/** How a run ended, as its root's `onExecutionEnd` told it. */
export interface RecoveredOutput {
  /** `finished`: a recovered run is read from its end event. */
  readonly status: ExecutionStatus;
  /** The finish it reached. */
  readonly finish: string;
  /** The finish's value, masked as observers read it. */
  readonly output: unknown;
}

/** One seam held at one phase. */
export interface SeamFaultReport {
  /** The seam held. */
  readonly seam: DiscoveredSeam;
  /** Where it was held. */
  readonly faultPhase: SeamFaultPhase;
  /** The primary's token when it was held. */
  readonly primaryToken: number;
  /** The token the other instance took the tree with. */
  readonly takeoverToken: number;
  /** How often the seam's `execute` (runOnce) or `send` (sendOnce) ran, both instances together. */
  readonly executeCallCount: number;
  /** How often its `reconcile` ran. */
  readonly reconcileCallCount: number;
  /** Whether the thawed primary was refused (`ExecutionLeaseLostError` / `ExecutionError.Fenced`). */
  readonly zombieFenced: boolean;
  /** Every `recordSideEffect` key and its count. */
  readonly sideEffectCounts: Readonly<Record<string, number>>;
  /** Whether the recovered run ended as the clean one: `{ status, finish, output }`. */
  readonly outputMatchesBaseline: boolean;
}

/** The whole verification. */
export interface CrashRecoveryReport {
  /** How the clean run ended. */
  readonly baselineStatus: ExecutionStatus;
  /** The finish the clean run reached. */
  readonly baselineFinish?: string;
  /** Every seam the clean run reached on the primary, in order. */
  readonly discoveredSeams: readonly DiscoveredSeam[];
  /** How many scenarios ran: one per seam and phase. */
  readonly scenariosRun: number;
  /** Each scenario's report, in order. */
  readonly scenarios: readonly SeamFaultReport[];
}
