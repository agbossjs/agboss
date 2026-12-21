import type { ExecutionAuditEventRecord } from "../infrastructure/execution-audit-log.repository.js";
import type { AuditLogWriter } from "./execution-leases.js";

/**
 * The one write of an audit-log row, shared by `audit-log.ts` and `outbound-call-events.ts`: a leaf,
 * so neither imports the other's module (an import cycle lets a loader hand out the audit log's
 * exports before its own imports are initialized).
 */

/** Writes `row`; a store that fails is a warning, never the caller's failure. */
export async function saved(events: AuditLogWriter, row: ExecutionAuditEventRecord): Promise<void> {
  try {
    await events.repository.save(row);
  } catch (error) {
    const text = `the audit log could not keep a ${row.kind} of execution ${row.executionId}: ${String(error)}`;
    events.log.warn("audit-log.failed", text, {
      executionId: row.executionId,
      tenantId: row.tenantId,
    });
  }
}
