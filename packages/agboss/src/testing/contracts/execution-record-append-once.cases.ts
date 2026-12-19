import { expect } from "vitest";
import {
  ExecutionRecordStatus,
  type ExecutionRecordRepository,
} from "../../infrastructure/execution-record.repository.js";
import type { ContractCase, ContractGroup } from "./define.js";
import { record, WORKFLOW } from "./execution-record-idle-sweep.cases.js";

/**
 * A run's record written once (#1614, ADR-0045): `appendIfRunAbsent` is the one write of the `queued` record of a root taken
 * into the root queue — by the ingress that queued it and by the worker that claimed it, whichever comes first.
 */

const CASES: readonly ContractCase<ExecutionRecordRepository>[] = [
  {
    name: "appendIfRunAbsent writes a run's record once however many race, and never moves a later status back to queued",
    run: async ({ first, second }) => {
      const thread = await first.createThread({ workflow: WORKFLOW, tenantId: "default" });
      const queued = record(thread, "run-queued", ExecutionRecordStatus.Queued);

      const raced = await Promise.all([
        first.appendIfRunAbsent(queued),
        second.appendIfRunAbsent(queued),
        first.appendIfRunAbsent(queued),
        second.appendIfRunAbsent(queued),
      ]);

      expect(raced.filter((one) => one.isNew)).toHaveLength(1);
      expect(new Set(raced.map((one) => one.turn.id)).size).toBe(1);
      expect(await first.lastTurns("default", thread, 10)).toHaveLength(1);
      // the worker moved it on: a late ingress finds that record and writes nothing
      const turnId = raced.at(0)?.turn.id ?? "";
      const isMoved = await first.completeIfStatus(turnId, ExecutionRecordStatus.Queued, {
        replyWith: "",
        status: ExecutionRecordStatus.Running,
        stopReason: "",
        route: [],
        steps: [],
        costUsd: queued.costUsd,
      });
      expect(isMoved).toBe(true);
      const late = await second.appendIfRunAbsent(queued);
      expect(late.isNew).toBe(false);
      expect(late.turn.status).toBe(ExecutionRecordStatus.Running);
      expect((await first.findByTenantIdAndRunId("default", "run-queued"))?.status).toBe(
        ExecutionRecordStatus.Running,
      );
      expect(await first.lastTurns("default", thread, 10)).toHaveLength(1);
      // another run of the thread is another record
      const next = record(thread, "run-next", ExecutionRecordStatus.Queued);
      expect((await second.appendIfRunAbsent(next)).isNew).toBe(true);
    },
  },
];

export const executionRecordAppendOnceCases = (): ContractGroup<ExecutionRecordRepository> => ({
  title: "a run's record written once",
  cases: CASES,
});
