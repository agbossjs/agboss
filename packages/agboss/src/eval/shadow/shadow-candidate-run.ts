import { executeWithoutInputCheck } from "../../app/execute-without-input-check.js";
import type { PendingPause } from "../../pause/index.js";
import { ExecutionStatus, type AnyTenantApp, type ExecutionOutput } from "../../app/types.js";
import type { Class } from "../../components/injection.js";
import type { ExecutionHistoryRecord } from "../../infrastructure/execution-history-types.js";
import { KeptPauses } from "./shadow-pauses.js";

/**
 * The candidate's run of one kept execution (#1477): its start with the kept input and contexts on the kept thread,
 * then each pause it opens answered with the kept answer of its target — until it ends, or rests at a pause no kept
 * answer is left for. A failure is what it ended with, never a throw.
 */

/** How the candidate's run ended. */
export interface CandidateRun {
  readonly output?: ExecutionOutput;
  readonly error?: unknown;
  /** The target of the pause it rests at with no kept answer. */
  readonly restingAt?: string;
  readonly kept: KeptPauses;
}

const isEmpty = (value: Readonly<Record<string, unknown>>): boolean =>
  Object.keys(value).length === 0;

/** The execution's contexts as kept: its tenant's values (its id at least) and its execution's, when it had any. */
export function contextsOf(record: ExecutionHistoryRecord): {
  readonly tenant: Readonly<Record<string, unknown>>;
  readonly execution?: Readonly<Record<string, unknown>>;
} {
  const { tenant, execution } = record.contexts;
  return {
    tenant: isEmpty(tenant) ? { tenantId: record.tenantId } : tenant,
    ...(isEmpty(execution) ? {} : { execution }),
  };
}

/** A pause an answer can reach: one with its id (a delegate's channel-only pause has none). */
const isAnswerable = (pause: PendingPause): pause is PendingPause & { readonly pauseId: string } =>
  pause.pauseId !== undefined;

export async function candidateRun(
  app: AnyTenantApp,
  start: Class,
  record: ExecutionHistoryRecord,
  signal: AbortSignal,
): Promise<CandidateRun> {
  const kept = new KeptPauses(record.pauses);
  try {
    const options = { threadId: record.threadId, ...contextsOf(record), signal };
    let output = await executeWithoutInputCheck(app, start, record.input, options);
    while (output.status === ExecutionStatus.Paused) {
      const pending = output.pending.find(isAnswerable);
      if (pending === undefined) return { output, kept };
      const answer = kept.take(pending.target);
      if (answer === undefined) return { output, kept, restingAt: pending.target };
      const request = { pauseId: pending.pauseId, decision: answer.decision };
      const caller = { tenantId: record.tenantId, signal };
      output = await (answer.actor === undefined
        ? app.resume(request, caller)
        : app.resume(request, { ...caller, actor: answer.actor }));
    }
    return { output, kept };
  } catch (error) {
    return { error, kept };
  }
}
