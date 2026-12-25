import { InterruptMode } from "../../app/interrupt-types.js";
import { HoldReason } from "../../infrastructure/execution-hold.js";
import { ExecutionRecordStatus } from "../../infrastructure/execution-record-status.js";
import { WakeRefusalKind, WakeRefusalReason } from "../../infrastructure/wake-refusals.js";
import { seconds } from "../../units/index.js";
import { queuedChild } from "./queued-child.js";
import { seedRoot, type SplitQueueEnv } from "./split-queues-helpers.js";

export const refuseRoot = async (stores: SplitQueueEnv["stores"], runId: string): Promise<void> => {
  const version = await stores.leases.wakeVersionOf?.({
    kind: WakeRefusalKind.Root,
    tenantId: "default",
    rowId: runId,
  });
  await stores.leases.refuseWake?.({
    kind: WakeRefusalKind.Root,
    tenantId: "default",
    rowId: runId,
    rootExecutionId: runId,
    application: "contract-test-application",
    version: version ?? "0",
    reason: WakeRefusalReason.Failed,
    wait: { first: seconds(60), most: seconds(60) },
  });
};

export const seedCase2Roots = async ({ stores, clock }: SplitQueueEnv): Promise<void> => {
  const rows = [
    ["r-lr-dc", ExecutionRecordStatus.Running],
    ["r-dr-lc", ExecutionRecordStatus.Running],
    ["r-both", ExecutionRecordStatus.Running],
    ["r-done", ExecutionRecordStatus.Answered],
    ["r-erased", ExecutionRecordStatus.Running],
    ["r-paused", ExecutionRecordStatus.Running],
    ["r-held", ExecutionRecordStatus.Running],
    ["r-refused", ExecutionRecordStatus.Running],
    ["r-retired", ExecutionRecordStatus.Running],
    ["r-mirrored", ExecutionRecordStatus.Running],
  ] as const;
  for (const [id, status] of rows) {
    await seedRoot(stores, { runId: id, status });
    await stores.childQueue.saveIfAbsent(
      queuedChild(`c-${id}`, { tenantId: "default", rootExecutionId: id, queuedAt: clock.now() }),
    );
    await stores.childQueue.claimFirstByStatusQueuedOrderByDepthDesc();
  }
  await stores.leases.markErased({ tenantId: "default", rootExecutionId: "r-erased" });
  await stores.leases.requestPause(
    { tenantId: "default", rootExecutionId: "r-paused" },
    { mode: InterruptMode.Immediate, reason: "op" },
  );
  await stores.leases.raiseFrameworkHold(
    { tenantId: "default", rootExecutionId: "r-held" },
    { reason: HoldReason.CheckpointUnreadable, heldByBuildId: "b1" },
  );
};
