import { expect } from "vitest";
import {
  ExecutionHistoryStatus,
  type ExecutionHistoryRepository,
} from "../../infrastructure/execution-history.repository.js";
import type { ContractCase } from "./define.js";
import type { ContractInstances } from "./instance-context.js";
import { allOf, feedbackOf, idsOf, recordOf } from "./execution-history-data.js";

type Instances = ContractInstances<ExecutionHistoryRepository>;

/** Feedback never lost to a save or to another append, in either order of the race; the header rows. */
export const HISTORY_FEEDBACK_CASES: readonly ContractCase<ExecutionHistoryRepository>[] = [
  {
    name: "appendFeedback adds to a running, a resting and an ended record, oldest first; none for an unknown record, no row made",
    run: async ({ first, second }: Instances): Promise<void> => {
      await first.save(recordOf("e1", { status: ExecutionHistoryStatus.Running }));
      await first.save(recordOf("e2", { status: ExecutionHistoryStatus.Paused }));
      await first.save(recordOf("e3"));

      expect(await second.appendFeedback("acme", "e1", feedbackOf(1))).toBe(true);
      expect(await second.appendFeedback("acme", "e1", feedbackOf(-1, { comment: "no" }))).toBe(
        true,
      );
      expect(
        await second.appendFeedback(
          "acme",
          "e2",
          feedbackOf(0.5, { tags: ["slow"], outcome: "resolved" }),
        ),
      ).toBe(true);
      expect(await second.appendFeedback("acme", "e3", feedbackOf(0))).toBe(true);
      expect(await second.appendFeedback("globex", "e3", feedbackOf(0))).toBe(false);
      expect(await second.appendFeedback("acme", "missing", feedbackOf(0))).toBe(false);

      const e1 = await first.findByTenantIdAndExecutionId("acme", "e1");
      expect(e1?.feedback).toEqual([feedbackOf(1), feedbackOf(-1, { comment: "no" })]);
      expect((await first.findByTenantIdAndExecutionId("acme", "e2"))?.feedback).toEqual([
        feedbackOf(0.5, { tags: ["slow"], outcome: "resolved" }),
      ]);
      expect(await first.findByTenantIdAndExecutionId("globex", "e3")).toBeUndefined();
      expect(await first.findByTenantIdAndExecutionId("acme", "missing")).toBeUndefined();
      expect(idsOf(await allOf(first))).toEqual(["e1", "e2", "e3"]);
    },
  },
  {
    name: "feedback is never lost to a save of its execution: Running, Paused, Finished, in each order",
    run: async ({ first, second }: Instances): Promise<void> => {
      await first.save(
        recordOf("e1", {
          status: ExecutionHistoryStatus.Running,
          startedAt: "2026-01-05T09:00:00.000Z",
        }),
      );
      await second.appendFeedback("acme", "e1", feedbackOf(1));
      await first.save(
        recordOf("e1", {
          status: ExecutionHistoryStatus.Paused,
          startedAt: "2026-01-05T09:00:00.007Z",
        }),
      );
      await second.appendFeedback("acme", "e1", feedbackOf(2 / 4));
      await first.save(
        recordOf("e1", { startedAt: "2026-01-05T09:00:00.009Z", feedback: [feedbackOf(-1)] }),
      );
      await second.appendFeedback("acme", "e1", feedbackOf(-0.25));

      const kept = await first.findByTenantIdAndExecutionId("acme", "e1");
      expect(kept?.status).toBe(ExecutionHistoryStatus.Finished);
      expect(kept?.feedback.map((entry) => entry.score)).toEqual([1, 0.5, -0.25]);
      // the key of its position never moves: the first start stays
      expect(kept?.startedAt).toBe("2026-01-05T09:00:00.000Z");
    },
  },
  {
    name: "a save keeps the anomaly marks of its row",
    run: async ({ first, second }: Instances): Promise<void> => {
      const marks = [{ code: "low-score", markedAt: "2026-01-05T10:00:00.000Z" }];
      await first.save(recordOf("e1", { anomalies: marks }));

      await second.save(recordOf("e1", { status: ExecutionHistoryStatus.Failed }));

      expect((await first.findByTenantIdAndExecutionId("acme", "e1"))?.anomalies).toEqual(marks);
    },
  },
  {
    name: "concurrent appendFeedback calls of two instances all land; none is lost",
    run: async ({ first, second }: Instances): Promise<void> => {
      await first.save(recordOf("e1", { status: ExecutionHistoryStatus.Running }));
      const scores = Array.from({ length: 20 }, (_, index) => index / 20);

      await Promise.all(
        scores.map((score, index) =>
          (index % 2 === 0 ? first : second).appendFeedback("acme", "e1", feedbackOf(score)),
        ),
      );

      const kept = await second.findByTenantIdAndExecutionId("acme", "e1");
      expect(kept?.feedback.map((entry) => entry.score).sort((a, b) => a - b)).toEqual(scores);
    },
  },
  {
    name: "feedback and the save that ends its execution race: both land, whichever begins first",
    run: async ({ first, second }: Instances): Promise<void> => {
      for (const [index, feedbackFirst] of [true, false, true, false].entries()) {
        const id = `race${String(index)}`;
        await first.save(recordOf(id, { status: ExecutionHistoryStatus.Running }));
        const append = () => first.appendFeedback("acme", id, feedbackOf(1));
        const save = () => second.save(recordOf(id));

        await (feedbackFirst ? Promise.all([append(), save()]) : Promise.all([save(), append()]));

        const kept = await first.findByTenantIdAndExecutionId("acme", id);
        expect(kept?.status, id).toBe(ExecutionHistoryStatus.Finished);
        expect(
          kept?.feedback.map((entry) => entry.score),
          id,
        ).toEqual([1]);
      }
    },
  },
  {
    name: "deleteRunning removes a header row that still runs, never a row of another status",
    run: async ({ first, second }: Instances): Promise<void> => {
      await first.save(recordOf("e1", { status: ExecutionHistoryStatus.Running }));
      await first.save(recordOf("e2", { status: ExecutionHistoryStatus.Paused }));
      await first.save(recordOf("e3"));

      expect(await second.deleteRunning("acme", "e1")).toBe(true);
      expect(await second.deleteRunning("acme", "e1")).toBe(false);
      expect(await second.deleteRunning("acme", "e2")).toBe(false);
      expect(await second.deleteRunning("acme", "e3")).toBe(false);
      expect(await second.deleteRunning("globex", "e2")).toBe(false);

      expect(idsOf(await allOf(first))).toEqual(["e2", "e3"]);
    },
  },
];
