import { expect } from "vitest";
import {
  ExecutionHistoryStatus,
  type ExecutionHistoryRepository,
} from "../../infrastructure/execution-history.repository.js";
import { routeSignatureOf } from "../../infrastructure/execution-history-search.js";
import type { ContractCase } from "./define.js";
import type { ContractInstances } from "./instance-context.js";
import { allOf, ALL, DAY, feedbackOf, idsOf, recordOf } from "./execution-history-data.js";

type Instances = ContractInstances<ExecutionHistoryRepository>;

/** The keyset `query` of the history: its order, its bounds, its filters, its refusals. */
export const HISTORY_QUERY_CASES: readonly ContractCase<ExecutionHistoryRepository>[] = [
  {
    name: "a query pages a period by a keyset, one tenant's or all, oldest first; its end excluded",
    run: async ({ first, second }: Instances): Promise<void> => {
      await first.save(recordOf("e1"));
      await first.save(recordOf("e2", { startedAt: "2026-01-05T11:00:00.000Z" }));
      await first.save(
        recordOf("e3", { tenantId: "globex", startedAt: "2026-01-05T10:00:00.000Z" }),
      );
      await first.save(recordOf("e4", { startedAt: "2026-01-06T00:00:00.000Z" }));

      const all = await second.query({ ...DAY, ...ALL });
      const first1 = await second.query({ ...DAY, limit: 1 });
      const page = await second.query({ ...DAY, limit: 1, cursor: first1.nextCursor });
      const last = await second.query({ ...DAY, limit: 1, cursor: page.nextCursor });
      const acme = await second.query({ tenantId: "acme", ...DAY, ...ALL });
      expect(idsOf(all.items)).toEqual(["e1", "e3", "e2"]);
      expect(all.nextCursor).toBeUndefined();
      expect(idsOf(first1.items)).toEqual(["e1"]);
      expect(idsOf(page.items)).toEqual(["e3"]);
      expect(idsOf(last.items)).toEqual(["e2"]);
      expect(last.nextCursor).toBeUndefined();
      expect(idsOf(acme.items)).toEqual(["e1", "e2"]);
    },
  },
  {
    name: "a query orders one instant by tenant, then execution id, and bounds by the millisecond",
    run: async ({ first, second }: Instances): Promise<void> => {
      const at = "2026-01-05T09:00:00.001Z";
      await first.save(recordOf("b", { startedAt: at }));
      await first.save(recordOf("a", { startedAt: at, tenantId: "globex" }));
      await first.save(recordOf("a", { startedAt: at }));
      await first.save(recordOf("c", { startedAt: "2026-01-05T09:00:00.000Z" }));

      const found = await second.query({ ...DAY, limit: 1 });
      const exact = await second.query({
        from: new Date(at),
        to: new Date("2026-01-05T09:00:00.002Z"),
        ...ALL,
      });
      const before = await second.query({
        from: DAY.from,
        to: new Date(at),
        ...ALL,
      });

      expect(idsOf(found.items)).toEqual(["c"]);
      expect(exact.items.map((one) => `${one.tenantId}/${one.executionId}`)).toEqual([
        "acme/a",
        "acme/b",
        "globex/a",
      ]);
      expect(idsOf(before.items)).toEqual(["c"]);
    },
  },
  {
    name: "a keyset never repeats or skips a record when others are written or removed between pages",
    run: async ({ first, second }: Instances): Promise<void> => {
      for (const id of ["e1", "e3", "e5", "e7"])
        await first.save(
          recordOf(id, {
            startedAt: `2026-01-05T09:00:0${id.slice(1)}.000Z`,
            ...(id === "e5" ? { status: ExecutionHistoryStatus.Running } : {}),
          }),
        );

      const one = await second.query({ ...DAY, limit: 2 });
      expect(idsOf(one.items)).toEqual(["e1", "e3"]);
      // one written before the cursor, one after it, one unread removed
      await first.save(recordOf("e0", { startedAt: "2026-01-05T09:00:00.000Z" }));
      await first.save(recordOf("e4", { startedAt: "2026-01-05T09:00:04.000Z" }));
      await first.deleteRunning("acme", "e5");
      const two = await second.query({ ...DAY, limit: 2, cursor: one.nextCursor });

      expect(idsOf(two.items)).toEqual(["e4", "e7"]);
      expect(two.nextCursor).toBeUndefined();
    },
  },
  {
    name: "a query filters on the store's side: workflow, route, status, feedback, anomaly — a page is as full as its limit",
    run: async ({ first, second }: Instances): Promise<void> => {
      const hour = (hh: number) => `2026-01-05T${String(hh).padStart(2, "0")}:00:00.000Z`;
      const other = {
        name: "other-workflow",
        version: "1.0.0",
        startedVersion: "1.0.0",
        configHash: "d",
      };
      await first.save(recordOf("w1", { startedAt: hour(1) }));
      await first.save(recordOf("w2", { startedAt: hour(2), workflow: other }));
      await first.save(recordOf("w3", { startedAt: hour(3), workflow: other, path: ["x", "y"] }));
      await first.save(
        recordOf("w4", { startedAt: hour(4), status: ExecutionHistoryStatus.Paused }),
      );
      await first.save(
        recordOf("w5", { startedAt: hour(5), status: ExecutionHistoryStatus.Running }),
      );
      await first.save(recordOf("w6", { startedAt: hour(6), workflow: other }));
      await first.appendFeedback("acme", "w3", feedbackOf(-1));
      await first.appendFeedback("acme", "w6", feedbackOf(1));
      await first.save(
        recordOf("w7", {
          startedAt: hour(7),
          anomalies: [{ code: "low-score", markedAt: hour(8) }],
        }),
      );

      const named = await allOf(second, { workflow: "other-workflow" }, 1);
      const route = await allOf(second, { routeSignature: routeSignatureOf(["x", "y"]) });
      const resting = await allOf(second, {
        status: [ExecutionHistoryStatus.Paused, ExecutionHistoryStatus.Running],
      });
      const withFeedback = await allOf(second, { hasFeedback: true }, 1);
      const without = await allOf(second, { hasFeedback: false });
      const marked = await allOf(second, { hasAnomaly: true });
      const unmarked = await allOf(second, { hasAnomaly: false });
      const combined = await allOf(second, { workflow: "other-workflow", hasFeedback: true });
      const firstPage = await second.query({ ...DAY, workflow: "other-workflow", limit: 3 });

      expect(idsOf(named)).toEqual(["w2", "w3", "w6"]);
      expect(idsOf(route)).toEqual(["w3"]);
      expect(idsOf(resting)).toEqual(["w4", "w5"]);
      expect(idsOf(withFeedback)).toEqual(["w3", "w6"]);
      expect(idsOf(without)).toEqual(["w1", "w2", "w4", "w5", "w7"]);
      expect(idsOf(marked)).toEqual(["w7"]);
      expect(idsOf(unmarked)).toEqual(["w1", "w2", "w3", "w4", "w5", "w6"]);
      expect(idsOf(combined)).toEqual(["w3", "w6"]);
      expect(firstPage.items).toHaveLength(3);
      expect(firstPage.nextCursor).toBeUndefined();
    },
  },
  {
    name: "a cursor no page gave, and a limit that is no positive whole number, are a RangeError",
    run: async ({ first }: Instances): Promise<void> => {
      await first.save(recordOf("e1"));

      await expect(first.query({ ...DAY, cursor: "not-a-cursor!" })).rejects.toThrow(RangeError);
      await expect(first.query({ ...DAY, cursor: "3" })).rejects.toThrow(RangeError);
      await expect(first.query({ ...DAY, limit: 0 })).rejects.toThrow(RangeError);
      await expect(first.query({ ...DAY, limit: 1.5 })).rejects.toThrow(RangeError);
    },
  },
];
