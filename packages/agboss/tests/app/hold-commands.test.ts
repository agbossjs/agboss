/**
 * #1458 AC5, AC9: the commands over the held executions, each choice of them: the limit's bounds, the selection
 * (one execution, one thread, a reason, a build, a tenant or all), a page and its cursor, what a held execution
 * shows, a dry run, a lift that finds the tree no longer held, a cancel's options and a failure's code.
 */
import { keepUnknownEffects } from "../../src/flow/runtime/compensation/unknown-effects.js";
import { describe, expect, it } from "vitest";
import { AGBossError } from "../../src/core/errors.js";
import { cancelHeldIn, liftedTree, liftHeldIn } from "../../src/app/hold-changes.js";
import { PauseStatus } from "../../src/infrastructure/pause-record.js";
import { StatusTrigger, ThreadStatus } from "../../src/turns/index.js";
import {
  HoldLiftRefused,
  listHeldIn,
  type HoldSurface,
  type LiftBuild,
} from "../../src/app/hold-commands.js";
import { HeldChangeOutcome } from "../../src/app/hold-types.js";
import { StoreClock, StoreTimeSource } from "../../src/infrastructure/clock.js";
import { HoldReason } from "../../src/infrastructure/execution-hold.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { InMemoryExecutionTreeRepository } from "../../src/infrastructure/execution-tree.repository.js";
import { InMemoryPausedExecutionRepository } from "../../src/infrastructure/in-memory-paused-execution.repository.js";
import { applicationOn } from "../infrastructure/contracts/store-kinds.js";
import { openAmong } from "./support/open-roots.js";

const T0 = new Date("2026-01-05T09:00:00.000Z").getTime();
const clock = { at: T0, now: () => new Date(clock.at) };
const tree = (root: string, tenantId = "default") => ({ tenantId, rootExecutionId: root });

interface Records {
  readonly threadOf: (root: string) => string | undefined;
  readonly turnsOf: (
    thread: string,
  ) => readonly { readonly runId: string | null; readonly status: string }[];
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
    trees: new InMemoryExecutionTreeRepository(new InMemoryDatabase()),
    records: {
      findByTenantIdAndRunId: (_tenant, root) => {
        const threadId = records.threadOf(root);
        return Promise.resolve(threadId === undefined ? undefined : ({ threadId } as never));
      },
      findOpenRootsByThread: (_tenant, thread) =>
        Promise.resolve(openAmong(records.turnsOf(thread)) as never),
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
        { runId: "run-a", status: "running" },
        { runId: null, status: "paused" },
        { runId: "run-a", status: "paused" },
        { runId: "run-c", status: "paused" },
        { runId: thread === "t" ? "run-zz" : null, status: "paused" },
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
    // #1626 F10: every field given narrows the selection, next to an id too: a hold raised anew for another reason is not it
    const other = { reason: HoldReason.CheckpointUnreadable } as const;
    expect(await ids({ executionId: "run-b", ...other })).toEqual([]);
    expect(await ids({ executionId: "run-b", heldByBuildId: "b1" })).toEqual([]);
    expect(await ids({ executionId: "run-b", heldByBuildId: "b2" })).toEqual(["default/run-b"]);
    expect(await ids({ threadId: "t", ...other })).toEqual(["default/run-a"]);
    expect(await ids({ threadId: "t", heldByBuildId: "b2" })).toEqual([]);
    expect(await ids({ threadId: "t", executionId: "run-a" })).toEqual(["default/run-a"]);
    expect(await ids({ threadId: "t", executionId: "run-b" })).toEqual([]);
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

describe("#1850: a tree held for effects of unknown outcome", () => {
  it("names them, for this reason only", async () => {
    clock.at = T0;
    const { surface, leases } = surfaceOf(plain);
    const effects = [
      { name: "pay-action", executionId: "child-1" },
      { name: "mail", callId: "c" },
    ];
    for (const root of ["run-a", "run-b"])
      await keepUnknownEffects({ trees: surface.trees, tree: tree(root) }, "child-1", effects);
    await leases.raiseFrameworkHold(tree("run-a"), { reason: HoldReason.EffectOutcomeUnknown });
    await leases.raiseFrameworkHold(tree("run-b"), { reason: HoldReason.CheckpointUnreadable });

    const { items } = await listHeldIn(surface);

    expect(items.map((one) => one.unknownEffects)).toEqual([effects, undefined]);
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
        return Promise.resolve({ cancelled: true });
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
      {
        tenantId: "default",
        ownerId: "ops",
        reason: "stuck",
        // #1552: bound to the hold it was selected under
        heldBy: { rootExecutionId: "run-a", holdEpoch: 1 },
      },
    ]);

    const plainCancel: unknown[] = [];
    await cancelHeldIn(
      surface,
      { reason: HoldReason.CheckpointUnreadable, executionId: "run-a" },
      (thread, options) => {
        plainCancel.push([thread, options]);
        return Promise.resolve({ cancelled: true });
      },
    );
    expect(plainCancel).toEqual([
      [
        "thread-of-run-a",
        { tenantId: "default", heldBy: { rootExecutionId: "run-a", holdEpoch: 1 } },
      ],
    ]);
    // a cancel the lease store refused (#1552: the tree was lifted or held again since the selection) is gone
    const refused = await cancelHeldIn(surface, { executionId: "run-a" }, () =>
      Promise.resolve({ cancelled: false }),
    );
    expect(refused.items.map((one) => one.outcome)).toEqual([HeldChangeOutcome.Gone]);
    expect(refused.changed).toBe(0);
  });
});

