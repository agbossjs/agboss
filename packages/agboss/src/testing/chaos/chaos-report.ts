import type { ExecutionStatus } from "../../app/types.js";

/**
 * What `verifyCrashRecovery` reports (#1623): plain JSON, so `agboss test --chaos --json` can embed it as it is. It
 * imports nothing of the test fixtures: `@agboss/core/internal` reaches these types, and `test-with.ts` declares Vitest's
 * matchers, which a program that also holds the sources would then have twice (#1625).
 */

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
