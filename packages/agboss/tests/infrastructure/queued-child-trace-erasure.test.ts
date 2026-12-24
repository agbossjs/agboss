/**
 * #1611 — the `tracestate` a queued child's run carries (the launching span's, so its worker continues the
 * trace) lives in the run's own row of `ChildExecutionQueueRepository`, an `ErasureAction.Delete` store: an
 * erasure of its tenant takes the row, the `tracestate` with it, and the audit log (`Keep`) never held it.
 */
import { MemorySaver } from "../../src/langchain-adapter/index.js";
import { describe, expect, it } from "vitest";
import { keysOf } from "../../src/app/erase-scope.js";
import { applicationContextOf } from "../../src/flow/context/application-context.js";
import {
  decodedRun,
  encodedRun,
  type RemoteChildRun,
} from "../../src/flow/runtime/remote/remote-child-run.js";
import { InMemoryChildExecutionQueueRepository } from "../../src/infrastructure/in-memory-child-execution-queue.repository.js";
import { ErasureKind } from "../../src/infrastructure/execution-erasure.js";
import { InMemoryExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { queuedChild } from "../../src/testing/contracts/queued-child.js";
import { storeClockOf } from "../helpers/store-clock.js";

const TRACESTATE = "vendor=opaque-4711";
const context = applicationContextOf({
  name: "erasure-application",
  version: "1.0.0",
  instanceId: "i-1",
  startedAt: new Date(0),
  profiles: ["test"],
});

describe("#1611: the queued child's tracestate is erased with its row", () => {
  it("a tenant's erasure deletes the run, and its tracestate with it; another tenant's row stays", async () => {
    const clock = new VirtualClock();
    const database = new InMemoryDatabase();
    const queue = new InMemoryChildExecutionQueueRepository(clock, context, database);
    const leases = new InMemoryExecutionLeaseRepository(storeClockOf(clock), context, database);
    const { serde } = new MemorySaver();
    const run = {
      thread: "t/child/c",
      threadId: "t",
      input: {},
      initial: {},
      parent: {},
      piiPolicies: [],
      traceContext: {
        traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
        tracestate: TRACESTATE,
      },
    };
    const text = await encodedRun(serde, run as never);
    await queue.saveIfAbsent(queuedChild("c-1", { tenantId: "gone", run: text }));
    await queue.saveIfAbsent(queuedChild("c-2", { tenantId: "kept", run: text }));
    const before = await queue.findByTenantIdAndExecutionId("gone", "c-1");
    expect((await decodedRun(serde, before?.run ?? "")).traceContext?.tracestate).toBe(TRACESTATE);

    const scope = { kind: ErasureKind.Tenant, tenantId: "gone" } as const;
    const done = await queue.eraseData({ scope, keys: () => keysOf({ leases }, scope) });

    expect(done.erased).toStrictEqual({ child_execution_queue: 1, tenant_queue_state: 0 });
    expect(await queue.findByTenantIdAndExecutionId("gone", "c-1")).toBeUndefined();
    expect(await queue.findByTenantIdAndExecutionId("kept", "c-2")).toBeDefined();
  });
});
