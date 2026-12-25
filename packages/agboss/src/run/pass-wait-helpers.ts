/**
 * Pure signal, step-matcher, warning, and wait-pool helpers for {@link PassWait} (#1852).
 */
import { ExecutionCancelledError } from "../core/errors.js";
import type { StepEntries, StepEntry } from "../flow/runtime/step-entries.js";
import type { ExecutionTree } from "../infrastructure/execution-tree.repository.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import type { BaseCheckpointSaver } from "../langchain-adapter/checkpoints.js";

export interface PassWaitLease {
  readonly signal: AbortSignal;
  readonly scopeKey: string;
  leaveToExpire(cause: unknown): void;
}

export interface LateWriteSource {
  readonly graph: () => unknown;
  readonly saver: BaseCheckpointSaver;
}

export class PassClosedError extends ExecutionCancelledError {
  override name = "PassClosedError";
  constructor() {
    super({ message: "the pass is closing: no new step may start while running steps settle" });
  }
}

export interface WaitLogTarget {
  readonly tree: ExecutionTree;
  readonly log: FrameworkLog | undefined;
}

export interface WaitMatchTarget {
  readonly scopeKey: string | undefined;
  readonly executionId?: string | undefined;
}

export const whenAborted = (signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) resolve();
    else
      signal.addEventListener(
        "abort",
        () => {
          resolve();
        },
        { once: true },
      );
  });

export const namesOf = (entries: readonly StepEntry[]): string =>
  [...new Set(entries.map((entry) => entry.nodeId))].join(", ") || "unknown";

export const warnOn = (options: WaitLogTarget, code: string, message: string): void => {
  options.log?.warn(code, message, {
    executionId: options.tree.rootExecutionId,
    tenantId: options.tree.tenantId,
  });
};

export const refusePendingWrites = (
  options: WaitLogTarget,
  pending: readonly { readonly nodeName: string }[],
): void => {
  const id = options.tree.rootExecutionId;
  for (const target of pending)
    warnOn(
      options,
      "execution.late-write-refused",
      `late write of ${target.nodeName} in execution ${id} was refused because the lease was lost: nothing stored`,
    );
};

export const warnStillRunning = (
  options: WaitLogTarget,
  open: readonly StepEntry[],
  kind: "lost" | "waiting" | "stopping",
): void => {
  const names = namesOf(open);
  const id = options.tree.rootExecutionId;
  const message =
    kind === "lost"
      ? `execution ${id} lost its lease while ${names} still ran: not waiting and not writing late results; the next holder holds the tree if the outcome is unknown`
      : kind === "stopping"
        ? `execution ${id} is stopping while ${names} still runs: leaving the lease to expire so the next holder holds the tree`
        : `execution ${id} is waiting for ${names} before resting or ending: its lease is kept alive until it returns; a hold (effect-outcome-unknown) is raised if shutdown or lease loss cuts the wait short`;
  warnOn(options, "compensation.step-still-running", message);
};

export const signalOf = (
  value: AbortSignal | (() => AbortSignal | undefined),
): AbortSignal | undefined => (typeof value === "function" ? value() : value);

export const matcherOf = ({
  scopeKey,
  executionId,
}: WaitMatchTarget): ((e: StepEntry) => boolean) =>
  scopeKey === undefined && executionId === undefined
    ? () => true
    : (e) =>
        (scopeKey === undefined || e.scopeKey === scopeKey) &&
        (executionId === undefined || e.executionId === executionId);

export interface WaitStop {
  readonly signal: AbortSignal;
  readonly release: () => void;
}

export function stopWaitOn(
  leaseSignal: AbortSignal | undefined,
  interruption: AbortSignal | undefined,
): WaitStop {
  const stop = new AbortController();
  const abort = () => {
    stop.abort();
  };
  if (interruption?.aborted === true) stop.abort(interruption.reason);
  else {
    leaseSignal?.addEventListener("abort", abort, { once: true });
    interruption?.addEventListener("abort", abort, { once: true });
  }
  return {
    signal: stop.signal,
    release: () => {
      leaseSignal?.removeEventListener("abort", abort);
      interruption?.removeEventListener("abort", abort);
    },
  };
}

export const isInterruptedCleanup =
  (match: (e: StepEntry) => boolean) =>
  (entry: StepEntry): boolean =>
    entry.signal?.aborted === true && match(entry);

export async function awaitPools(
  steps: StepEntries,
  tree: ExecutionTree,
  match: (e: StepEntry) => boolean,
  signal: AbortSignal,
): Promise<void> {
  while (!signal.aborted && (steps.visits.hasWhere(tree, match) || steps.hasWhere(tree, match))) {
    const waits: Promise<unknown>[] = [whenAborted(signal)];
    if (steps.visits.hasWhere(tree, match))
      waits.push(steps.visits.closedWhere(tree, match, signal));
    if (steps.hasWhere(tree, match)) waits.push(steps.closedWhere(tree, match, signal));
    await Promise.race(waits);
  }
}
