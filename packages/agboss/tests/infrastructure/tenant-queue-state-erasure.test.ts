/**
 * #1616 AC4 (ADR-0037): the virtual time a fair claim charges a tenant (`tenant_queue_state`) is keyed by the tenant alone — an
 * erasure of the tenant deletes it, one of an owner or a thread leaves it, and the next claim finds the tenant level again.
 * Both queues' executors delete it; on the in-memory and the SQLite store.
 */
import { describe, expect, it } from "vitest";
import { keysOf } from "../../src/app/erase-scope.js";
import { applicationContextOf } from "../../src/flow/context/application-context.js";
import {
  ErasureKind,
  type ErasableStore,
  type ErasureScope,
} from "../../src/infrastructure/execution-erasure.js";
import {
  InMemoryExecutionLeaseRepository,
  type ExecutionLeaseRepository,
} from "../../src/infrastructure/execution-lease.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryRootExecutionQueueRepository } from "../../src/infrastructure/in-memory-root-execution-queue.repository.js";
import type { RootExecutionQueueRepository } from "../../src/infrastructure/root-execution-queue.repository.js";
import { SqliteExecutionLeaseRepository } from "../../src/infrastructure/sqlite/sqlite-execution-lease.repository.js";
import { SqliteRootExecutionQueueRepository } from "../../src/infrastructure/sqlite/sqlite-root-execution-queue.repository.js";
import { QueueBalancingStrategy } from "../../src/models/policies/rate-limit-policy.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { queuedRoot } from "../../src/testing/contracts/queued-root.js";
import { storeClockOf } from "../helpers/store-clock.js";
import { applicationOn, connectionTo, temporarySqlitePath } from "./contracts/store-kinds.js";

interface Stack {
  readonly leases: ExecutionLeaseRepository;
  readonly queue: RootExecutionQueueRepository & ErasableStore;
}

const context = applicationContextOf({
  name: "tenant-queue-state-erasure",
  version: "1.0.0",
  instanceId: "i-1",
  startedAt: new Date(0),
  profiles: ["test"],
});

function inMemoryStack(): Stack {
  const clock = new VirtualClock();
  const database = new InMemoryDatabase();
  return {
    leases: new InMemoryExecutionLeaseRepository(storeClockOf(clock), context, database),
    queue: new InMemoryRootExecutionQueueRepository(clock, context, database),
  };
}

function sqliteStack(): Stack {
  const clock = new VirtualClock();
  const path = temporarySqlitePath();
  const connection = connectionTo(path);
  return {
    leases: new SqliteExecutionLeaseRepository(
      connection,
      storeClockOf(clock),
      applicationOn(path),
    ),
    queue: new SqliteRootExecutionQueueRepository(connection, clock, applicationOn(path)),
  };
}

const fairness = { strategy: QueueBalancingStrategy.TenantRoundRobin };
const at = (seconds: number): Date => new Date(Date.UTC(2026, 0, 5, 9, 0, seconds));

async function queued(stack: Stack, tenantId: string, id: string, seconds: number): Promise<void> {
  await stack.leases.claimExecutionId({
    executionId: id,
    tenantId,
    ownerId: "o-1",
    threadId: `thread-${id}`,
  });
  await stack.queue.enqueue(
    queuedRoot(id, { tenantId, ownerId: "o-1", threadId: `thread-${id}`, queuedAt: at(seconds) }),
  );
}

const erasedBy = (stack: Stack, scope: ErasureScope) =>
  stack.queue.eraseData({ scope, keys: () => keysOf({ leases: stack.leases }, scope) });

describe.each([
  ["in-memory", inMemoryStack],
  ["SQLite", sqliteStack],
] as const)("#1616 AC4: the tenants' virtual time under an erasure (%s)", (_name, make) => {
  /** `a` and `b` each claimed once under round-robin: both have a virtual time; `a` has one more root queued. */
  async function charged(): Promise<Stack> {
    const stack = make();
    await queued(stack, "a", "a-1", 0);
    await queued(stack, "b", "b-1", 1);
    await queued(stack, "a", "a-2", 2);
    expect((await stack.queue.claimNextQueued(undefined, undefined, fairness))?.executionId).toBe(
      "a-1",
    );
    expect((await stack.queue.claimNextQueued(undefined, undefined, fairness))?.executionId).toBe(
      "b-1",
    );
    return stack;
  }

  it("a tenant's erasure deletes its virtual time, and no other tenant's: it is level again at its next root", async () => {
    const stack = await charged();

    const done = await erasedBy(stack, { kind: ErasureKind.Tenant, tenantId: "a" });

    expect(done.erased).toMatchObject({ tenant_queue_state: 1 });
    expect(done.notSelected).toStrictEqual([]);
    // `a` was one claim ahead of nothing: with its time kept, `b`'s root would go first; erased, the longer waiting goes first
    await queued(stack, "a", "a-9", 3);
    await queued(stack, "c", "c-1", 4);
    expect((await stack.queue.claimNextQueued(undefined, undefined, fairness))?.executionId).toBe(
      "a-9",
    );
  });

  it("an owner's erasure leaves the virtual time: the tenant is still one claim ahead", async () => {
    const stack = await charged();

    const done = await erasedBy(stack, { kind: ErasureKind.Owner, tenantId: "a", ownerId: "o-1" });

    expect(done.notSelected).toStrictEqual(["tenant_queue_state"]);
    await queued(stack, "a", "a-9", 3);
    await queued(stack, "c", "c-1", 4);
    // `a` was served once, `c` never: `c` goes first although `a-9` waits longer
    expect((await stack.queue.claimNextQueued(undefined, undefined, fairness))?.executionId).toBe(
      "c-1",
    );
  });
});
