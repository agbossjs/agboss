import type { BuiltApp } from "../app/create-app.js";
import { SHADOW_LEASE, type QueuedShadow } from "../app/queued-shadow.js";
import {
  isUndecodable,
  openedQueuedPayload,
  type RootQueuePayload,
} from "../app/root-queue-payload.js";
import type { QueuedRootEnd } from "../app/run-queued-root.js";
import type { AnyTenantApp, ExecutionOptions } from "../app/types.js";
import type { Class } from "../components/injection.js";
import { isOpen } from "../experiments/experiment-changes.js";
import { inShadowRun, type ShadowDropReason, type ShadowRun } from "../experiments/shadow-run.js";
import type { Infrastructure } from "../infrastructure/contracts.js";
import { ExecutionRecordStatus } from "../infrastructure/execution-record-status.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import type { QueuedRootExecution } from "../infrastructure/root-execution-queue.repository.js";
import { startNamed } from "../flow/runtime/start-input.js";
import type { Milliseconds } from "../units/index.js";

/**
 * Runs a claimed shadow root (#1665, ADR-0048): a dry run (#1620) of the live input on the variant's application, inside its
 * shadow run — so it writes nothing, meters its spend apart and gives way at the provider. Its row is ended whatever happens:
 * a shadow is never retried, recovered or answered.
 */

export interface ShadowRunnerParts {
  readonly infrastructure: Pick<Infrastructure, "rateLimits" | "experiments">;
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
    const { seal, codec } = deps.steering;
    const opened =
      row.payload === null ? undefined : await openedQueuedPayload(seal, row, row.payload, codec);
    if (opened === undefined) return { kind: "unreadable" };
    const { shadow } = opened;
    return shadow === undefined ? ended(ExecutionRecordStatus.Failed) : { ...opened, shadow };
  } catch (error) {
    if (isUndecodable(error)) return ended(ExecutionRecordStatus.Failed);
    throw error;
  }
}

/** The variant the row was queued for, while it still runs. */
async function openVariantOf(
  { infrastructure }: ShadowRunnerParts,
  { experimentId = "", variantId }: QueuedRootExecution,
): Promise<Pick<ShadowRun, "experimentId" | "variantId" | "maxSpendUsd"> | undefined> {
  const record = await infrastructure.experiments.find(experimentId);
  const variant = record?.variants.find((each) => each.variantId === variantId);
  if (record === undefined || variant === undefined || !isOpen(variant)) return undefined;
  const caps = [variant.maxSpendUsd, record.guardrails?.maxSpendUsdPerVariant].filter(
    (cap) => cap !== undefined,
  );
  const maxSpendUsd = caps.length > 0 ? Math.min(...caps) : undefined;
  return { experimentId, variantId: variant.variantId, maxSpendUsd };
}

/** The live call's own options, as a dry run that ends with its slot at the latest. */
function dryOptionsOf(
  { threadId, ownerId }: QueuedRootExecution,
  { contexts }: OpenedShadow,
): ExecutionOptions {
  const { tenant, execution } = contexts;
  const deadline = Math.min(contexts.deadline?.deadline ?? SHADOW_LEASE, SHADOW_LEASE);
  return {
    ...{ tenant, execution, threadId, ownerId, dryRun: true },
    deadline: deadline as Milliseconds,
  };
}

/** The dry run of `opened`; nothing runs for a variant that was closed since the row was queued. */
async function ranShadow(
  parts: ShadowRunnerParts,
  row: QueuedRootExecution,
  { deps }: BuiltApp,
  opened: OpenedShadow,
): Promise<ExecutionRecordStatus> {
  const variant = await openVariantOf(parts, row);
  if (variant === undefined) return ExecutionRecordStatus.Cancelled;
  const shed: ShadowDropReason[] = [];
  const run: ShadowRun = {
    ...variant,
    sourceExecutionId: opened.shadow.sourceExecutionId,
    onShed: (reason) => {
      shed.push(reason);
      parts.onDropped(reason);
    },
  };
  const start = startNamed(deps.graph, row.start).component;
  const options = dryOptionsOf(row, opened);
  try {
    await parts.onVariant(row, (app) =>
      inShadowRun(run, () => (app.execute as ExecuteAny)(start, opened.input, options)),
    );
  } catch (error) {
    // a shed one is counted as dropped: no failure of the variant
    if (shed.length === 0) throw error;
  }
  return shed.length === 0 ? ExecutionRecordStatus.Answered : ExecutionRecordStatus.Stopped;
}

export function shadowRunnerOf(parts: ShadowRunnerParts): RunShadow {
  const { infrastructure, log, onDropped } = parts;
  const { rateLimits } = infrastructure;
  return async (row, one) => {
    const opened = await openedShadow(row, one);
    if ("kind" in opened) return opened;
    const { slot } = opened.shadow;
    // its slot expired while it waited: another shadow may hold it by now
    if (!(await rateLimits.renew(slot, SHADOW_LEASE))) {
      onDropped("stale");
      return ended(ExecutionRecordStatus.Stopped);
    }
    try {
      return ended(await ranShadow(parts, row, one, opened));
    } catch (error) {
      const { executionId, tenantId, experimentId, variantId } = row;
      log.warn(
        "experiment.shadow-failed",
        `shadow ${executionId} of ${String(experimentId)}/${String(variantId)} failed: ${String(error)}`,
        { executionId, tenantId },
      );
      return ended(ExecutionRecordStatus.Failed);
    } finally {
      await rateLimits.release(slot);
    }
  };
}
