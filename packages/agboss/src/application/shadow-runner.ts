import type { BuiltApp } from "../app/create-app.js";
import { reflectedNotCompared } from "../app/ended-run-observers.js";
import type { ExecutionLeases } from "../app/execution-leases.js";
import type { QueuedShadow } from "../app/queued-shadow.js";
import {
  isUndecodable,
  openedQueuedPayload,
  type RootQueuePayload,
} from "../app/root-queue-payload.js";
import type { QueuedRootEnd } from "../app/queued-root-end.js";
import { overdueOf } from "../app/queued-wait.js";
import type { AnyTenantApp, ExecutionOptions } from "../app/types.js";
import type { Class } from "../components/injection.js";
import { capOf } from "../experiments/experiment-spend.js";
import { messageOf } from "../experiments/monitor-report.js";
import { isOpen } from "../experiments/experiment-changes.js";
import {
  inShadowRun,
  notComparedAs,
  outcomeOf,
  type NotComparedReason,
  type ShadowDropReason,
  type ShadowRun,
} from "../experiments/shadow-run.js";
import type { Infrastructure } from "../infrastructure/contracts.js";
import { ExecutionRecordStatus } from "../infrastructure/execution-record-status.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import type { QueuedRootExecution } from "../infrastructure/root-execution-queue.repository.js";
import { LimitError } from "../core/error-families/limit-errors.js";
import { startNamed } from "../flow/runtime/start-input.js";
import { heldShadow, type ShadowRefusal } from "./shadow-hold.js";

/**
 * Runs a claimed shadow root (#1665, ADR-0048): a dry run (#1620) of the live input on the variant's application, inside its
 * shadow run — so it writes nothing, meters its spend apart and gives way at the provider. Its row is ended whatever happens:
 * a shadow is never retried, recovered or answered.
 */

export interface ShadowRunnerParts {
  readonly infrastructure: Pick<Infrastructure, "rateLimits" | "experiments">;
  /** The leases of the instance: a running shadow holds its own tree's. */
  readonly leases: Pick<ExecutionLeases, "tryHold" | "markedOf">;
  readonly log: FrameworkLog;
  readonly onDropped: (reason: ShadowDropReason) => void;
  /** `work` on the application of the row's variant: the set of its profile, else the instance's own. */
  readonly onVariant: <T>(
    row: QueuedRootExecution,
    work: (app: AnyTenantApp) => Promise<T>,
  ) => Promise<T>;
}

export type RunShadow = (row: QueuedRootExecution, one: BuiltApp) => Promise<QueuedRootEnd>;

const ended = (status: ExecutionRecordStatus): QueuedRootEnd => ({ kind: "ended", status });

/** `execute` for a start known by its name only: its input is the row's, checked against the start's DTO by the call. */
type ExecuteAny = (start: Class, input: unknown, options: ExecutionOptions) => Promise<unknown>;

type OpenedShadow = RootQueuePayload & { readonly shadow: QueuedShadow };

/** The shadow a row's payload holds; the row's end when it holds none, or none this instance reads. */
async function openedShadow(
  row: QueuedRootExecution,
  { deps }: BuiltApp,
): Promise<OpenedShadow | QueuedRootEnd> {
  try {
    const { seal, codec, clock } = deps.steering;
    const opened =
      row.payload === null ? undefined : await openedQueuedPayload(seal, row, row.payload, codec);
    if (opened === undefined)
      return overdueOf(row, clock, codec) === undefined
        ? { kind: "unreadable" }
        : ended(ExecutionRecordStatus.Failed);
    const { shadow } = opened;
    return shadow === undefined ? ended(ExecutionRecordStatus.Failed) : { ...opened, shadow };
  } catch (error) {
    if (isUndecodable(error)) return ended(ExecutionRecordStatus.Failed);
    throw error;
  }
}

type OpenVariant = Pick<ShadowRun, "experimentId" | "variantId" | "maxSpendUsd">;

/** The variant the row was queued for, while it still runs. */
async function openVariantOf(
  { infrastructure }: ShadowRunnerParts,
  { experimentId = "", variantId }: QueuedRootExecution,
): Promise<OpenVariant | undefined> {
  const record = await infrastructure.experiments.find(experimentId);
  const variant = record?.variants.find((each) => each.variantId === variantId);
  if (record === undefined || variant === undefined || !isOpen(variant)) return undefined;
  return { experimentId, variantId: variant.variantId, maxSpendUsd: capOf(record, variant) };
}

/** The live call's own options, as a dry run that ends when its hold does. */
function dryOptionsOf(
  { threadId, ownerId }: QueuedRootExecution,
  { contexts }: OpenedShadow,
  signal: AbortSignal,
): ExecutionOptions {
  const { tenant, execution, deadline } = contexts;
  return {
    ...{ tenant, execution, threadId, ownerId, signal, dryRun: true },
    ...(deadline === undefined ? {} : { deadline: deadline.deadline }),
  };
}

