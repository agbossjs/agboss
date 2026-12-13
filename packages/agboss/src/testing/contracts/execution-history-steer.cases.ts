import { expect } from "vitest";
import {
  ExecutionHistoryStatus,
  ExecutionSteerStatus,
  type ExecutionHistoryRepository,
  type ExecutionSteerEntry,
} from "../../infrastructure/execution-history.repository.js";
import type { ContractCase } from "./define.js";
import type { ContractInstances } from "./instance-context.js";
import { recordOf } from "./execution-history-data.js";

type Instances = ContractInstances<ExecutionHistoryRepository>;

/** The pending entry of directive `steerId`, as `app.steer` writes it. */
const pendingOf = (steerId: string): ExecutionSteerEntry => ({
  steerId,
  status: ExecutionSteerStatus.Pending,
  actor: { id: "ops-lead", orgId: "ops" },
  targetAgent: "research-agent",
  createdAt: "2026-01-05T09:00:01.000Z",
});

/** A settling entry of directive `steerId`, as a consumption or a tree's end writes it. */
const settledOf = (steerId: string, status: ExecutionSteerStatus): ExecutionSteerEntry => ({
  steerId,
  status,
  settledAt: "2026-01-05T09:00:02.000Z",
  ...(status === ExecutionSteerStatus.Consumed
    ? { consumedBy: "research-agent", consumedByExecutionId: "e1" }
    : {}),
});

const steersOf = async (store: ExecutionHistoryRepository, executionId = "e1") =>
  (await store.findByTenantIdAndExecutionId("acme", executionId))?.steers;

/**
 * An execution's operator directives (#1529, `recordSteer`): merged by `steerId` in one atomic step — a
 * settled status never moves again, the recording's actor, target and time kept from whichever write had
 * them —, kept by a `save` and by a payload compaction; none for an unknown record, no row made.
 */
export const HISTORY_STEER_CASES: readonly ContractCase<ExecutionHistoryRepository>[] = [
  {
    name: "#1529: recordSteer appends a pending directive and settles it by its steerId; none for an unknown record or another tenant's, no row made",
    run: async ({ first, second }: Instances): Promise<void> => {
      await first.save(recordOf("e1", { status: ExecutionHistoryStatus.Running }));

      expect(await second.recordSteer("acme", "e1", pendingOf("s-1"))).toBe(true);
      expect(await second.recordSteer("acme", "e1", pendingOf("s-2"))).toBe(true);
      const consumed = settledOf("s-1", ExecutionSteerStatus.Consumed);
      expect(await first.recordSteer("acme", "e1", consumed)).toBe(true);

      expect(await steersOf(second)).toEqual([
        { ...pendingOf("s-1"), ...consumed },
        pendingOf("s-2"),
      ]);
      expect(await second.recordSteer("globex", "e1", pendingOf("s-3"))).toBe(false);
      expect(await second.recordSteer("acme", "missing", pendingOf("s-3"))).toBe(false);
      expect(await first.findByTenantIdAndExecutionId("acme", "missing")).toBeUndefined();
      expect(await steersOf(first)).toHaveLength(2);
    },
  },
  {
    name: "#1529: a settled directive never moves again — a consumption that lands before its recording keeps its status and takes the recording's actor; superseded stays superseded",
    run: async ({ first, second }: Instances): Promise<void> => {
      await first.save(recordOf("e1", { status: ExecutionHistoryStatus.Running }));
      const consumed = settledOf("s-1", ExecutionSteerStatus.Consumed);
      await first.recordSteer("acme", "e1", consumed);

      await second.recordSteer("acme", "e1", pendingOf("s-1"));
      await second.recordSteer("acme", "e1", pendingOf("s-2"));
      await first.recordSteer("acme", "e1", settledOf("s-2", ExecutionSteerStatus.Superseded));
      await second.recordSteer("acme", "e1", settledOf("s-2", ExecutionSteerStatus.Consumed));

      expect(await steersOf(first)).toEqual([
        { ...pendingOf("s-1"), ...consumed },
        { ...pendingOf("s-2"), ...settledOf("s-2", ExecutionSteerStatus.Superseded) },
      ]);
    },
  },
  {
    name: "#1529: the directives are never lost to a save of their execution, in either order, nor to a payload compaction",
    run: async ({ first, second }: Instances): Promise<void> => {
      await first.save(recordOf("e1", { status: ExecutionHistoryStatus.Running }));
      await second.recordSteer("acme", "e1", pendingOf("s-1"));
      await first.save(recordOf("e1", { status: ExecutionHistoryStatus.Paused }));
      await second.recordSteer(
        "acme",
        "e1",
        settledOf("s-1", ExecutionSteerStatus.MissedTargetAgent),
      );
      await first.save(recordOf("e1"));

      const expected = [
        { ...pendingOf("s-1"), ...settledOf("s-1", ExecutionSteerStatus.MissedTargetAgent) },
      ];
      expect(await steersOf(second)).toEqual(expected);
      expect(await first.compactPayloadsBefore(new Date("2027-01-01T00:00:00.000Z"))).toBe(1);
      const compacted = await first.findByTenantIdAndExecutionId("acme", "e1");
      expect(compacted?.payloadCompacted).toBe(true);
      expect(compacted?.steers).toEqual(expected);
      await first.save(recordOf("e2"));
      expect(await steersOf(second, "e2")).toBeUndefined();
    },
  },
];
