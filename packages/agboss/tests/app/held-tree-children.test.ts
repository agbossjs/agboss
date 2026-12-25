/**
 * #1878: no step of a held tree starts, whoever puts a child of it back in the queue: a process that was started for one child tells of the
 * children it waits for (#1286), and it does not know of the hold.
 */
import { beforeEach, describe, expect } from "vitest";
import { requeuedClaim } from "../../src/app/remote/look-pacing.js";
import {
  ChildExecutionQueueRepository,
  ExecutionLeaseRepository,
  ExecutionRecordStatus,
  HoldReason,
} from "../../src/index.js";
import { testWith } from "../../src/testing/index.js";
import { StatusTrigger, ThreadStatus } from "../../src/turns/index.js";
import { seconds } from "../../src/units/index.js";
import { execute } from "../helpers/flow.js";
import { passLive } from "../helpers/live-time.js";
import { until } from "../helpers/until.js";
import { ends, resetRecovery, seen } from "../infrastructure/fixtures/recovery.workflow.js";
import {
  cureAll,
  deadly,
  DefaultLimitApplication,
  resetDeadly,
  WaitingWorkflowStart,
} from "./fixtures/takeover-limit.workflow.js";

const single = testWith(DefaultLimitApplication, { storage: "listed" });
const TENANT = "default";

beforeEach(() => {
  resetRecovery();
  resetDeadly();
});

describe("#1878: a queued child of a held tree", () => {
  single("starts no step until the lift", async ({ app, clock }) => {
    deadly.steps.add("first");
    await app.ready();
    execute(app, WaitingWorkflowStart, { text: "go" }, { threadId: "t-1" }).catch(() => undefined);
    await until(() => deadly.starts.length === 1, "the child's step");
    const root = seen.leases[0]?.rootExecutionId ?? "";
    const child = seen.leases.at(-1)?.rootExecutionId ?? "";
    await app.resolve(ExecutionLeaseRepository).raiseFrameworkHold(
      { tenantId: TENANT, rootExecutionId: root },
      { reason: HoldReason.TakeoverLimit, heldByBuildId: "build-1" },
      {
        tenantId: TENANT,
        threadId: "t-1",
        toStatus: ThreadStatus.Held,
        trigger: StatusTrigger.Hold,
        reason: HoldReason.TakeoverLimit,
      },
    );
    await passLive(clock, seconds(62));
    const queue = app.resolve(ChildExecutionQueueRepository);
    const row = await queue.findByTenantIdAndExecutionId(TENANT, child);
    if (row === undefined) throw new Error("the child has no row");
    expect(row.status).toBe(ExecutionRecordStatus.Running);

    expect(await requeuedClaim({ queue, clock }, row)).toBe(true);
    await passLive(clock, seconds(62));

    expect(deadly.starts).toEqual(["first"]);
    expect(seen.errors).toEqual([]);

    deadly.steps.clear();
    await app.liftHold({ executionId: root });
    await passLive(clock, seconds(62));
    await ends(2);
    expect(deadly.starts).toEqual(["first", "first"]);
    cureAll();
  });
});
