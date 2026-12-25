import type { InterruptReason } from "../../app/interrupt-types.js";
import {
  enterCleanup,
  frameBudgetOf,
  leaveCleanup,
  newCleanupBudget,
  releaseBudget,
  type CleanupBudget,
  type FrameBudget,
} from "./cleanup-budget.js";
import type { StepHold } from "./frame-hold.js";
import { currentSteps } from "./current-steps.js";
import type { FrameServices, FrameSpec } from "./frame.js";
import {
  interruptCleanups,
  interruptReasonOf,
  type InterruptCleanups,
} from "./interrupt-cleanup.js";

export type { CleanupBudget };

const noReport = (): undefined => undefined;

/** Options for `interruptedOf`: execution-level precedence, lease loss, and shared bound. */
export interface InterruptedOptions {
  /** Execution-level signals (the run's own, the lease's) that outrank `Dropped`. */
  readonly outerSignals?: readonly AbortSignal[];
  /** Aborted when the lease is lost: ends the wait at once without reporting a timeout. */
  readonly lost?: AbortSignal | undefined;
  /** Shared timer budget across nested frames unwinding together. */
  readonly budget?: CleanupBudget;
  /** Enclosing frame's signal: when aborted at unwind time, this frame shares `budget` with it. */
  readonly outerSignal?: AbortSignal | undefined;
}

/** Builds the frame's `interrupted` callback and its cleanup teardown. */
export function frameInterruptOf(
  spec: FrameSpec,
  services: FrameServices,
  interrupts: InterruptCleanups,
  frameBudget: FrameBudget,
): { readonly interrupted: (error?: unknown) => Promise<void>; readonly release: () => void } {
  const lost = spec.execution.lease?.signal;
  const outerSignals = [services.executionSignal, lost].filter(
    (one): one is AbortSignal => one !== undefined,
  );
  const interrupted = interruptedOf(interrupts, services, spec.execution.signal, {
    outerSignals,
    lost,
    budget: frameBudget.budget,
    outerSignal: frameBudget.outerSignal,
  });
  return {
    interrupted,
    release: () => {
      releaseBudget(frameBudget.budget);
    },
  };
}

/** Opens the cleanups, hold, shared budget, and interrupt handler for one `runInFrame` call. */
export function openFrameParts(
  spec: FrameSpec,
  outer:
    | {
        readonly isClosed: () => boolean;
        readonly execution: {
          readonly parent?: { readonly execution: unknown };
          readonly executionId: string;
          readonly signal: AbortSignal;
        };
        readonly hold: StepHold;
        readonly cleanupBudget: CleanupBudget;
      }
    | undefined,
  sameTree: boolean,
): {
  readonly services: FrameServices;
  readonly cleanups: FrameCleanups;
  readonly hold: StepHold;
  readonly cleanupBudget: CleanupBudget;
  readonly interrupted: (error?: unknown) => Promise<void>;
  readonly release: () => void;
} {
  const cleanups = frameCleanups(spec);
  const services = spec.services ?? {};
  const active = sameTree ? outer : undefined;
  const hold = active?.hold ?? spec.hold ?? {};
  const frameBudget = frameBudgetOf(active);
  const { interrupted, release } = frameInterruptOf(
    spec,
    services,
    cleanups.interrupts,
    frameBudget,
  );
  return { services, cleanups, hold, cleanupBudget: frameBudget.budget, interrupted, release };
}

/** A frame's `onInterrupted` cleanups and what ends their record once the frame closed. */
export interface FrameCleanups {
  readonly interrupts: InterruptCleanups;
  readonly closed: () => void;
}

/**
 * The cleanups of the frame of `spec`: from the first one registered until the frame closed, the
 * frame is recorded in the registry of the running step (`StepEntries.cleanups`, #1341b), so the end
 * of a pass and an undo wait for them.
 */
export function frameCleanups(spec: FrameSpec): FrameCleanups {
  const kept = interruptCleanups();
  let leave: (() => void) | undefined;
  const { signal } = spec.execution;
  const interrupts: InterruptCleanups = {
    add: (cleanup) => {
      leave ??= currentSteps.getStore()?.cleanups.enter(spec, { signal });
      kept.add(cleanup);
    },
    hasAny: kept.hasAny,
    run: kept.run,
  };
  return { interrupts, closed: () => leave?.() };
}

/** Selects the shared budget when the enclosing frame is unwinding, else a fresh local one. */
function activeBudgetOf(options: InterruptedOptions): { budget: CleanupBudget; owns: boolean } {
  const share =
    options.budget !== undefined &&
    (options.outerSignal === undefined || options.outerSignal.aborted);
  return { budget: share ? options.budget : newCleanupBudget(), owns: !share };
}

/** Runs `interrupts` against the shared active-cleanup timer. */
async function raceCleanups(
  interrupts: InterruptCleanups,
  services: FrameServices,
  reason: InterruptReason,
  options: InterruptedOptions,
): Promise<void> {
  const { budget, owns } = activeBudgetOf(options);
  if (budget.timedOut === true) return;
  const report = services.interruptCleanupFailed ?? noReport;
  const timer = enterCleanup(budget, services);
  try {
    const ran = interrupts.run(reason, report, budget.over.signal).then(() => "ran" as const);
    const first = await Promise.race([ran, timer]);
    if (first === "timed-out") {
      budget.timedOut = true;
      budget.over.abort();
      await Promise.resolve(
        report(
          reason,
          new Error("the onInterrupted cleanups did not finish within shutdownTimeout"),
        ),
      ).catch(noReport);
    } else if (owns) budget.over.abort();
  } finally {
    leaveCleanup(budget, services);
  }
}

/**
 * What a frame does when its step ends or is interrupted (#1341b): the cleanups run before the
 * frame closes — so `executionContext` still reads inside them — and before the lease is released
 * or an undo starts: awaited, newest first, sharing one `shutdownTimeout` bound across nested
 * frames (counting only while a cleanup runs), including when the lease is lost (`HandedOver`).
 */
export function interruptedOf(
  interrupts: InterruptCleanups,
  services: FrameServices,
  signal: AbortSignal,
  options: InterruptedOptions = {},
): (error?: unknown) => Promise<void> {
  return async (error) => {
    if (!interrupts.hasAny()) return;
    const reason = interruptReasonOf(error, signal, options.outerSignals);
    if (reason === undefined) return;
    await raceCleanups(interrupts, services, reason, options);
  };
}

/** A tool call's services, told of an `onInterrupted` cleanup failing as its step is, and bound as it is (#1341b). */
export const withReport = (parent: FrameServices, own: FrameServices): FrameServices => ({
  ...own,
  ...(own.interruptCleanupFailed === undefined && parent.interruptCleanupFailed !== undefined
    ? { interruptCleanupFailed: parent.interruptCleanupFailed }
    : {}),
  // its cleanups are bounded like the step's own (`shutdownTimeout`)
  ...(own.interruptBound === undefined && parent.interruptBound !== undefined
    ? { interruptBound: parent.interruptBound }
    : {}),
  // execution-level signals outrank a branch drop inside tool calls too (#1341)
  ...(own.executionSignal === undefined && parent.executionSignal !== undefined
    ? { executionSignal: parent.executionSignal }
    : {}),
  // a tool call's spend checked before it is made against the step's budgets (#1519)
  ...(own.breachIf === undefined && parent.breachIf !== undefined
    ? { breachIf: parent.breachIf }
    : {}),
});
