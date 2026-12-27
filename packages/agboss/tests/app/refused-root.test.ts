/**
 * #1609, #1615: the durable cancel mark of a refused root. A mark that cannot be written is a warning, because a worker may run the
 * root; an erased tree takes no mark and needs none, because no worker runs it.
 */
import { describe, expect, it, vi } from "vitest";
import {
  isMarkedRefused,
  releasedKeyOf,
  type RefusedRootParts,
} from "../../src/app/refused-root.js";
import { applicationContextOf } from "../../src/flow/context/application-context.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { InMemoryExecutionTreeRepository } from "../../src/infrastructure/execution-tree.repository.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { storeClockOf } from "../helpers/store-clock.js";
import { asFixture } from "../helpers/as-fixture.js";

const ROOT = { tenantId: "default", executionId: "refused-1" };
const TREE = { tenantId: "default", rootExecutionId: "refused-1" };

async function refusedParts() {
  const clock = new VirtualClock(new Date("2026-01-05T09:00:00.000Z"));
  const application = applicationContextOf({
    ...{ name: "refused-application", version: "1.0.0", instanceId: "instance-1" },
    ...{ startedAt: clock.now(), profiles: ["test"] },
  });
  const database = new InMemoryDatabase();
  const leases = new InMemoryExecutionLeaseRepository(storeClockOf(clock), application, database);
  const trees = new InMemoryExecutionTreeRepository(database);
  await leases.claimExecutionId({ ...ROOT, threadId: "thread-1", ownerId: undefined });
  const entries: unknown[][] = [];
  const log = {
    info: vi.fn(),
    warn: (...args: unknown[]) => entries.push(args),
    error: vi.fn(),
  };
  const parts = asFixture<Omit<RefusedRootParts, "rootQueue">>({
    clock,
    cancel: { leases, trees },
    deps: { log },
  });
  return { parts, leases, trees, entries, database };
}

describe("#1609: the cancel mark of a refused root", () => {
  it("is written, and nothing is said", async () => {
    const { parts, leases, trees, entries } = await refusedParts();
    const requestCancel = vi.spyOn(leases, "requestCancel");
    const saved = vi.spyOn(trees, "saveIfAbsentInTree");
    expect(await isMarkedRefused(parts, ROOT)).toBe(true);
    expect(entries).toEqual([]);
    expect(requestCancel).toHaveBeenCalledWith(TREE, undefined);
    expect(saved).toHaveBeenCalledWith(TREE, expect.any(String), {
      requestedAt: "2026-01-05T09:00:00.000Z",
      ownerId: null,
    });
    expect((await leases.markedOf(TREE)).isCancelRequested).toBe(true);
  });

  it("an erased tree needs none: the root is refused for good, with no warning that a worker may run it", async () => {
    const { parts, leases, entries } = await refusedParts();
    await leases.markErased(TREE);
    expect(await isMarkedRefused(parts, ROOT)).toBe(true);
    expect(entries).toEqual([]);
  });

  it("one that cannot be written is a warning: a worker may run the root", async () => {
    const { parts, leases, entries } = await refusedParts();
    leases.requestCancel = () => Promise.reject(new Error("the store is away"));
    expect(await isMarkedRefused(parts, ROOT)).toBe(false);
    expect(entries).toStrictEqual([
      [
        "root-queue.enqueue-unmarked",
        "refused root refused-1 could not be marked cancelled, a worker may run it: Error: the store is away",
        { executionId: "refused-1", tenantId: "default" },
      ],
    ]);
  });

  it("logs key-kept warning when releasing the business key fails after marking refused", async () => {
    const { parts, entries } = await refusedParts();
    await releasedKeyOf(
      {
        ...parts,
        rootQueue: { releaseKey: () => Promise.reject(new Error("key down")) },
      },
      ROOT,
    );
    expect(entries).toStrictEqual([
      [
        "root-queue.key-kept",
        "refused root refused-1 keeps its business key until it runs out: Error: key down",
        { executionId: "refused-1", tenantId: "default" },
      ],
    ]);
  });
});
