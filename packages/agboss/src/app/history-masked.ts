import { shownCallOf } from "../infrastructure/fenced-effect-key.js";
import { currentAuditEventOf } from "../infrastructure/execution-audit-log.repository.js";
import { withChildPauses } from "../flow/runtime/child-records.js";
import type { ExecutionHistoryKeeper } from "./app-deps-parts.js";
import { maskedTreeRecordOf, treeMasksFor } from "./record-masks.js";
import type { AppDeps } from "./app-deps.js";
import type { ExecutionHistoryRecord } from "../infrastructure/execution-history.repository.js";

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
  const calls = await keeper.outboundCalls?.findAllByTenantIdAndRootExecutionId(
    record.tenantId,
    record.executionId,
  );
  const answered = {
    ...record,
    pauses: answers,
    children: withChildPauses(record.children, answers),
    // its calls that left the system (#505), masked with the record: results and failure texts too
    ...(calls === undefined ? {} : { outboundCalls: calls.map(shownCallOf) }),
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