/** The end of a shadow that is no comparison with control: counted apart, by its reason, and no failure of its variant. */
async function notCompared(
  { log }: ShadowRunnerParts,
  row: QueuedRootExecution,
  { deps }: BuiltApp,
  { reason, error }: { readonly reason: NotComparedReason; readonly error?: unknown },
): Promise<ExecutionRecordStatus> {
  await reflectedNotCompared(deps, row, reason);
  // the ones an operator can do something about; the others are the metrics' and the experiment's own story
  if (reason === "refused" || reason === "spend_cap") {
    const { executionId, tenantId, experimentId, variantId } = row;
    log.warn(
      "experiment.shadow-not-compared",
      `shadow ${executionId} of ${String(experimentId)}/${String(variantId)} is not compared (${reason})${error === undefined ? "" : `: ${messageOf(error)}`}`,
      { executionId, tenantId },
    );
  }
  return reason === "stopped" ? ExecutionRecordStatus.Cancelled : ExecutionRecordStatus.Stopped;
}

/** The dry run of `opened` for `variant`, under its hold's `signal`. */
async function ranShadow(
  parts: ShadowRunnerParts,
  row: QueuedRootExecution,
  one: BuiltApp,
  { opened, variant, signal }: BegunShadow,
): Promise<ExecutionRecordStatus> {
  const { deps } = one;
  const { sourceExecutionId } = opened.shadow;
  const run: ShadowRun = { ...variant, sourceExecutionId, signal, onShed: parts.onDropped };
  const start = startNamed(deps.graph, row.start).component;
  const options = dryOptionsOf(row, opened, signal);
  try {
    await parts.onVariant(row, (app) =>
      inShadowRun(run, () => (app.execute as ExecuteAny)(start, opened.input, options)),
    );
  } catch (error) {
    // the cap was spent before it began: no run ended, so nobody else says so
    if (error instanceof LimitError.Budget) notComparedAs(run, "spend_cap");
    const reason = outcomeOf(run);
    if (reason === undefined) throw error;
    return notCompared(parts, row, one, { reason, error });
  }
  const reason = outcomeOf(run);
  return reason === undefined
    ? ExecutionRecordStatus.Answered
    : notCompared(parts, row, one, { reason });
}

/** A shadow about to run: its payload, the variant it runs for and the signal of its hold. */
interface BegunShadow {
  readonly opened: OpenedShadow;
  readonly variant: OpenVariant;
  readonly signal: AbortSignal;
}

/** The row's end of a shadow that did not begin. */
async function refusedAs(
  parts: ShadowRunnerParts,
  row: QueuedRootExecution,
  one: BuiltApp,
  refusal: ShadowRefusal,
): Promise<QueuedRootEnd> {
  if (refusal === "locked") return { kind: "locked" };
  if (refusal === "cancelled") return ended(ExecutionRecordStatus.Cancelled);
  parts.onDropped("stale");
  return ended(await notCompared(parts, row, one, { reason: "stale" }));
}

/** The claimed shadow held, run and let go; nothing runs for a variant that was closed since the row was queued. */
async function heldAndRun(
  parts: ShadowRunnerParts,
  row: QueuedRootExecution,
  one: BuiltApp,
  opened: OpenedShadow,
): Promise<QueuedRootEnd> {
  const { rateLimits } = parts.infrastructure;
  const hold = await heldShadow({ leases: parts.leases, rateLimits }, row, {
    slot: opened.shadow.slot,
    isWanted: async () => (await openVariantOf(parts, row)) !== undefined,
  });
  if (typeof hold === "string") return await refusedAs(parts, row, one, hold);
  try {
    const variant = await openVariantOf(parts, row);
    if (variant === undefined) return ended(ExecutionRecordStatus.Cancelled);
    return ended(await ranShadow(parts, row, one, { opened, variant, signal: hold.signal }));
  } finally {
    await hold.release();
  }
}

export function shadowRunnerOf(parts: ShadowRunnerParts): RunShadow {
  return async (row, one) => {
    const opened = await openedShadow(row, one);
    if ("kind" in opened) return opened;
    try {
      return await heldAndRun(parts, row, one, opened);
    } catch (error) {
      const { executionId, tenantId, experimentId, variantId } = row;
      parts.log.warn(
        "experiment.shadow-failed",
        `shadow ${executionId} of ${String(experimentId)}/${String(variantId)} failed: ${String(error)}`,
        { executionId, tenantId },
      );
      return ended(ExecutionRecordStatus.Failed);
    }
  };
}
