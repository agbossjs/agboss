/**
 * A take of a lease whose tree was erased: a worker that read its work before the mark and asks for the lease after it gets
 * none, by the root's lease and by a child's that never had one, and what the store gave it is given back.
 */
import { NO_LOSS } from "../../src/testing/contracts/lease-taker.js";
import { TEST_TAKE } from "../helpers/lease-take.js";
import { describe, expect, it, vi } from "vitest";
import { executionLeasesOf } from "../../src/app/execution-leases.js";
import { applicationContextOf } from "../../src/flow/context/application-context.js";
import { ExecutionError } from "../../src/index.js";
import { InMemoryExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { LeaseGate } from "../../src/testing/leases.js";
import { seconds } from "../../src/units/index.js";
import { storeClockOf } from "../helpers/store-clock.js";

const ROOT = { tenantId: "acme", rootExecutionId: "root" };
const CHILD = { tenantId: "acme", rootExecutionId: "root/child" };

/** Two instances over one database, a root and a child claimed in it, neither with a lease yet. */
async function world() {
  const clock = new VirtualClock();
  const database = new InMemoryDatabase();
  const storeOf = (instanceId: string) =>
    new InMemoryExecutionLeaseRepository(
      storeClockOf(clock),
      applicationContextOf({
        ...{ name: "erased-take-application", version: "1.0.0", instanceId },
        ...{ startedAt: clock.now(), profiles: ["test"] },
      }),
      database,
    );
  const [store, other] = [storeOf("instance-1"), storeOf("instance-2")];
  for (const executionId of ["root", "root/child"])
    await store.claimExecutionId({ tenantId: "acme", executionId, rootExecutionId: "root" });
  const gate = new LeaseGate();
  gate.close();
  const leases = executionLeasesOf(store, gate.clockOf(clock), NO_LOSS);
  const erase = () => store.markErased({ ...ROOT, ownerId: undefined, threadId: undefined });
  return { clock, store, other, leases, erase };
}

describe.each([
  ["the root's lease", ROOT],
  ["the lease of a child that never had one", CHILD],
])("a take after the tree's mark: %s", (_what, tree) => {
  it("gives none, and leaves none held", async () => {
    const { leases, other, erase } = await world();
    await erase();

    expect(await leases.tryHold(tree, TEST_TAKE)).toBeUndefined();

    expect(await other.acquire(tree.tenantId, tree.rootExecutionId, seconds(30))).toBeDefined();
  });

  it("ends a wait for it as erased", async () => {
    const { leases, erase } = await world();
    await erase();

    await expect(leases.hold(tree, undefined, TEST_TAKE)).rejects.toBeInstanceOf(
      ExecutionError.Erased,
    );
  });

  it("ends a wait for it as erased while another instance holds it", async () => {
    const { leases, other, erase } = await world();
    await other.acquire(tree.tenantId, tree.rootExecutionId, seconds(30));
    await erase();

    await expect(leases.hold(tree, undefined, TEST_TAKE)).rejects.toBeInstanceOf(
      ExecutionError.Erased,
    );
  });

  it("rejects when the mark cannot be read, and leaves the lease free", async () => {
    const { leases, store, other } = await world();
    vi.spyOn(store, "treeGoneOf").mockRejectedValueOnce(new Error("the lease store is down"));

    await expect(leases.tryHold(tree, TEST_TAKE)).rejects.toThrow("the lease store is down");

    expect(await other.acquire(tree.tenantId, tree.rootExecutionId, seconds(30))).toBeDefined();
  });
});

it("a mark set after its read leaves the taker one lease from its request, never from the answer", async () => {
  const { clock, store, leases, erase } = await world();
  const sentAt = clock.now().getTime();
  const read = store.treeGoneOf.bind(store);
  vi.spyOn(store, "treeGoneOf").mockImplementationOnce(async (execution) => {
    const gone = await read(execution);
    await erase();
    await clock.advance(seconds(4));
    return gone;
  });

  const lease = await leases.tryHold(ROOT, TEST_TAKE);

  expect(lease?.trustedUntil).toBe(sentAt + seconds(29));
});

it("a tree held elsewhere is not free, whether its mark can be read or not", async () => {
  const { leases, store, other } = await world();
  await other.acquire(ROOT.tenantId, ROOT.rootExecutionId, seconds(30));
  vi.spyOn(store, "treeGoneOf").mockRejectedValueOnce(new Error("the lease store is down"));

  expect(await leases.tryHold(ROOT, TEST_TAKE)).toBeUndefined();
  expect(await leases.tryHold(ROOT, TEST_TAKE)).toBeUndefined();
});

it("#1850: a take after a lost holder whose mark cannot be read keeps the loss for the next take", async () => {
  const { clock, leases, store, other } = await world();
  await other.acquire(ROOT.tenantId, ROOT.rootExecutionId, seconds(30));
  await clock.advance(seconds(31));
  vi.spyOn(store, "treeGoneOf").mockRejectedValueOnce(new Error("the lease store is down"));
  const onLost = vi.fn(() => Promise.resolve());
  const take = { ...TEST_TAKE, onLost };

  await expect(leases.tryHold(ROOT, take)).rejects.toThrow("the lease store is down");
  expect(onLost).not.toHaveBeenCalled();
  await clock.advance(seconds(31));

  expect(await leases.tryHold(ROOT, take)).toBeDefined();
  expect(onLost).toHaveBeenCalledOnce();
});
