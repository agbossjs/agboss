import type { OutboundCallRecord } from "../infrastructure/outbound-call-record.js";
import type {
  IdempotencyRunReport,
  HandOverReport,
  OutboundCallReport,
  ToolAnswerWithheldReport,
} from "./audit-log.js";
import type { AuditLogWriter, LeaseTake } from "./execution-leases.js";
import type { LeaseTaken } from "./head-checkpoint.js";
import type { ReadingNote } from "./takeover-reading.js";
import type { ExecutionLease } from "../infrastructure/execution-lease.repository.js";
import type { SentAt } from "./lease-fence.js";
import { scopeKeyOf } from "./lease-lost.js";
import type { ExecutionTree } from "../infrastructure/execution-tree.repository.js";
import { AuditLogReports, CancelFoundHooks } from "./lease-yields.js";

/**
 * How a held lease began: when it was asked for (`sentAt`, on both of the clock's counts, #533) and why
 * it was taken (#501).
 */
export interface HeldLeaseStart {
  readonly sentAt: SentAt;
  readonly take?: LeaseTake | undefined;
}

/**
 * What a held lease records of its steps (#501, #505): their hand-overs, fenced effects and
 * outbound calls, written to the audit log in the lease's order — the lease is released (or
 * abandoned, #928) only after them.
 */
export abstract class ReportingLease extends CancelFoundHooks {
  protected readonly reports = new AuditLogReports();
  readonly rootExecutionId: string;
  readonly leaseExecutionId: string;
  readonly tenantId: string;
  readonly scopeKey: string;
  readonly taken: LeaseTaken;
  /** What its take wrote down before the tree is read (#1878). */
  reading: ReadingNote | undefined;

  protected constructor(
    private readonly events: AuditLogWriter | undefined,
    { tenantId, rootExecutionId }: ExecutionTree,
    { token, takenOverFrom }: Pick<ExecutionLease, "token" | "takenOverFrom">,
  ) {
    super();
    this.rootExecutionId = this.leaseExecutionId = rootExecutionId;
    this.tenantId = tenantId;
    this.taken = { token, previousToken: takenOverFrom?.token };
    this.scopeKey = scopeKeyOf(tenantId, rootExecutionId);
  }

  recordHandOver(report: HandOverReport): void {
    this.reports.handOver(this.events, report, this.scopeKey);
  }

  recordToolAnswerWithheld(report: ToolAnswerWithheldReport): void {
    this.reports.toolAnswerWithheld(this.events, report, this.scopeKey);
  }

  recordIdempotencyRun(report: IdempotencyRunReport): void {
    this.#stepCall((record, log, holder) => record.recordIdempotencyRun(log, report, holder));
  }

  recordOutboundCall(report: OutboundCallReport): void {
    this.#stepCall((record, log, holder) => record.recordOutboundCall(log, report, holder));
  }

  recordCallLeft(call: OutboundCallRecord): void {
    this.reports.callLeft(this.events, call, this.scopeKey);
  }

  /** A step's call under the lease, written to the audit log in the lease's order. */
  #stepCall(write: Parameters<AuditLogReports["stepCall"]>[1]): void {
    this.reports.stepCall(this.events, write);
  }
}
