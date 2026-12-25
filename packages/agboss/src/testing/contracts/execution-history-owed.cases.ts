import { expect } from "vitest";
import {
  ExecutionHistoryStatus,
  type ExecutionHistoryRecord,
  type ExecutionHistoryRepository,
  type OwedEffectsReport,
} from "../../infrastructure/execution-history.repository.js";
import type { ContractCase } from "./define.js";
import { recordOf } from "./execution-history-data.js";
import type { ContractInstances } from "./instance-context.js";

type Instances = ContractInstances<ExecutionHistoryRepository>;

const PAYMENT = { name: "pay-action", executionId: "child-1" };
const BOOKING = { name: "book-action", executionId: "child-2" };

const reportOf = (
  effects: OwedEffectsReport["effects"],
  { token = 1, waitsFor = "e1", leaseExecutionId = "e1" } = {},
): OwedEffectsReport => ({ leaseExecutionId, token, waitsFor, effects });

const running = (id = "e1"): ExecutionHistoryRecord =>
  recordOf(id, { status: ExecutionHistoryStatus.Running });

const owedOf = async (store: ExecutionHistoryRepository, id = "e1") =>
  (await store.findByTenantIdAndExecutionId("acme", id))?.owedEffects;

/**
 * What a tree that ends still owes (#1850, `recordOwedEffects`): written over a record that has not ended, by the holder of the
 * lease its wait runs under — one of an earlier token writes nothing once a later one did — and gone with an empty report or the
 * next `save`. Merged by `owedRecordOf` in one atomic step.
 */
export const HISTORY_OWED_CASES: readonly ContractCase<ExecutionHistoryRepository>[] = [
  {
    name: "#1850: recordOwedEffects names what is owed on a running or a paused record, another instance reads it, and an empty report removes it",
    run: async ({ first, second }: Instances): Promise<void> => {
      for (const status of [ExecutionHistoryStatus.Running, ExecutionHistoryStatus.Paused]) {
        await first.save(recordOf("e1", { status }));

        expect(await first.recordOwedEffects("acme", "e1", reportOf([PAYMENT, BOOKING]))).toBe(
          true,
        );
        expect(await owedOf(second)).toEqual([PAYMENT, BOOKING]);
        expect(
          (await second.query({ from: new Date(0), to: new Date("9999-01-01") })).items,
        ).toMatchObject([{ executionId: "e1", status, owedEffects: [PAYMENT, BOOKING] }]);

        expect(await second.recordOwedEffects("acme", "e1", reportOf([]))).toBe(true);
        const record = await first.findByTenantIdAndExecutionId("acme", "e1");
        expect(record).not.toHaveProperty("owedEffects");
        expect(record?.status).toBe(status);
      }
    },
  },
  {
    name: "#1850: recordOwedEffects writes nothing over a record that has ended, makes no record, and never reaches another tenant's",
    run: async ({ first, second }: Instances): Promise<void> => {
      for (const status of [
        ExecutionHistoryStatus.Cancelled,
        ExecutionHistoryStatus.Failed,
        ExecutionHistoryStatus.Finished,
        ExecutionHistoryStatus.Stopped,
      ]) {
        await first.save(recordOf(`e-${status}`, { status }));
        expect(await second.recordOwedEffects("acme", `e-${status}`, reportOf([PAYMENT]))).toBe(
          false,
        );
        expect(await owedOf(first, `e-${status}`)).toBeUndefined();
      }
      await first.save(running());
      expect(await second.recordOwedEffects("globex", "e1", reportOf([PAYMENT]))).toBe(false);
      expect(await second.recordOwedEffects("acme", "missing", reportOf([PAYMENT]))).toBe(false);
      expect(await owedOf(first)).toBeUndefined();
      expect(await first.findByTenantIdAndExecutionId("acme", "missing")).toBeUndefined();
    },
  },
  {
    name: "#1850: the save that ends or rests an execution drops what was owed, and keeps its feedback",
    run: async ({ first, second }: Instances): Promise<void> => {
      for (const status of [ExecutionHistoryStatus.Cancelled, ExecutionHistoryStatus.Paused]) {
        const id = `e-${status}`;
        await first.save(running(id));
        await second.recordOwedEffects("acme", id, reportOf([PAYMENT]));
        await first.save(recordOf(id, { status }));

        const record = await second.findByTenantIdAndExecutionId("acme", id);
        expect(record?.status).toBe(status);
        expect(record).not.toHaveProperty("owedEffects");
      }
      expect(await second.findByTenantIdAndExecutionId("acme", "e-cancelled")).not.toHaveProperty(
        "owedEffectReports",
      );
    },
  },
  {
    name: "#1850: a holder that lost the lease puts nothing back after the next one saved the record at rest either",
    run: async ({ first, second }: Instances): Promise<void> => {
      await first.save(running());
      await first.recordOwedEffects("acme", "e1", reportOf([PAYMENT]));
      await second.recordOwedEffects("acme", "e1", reportOf([BOOKING], { token: 2 }));
      await second.save(recordOf("e1", { status: ExecutionHistoryStatus.Paused }));

      expect(await first.recordOwedEffects("acme", "e1", reportOf([PAYMENT]))).toBe(false);
      expect(await owedOf(first)).toBeUndefined();
      expect(await second.recordOwedEffects("acme", "e1", reportOf([BOOKING], { token: 2 }))).toBe(
        true,
      );
      expect(await owedOf(first)).toEqual([BOOKING]);
    },
  },
  {
    name: "#1850: a holder that lost the lease puts nothing back, whether the next one changed the list or emptied it",
    run: async ({ first, second }: Instances): Promise<void> => {
      await first.save(running());
      await first.recordOwedEffects("acme", "e1", reportOf([PAYMENT, BOOKING]));

      expect(await second.recordOwedEffects("acme", "e1", reportOf([BOOKING], { token: 2 }))).toBe(
        true,
      );
      expect(await first.recordOwedEffects("acme", "e1", reportOf([PAYMENT]))).toBe(false);
      expect(await owedOf(first)).toEqual([BOOKING]);

      expect(await second.recordOwedEffects("acme", "e1", reportOf([], { token: 2 }))).toBe(true);
      expect(await first.recordOwedEffects("acme", "e1", reportOf([PAYMENT]))).toBe(false);
      expect(await owedOf(second)).toBeUndefined();
    },
  },
  {
    name: "#1850: two waits of one tree report beside each other, under leases of their own, and one ends without the other's effects",
    run: async ({ first, second }: Instances): Promise<void> => {
      await first.save(running());
      const below = { leaseExecutionId: "child-9", token: 7, waitsFor: "child-2" };

      await Promise.all([
        first.recordOwedEffects("acme", "e1", reportOf([PAYMENT])),
        second.recordOwedEffects("acme", "e1", reportOf([BOOKING], below)),
      ]);
      expect(await owedOf(first)).toHaveLength(2);
      expect(await owedOf(first)).toEqual(expect.arrayContaining([PAYMENT, BOOKING]));

      await first.recordOwedEffects("acme", "e1", reportOf([]));
      expect(await owedOf(second)).toEqual([BOOKING]);
    },
  },
];
