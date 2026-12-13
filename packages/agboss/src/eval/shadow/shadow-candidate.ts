import type { BuiltApplication } from "../../application/create-app.js";
import { historyRecordsOf } from "../../infrastructure/execution-history-export.js";
import type { ExecutionHistoryRecord } from "../../infrastructure/execution-history-types.js";

/**
 * The candidate's own record of a replay (#1477): what its in-memory history kept of the execution on the replayed
 * thread — its status, finish, path, error and its whole spend (the agents', the routers', the judges', the memory's),
 * which is what the shared cap is charged. `undefined` when the candidate keeps no history.
 */

const EVER = { from: new Date(0), to: new Date("9999-12-31T23:59:59.999Z") };

export async function candidateRecordOf(
  built: BuiltApplication,
  kept: ExecutionHistoryRecord,
): Promise<ExecutionHistoryRecord | undefined> {
  // the replay's instance is its own: the one root execution its history holds is the candidate's
  let found: ExecutionHistoryRecord | undefined;
  const query = { ...EVER, tenantId: kept.tenantId };
  for await (const record of historyRecordsOf(built.infrastructure.executionHistory, query))
    found = record;
  return found;
}