/** The surface with the calls to the lease store written down. */
function spied(records: Records) {
  const { surface, leases } = surfaceOf(records);
  const calls = {
    clear: [] as unknown[][],
    list: [] as unknown[][],
    pauseOf: [] as unknown[][],
    shifted: [] as string[],
  };
  const watched = Object.assign(Object.create(leases) as typeof leases, {
    clearFrameworkHold: (...args: Parameters<typeof leases.clearFrameworkHold>) => {
      calls.clear.push(args);
      return leases.clearFrameworkHold(...args);
    },
    listFrameworkHolds: (...args: Parameters<typeof leases.listFrameworkHolds>) => {
      calls.list.push(args);
      return leases.listFrameworkHolds(...args);
    },
    pauseOf: (...args: Parameters<typeof leases.pauseOf>) => {
      calls.pauseOf.push(args);
      return leases.pauseOf(...args);
    },
  });
  return { surface: { ...surface, leases: watched } as HoldSurface, leases, calls };
}

describe("#1458: what the commands ask of the stores, exactly", () => {
  it("a lift writes the Paused row with the actor and the reason when it has them, and with neither when it has none", async () => {
    clock.at = T0;
    const { surface, leases, calls } = spied(plain);
    await leases.raiseFrameworkHold(tree("run-a"), { reason: HoldReason.CheckpointUnreadable });
    await leases.raiseFrameworkHold(tree("run-b"), { reason: HoldReason.CheckpointUnreadable });

    await liftHeldIn(surface, {
      executionId: "run-a",
      ownerId: "ops",
      operatorReason: "rolled back",
    });
    await liftHeldIn(surface, { executionId: "run-b" });

    expect(calls.clear).toStrictEqual([
      [
        tree("run-a"),
        {
          tenantId: "default",
          threadId: "thread-of-run-a",
          toStatus: ThreadStatus.Paused,
          trigger: StatusTrigger.LiftHold,
          actor: "ops",
          reason: "rolled back",
        },
        // the hold it read, by its epoch (#1843)
        1,
      ],
      [
        tree("run-b"),
        {
          tenantId: "default",
          threadId: "thread-of-run-b",
          toStatus: ThreadStatus.Paused,
          trigger: StatusTrigger.LiftHold,
        },
        1,
      ],
    ]);
  });

  it("a tree with no record is lifted with no history row; one whose lift was not latched is left as it is", async () => {
    clock.at = T0;
    const { surface, leases, calls } = spied({ threadOf: () => undefined, turnsOf: () => [] });
    await leases.raiseFrameworkHold(tree("run-a"), { reason: HoldReason.CheckpointUnreadable });

    expect(
      await liftedTree(surface, {
        ...tree("run-a"),
        hold: (await leases.pauseOf(tree("run-a"))).hold as never,
      }),
    ).toBe(true);
    expect(calls.clear).toStrictEqual([[tree("run-a"), undefined, 1]]);

    const unlatched = {
      ...surface,
      leases: Object.assign(Object.create(surface.leases) as typeof leases, {
        latchHoldLift: () =>
          Promise.resolve({
            reason: HoldReason.CheckpointUnreadable,
            heldAt: 1,
            liftAt: null,
            holdEpoch: 1,
          }),
      }),
    } as HoldSurface;
    calls.clear.length = 0;
    expect(await liftedTree(unlatched, { ...tree("run-a"), hold: {} as never })).toBe(false);
    expect(calls.clear).toEqual([]);
  });

  it("only the open pauses of the tree are shifted", async () => {
    clock.at = T0;
    const shifted: string[] = [];
    const { surface, leases } = surfaceOf(plain);
    await leases.raiseFrameworkHold(tree("run-a"), { reason: HoldReason.CheckpointUnreadable });
    const pauses = {
      findAllByTenantIdAndRootExecutionId: () =>
        Promise.resolve([
          { pauseId: "open", status: PauseStatus.Pending },
          { pauseId: "resolved", status: PauseStatus.Resolved },
          { pauseId: "taken", status: PauseStatus.Taken },
        ] as never),
      shiftForHoldByTenantIdAndPauseId: (_tenant: string, pauseId: string) => {
        shifted.push(pauseId);
        return Promise.resolve(undefined);
      },
    };

    await liftHeldIn({ ...surface, pauses }, {});

    expect(shifted).toEqual(["open"]);
  });

  it("a held execution is shown with exactly the fields it has; a change reports exactly its fields", async () => {
    clock.at = T0;
    const { surface, leases } = spied({
      threadOf: (root) => (root === "run-b" ? undefined : "thread-a"),
      turnsOf: () => [],
    });
    await leases.raiseFrameworkHold(tree("run-a"), { reason: HoldReason.CheckpointUnreadable });
    await leases.raiseFrameworkHold(tree("run-b"), {
      reason: HoldReason.RequiredInputMissing,
      heldByBuildId: "b1",
    });

    const { items } = await listHeldIn(surface, {});
    const dry = await liftHeldIn(surface, { dryRun: true });
    const failed = await cancelHeldIn(surface, {}, () => Promise.reject(new Error("no")));

    expect(items[0]).toStrictEqual({
      executionId: "run-a",
      tenantId: "default",
      threadId: "thread-a",
      reason: HoldReason.CheckpointUnreadable,
      heldAt: new Date(T0),
      holdEpoch: 1,
    });
    expect(dry.items[1]).toStrictEqual({
      executionId: "run-b",
      tenantId: "default",
      outcome: HeldChangeOutcome.Would,
    });
    expect(failed.items[0]).toStrictEqual({
      executionId: "run-a",
      tenantId: "default",
      threadId: "thread-a",
      outcome: HeldChangeOutcome.Failed,
      code: "unknown",
    });
    expect(failed.items[1]).toStrictEqual({
      executionId: "run-b",
      tenantId: "default",
      outcome: HeldChangeOutcome.Gone,
    });
  });

  it("#1624 AC2: an operator's actor names the Paused row instead of ownerId, and a cancel of a held thread is the operator's (actor + anyOwner, no ownerId)", async () => {
    clock.at = T0;
    const { surface, leases, calls } = spied(plain);
    await leases.raiseFrameworkHold(tree("run-a"), { reason: HoldReason.CheckpointUnreadable });
    const operator = { id: "sre-oncall", orgId: "ops" };

    await liftHeldIn(surface, { executionId: "run-a", ownerId: "ops", actor: operator });
    expect(calls.clear[0]?.[1]).toMatchObject({ actor: "sre-oncall" });

    await leases.raiseFrameworkHold(tree("run-b"), { reason: HoldReason.CheckpointUnreadable });
    const seen: unknown[] = [];
    await cancelHeldIn(
      surface,
      { executionId: "run-b", actor: operator, ownerId: "ops" },
      (_t, options) => {
        seen.push(options);
        return Promise.resolve({ cancelled: true });
      },
    );
    expect(seen).toStrictEqual([
      {
        tenantId: "default",
        actor: operator,
        anyOwner: true,
        heldBy: { rootExecutionId: "run-b", holdEpoch: 1 },
      },
    ]);
  });

  it("#1624 AC2: an operator or an owner that is no key's text is refused before any store is read, naming the command and the field", async () => {
    const { surface, calls } = spied(plain);

    const actor = await liftHeldIn(surface, { actor: { id: "bad\nid" } }).catch((e: unknown) => e);
    const blank = await cancelHeldIn(surface, { actor: { id: " " } }, () =>
      Promise.resolve({ cancelled: true }),
    ).catch((e: unknown) => e);
    const owner = await liftHeldIn(surface, { ownerId: "bad\nowner" }).catch((e: unknown) => e);

    expect((actor as Error).message).toContain("invalid HeldCommand: actor.id");
    expect((blank as Error).message).toContain("invalid HeldCommand: actor.id");
    expect((owner as Error).message).toContain("invalid HeldCommand: ownerId");
    expect(calls.list).toEqual([]);
  });

  it("a cancel gives app.cancel exactly the options it has", async () => {
    clock.at = T0;
    const { surface, leases } = spied(plain);
    await leases.raiseFrameworkHold(tree("run-a"), { reason: HoldReason.CheckpointUnreadable });
    const seen: unknown[] = [];
    const record = (_thread: string, options: unknown) => {
      seen.push(options);
      return Promise.resolve({ cancelled: true });
    };

    await cancelHeldIn(surface, { ownerId: "ops" }, record);
    await cancelHeldIn(surface, { operatorReason: "stuck" }, record);
    await cancelHeldIn(surface, {}, record);

    expect(seen).toStrictEqual([
      { tenantId: "default", ownerId: "ops", heldBy: { rootExecutionId: "run-a", holdEpoch: 1 } },
      { tenantId: "default", reason: "stuck", heldBy: { rootExecutionId: "run-a", holdEpoch: 1 } },
      { tenantId: "default", heldBy: { rootExecutionId: "run-a", holdEpoch: 1 } },
    ]);
  });

  it("a selection asks the lease store only what it needs, with the fields it has", async () => {
    clock.at = T0;
    const { surface, leases, calls } = spied({
      threadOf: (root) => `thread-of-${root}`,
      turnsOf: () => [
        { runId: "run-a", status: "paused" },
        { runId: null, status: "paused" },
        { runId: "run-c", status: "running" },
        { runId: "run-d", status: "queued" },
        { runId: "run-e", status: "answered" },
      ],
    });
    await leases.raiseFrameworkHold(tree("run-a"), { reason: HoldReason.CheckpointUnreadable });

    await listHeldIn(surface, { executionId: "run-a" });
    expect(calls.pauseOf).toStrictEqual([[tree("run-a")]]);
    expect(calls.list).toEqual([]);

    calls.pauseOf.length = 0;
    await listHeldIn(surface, { threadId: "t" });
    expect(calls.pauseOf).toStrictEqual([[tree("run-a")], [tree("run-c")], [tree("run-d")]]);
    expect(calls.list).toEqual([]);

    await listHeldIn(surface, {});
    await listHeldIn(surface, {
      allTenants: true,
      reason: HoldReason.RequiredInputMissing,
      heldByBuildId: "b",
    });
    expect(calls.list).toStrictEqual([
      [{ limit: 100, after: undefined, tenantId: "default" }],
      [
        {
          limit: 100,
          after: undefined,
          reason: HoldReason.RequiredInputMissing,
          heldByBuildId: "b",
        },
      ],
    ]);
  });

  it("a thread's selection asks the records for the open roots of that thread, in the tenant it names", async () => {
    const { surface, leases } = surfaceOf(plain);
    await leases.raiseFrameworkHold(tree("run-a", "acme"), {
      reason: HoldReason.CheckpointUnreadable,
    });
    const asked: (readonly [string, string])[] = [];
    const records: HoldSurface["records"] = {
      ...surface.records,
      findOpenRootsByThread: (tenantId, threadId) => {
        asked.push([tenantId, threadId]);
        const turns = [{ runId: "run-a", status: "paused" }];
        return Promise.resolve(openAmong(turns) as never);
      },
    };

    const { items } = await listHeldIn(
      { ...surface, records },
      { threadId: "t-1", tenantId: "acme" },
    );

    expect(asked).toEqual([["acme", "t-1"]]);
    expect(items.map(({ executionId }) => executionId)).toEqual(["run-a"]);
  });

  it("a page that is the last has no cursor key; the refusal of a call has its own code", async () => {
    const { surface } = spied(plain);

    expect(await listHeldIn(surface, {})).toStrictEqual({ items: [] });
    const refused: unknown = await listHeldIn(surface, { limit: 0 }).catch(
      (error: unknown) => error,
    );
    expect(refused).toBeInstanceOf(AGBossError);
    expect((refused as AGBossError).code).toBe("hold.invalid-argument");
  });
});

