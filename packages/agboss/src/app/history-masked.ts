import { currentAuditEventOf } from "../infrastructure/execution-audit-log.repository.js";
import { withChildPauses } from "../flow/runtime/child-records.js";
import { keptCallOf } from "./outbound-call-masks.js";
import { StoreError } from "../core/error-families/store-errors.js";
import type { ExecutionHistoryKeeper, OutboundCallsReader } from "./app-deps-parts.js";
import { maskedTreeRecordOf, treeMasksFor } from "./record-masks.js";
import { quotedValuesHidden } from "../pii/known-records.js";
import type { OutboundCallRecord } from "../infrastructure/outbound-call-record.js";
import type { AppDeps } from "./app-deps.js";
import type { ExecutionHistoryRecord } from "../infrastructure/execution-history.repository.js";

type Sources = Omit<ExecutionHistoryKeeper, "repository">;

/** A call with the `sensitive` values the record's execution holds hidden in its texts. */
function quoting(record: ExecutionHistoryRecord): (call: OutboundCallRecord) => OutboundCallRecord {
  const hide = quotedValuesHidden(record);
  return (call) => ({
    ...call,
    request: String(hide(call.request)),
    ...(call.result === undefined ? {} : { result: String(hide(call.result)) }),
    ...(call.failure && {
      failure: { ...call.failure, message: String(hide(call.failure.message)) },
    }),
  });
}

/** The tree's calls as stored; `undefined` when one of the rows is damaged, which ends no execution without its record. */
async function readCallsOf(
  reader: OutboundCallsReader,
  { tenantId, executionId }: ExecutionHistoryRecord,
): Promise<readonly OutboundCallRecord[] | undefined> {
  try {
    return await reader.findAllByTenantIdAndRootExecutionId(tenantId, executionId);
  } catch (error) {
    if (error instanceof StoreError.UnreadableRecord) return undefined;
    throw error;
  }
}

/**
 * The tree's calls that left the system; none — marked on the record and said in the log — when no key opens one of them (#1763): the execution
 * still ends with its record, as it does when its checkpoint cannot be opened (#1458), and nothing sealed is kept as a call's text.
 */
async function openedCallsOf(
  root: AppDeps,
  keeper: Sources,
  record: ExecutionHistoryRecord,
): Promise<Pick<ExecutionHistoryRecord, "outboundCalls" | "outboundCallsUnreadable">> {
  const { tenantId, executionId } = record;
  if (keeper.outboundCalls === undefined) return {};
  const calls = await readCallsOf(keeper.outboundCalls, record);
  if (calls?.some((call) => call.unreadable) === false)
    return { outboundCalls: calls.map(keptCallOf([root])).map(quoting(record)) };
  const text = `the history of execution ${executionId} is kept without its outbound calls: the application's PII secret does not open them, they were stored unsealed (by 0.1.3, or before there was a PII secret), or a row is damaged`;
  root.log.warn("execution-history.failed", text, { executionId, tenantId });
  return { outboundCallsUnreadable: true };
}

/** The record with what its state does not hold: the pauses its tree resolved, and its calls that left the system (#505). */
export async function answeredRecordOf(
  deps: AppDeps,
  keeper: Sources,
  record: ExecutionHistoryRecord,
): Promise<ExecutionHistoryRecord> {
  const answers = await keeper.answers.findPauseAnswersByTenantIdAndRootExecutionId(
    record.tenantId,
    record.executionId,
  );
  const calls = await openedCallsOf(deps, keeper, record);
  return {
    ...record,
    pauses: answers,
    children: withChildPauses(record.children, answers),
    // its calls that left the system (#505), their sensitive fields hidden (#1763)
    ...calls,
  };
}

/** The tree's record with the pauses its tree resolved and its calls, results and failure texts too, masked like its traces. */
export async function maskedRecordOf(
  deps: AppDeps,
  keeper: Sources,
  record: ExecutionHistoryRecord,
): Promise<ExecutionHistoryRecord> {
  const answered = await answeredRecordOf(deps, keeper, record);
  // the mask keeps the shape: every string masked, the contexts' sensitive fields hidden — the
  // root's own by its mask, each child's part by its chain's (#1150)
  const masks = treeMasksFor(deps, record.executionId, record.children);
  const masked = await maskedTreeRecordOf(answered, masks, record.executionId, "traceData");
  // the audit log's rows were masked when they were written (#501)
  const auditLog = await keeper.auditLog?.findAllByTenantIdAndRootExecutionIdOrderByOccurredAt(
    record.tenantId,
    record.executionId,
  );
  // rows written before #825 kept with this version's names
  return auditLog === undefined
    ? masked
    : { ...masked, auditLog: auditLog.map(currentAuditEventOf) };
}
