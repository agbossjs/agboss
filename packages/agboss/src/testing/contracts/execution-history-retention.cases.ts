import { expect } from "vitest";
import {
  ExecutionHistoryStatus,
  type ExecutionHistoryRecord,
  type ExecutionHistoryRepository,
} from "../../infrastructure/execution-history.repository.js";
import { storeDescriptorOf } from "../../infrastructure/store-descriptor.js";
import type { ContractCase } from "./define.js";
import type { ContractInstances } from "./instance-context.js";
import { childOf } from "./execution-history-calls-data.js";
import { idsOf, recordOf } from "./execution-history-data.js";

type Instances = ContractInstances<ExecutionHistoryRepository>;

/** The application's cutoff of these cases, and the later one of a workflow that keeps its history shorter. */
const GENERAL = new Date("2026-01-05T06:00:00.000Z");
const SHORTER = new Date("2026-01-05T10:00:00.000Z");
/** The end of a record: before both cutoffs, between them, after both. */
const BEFORE_BOTH = "2026-01-05T05:00:00.000Z";
const BETWEEN = "2026-01-05T09:00:05.000Z";
const AFTER_BOTH = "2026-01-05T12:00:00.000Z";

const REFUND = "refund-workflow";

/** A record of `workflow`. */
const ofWorkflow = (
  executionId: string,
  name: string,
  fields: Partial<ExecutionHistoryRecord> = {},
): ExecutionHistoryRecord =>
  recordOf(executionId, {
    workflow: { name, version: "1.0.0", startedVersion: "1.0.0", configHash: "c0ffee" },
    ...fields,
  });

/** What is left of the tenant's thread. */
const leftIn = async (store: ExecutionHistoryRepository, tenantId = "acme"): Promise<string[]> =>
  idsOf(await store.findAllByTenantIdAndThreadId(tenantId, "thread-1")).toSorted();

/**
 * The sweep with a cutoff per workflow (`@Workflow({ historyTtl })` shorter than
 * `retention.executionRecords`, #1318): a store that ignores the second argument, or does not say in its
 * `static store` that it reads it, fails here — it would keep personal data past the time the workflow declares.
 */
export const HISTORY_RETENTION_CASES: readonly ContractCase<ExecutionHistoryRepository>[] = [
  {
    name: "the store's class declares sweepsByWorkflow: true in its static store",
    run: async ({ first }: Instances): Promise<void> => {
      expect(storeDescriptorOf(first.constructor).sweepsByWorkflow).toBe(true);
    },
  },
  {
    name: "a workflow's own cutoff removes its ended records sooner, every tenant's; the other workflows keep the general cutoff",
    run: async ({ first, second }: Instances): Promise<void> => {
      await first.save(ofWorkflow("r1", REFUND, { endedAt: BEFORE_BOTH }));
      await first.save(ofWorkflow("r2", REFUND, { endedAt: BETWEEN }));
      await first.save(ofWorkflow("r2", REFUND, { endedAt: BETWEEN, tenantId: "globex" }));
      await first.save(ofWorkflow("r3", REFUND, { endedAt: AFTER_BOTH }));
      await first.save(recordOf("d1", { endedAt: BEFORE_BOTH }));
      await first.save(recordOf("d2", { endedAt: BETWEEN }));

      const removed = await second.deleteExpired(GENERAL, new Map([[REFUND, SHORTER]]));

      expect(removed).toBe(4);
      expect(await leftIn(first)).toEqual(["d2", "r3"]);
      expect(await leftIn(first, "globex")).toEqual([]);
    },
  },
  {
    name: "each workflow has its own cutoff, and a record that ended exactly at it stays",
    run: async ({ first, second }: Instances): Promise<void> => {
      await first.save(ofWorkflow("r1", REFUND, { endedAt: SHORTER.toISOString() }));
      await first.save(ofWorkflow("p1", "payout-workflow", { endedAt: SHORTER.toISOString() }));

      const removed = await second.deleteExpired(
        GENERAL,
        new Map([
          [REFUND, SHORTER],
          ["payout-workflow", new Date(SHORTER.getTime() + 1)],
        ]),
      );

      expect(removed).toBe(1);
      expect(await leftIn(first)).toEqual(["r1"]);
    },
  },
  {
    name: "a workflow's cutoff never removes a record still paused or running",
    run: async ({ first, second }: Instances): Promise<void> => {
      await first.save(ofWorkflow("r1", REFUND, { status: ExecutionHistoryStatus.Paused }));
      await first.save(ofWorkflow("r2", REFUND, { status: ExecutionHistoryStatus.Running }));

      expect(await second.deleteExpired(GENERAL, new Map([[REFUND, SHORTER]]))).toBe(0);
      expect(await leftIn(first)).toEqual(["r1", "r2"]);
    },
  },
  {
    name: "a workflow's cutoff only shortens: one older than the general cutoff keeps nothing longer",
    run: async ({ first, second }: Instances): Promise<void> => {
      await first.save(ofWorkflow("r1", REFUND, { endedAt: BETWEEN }));

      expect(await second.deleteExpired(SHORTER, new Map([[REFUND, GENERAL]]))).toBe(1);
      expect(await leftIn(first)).toEqual([]);
    },
  },
  {
    name: "a child's records lie in its root's record: they go, and stay, by the root's workflow",
    run: async ({ first, second }: Instances): Promise<void> => {
      const child = childOf("a child's words");
      await first.save(ofWorkflow("r1", REFUND, { endedAt: BETWEEN, children: [child] }));
      await first.save(recordOf("d1", { endedAt: BETWEEN, children: [child] }));

      await second.deleteExpired(
        GENERAL,
        new Map([
          [REFUND, SHORTER],
          [child.workflow.name, SHORTER],
        ]),
      );

      expect(await leftIn(first)).toEqual(["d1"]);
      expect((await first.findByTenantIdAndExecutionId("acme", "d1"))?.children).toHaveLength(1);
    },
  },
  {
    name: "a workflow name is matched whole and as it is written",
    run: async ({ first, second }: Instances): Promise<void> => {
      for (const [id, name] of [
        ["r1", "refund-workflow-v2"],
        ["r2", "Refund-workflow"],
        ["r3", "refund%"],
      ] as const)
        await first.save(ofWorkflow(id, name, { endedAt: BETWEEN }));

      await second.deleteExpired(
        GENERAL,
        new Map([
          [REFUND, SHORTER],
          ["refund_workflow", SHORTER],
          ["%", SHORTER],
        ]),
      );

      expect(await leftIn(first)).toEqual(["r1", "r2", "r3"]);
    },
  },
];
