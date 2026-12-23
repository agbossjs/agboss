import { currentAuditEventOf } from "../infrastructure/execution-audit-log.repository.js";
import { withChildPauses } from "../flow/runtime/child-records.js";
import { unsealErrorOf } from "./hold-reason.js";
import type { OutboundCallRecord } from "../infrastructure/outbound-call-record.js";
import { keptCallOf } from "./outbound-call-masks.js";
import type { ExecutionHistoryKeeper } from "./app-deps-parts.js";
import { maskedTreeRecordOf, treeMasksFor } from "./record-masks.js";
import type { AppDeps } from "./app-deps.js";
import type { ExecutionHistoryRecord } from "../infrastructure/execution-history.repository.js";

/**
 * The tree's calls that left the system; none — said in the log — when no key opens one of them (#1763): the execution
 * still ends with its record, as it does when its checkpoint cannot be opened (#1458), and nothing sealed is kept as a call's text.
 */
async function openedCallsOf(
  deps: Pick<AppDeps, "log">,
  keeper: ExecutionHistoryKeeper,
  { tenantId, executionId }: ExecutionHistoryRecord,
): Promise<readonly OutboundCallRecord[] | undefined> {
  try {
    return await keeper.outboundCalls?.findAllByTenantIdAndRootExecutionId(tenantId, executionId);
  } catch (error) {
    if (unsealErrorOf(error) === undefined) throw error;
    const text = `the history of execution ${executionId} is kept without its outbound calls: the application's PII secret does not open them`;
    deps.log.warn("execution-history.failed", text, { executionId, tenantId });
    return undefined;
  }
}

/** The tree's record with the pauses its tree resolved, masked like its traces. */
export async function maskedRecordOf(
  deps: AppDeps,
  keeper: ExecutionHistoryKeeper,
  record: ExecutionHistoryRecord,
): Promise<ExecutionHistoryRecord> {
  const answers = await keeper.answers.findPauseAnswersByTenantIdAndRootExecutionId(
    record.tenantId,
    record.executionId,
  );
  const calls = await openedCallsOf(deps, keeper, record);
  const answered = {
    ...record,
    pauses: answers,
    children: withChildPauses(record.children, answers),
    // its calls that left the system (#505), their sensitive fields hidden (#1763), masked with the record: results and
    // failure texts too
    ...(calls === undefined ? {} : { outboundCalls: calls.map(keptCallOf([deps])) }),
  };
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
