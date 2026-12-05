/**
 * #1471 (#1453 decision 116) — `cancelErasure` on the lease stores: only a request in phase 1 (`Blocked`) is
 * called off, atomically, releasing its block; phase 2 and a completed request are refused; a cancelled one is
 * not an unfinished job, its runner's later writes are refused, and a new request for the selector opens a new job.
 */
import { describe, expect, it } from "vitest";
import { ErasureInProgressError } from "../../src/core/erasure-errors.js";
import { applicationContextOf } from "../../src/flow/context/application-context.js";
import {
  ErasureKind,
  ErasureStatus,
  type ErasureScope,
} from "../../src/infrastructure/execution-erasure.js";
import {
  InMemoryExecutionLeaseRepository,
  type ExecutionLeaseRepository,
} from "../../src/infrastructure/execution-lease.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { SqliteExecutionLeaseRepository } from "../../src/infrastructure/sqlite/sqlite-execution-lease.repository.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { seconds } from "../../src/units/index.js";
import { storeClockOf } from "../helpers/store-clock.js";
import { connectionTo, temporarySqlitePath } from "./contracts/store-kinds.js";

const context = () =>
  applicationContextOf({
    name: "erasure-application",
    version: "1.0.0",
    instanceId: "instance-1",
    startedAt: new Date(0),
    profiles: ["test"],
  });

const make = {
  "in memory": (): ExecutionLeaseRepository =>
    new InMemoryExecutionLeaseRepository(
      storeClockOf(new VirtualClock()),
      context(),
      new InMemoryDatabase(),
    ),
  SQLite: (): ExecutionLeaseRepository =>
    new SqliteExecutionLeaseRepository(
      connectionTo(temporarySqlitePath()),
      storeClockOf(new VirtualClock()),
      context(),
    ),
};

const owner: ErasureScope = { kind: ErasureKind.Owner, tenantId: "default", ownerId: "u1" };
const start = { executionId: "e1", tenantId: "default", ownerId: "u1", threadId: "t1" };

describe.each(Object.entries(make))("#1471: cancelErasure on the %s lease store", (_n, build) => {
  it("calls off a blocked request, releases its block and opens a new job for the selector next time", async () => {
    const leases = build();
    const job = await leases.openErasure({ jobId: "j1", selector: owner, options: "{}" });
    await expect(leases.claimExecutionId(start)).rejects.toBeInstanceOf(ErasureInProgressError);

    const outcome = await leases.cancelErasure(job.jobId);
    expect(outcome.kind).toBe("cancelled");
    expect((await leases.erasureJobOf("j1"))?.status).toBe(ErasureStatus.Cancelled);
    expect(await leases.unfinishedErasures(10)).toStrictEqual([]);
    expect(await leases.claimExecutionId(start)).toBe(true);

    const again = await leases.openErasure({ jobId: "j2", selector: owner, options: "{}" });
    expect(again.jobId).toBe("j2");
  });

  it("is idempotent for a cancelled request and says unknown for an id nobody opened", async () => {
    const leases = build();
    await leases.openErasure({ jobId: "j1", selector: owner, options: "{}" });
    await leases.cancelErasure("j1");
    expect((await leases.cancelErasure("j1")).kind).toBe("cancelled");
    expect(await leases.cancelErasure("nobody")).toStrictEqual({ kind: "unknown" });
  });

  it("refuses a request in phase 2 and a completed one, and leaves their block", async () => {
    const leases = build();
    const job = await leases.openErasure({ jobId: "j1", selector: owner, options: "{}" });
    const taken = await leases.claimErasure(job.jobId, seconds(60));
    if (taken === undefined) throw new Error("the job is claimed");
    expect(
      await leases.saveErasureState(
        taken,
        { status: ErasureStatus.Erasing, state: "{}" },
        seconds(60),
      ),
    ).toBe(true);
    expect(await leases.cancelErasure("j1")).toStrictEqual({
      kind: "refused",
      status: ErasureStatus.Erasing,
    });
    await expect(leases.claimExecutionId(start)).rejects.toBeInstanceOf(ErasureInProgressError);
    expect(await leases.finishErasure(taken, "{}")).toBe(true);
    expect(await leases.cancelErasure("j1")).toStrictEqual({
      kind: "refused",
      status: ErasureStatus.Completed,
    });
  });

  it("refuses the runner's next save and finish once the request is cancelled", async () => {
    const leases = build();
    const job = await leases.openErasure({ jobId: "j1", selector: owner, options: "{}" });
    const taken = await leases.claimErasure(job.jobId, seconds(60));
    if (taken === undefined) throw new Error("the job is claimed");
    await leases.cancelErasure("j1");
    expect(
      await leases.saveErasureState(
        taken,
        { status: ErasureStatus.Erasing, state: "{}" },
        seconds(60),
      ),
    ).toBe(false);
    expect(await leases.finishErasure(taken, "{}")).toBe(false);
    expect(await leases.claimErasure("j1", seconds(60))).toBeUndefined();
    expect((await leases.erasureJobOf("j1"))?.status).toBe(ErasureStatus.Cancelled);
  });
});
