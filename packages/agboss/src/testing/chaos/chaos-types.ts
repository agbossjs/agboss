import type { ExecutionOutput } from "../../app/types.js";
import type { TestWithOptions } from "../environment.js";
import type { VirtualClock } from "../clock.js";
import type { TestApp } from "../test-app.js";
import type { WorkflowFixtures } from "../test-with.js";
import type { RecoveredOutput } from "./chaos-report.js";

/**
 * What `verifyCrashRecovery` takes (#1623); what it reports is `chaos-report.ts`.
 */

/** The variable the CLI's chaos run sets (#1625): the chaos suites of a project run when it is `1`. */
export const CHAOS_ENV_VARIABLE = "AGBOSS_CHAOS";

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

/** The options with what a run nobody wrote a scenario for adds (#1871); not for a project's own suites. */
export interface ChaosRunOptions extends VerifyCrashRecoveryOptions {
  /** Told each instance the containers create. */
  readonly onCreate?: (instance: unknown) => void;
}