describe("#1465: lifting a NoCompatibleBuild hold checks the lifting build's rank", () => {
  const buildOf = (
    rank: number,
    latestRank: (tenantId: string, rootExecutionId: string) => number | undefined,
  ): LiftBuild => ({
    rank: () => Promise.resolve(rank),
    latestRank: (tenantId, rootExecutionId) =>
      Promise.resolve(latestRank(tenantId, rootExecutionId)),
  });

  it.each([
    [
      "another hold reason with a lower-ranked build",
      HoldReason.CheckpointUnreadable,
      buildOf(1, () => 5),
    ],
    [
      "NoCompatibleBuild when no build is wired on the surface",
      HoldReason.NoCompatibleBuild,
      undefined,
    ],
    [
      "NoCompatibleBuild when no previous build rank is recorded",
      HoldReason.NoCompatibleBuild,
      buildOf(1, () => undefined),
    ],
    [
      "NoCompatibleBuild when the lifting build equals the latest rank",
      HoldReason.NoCompatibleBuild,
      buildOf(5, () => 5),
    ],
    [
      "NoCompatibleBuild when the lifting build ranks above the latest",
      HoldReason.NoCompatibleBuild,
      buildOf(6, () => 5),
    ],
  ])("lifts for %s", async (_case, reason, build) => {
    clock.at = T0;
    const { surface, leases } = surfaceOf(plain);
    const hold = await leases.raiseFrameworkHold(tree("run-a"), { reason });

    await expect(liftedTree({ ...surface, build }, { ...tree("run-a"), hold })).resolves.toBe(true);
    expect((await leases.pauseOf(tree("run-a"))).hold).toBeUndefined();
  });

  it("refuses with HoldLiftRefused when lifting NoCompatibleBuild below the latest rank", async () => {
    clock.at = T0;
    const { surface, leases } = surfaceOf(plain);
    const hold = await leases.raiseFrameworkHold(tree("run-rank", "acme"), {
      reason: HoldReason.NoCompatibleBuild,
    });
    const build = buildOf(4, (tenantId, rootExecutionId) =>
      tenantId === "acme" && rootExecutionId === "run-rank" ? 5 : undefined,
    );

    const refused: unknown = await liftedTree(
      { ...surface, build },
      { ...tree("run-rank", "acme"), hold },
    ).catch((error: unknown) => error);

    expect(refused).toBeInstanceOf(HoldLiftRefused);
    expect((refused as HoldLiftRefused).code).toBe("hold.lift-refused");
    expect((refused as HoldLiftRefused).message).toBe(
      "no build alive has the rank of the one that took run-rank last (5): run agboss snapshots activate --build <buildId> for the build that can continue it, then lift",
    );
    expect((await leases.pauseOf(tree("run-rank", "acme"))).hold).toBeDefined();

    const bulk = await liftHeldIn({ ...surface, build }, { tenantId: "acme" });
    expect(bulk).toMatchObject({ matched: 1, changed: 0 });
    expect(bulk.items[0]).toMatchObject({
      executionId: "run-rank",
      outcome: HeldChangeOutcome.Failed,
      code: "hold.lift-refused",
    });
  });
});
