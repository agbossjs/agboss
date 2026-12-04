/**
 * #1458 AC5, AC9: the commands over the held executions, each choice of them: the limit's bounds, the selection
 * (one execution, one thread, a reason, a build, a tenant or all), a page and its cursor, what a held execution
 * shows, a dry run, a lift that finds the tree no longer held, a cancel's options and a failure's code.
 */
import { describe, expect, it } from "vitest";
import { AGBossError } from "../../src/core/errors.js";
import { cancelHeldIn, liftHeldIn } from "../../src/app/hold-changes.js";
import { listHeldIn, type HoldSurface } from "../../src/app/hold-commands.js";
import { HeldChangeOutcome } from "../../src/app/hold-types.js";
import { StoreClock, StoreTimeSource } from "../../src/infrastructure/clock.js";
import { HoldReason } from "../../src/infrastructure/execution-hold.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { InMemoryPausedExecutionRepository } from "../../src/infrastructure/in-memory-paused-execution.repository.js";
import { applicationOn } from "../infrastructure/contracts/store-kinds.js";

const T0 = new Date("2026-01-05T09:00:00.000Z").getTime();
const clock = { at: T0, now: () => new Date(clock.at) };
const tree = (root: string, tenantId = "default") => ({ tenantId, rootExecutionId: root });

interface Records {
  readonly threadOf: (root: string) => string | undefined;
  readonly turnsOf: (thread: string) => readonly { readonly runId: string | null }[];
}

function surfaceOf(records: Records) {
  const leases = new InMemoryExecutionLeaseRepository(
    new StoreClock(StoreTimeSource.Test, clock),
    applicationOn(":memory:"),
    new InMemoryDatabase(),
  );
  const surface: HoldSurface = {
    leases,
    pauses: new InMemoryPausedExecutionRepository(),
    records: {
      findByTenantIdAndRunId: (_tenant, root) => {
        const threadId = records.threadOf(root);
        return Promise.resolve(threadId === undefined ? undefined : ({ threadId } as never));
      },
      lastTurns: (_tenant, thread) => Promise.resolve(records.turnsOf(thread) as never),
    },
    clock,
  };
  return { surface, leases };
}

const plain: Records = { threadOf: (root) => `thread-of-${root}`, turnsOf: () => [] };

describe("#1458: the limit of a call", () => {
  it.each([0, -1, 1.5, 1001, Number.NaN])(
    "%s is refused with the call's own words",
    async (limit) => {
      const { surface } = surfaceOf(plain);

      await expect(listHeldIn(surface, { limit })).rejects.toThrow(
        "limit is a whole number from 1 to 1000",
      );
      await expect(listHeldIn(surface, { limit })).rejects.toBeInstanceOf(AGBossError);
    },
  );

  it.each([1, 1000])("%s is accepted", async (limit) => {
    const { surface } = surfaceOf(plain);

    expect(await listHeldIn(surface, { limit })).toEqual({ items: [] });
  });
});

