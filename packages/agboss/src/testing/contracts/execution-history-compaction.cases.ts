import { expect } from "vitest";
import {
  ExecutionHistoryStatus,
  type ExecutionHistoryRecord,
  type ExecutionHistoryRepository,
} from "../../infrastructure/execution-history.repository.js";
import type { ContractCase } from "./define.js";
import type { ContractInstances } from "./instance-context.js";
import { allOf, feedbackOf, idsOf, recordOf } from "./execution-history-data.js";

type Instances = ContractInstances<ExecutionHistoryRepository>;

const MARK = { code: "low-score", markedAt: "2026-01-05T10:00:00.000Z" };
/** After every record of `recordOf` ended (09:00:05). */
const AFTER = new Date("2026-01-05T12:00:00.000Z");
/** A record that carries payloads a compaction strips. */
const heavyOf = (id: string, fields: Partial<ExecutionHistoryRecord> = {}) =>
  recordOf(id, {
    input: { text: "where is order 7?" },
    output: { text: "in the depot" },
    contexts: { tenant: { tenantId: "acme", region: "eu" }, execution: { channel: "web" } },
    ...fields,
  });

/** `markAnomaly` and `compactPayloadsBefore` (#865): marks never lost, a flagged record never stripped. */
export const HISTORY_COMPACTION_CASES: readonly ContractCase<ExecutionHistoryRepository>[] = [
  {
    name: "markAnomaly adds to a running, a resting and an ended record, a code once; none for an unknown record, no row made",
    run: async ({ first, second }: Instances): Promise<void> => {
      await first.save(recordOf("e1", { status: ExecutionHistoryStatus.Running }));
      await first.save(recordOf("e2", { status: ExecutionHistoryStatus.Paused }));
      await first.save(recordOf("e3"));

      expect(await second.markAnomaly("acme", "e1", MARK)).toBe(true);
      expect(
        await second.markAnomaly("acme", "e1", { ...MARK, markedAt: "2026-01-06T00:00:00.000Z" }),
      ).toBe(true);
      expect(
        await second.markAnomaly("acme", "e1", { code: "judge-failed", markedAt: MARK.markedAt }),
      ).toBe(true);
      expect(await second.markAnomaly("acme", "e2", MARK)).toBe(true);
      expect(await second.markAnomaly("acme", "e3", MARK)).toBe(true);
      expect(await second.markAnomaly("globex", "e3", MARK)).toBe(false);
      expect(await second.markAnomaly("acme", "missing", MARK)).toBe(false);

      // the first mark of a code stays
      expect((await first.findByTenantIdAndExecutionId("acme", "e1"))?.anomalies).toEqual([
        MARK,
        { code: "judge-failed", markedAt: MARK.markedAt },
      ]);
      expect((await first.findByTenantIdAndExecutionId("acme", "e2"))?.anomalies).toEqual([MARK]);
      expect(await first.findByTenantIdAndExecutionId("globex", "e3")).toBeUndefined();
      expect(await first.findByTenantIdAndExecutionId("acme", "missing")).toBeUndefined();
      expect(idsOf(await allOf(first, { hasAnomaly: true }))).toEqual(["e1", "e2", "e3"]);
    },
  },
  {
    name: "concurrent markAnomaly calls of two instances all land, a repeated code once",
    run: async ({ first, second }: Instances): Promise<void> => {
      await first.save(recordOf("e1"));
      const codes = Array.from({ length: 20 }, (_, index) => `code-${String(index % 10)}`);

      await Promise.all(
        codes.map((code, index) =>
          (index % 2 === 0 ? first : second).markAnomaly("acme", "e1", {
            code,
            markedAt: MARK.markedAt,
          }),
        ),
      );

      const kept = await second.findByTenantIdAndExecutionId("acme", "e1");
      expect(kept?.anomalies.map((mark) => mark.code).sort()).toEqual([...new Set(codes)].sort());
    },
  },
  {
    name: "an anomaly mark and the save that ends its execution race: both land, whichever begins first; feedback too",
    run: async ({ first, second }: Instances): Promise<void> => {
      for (const [index, markFirst] of [true, false, true, false].entries()) {
        const id = `race${String(index)}`;
        await first.save(recordOf(id, { status: ExecutionHistoryStatus.Running }));
        const mark = () => first.markAnomaly("acme", id, MARK);
        const save = () => second.save(recordOf(id));

        await (markFirst ? Promise.all([mark(), save()]) : Promise.all([save(), mark()]));

        const kept = await first.findByTenantIdAndExecutionId("acme", id);
        expect(kept?.status, id).toBe(ExecutionHistoryStatus.Finished);
        expect(kept?.anomalies, id).toEqual([MARK]);
      }
    },
  },
  {
    name: "a record's treeSummary (#1550) is kept, as saved, by the store and by a payload compaction",
    run: async ({ first, second }: Instances): Promise<void> => {
      const treeSummary = {
        totalUsd: 0.25,
        outputTokens: 40,
        totalTokens: 100,
        activeDurationMs: 4_000,
        wallDurationMs: 3_604_000,
        pauseWaitMs: 3_600_000,
        buildId: "build-1",
        snapshotHash: "snapshot-1",
        profile: "prod+economy",
      };
      await first.save(heavyOf("ts1", { treeSummary }));
      await first.save(heavyOf("ts2"));

      expect((await second.findByTenantIdAndExecutionId("acme", "ts1"))?.treeSummary).toEqual(
        treeSummary,
      );
      expect(await second.compactPayloadsBefore(AFTER)).toBeGreaterThanOrEqual(2);

      const compacted = await first.findByTenantIdAndExecutionId("acme", "ts1");
      expect(compacted?.payloadCompacted).toBe(true);
      expect(compacted?.treeSummary).toEqual(treeSummary);
      // a record saved without one has none: nothing is made up for it
      expect(
        (await first.findByTenantIdAndExecutionId("acme", "ts2"))?.treeSummary,
      ).toBeUndefined();
    },
  },
  {
    name: "compactPayloadsBefore strips what ended before the cutoff and keeps the header, the path, the spend, the feedback-free marks; the count",
    run: async ({ first, second }: Instances): Promise<void> => {
      for (const id of ["f1", "f2", "f3", "f4"]) await first.save(heavyOf(id));
      const f2 = ExecutionHistoryStatus.Failed;
      await first.save(heavyOf("f2", { status: f2 }));
      await first.save(heavyOf("f3", { status: ExecutionHistoryStatus.Cancelled }));
      await first.save(heavyOf("f4", { status: ExecutionHistoryStatus.Stopped }));

      expect(await second.compactPayloadsBefore(AFTER)).toBe(4);

      const kept = await first.findByTenantIdAndExecutionId("acme", "f1");
      expect(kept).toEqual({
        ...recordOf("f1"),
        input: null,
        contexts: { tenant: {}, execution: {} },
        payloadCompacted: true,
      });
      expect(kept && "output" in kept).toBe(false);
      expect((await first.findByTenantIdAndExecutionId("acme", "f2"))?.status).toBe(f2);
      expect((await first.findByTenantIdAndExecutionId("acme", "f2"))?.payloadCompacted).toBe(true);
      // it is still found, by every query, as a compacted record
      expect((await allOf(second)).every((one) => one.payloadCompacted === true)).toBe(true);
      // once is enough: nothing is compacted twice
      expect(await second.compactPayloadsBefore(AFTER)).toBe(0);
    },
  },
  {
    name: "compactPayloadsBefore never strips a record that runs, rests or ended at or after the cutoff",
    run: async ({ first, second }: Instances): Promise<void> => {
      await first.save(heavyOf("e1", { status: ExecutionHistoryStatus.Running }));
      await first.save(heavyOf("e2", { status: ExecutionHistoryStatus.Paused }));
      await first.save(heavyOf("e3"));
      await first.save(heavyOf("e4", { endedAt: "2026-01-05T13:00:00.000Z" }));

      // ended at 09:00:05 is not before 09:00:05, ended at 13:00 is not before noon
      expect(await second.compactPayloadsBefore(new Date("2026-01-05T09:00:05.000Z"))).toBe(0);
      expect(await second.compactPayloadsBefore(AFTER)).toBe(1);

      expect(await first.findByTenantIdAndExecutionId("acme", "e1")).toEqual(
        heavyOf("e1", { status: ExecutionHistoryStatus.Running }),
      );
      expect(await first.findByTenantIdAndExecutionId("acme", "e2")).toEqual(
        heavyOf("e2", { status: ExecutionHistoryStatus.Paused }),
      );
      expect((await first.findByTenantIdAndExecutionId("acme", "e3"))?.payloadCompacted).toBe(true);
      expect(await first.findByTenantIdAndExecutionId("acme", "e4")).toEqual(
        heavyOf("e4", { endedAt: "2026-01-05T13:00:00.000Z" }),
      );
    },
  },
  {
    name: "compactPayloadsBefore never strips a record with feedback or an anomaly mark, however it got them",
    run: async ({ first, second }: Instances): Promise<void> => {
      await first.save(heavyOf("e1"));
      await first.save(heavyOf("e2"));
      await first.save(heavyOf("e3", { anomalies: [MARK] }));
      await first.save(heavyOf("e4"));
      await first.appendFeedback("acme", "e1", feedbackOf(-1));
      await first.markAnomaly("acme", "e2", MARK);

      expect(await second.compactPayloadsBefore(AFTER)).toBe(1);

      for (const id of ["e1", "e2", "e3"])
        expect(
          (await first.findByTenantIdAndExecutionId("acme", id))?.payloadCompacted,
          id,
        ).toBeUndefined();
      expect((await first.findByTenantIdAndExecutionId("acme", "e1"))?.input).toEqual({
        text: "where is order 7?",
      });
      expect((await first.findByTenantIdAndExecutionId("acme", "e4"))?.payloadCompacted).toBe(true);
    },
  },
  {
    name: "feedback and a compaction race: neither is lost; a record with feedback before the compaction began is whole, one compacted first keeps the feedback added after",
    run: async ({ first, second }: Instances): Promise<void> => {
      for (const [index, feedbackFirst] of [true, false, true, false].entries()) {
        const id = `race${String(index)}`;
        await first.save(heavyOf(id));
        const append = () => first.appendFeedback("acme", id, feedbackOf(-1));
        const compact = () => second.compactPayloadsBefore(AFTER);

        // the call that begins first is the one started first
        const { appended, compacting } = feedbackFirst
          ? { appended: append(), compacting: compact() }
          : { compacting: compact(), appended: append() };
        const done = await appended;
        const compacted = await compacting;

        const kept = await first.findByTenantIdAndExecutionId("acme", id);
        expect(done, id).toBe(true);
        expect(
          kept?.feedback.map((entry) => entry.score),
          id,
        ).toEqual([-1]);
        // compacted exactly when the compaction counted it; a record it left was not stripped
        expect(kept?.payloadCompacted === true, id).toBe(compacted === 1);
        if (compacted === 0) expect(kept?.input, id).toEqual({ text: "where is order 7?" });
      }
    },
  },
  {
    name: "an anomaly mark and a compaction race: the mark is never lost, a record marked before the compaction began is whole",
    run: async ({ first, second }: Instances): Promise<void> => {
      for (const [index, markFirst] of [true, false, true, false].entries()) {
        const id = `race${String(index)}`;
        await first.save(heavyOf(id));
        const mark = () => first.markAnomaly("acme", id, MARK);
        const compact = () => second.compactPayloadsBefore(AFTER);

        // the call that begins first is the one started first
        const { marking, compacting } = markFirst
          ? { marking: mark(), compacting: compact() }
          : { compacting: compact(), marking: mark() };
        const done = await marking;
        const compacted = await compacting;

        const kept = await first.findByTenantIdAndExecutionId("acme", id);
        expect(done, id).toBe(true);
        expect(kept?.anomalies, id).toEqual([MARK]);
        expect(kept?.payloadCompacted === true, id).toBe(compacted === 1);
        if (compacted === 0) expect(kept?.input, id).toEqual({ text: "where is order 7?" });
      }
    },
  },
  {
    name: "the sweep still removes a compacted record once it ended before its cutoff",
    run: async ({ first, second }: Instances): Promise<void> => {
      await first.save(heavyOf("e1"));
      await second.compactPayloadsBefore(AFTER);

      expect(await second.deleteExpired(AFTER)).toBe(1);
      expect(await first.findByTenantIdAndExecutionId("acme", "e1")).toBeUndefined();
    },
  },
];
