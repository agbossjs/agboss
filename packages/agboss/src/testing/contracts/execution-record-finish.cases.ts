import { expect } from "vitest";
import {
  ExecutionRecordStatus,
  type ExecutionRecordRepository,
} from "../../infrastructure/execution-record.repository.js";
import { RecordEnd, StatusTrigger, ThreadStatus } from "../../turns/index.js";
import type { ContractCase, ContractGroup } from "./define.js";
import { outcome, record, shapeOf, WORKFLOW } from "./execution-record-status-history.cases.js";

/**
 * The writes that end a run (`completeUnlessInterrupted`, `completeUnderLease`, #1341b, #1850): like `complete` over a run that is
 * at work, refused with nothing written over one that ended; and the race of two compare-and-set writes. What it compares with the tree's lease row is proven where a set shares one backend.
 */
const CASES: readonly ContractCase<ExecutionRecordRepository>[] = [
  {
    name: "#1341b: completeUnlessInterrupted on a tree with no stop or cancel mark writes the finish like complete — its history row in the same transaction, read by either instance",
    run: async ({ first, second }) => {
      const thread = await first.createThread({ workflow: WORKFLOW, tenantId: "default" });
      const written = await first.append(record(thread));

      const isWritten = await second.completeUnlessInterrupted(
        written.id,
        outcome(ExecutionRecordStatus.Answered),
      );

      expect(isWritten).toBe(true);
      expect((await first.byIds([written.id]))[0]?.status).toBe("answered");
      expect(shapeOf(await first.statusHistory("default", thread))).toEqual([
        { seq: 1, fromStatus: null, toStatus: "running", trigger: "start" },
        { seq: 2, fromStatus: "running", toStatus: "finished", trigger: "finish" },
      ]);
    },
  },
  {
    name: "#1850: completeUnlessInterrupted over a record that ended is refused, and nothing is written — a holder that came late never answers a tree that another instance ended",
    run: async ({ first, second }) => {
      const { Answered, Failed, Cancelled } = ExecutionRecordStatus;
      for (const end of [Failed, Cancelled, Answered]) {
        const thread = await first.createThread({ workflow: WORKFLOW, tenantId: "default" });
        const written = await first.append(record(thread));
        await first.complete(written.id, { ...outcome(end), replyWith: "the end" });
        const history = await first.statusHistory("default", thread);

        expect(await second.completeUnlessInterrupted(written.id, outcome(Answered))).toBe(false);

        expect((await first.byIds([written.id]))[0]).toMatchObject({
          status: end,
          replyWith: "the end",
        });
        expect(await first.statusHistory("default", thread)).toEqual(history);
      }
    },
  },
  {
    name: "#1850: completeUnderLease writes how a run ended, its history row in the same transaction, and refuses over a record that ended",
    run: async ({ first, second }) => {
      const { Answered, Failed, Cancelled, Stopped } = ExecutionRecordStatus;
      for (const end of [Failed, Cancelled, Stopped]) {
        const thread = await first.createThread({ workflow: WORKFLOW, tenantId: "default" });
        const written = await first.append(record(thread));

        expect(await second.completeUnderLease(written.id, outcome(end))).toBe(RecordEnd.Written);

        expect((await first.byIds([written.id]))[0]?.status).toBe(end);
        const history = await first.statusHistory("default", thread);
        expect(history.map(({ toStatus }) => toStatus)).toEqual(["running", end]);
        expect(await first.completeUnderLease(written.id, outcome(Answered))).toBe(
          RecordEnd.AlreadyEnded,
        );
        expect((await second.byIds([written.id]))[0]?.status).toBe(end);
        expect(await second.statusHistory("default", thread)).toEqual(history);
      }
    },
  },
  {
    name: "#1890: completeUnderLease puts a root that never began back to `queued`, its history row as the context says, and refuses over a record that ended",
    run: async ({ first, second }) => {
      const { Queued, Cancelled } = ExecutionRecordStatus;
      const thread = await first.createThread({ workflow: WORKFLOW, tenantId: "default" });
      const written = await first.append(record(thread));
      const context = { toStatus: ThreadStatus.ExternallyPaused, trigger: StatusTrigger.Pause };

      expect(await second.completeUnderLease(written.id, outcome(Queued), context)).toBe(
        RecordEnd.Written,
      );

      expect((await first.byIds([written.id]))[0]?.status).toBe(Queued);
      expect((await first.statusHistory("default", thread)).at(-1)).toMatchObject(context);
      await first.complete(written.id, outcome(Cancelled));
      expect(await second.completeUnderLease(written.id, outcome(Queued), context)).toBe(
        RecordEnd.AlreadyEnded,
      );
      expect((await first.byIds([written.id]))[0]?.status).toBe(Cancelled);
    },
  },
  {
    name: "compare-and-set: of two writes from one status exactly one lands",
    run: async ({ first, second }) => {
      const thread = await first.createThread({ workflow: WORKFLOW, tenantId: "default" });
      const paused = { ...record(thread), status: ExecutionRecordStatus.Paused };
      const { id } = await first.append(paused);
      const from = ExecutionRecordStatus.Paused;

      const landed = await Promise.all([
        first.completeIfStatus(id, from, outcome(ExecutionRecordStatus.Running)),
        second.completeIfStatus(id, from, outcome(ExecutionRecordStatus.Failed)),
      ]);

      // two instances are two connections: which write reaches the store first is not the call
      // order (#695) — exactly one lands, and the record holds that one's status
      expect(landed.filter(Boolean)).toHaveLength(1);
      expect((await second.byIds([id]))[0]?.status).toBe(
        landed[0] ? ExecutionRecordStatus.Running : ExecutionRecordStatus.Failed,
      );
    },
  },
];

export const executionRecordFinishCases = (): ContractGroup<ExecutionRecordRepository> => ({
  title: "the writes that end a run",
  cases: CASES,
});