describe("#1458: what a held execution shows and how the list selects", () => {
  it("shows the reason, the build, when it was held, whether a lift began and its thread; leaves out what it has not", async () => {
    clock.at = T0;
    const { surface, leases } = surfaceOf({
      threadOf: (root) => (root === "run-b" ? undefined : "thread-a"),
      turnsOf: () => [],
    });
    await leases.raiseFrameworkHold(tree("run-a"), {
      reason: HoldReason.CheckpointUnreadable,
      heldByBuildId: "b1",
    });
    await leases.raiseFrameworkHold(tree("run-b"), { reason: HoldReason.RequiredInputMissing });
    clock.at = T0 + 5_000;
    await leases.latchHoldLift(tree("run-a"));

    const { items } = await listHeldIn(surface);

    expect(items).toEqual([
      {
        executionId: "run-a",
        tenantId: "default",
        threadId: "thread-a",
        reason: HoldReason.CheckpointUnreadable,
        heldByBuildId: "b1",
        heldAt: new Date(T0),
        liftAt: new Date(T0 + 5_000),
        holdEpoch: 1,
      },
      {
        executionId: "run-b",
        tenantId: "default",
        reason: HoldReason.RequiredInputMissing,
        heldAt: new Date(T0),
        holdEpoch: 1,
      },
    ]);
  });

  it("selects one execution, one thread's held roots, a reason, a build and a tenant or all tenants; a page continues from its cursor", async () => {
    clock.at = T0;
    const { surface, leases } = surfaceOf({
      threadOf: (root) => `thread-of-${root}`,
      turnsOf: (thread) => [
        { runId: "run-a" },
        { runId: null },
        { runId: "run-a" },
        { runId: "run-c" },
        { runId: thread === "t" ? "run-zz" : null },
      ],
    });
    await leases.raiseFrameworkHold(tree("run-a"), {
      reason: HoldReason.CheckpointUnreadable,
      heldByBuildId: "b1",
    });
    await leases.raiseFrameworkHold(tree("run-b"), {
      reason: HoldReason.RequiredInputMissing,
      heldByBuildId: "b2",
    });
    await leases.raiseFrameworkHold(tree("run-c", "acme"), {
      reason: HoldReason.CheckpointUnreadable,
      heldByBuildId: "b1",
    });
    const ids = async (query: Parameters<typeof listHeldIn>[1]) =>
      (await listHeldIn(surface, query)).items.map((one) => `${one.tenantId}/${one.executionId}`);

    expect(await ids({ executionId: "run-b" })).toEqual(["default/run-b"]);
    expect(await ids({ executionId: "run-nothing" })).toEqual([]);
    expect(await ids({ executionId: "run-c" })).toEqual([]);
    expect(await ids({ executionId: "run-c", tenantId: "acme" })).toEqual(["acme/run-c"]);
    expect(await ids({ threadId: "t" })).toEqual(["default/run-a"]);
    expect(await ids({})).toEqual(["default/run-a", "default/run-b"]);
    expect(await ids({ allTenants: true })).toEqual([
      "acme/run-c",
      "default/run-a",
      "default/run-b",
    ]);
    expect(await ids({ tenantId: "acme" })).toEqual(["acme/run-c"]);
    expect(await ids({ reason: HoldReason.RequiredInputMissing })).toEqual(["default/run-b"]);
    expect(await ids({ heldByBuildId: "b1", allTenants: true })).toEqual([
      "acme/run-c",
      "default/run-a",
    ]);
    // an execution named with all tenants filters the listing of every tenant; a thread needs one tenant
    await expect(listHeldIn(surface, { threadId: "t", allTenants: true })).rejects.toThrow(
      "within one tenant",
    );
    expect(await ids({ executionId: "run-c", allTenants: true })).toEqual(["acme/run-c"]);

    const first = await listHeldIn(surface, { limit: 1, allTenants: true });
    expect(first.items.map((one) => one.executionId)).toEqual(["run-c"]);
    expect(first.nextCursor).toBeDefined();
    const second = await listHeldIn(surface, {
      limit: 1,
      allTenants: true,
      cursor: first.nextCursor,
    });
    expect(second.items.map((one) => one.executionId)).toEqual(["run-a"]);
    const last = await listHeldIn(surface, {
      limit: 5,
      allTenants: true,
      cursor: second.nextCursor,
    });
    expect(last.items.map((one) => one.executionId)).toEqual(["run-b"]);
    expect(last.nextCursor).toBeUndefined();
  });
});

