import { Injectable } from "../components/decorators.js";
import type { DataMap } from "./data-map.js";
import {
  ExecutionAuditLogRepository,
  type EndedTree,
  type ExecutionAuditEventRecord,
} from "./execution-audit-log.repository.js";
import { IN_MEMORY_DATABASE, type InMemoryDatabase } from "./in-memory-database.js";
import { prunedAuditLogAt } from "./in-memory-effect-expiry.js";
import { holdsNoTreeData } from "./in-memory-tree-probe.js";
import { EXECUTION_AUDIT_LOG_DATA_MAP } from "./service-data-maps.js";

/** The built-in default: the rows in this instance's memory (a test's instances share them). */
@Injectable({ deps: [IN_MEMORY_DATABASE] })
export class InMemoryExecutionAuditLogRepository extends ExecutionAuditLogRepository {
  /** What the store keeps of a person (#1470, ADR-0037). */
  static readonly dataMap: DataMap = EXECUTION_AUDIT_LOG_DATA_MAP;

  /** Whether the log holds data of an ended tree (#1689): never — its rows are kept as they are (`ErasureAction.Keep`). */
  readonly holdsDataOf = holdsNoTreeData;

  constructor(private readonly database: InMemoryDatabase) {
    super();
  }

  ping(): Promise<void> {
    return Promise.resolve();
  }

  save(record: ExecutionAuditEventRecord): Promise<void> {
    this.database.executionAuditLog.push(structuredClone(record));
    return Promise.resolve();
  }

  findAllByTenantIdAndRootExecutionIdOrderByOccurredAt(
    tenantId: string,
    rootExecutionId: string,
  ): Promise<readonly ExecutionAuditEventRecord[]> {
    const found = this.database.executionAuditLog
      .filter((row) => row.tenantId === tenantId && row.rootExecutionId === rootExecutionId)
      // a stable sort: rows of one moment keep the order they were saved in
      .sort((left, right) => Date.parse(left.occurredAt) - Date.parse(right.occurredAt));
    return Promise.resolve(found.map((row) => structuredClone(row)));
  }

  deleteExpired(cutoff: Date, isEnded: EndedTree): Promise<number> {
    return prunedAuditLogAt(this.database, cutoff, isEnded);
  }
}
