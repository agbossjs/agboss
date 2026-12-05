import type { ExecutionHistoryStatus } from "../infrastructure/execution-history.repository.js";
import type { PageQuery } from "./page.js";

/** Which executions `app.listExecutions` reads (#1324e); the tenant is its scope, named per its application. */
export interface ExecutionsQuery extends PageQuery {
  /** Only those started at or after it (`Date`, or an ISO 8601 text with its zone). */
  readonly startedAfter?: Date | string;
  /** Only those started before it (`Date`, or an ISO 8601 text with its zone). */
  readonly startedBefore?: Date | string;
  /** Only the executions of the workflow of this name. */
  readonly workflow?: string;
  /** Only those with this status (several: any of them). */
  readonly status?: ExecutionHistoryStatus | readonly ExecutionHistoryStatus[];
}