describe("#1458: the bulk commands, each branch", () => {
  it("a dry run lists what would change and changes nothing; matched, changed and hasMore count the page", async () => {
    clock.at = T0;
    const { surface, leases } = surfaceOf(plain);
    for (const root of ["run-a", "run-b", "run-c"])
      await leases.raiseFrameworkHold(tree(root), { reason: HoldReason.CheckpointUnreadable });

    const dry = await liftHeldIn(surface, { dryRun: true, limit: 2 });

    expect(dry).toMatchObject({ dryRun: true, matched: 2, changed: 2, hasMore: true });
    expect(dry.items.map((one) => one.outcome)).toEqual([
      HeldChangeOutcome.Would,
      HeldChangeOutcome.Would,
    ]);
    expect(dry.items[0]).toEqual({
      executionId: "run-a",
      tenantId: "default",
      threadId: "thread-of-run-a",
      outcome: HeldChangeOutcome.Would,
    });
    expect((await leases.pauseOf(tree("run-a"))).hold).toBeDefined();
    const cancelled = await cancelHeldIn(surface, { dryRun: true }, () =>
      Promise.reject(new Error("never")),
    );
    expect(cancelled).toMatchObject({ dryRun: true, matched: 3, changed: 3, hasMore: false });
  });

  it("a lift clears the holds and counts them; a tree no longer held is Gone and not counted; the thread rests Paused", async () => {
    clock.at = T0;
    const { surface, leases } = surfaceOf(plain);
    await leases.raiseFrameworkHold(tree("run-a"), { reason: HoldReason.CheckpointUnreadable });
    const racing = {
      ...surface,
      leases: Object.assign(Object.create(leases) as typeof leases, {
        latchHoldLift: async (target: ReturnType<typeof tree>) => {
          await leases.clearFrameworkHold(target);
          return leases.latchHoldLift(target);
        },
      }),
    };

    const gone = await liftHeldIn(racing, {});
    expect(gone).toMatchObject({ dryRun: false, matched: 1, changed: 0, hasMore: false });
    expect(gone.items[0]?.outcome).toBe(HeldChangeOutcome.Gone);

    await leases.raiseFrameworkHold(tree("run-a"), { reason: HoldReason.CheckpointUnreadable });
    await leases.raiseFrameworkHold(tree("run-b"), { reason: HoldReason.CheckpointUnreadable });
    const lifted = await liftHeldIn(surface, { ownerId: "ops", operatorReason: "rolled back" });
    expect(lifted).toMatchObject({ matched: 2, changed: 2 });
    expect(lifted.items.map((one) => one.outcome)).toEqual([
      HeldChangeOutcome.Lifted,
      HeldChangeOutcome.Lifted,
    ]);
    expect((await leases.pauseOf(tree("run-a"))).hold).toBeUndefined();
  });

  it("a cancel passes the tenant, the owner and the reason to app.cancel; a tree with no record is Gone; a failure reports the error's code, or unknown", async () => {
    clock.at = T0;
    const { surface, leases } = surfaceOf({
      threadOf: (root) => (root === "run-nothread" ? undefined : `thread-of-${root}`),
      turnsOf: () => [],
    });
    for (const root of ["run-a", "run-b", "run-c", "run-nothread"])
      await leases.raiseFrameworkHold(tree(root), { reason: HoldReason.CheckpointUnreadable });
    class Blocked extends AGBossError {
      static override readonly code = "execution.hold-undo-blocked";
    }
    const calls: unknown[] = [];

    const out = await cancelHeldIn(
      surface,
      { ownerId: "ops", operatorReason: "stuck" },
      (thread, options) => {
        calls.push([thread, options]);
        if (thread === "thread-of-run-b") return Promise.reject(new Blocked("blocked"));
        if (thread === "thread-of-run-c") return Promise.reject(new Error("boom"));
        return Promise.resolve(undefined);
      },
    );

    expect(out.items.map((one) => [one.executionId, one.outcome, one.code])).toEqual([
      ["run-a", HeldChangeOutcome.Cancelled, undefined],
      ["run-b", HeldChangeOutcome.Failed, "execution.hold-undo-blocked"],
      ["run-c", HeldChangeOutcome.Failed, "unknown"],
      ["run-nothread", HeldChangeOutcome.Gone, undefined],
    ]);
    expect(out).toMatchObject({ matched: 4, changed: 1 });
    expect(calls[0]).toEqual([
      "thread-of-run-a",
      { tenantId: "default", ownerId: "ops", reason: "stuck" },
    ]);

    const plainCancel: unknown[] = [];
    await cancelHeldIn(
      surface,
      { reason: HoldReason.CheckpointUnreadable, executionId: "run-a" },
      (thread, options) => {
        plainCancel.push([thread, options]);
        return Promise.resolve(undefined);
      },
    );
    expect(plainCancel).toEqual([["thread-of-run-a", { tenantId: "default" }]]);
  });
});
