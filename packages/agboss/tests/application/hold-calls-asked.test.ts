/**
 * #1843 — the hold policy lets a step ask again what became of the calls its tree is held for, over stores two instances share
 * (in memory and SQLite): when each ask comes, that the count is one for the cluster and survives a restart, what keeps a tree
 * from being asked for, and that people are told of the hold once.
 */
import { describe, expect, it } from "vitest";
import { askLiftedOf, asksOf } from "../../src/app/calls-asked.js";
import { executionLeasesOf } from "../../src/app/execution-leases.js";
import { liftedTree } from "../../src/app/hold-changes.js";
import { heldEffectsOf } from "../../src/app/held-effects.js";
import { HELD_STOP_KEY } from "../../src/app/interrupt-requests.js";
import { InterruptMode } from "../../src/app/interrupt-types.js";
import { writeStopRequest } from "../../src/app/stop-requests.js";
import { ASK_AFTER, callsAskedAgain } from "../../src/application/hold-calls-asked.js";
import {
  HoldPolicyAction,
  type HoldPolicySources,
  type Looked,
} from "../../src/application/hold-policy-actions.js";
import { holdPolicyLookOf } from "../../src/application/hold-policy-look.js";
import { resolvedHoldPolicy } from "../../src/application/hold-policy.js";
import {
  keepUnknownEffects,
  type KeptEffect,
} from "../../src/flow/runtime/compensation/unknown-effects.js";
import type { Infrastructure } from "../../src/infrastructure/contracts.js";
import type { EffectKey } from "../../src/infrastructure/effect-key.js";
import {
  HoldReason,
  InMemoryExecutionLeaseRepository,
  type ExecutionLeaseRepository,
} from "../../src/infrastructure/execution-lease.repository.js";
import {
  InMemoryExecutionTreeRepository,
  type ExecutionTreeRepository,
} from "../../src/infrastructure/execution-tree.repository.js";
import { InMemoryOutboundCallRepository } from "../../src/infrastructure/in-memory-outbound-call.repository.js";
import { InMemoryPausedExecutionRepository } from "../../src/infrastructure/in-memory-paused-execution.repository.js";
import { issuedKey } from "../../src/infrastructure/issued-keys.js";
import type { OutboundCallRepository } from "../../src/infrastructure/outbound-call.repository.js";
import { SqliteExecutionLeaseRepository } from "../../src/infrastructure/sqlite/sqlite-execution-lease.repository.js";
import { SqliteExecutionTreeRepository } from "../../src/infrastructure/sqlite/sqlite-execution-tree.repository.js";
import { SqliteOutboundCallRepository } from "../../src/infrastructure/sqlite/sqlite-outbound-call.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { OutboundCallLeaseState } from "../../src/infrastructure/execution-audit-log.repository.js";
import { SqliteExecutionRecordRepository } from "../../src/infrastructure/sqlite/sqlite-execution-record.repository.js";
import { StatusTrigger, ThreadStatus } from "../../src/turns/index.js";
import { surfaceOf } from "../../src/application/hold-policy-actions.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { withTarget } from "../../src/testing/contracts/instance-context.js";
import { NO_LOSS } from "../../src/testing/contracts/lease-taker.js";
import { LeaseGate } from "../../src/testing/leases.js";
import { hours, minutes, ms, seconds, type Milliseconds } from "../../src/units/index.js";
import { asFixture } from "../helpers/as-fixture.js";
import { TEST_TAKE } from "../helpers/lease-take.js";
import { storeClockOf } from "../helpers/store-clock.js";
import { storeTargets } from "../infrastructure/contracts/store-kinds.js";

interface Stores {
  readonly leases: ExecutionLeaseRepository;
  readonly calls: OutboundCallRepository;
  readonly trees: ExecutionTreeRepository;
  readonly statusHistory: (
    tenantId: string,
    threadId: string,
  ) => ReturnType<InMemoryExecutionRecordRepository["statusHistory"]>;
}

const idGen = {
  newThreadId: () => "thread-1",
  newExecutionId: () => "execution-1",
};

const kinds = storeTargets<Stores>(
  ({ clock, application, database }) => {
    const leases = new InMemoryExecutionLeaseRepository(storeClockOf(clock), application, database);
    const calls = new InMemoryOutboundCallRepository(storeClockOf(clock), database, leases);
    const records = new InMemoryExecutionRecordRepository(clock, idGen, database);
    return {
      leases,
      calls,
      trees: new InMemoryExecutionTreeRepository(database),
      statusHistory: (tenantId, threadId) => records.statusHistory(tenantId, threadId),
    };
  },
  ({ clock, application, connection }) => {
    const records = new SqliteExecutionRecordRepository(connection(), clock, application, idGen);
    return {
      leases: new SqliteExecutionLeaseRepository(connection(), storeClockOf(clock), application),
      calls: new SqliteOutboundCallRepository(connection(), storeClockOf(clock)),
      trees: new SqliteExecutionTreeRepository(connection()),
      statusHistory: (tenantId, threadId) => records.statusHistory(tenantId, threadId),
    };
  },
);

const TREE = { tenantId: "default", rootExecutionId: "root-1" };
const CALL_TIME = seconds(20);

const keyOf = (callId: string, leaseExecutionId: string, token: number): EffectKey =>
  issuedKey({
    scopeKey: `default/${leaseExecutionId}`,
    tenantId: "default",
    leaseExecutionId,
    rootExecutionId: "root-1",
    token,
    idempotencyKey: callId,
    name: "pay",
    expiresAt: null,
  }) as EffectKey;

interface Sent {
  readonly timeout?: Milliseconds | undefined;
  readonly under?: string;
  readonly isReleased?: boolean;
}

/** A call sent under the lease of `under`, its end never recorded; the lease is let go. */
async function sent(
  { leases, calls }: Stores,
  callId: string,
  { timeout = CALL_TIME, under = "root-1", isReleased = true }: Sent = {},
): Promise<void> {
  const lease = await leases.acquire("default", under, hours(48));
  if (lease === undefined) throw new Error("the lease is taken");
  await calls.saveIfAbsent(keyOf(callId, under, lease.token), {
    ...{ rootExecutionId: "root-1", executionId: under, workflow: "desk-workflow" },
    ...{ target: "bank", operation: "pay", idempotencyKey: callId, request: "{}" },
    ...{ attempt: 1, attemptOwner: `owner-of-${callId}`, step: { nodeId: "pay", visitNumber: 1 } },
    ...{ ttl: null, timeout },
  });
  if (isReleased) await leases.release(lease);
}

const effect = (callId: string, over: Partial<KeptEffect> = {}): KeptEffect => ({
  ...{ name: "pay", executionId: "root-1", callId, isAskable: true },
  ...over,
});

/** The tree held (again) for `effects`. */
async function hold({ leases, trees }: Stores, ...effects: readonly KeptEffect[]): Promise<void> {
  await keepUnknownEffects({ trees, tree: TREE }, "root-1", effects);
  await leases.raiseFrameworkHold(
    TREE,
    { reason: HoldReason.EffectOutcomeUnknown },
    {
      tenantId: TREE.tenantId,
      threadId: "thread-1",
      toStatus: ThreadStatus.Held,
      trigger: StatusTrigger.Hold,
      reason: HoldReason.EffectOutcomeUnknown,
    },
  );
}

interface Instance {
  readonly ask: () => ReturnType<typeof callsAskedAgain>;
  readonly look: () => Promise<void>;
  readonly actions: string[];
  readonly codes: string[];
}

/** One instance of the hold policy over its stores. */
function instanceOf(stores: Stores, clock: VirtualClock, workflows = ["desk-workflow"]): Instance {
  const gate = new LeaseGate();
  gate.close();
  const leases = executionLeasesOf(stores.leases, gate.clockOf(clock), NO_LOSS);
  const actions: string[] = [];
  const codes: string[] = [];
  const keep = (code: string): void => void codes.push(code);
  const infrastructure = asFixture<Infrastructure>({
    ...{
      executionLeases: stores.leases,
      outboundCalls: stores.calls,
      executionTrees: stores.trees,
    },
    ...{ pausedExecutions: new InMemoryPausedExecutionRepository(), clock },
    records: {
      findByTenantIdAndRunId: () =>
        Promise.resolve({ threadId: "thread-1", workflow: "desk-workflow" }),
      lastTurns: () => Promise.resolve([]),
      statusHistory: stores.statusHistory,
    },
  });
  const workflow = {
    probe: () => Promise.resolve({ isReadable: true, doValuesFit: true }),
    cancel: () => Promise.resolve({ cancelled: true }),
    channelOf: () => ({ send: () => Promise.resolve() }),
  };
  const sources = asFixture<HoldPolicySources>({
    own: { ref: { buildId: "build-1" } },
    infrastructure,
    log: { info: keep, warn: keep, error: keep },
    workflows: new Map(workflows.map((name) => [name, workflow])),
    configHashes: new Set<string>(),
    takeLease: async (tree: typeof TREE) => {
      const held = await leases.tryHold(tree, TEST_TAKE);
      return held?.token === undefined
        ? undefined
        : { token: held.token, release: () => held.release() };
    },
    onAction: ({ action, outcome }: { action: string; outcome: string }) => {
      actions.push(`${action} ${outcome}`);
    },
  });
  const ask = async () => {
    const { hold: found } = await stores.leases.pauseOf(TREE);
    if (found === undefined) throw new Error("the tree is not held");
    const looked: Looked = {
      tree: { ...TREE, hold: found },
      workflow: sources.workflows.get("desk-workflow"),
      policy: resolvedHoldPolicy(found.reason, undefined, undefined),
      now: clock.now().getTime(),
    };
    return callsAskedAgain(sources, looked);
  };
  return { ask, look: holdPolicyLookOf(sources).run, actions, codes };
}

const isHeld = async ({ leases }: Stores): Promise<boolean> =>
  (await leases.pauseOf(TREE)).hold !== undefined;

describe.each(kinds)("#1843: when a held tree's calls are asked about ($name)", (target) => {
  it(
    "a minute, ten minutes and an hour after each hold, to the millisecond, then never",
    withTarget(target, async ({ clock, first, second }) => {
      await sent(first, "call-1");
      const instances = [instanceOf(first, clock), instanceOf(second, clock)];
      for (const [time, wait] of ASK_AFTER.entries()) {
        // each ask by another instance: what the last one counted is not forgotten
        const { ask } = instances[time % 2] ?? instanceOf(first, clock);
        await hold(first, effect("call-1"));
        await clock.advance(ms(wait - 1));
        expect(await ask()).toMatchObject({
          isLifted: false,
          askAt: clock.now().getTime() + 1,
        });
        await clock.advance(ms(1));
        expect(await ask()).toMatchObject({ isLifted: true });
        expect(await isHeld(first)).toBe(false);
      }
      await hold(first, effect("call-1"));
      await clock.advance(hours(24));

      for (const { ask } of instances) {
        const asking = await ask();
        expect(asking).toMatchObject({ isLifted: false });
        expect(asking.askAt).toBeUndefined();
      }
      expect(ASK_AFTER).toEqual([minutes(1), minutes(10), hours(1)]);
      expect((await asksOf({ trees: second.trees, tree: TREE }, "call-1")).times).toBe(3);
    }),
  );

  it(
    "never before the call's own time is over",
    withTarget(target, async ({ clock, first }) => {
      await sent(first, "call-1", { timeout: minutes(5) });
      await hold(first, effect("call-1"));
      const { ask } = instanceOf(first, clock);

      await clock.advance(ms(minutes(5) - 1));
      expect(await ask()).toMatchObject({ isLifted: false, askAt: clock.now().getTime() + 1 });
      await clock.advance(ms(1));
      expect(await ask()).toMatchObject({ isLifted: true });
    }),
  );

  it(
    "two instances at once: one ask, counted once",
    withTarget(target, async ({ clock, first, second }) => {
      await sent(first, "call-1");
      await hold(first, effect("call-1"));
      await clock.advance(minutes(1));

      const both = await Promise.all([
        instanceOf(first, clock).ask(),
        instanceOf(second, clock).ask(),
      ]);

      expect(both.filter(({ isLifted }) => isLifted)).toHaveLength(1);
      expect((await asksOf({ trees: first.trees, tree: TREE }, "call-1")).times).toBe(1);
    }),
  );

  it(
    "an instance lost after counting the ask, before latching: finishes that lift at once with no second ask",
    withTarget(target, async ({ clock, first, second }) => {
      await sent(first, "call-1");
      await hold(first, effect("call-1"));
      await clock.advance(minutes(1));
      const latch = first.leases.latchHoldLift.bind(first.leases);
      first.leases.latchHoldLift = () => Promise.reject(new Error("the instance is gone"));
      await expect(instanceOf(first, clock).ask()).rejects.toThrow("gone");
      first.leases.latchHoldLift = latch;

      expect((await asksOf({ trees: second.trees, tree: TREE }, "call-1")).times).toBe(1);
      expect((await second.leases.pauseOf(TREE)).hold?.liftAt).toBeNull();

      // Same instant, no new wait, no second ask counted:
      const { ask } = instanceOf(second, clock);
      expect(await ask()).toMatchObject({ isLifted: true });
      expect(await isHeld(second)).toBe(false);
      expect((await asksOf({ trees: second.trees, tree: TREE }, "call-1")).times).toBe(1);
    }),
  );

  it(
    "an instance lost after latching, before clearing: finishes that lift at once with no second ask",
    withTarget(target, async ({ clock, first, second }) => {
      await sent(first, "call-1");
      await hold(first, effect("call-1"));
      await clock.advance(minutes(1));
      const clear = first.leases.clearFrameworkHold.bind(first.leases);
      first.leases.clearFrameworkHold = () => Promise.reject(new Error("the instance is gone"));
      await expect(instanceOf(first, clock).ask()).rejects.toThrow("gone");
      first.leases.clearFrameworkHold = clear;

      expect((await asksOf({ trees: second.trees, tree: TREE }, "call-1")).times).toBe(1);
      expect((await second.leases.pauseOf(TREE)).hold?.liftAt).not.toBeNull();

      // Same instant, no new wait, no second ask counted:
      const { ask } = instanceOf(second, clock);
      expect(await ask()).toMatchObject({ isLifted: true });
      expect(await isHeld(second)).toBe(false);
      expect((await asksOf({ trees: second.trees, tree: TREE }, "call-1")).times).toBe(1);
    }),
  );

  it(
    "an instance lost after clearing, before markAskLifted: no second ask, and the next hold tells people",
    withTarget(target, async ({ clock, first, second }) => {
      await sent(first, "call-1");
      await hold(first, effect("call-1"));
      const inst = instanceOf(first, clock);
      await inst.look();
      const notices = () => inst.codes.filter((code) => code === "hold.escalation-due").length;
      expect(notices()).toBe(1);

      await clock.advance(minutes(1));
      const save = first.trees.saveIfAbsentInTree.bind(first.trees);
      first.trees.saveIfAbsentInTree = (tree, key, value) => {
        if (key.startsWith("@agboss/call-asked-lifted/"))
          return Promise.reject(new Error("lost after clear"));
        return save(tree, key, value);
      };
      await expect(inst.ask()).rejects.toThrow("lost after clear");
      first.trees.saveIfAbsentInTree = save;

      expect(await isHeld(second)).toBe(false);
      expect((await asksOf({ trees: second.trees, tree: TREE }, "call-1")).times).toBe(1);
      expect(await askLiftedOf({ trees: second.trees, tree: TREE }, 1)).toBeUndefined();

      await hold(second, effect("call-1"));
      await inst.look();
      expect(notices()).toBe(2);
    }),
  );

  it(
    "a lift latched by a person (no ask counted for the epoch) is not taken over",
    withTarget(target, async ({ clock, first }) => {
      await sent(first, "call-1");
      await hold(first, effect("call-1"));
      await clock.advance(minutes(1));
      await first.leases.latchHoldLift(TREE, 1);

      const after = await instanceOf(first, clock).ask();

      expect(after.isLifted).toBe(false);
      expect(await isHeld(first)).toBe(true);
      expect((await asksOf({ trees: first.trees, tree: TREE }, "call-1")).times).toBe(0);
    }),
  );

  it(
    "resuming a counted ask re-reads live sender and marks before finishing",
    withTarget(target, async ({ clock, first, second }) => {
      await sent(first, "call-1", { under: "child-1", isReleased: true });
      await hold(first, effect("call-1", { executionId: "child-1" }));
      await clock.advance(minutes(1));
      const latch = first.leases.latchHoldLift.bind(first.leases);
      first.leases.latchHoldLift = () => Promise.reject(new Error("crashed"));
      await expect(instanceOf(first, clock).ask()).rejects.toThrow("crashed");
      first.leases.latchHoldLift = latch;

      // Child comes back alive before the resuming pass:
      const childLease = await second.leases.acquire("default", "child-1", hours(1));
      if (childLease === undefined) throw new Error("child lease busy");
      await second.leases.requestCancel(TREE);
      const { ask } = instanceOf(second, clock);
      expect(await ask()).toMatchObject({ isLifted: false });
      expect(await isHeld(second)).toBe(true);
      expect((await asksOf({ trees: second.trees, tree: TREE }, "call-1")).times).toBe(1);
    }),
  );
});

describe.each(kinds)("#1843: what keeps a held tree from being asked for ($name)", (target) => {
  const cases: readonly (readonly [string, (stores: Stores) => Promise<unknown>, string[]?])[] = [
    [
      "one of its calls cannot be asked about",
      async (at) => {
        await sent(at, "call-2");
        await hold(at, effect("call-1"), effect("call-2", { isAskable: undefined }));
      },
    ],
    [
      "one of its effects is no call",
      (at) => hold(at, effect("call-1"), { name: "book", executionId: "root-1" }),
    ],
    [
      "one of its calls is to be undone by hand",
      (at) => hold(at, effect("call-1", { needsUndoByHand: true })),
    ],
    ["one of its calls has no record", (at) => hold(at, effect("call-1"), effect("call-lost"))],
    [
      "a child that sent one of its calls may still be alive",
      async (at) => {
        await sent(at, "call-2", { under: "child-1", isReleased: false });
        await hold(at, effect("call-1"), effect("call-2"));
      },
    ],
    [
      "it was cancelled, the cancel only marked as yet",
      async (at) => {
        await hold(at, effect("call-1"));
        await at.leases.requestCancel(TREE);
      },
    ],
    [
      "it was asked to stop",
      async (at) => {
        await hold(at, effect("call-1"));
        await at.leases.requestStop(TREE, InterruptMode.Immediate);
      },
    ],
    [
      "it was asked to stop while it was held",
      async (at) => {
        await hold(at, effect("call-1"));
        await at.trees.saveIfAbsentInTree(TREE, HELD_STOP_KEY, true);
      },
    ],
    [
      "an operator paused it",
      async (at) => {
        await hold(at, effect("call-1"));
        await at.leases.requestPause(TREE, { mode: InterruptMode.Immediate });
      },
    ],
    ["this build has no such workflow", (at) => hold(at, effect("call-1")), ["another-workflow"]],
  ];

  for (const [what, held, workflows] of cases)
    it(
      what,
      withTarget(target, async ({ clock, first }) => {
        await sent(first, "call-1");
        await held(first);
        await clock.advance(hours(2));

        expect(await instanceOf(first, clock, workflows).ask()).toMatchObject({ isLifted: false });

        expect(await isHeld(first)).toBe(true);
        expect((await asksOf({ trees: first.trees, tree: TREE }, "call-1")).times).toBe(0);
      }),
    );
});

describe.each(kinds)(
  "#1843: people are told of a hold once, not after each ask ($name)",
  (target) => {
    const askedAgain = async (at: Stores, clock: VirtualClock, look: () => Promise<void>) => {
      await clock.advance(minutes(1));
      await look();
      expect(await isHeld(at)).toBe(false);
    };

    it(
      "the hold after an ask is the same one; the listing says how often it was asked",
      withTarget(target, async ({ clock, first }) => {
        await sent(first, "call-1");
        await hold(first, effect("call-1"));
        const { look, actions, codes } = instanceOf(first, clock);
        await look();
        const notices = () => codes.filter((code) => code === "hold.escalation-due").length;
        const before = notices();
        expect(before).toBe(1);

        await askedAgain(first, clock, look);
        expect(actions).toContain(`${HoldPolicyAction.AskAgain} lifted`);
        expect(codes).toContain("hold.calls-asked-again");
        await hold(first, effect("call-1"));
        await look();
        await instanceOf(first, clock).look();

        expect(notices()).toBe(before);
        const { hold: found } = await first.leases.pauseOf(TREE);
        if (found === undefined) throw new Error("the tree is not held");
        const listed = await heldEffectsOf(first, { ...TREE, hold: found });
        expect(listed).toEqual([
          { name: "pay", executionId: "root-1", callId: "call-1", timesAsked: 1 },
        ]);
      }),
    );

    for (const [what, again] of [
      [
        "a new call is in doubt beside it",
        (at: Stores) => hold(at, effect("call-1"), effect("call-2")),
      ],
      [
        "a person lifted it since",
        async (at: Stores) => {
          await hold(at, effect("call-1"));
          await at.leases.clearFrameworkHold(TREE);
          await hold(at, effect("call-1"));
        },
      ],
    ] as const)
      it(
        `${what}: that is another hold, and told`,
        withTarget(target, async ({ clock, first }) => {
          await sent(first, "call-1");
          await sent(first, "call-2");
          await hold(first, effect("call-1"));
          const { look, codes } = instanceOf(first, clock);
          await look();
          await askedAgain(first, clock, look);

          await again(first);
          await look();

          expect(codes.filter((code) => code === "hold.escalation-due")).toHaveLength(2);
        }),
      );
  },
);

/** In-memory stores with direct row access for concurrency and corruption scenarios. */
function makeMemoryStores(clock: VirtualClock) {
  const database = new InMemoryDatabase();
  const application = {
    name: "test-app",
    version: "1.0.0",
    instanceId: "inst-1",
    startedAt: clock.now(),
    profiles: ["dev"],
    host: {
      hostname: "localhost",
      pid: 1,
      platform: process.platform,
      runtimeVersion: process.version,
    },
  };
  const leases = new InMemoryExecutionLeaseRepository(storeClockOf(clock), application, database);
  const calls = new InMemoryOutboundCallRepository(storeClockOf(clock), database, leases);
  const trees = new InMemoryExecutionTreeRepository(database);
  const records = new InMemoryExecutionRecordRepository(clock, idGen, database);
  return {
    database,
    leases,
    calls,
    trees,
    statusHistory: (tenantId: string, threadId: string) =>
      records.statusHistory(tenantId, threadId),
  };
}

function makeMemoryInstance(
  stores: ReturnType<typeof makeMemoryStores>,
  clock: VirtualClock,
  hooks: {
    beforeTakeLease?: () => Promise<void>;
    afterAskSaved?: () => Promise<void>;
  } = {},
) {
  const gate = new LeaseGate();
  gate.close();
  const leases = executionLeasesOf(stores.leases, gate.clockOf(clock), NO_LOSS);
  const codes: string[] = [];
  const keep = (code: string): void => void codes.push(code);
  const infrastructure = asFixture<Infrastructure>({
    executionLeases: stores.leases,
    outboundCalls: stores.calls,
    executionTrees: stores.trees,
    pausedExecutions: new InMemoryPausedExecutionRepository(),
    clock,
    records: {
      findByTenantIdAndRunId: () =>
        Promise.resolve({ threadId: "thread-1", workflow: "desk-workflow" }),
      lastTurns: () => Promise.resolve([]),
      statusHistory: stores.statusHistory,
    },
  });
  const workflow = {
    probe: () => Promise.resolve({ isReadable: true, doValuesFit: true }),
    cancel: () => Promise.resolve({ cancelled: true }),
    channelOf: () => ({ send: () => Promise.resolve() }),
  };
  const sources = asFixture<HoldPolicySources>({
    own: { ref: { buildId: "build-1" } },
    infrastructure,
    log: { info: keep, warn: keep, error: keep },
    workflows: new Map([["desk-workflow", workflow]]),
    configHashes: new Set<string>(),
    takeLease: async (tree: typeof TREE) => {
      await hooks.beforeTakeLease?.();
      const held = await leases.tryHold(tree, TEST_TAKE);
      return held?.token === undefined
        ? undefined
        : { token: held.token, release: () => held.release() };
    },
  });
  if (hooks.afterAskSaved !== undefined) {
    const origSave = stores.trees.saveIfAbsentInTree.bind(stores.trees);
    let fired = false;
    stores.trees.saveIfAbsentInTree = async (tree, key, value) => {
      const saved = await origSave(tree, key, value);
      if (!fired && key.startsWith("@agboss/call-asked/")) {
        fired = true;
        await hooks.afterAskSaved?.();
      }
      return saved;
    };
  }
  const ask = async () => {
    const { hold: found } = await stores.leases.pauseOf(TREE);
    if (found === undefined) throw new Error("the tree is not held");
    const looked: Looked = {
      tree: { ...TREE, hold: found },
      workflow: sources.workflows.get("desk-workflow"),
      policy: resolvedHoldPolicy(found.reason, undefined, undefined),
      now: clock.now().getTime(),
    };
    return callsAskedAgain(sources, looked);
  };
  return { sources, ask, look: holdPolicyLookOf(sources).run, codes };
}

describe("#1843: auto-retry safety under races, duplicate rows, and corrupt times", () => {
  it("does not lift when a child records a new live attempt between the due read and taking the root lease", async () => {
    const clock = new VirtualClock(new Date("2026-01-01T00:00:00Z"));
    const stores = makeMemoryStores(clock);
    await sent(stores, "call-1", { under: "child-1", isReleased: true });
    await hold(stores, effect("call-1", { executionId: "child-1" }));
    await clock.advance(minutes(1));

    let liveChildLease: { tenantId: string; leaseExecutionId: string; token: number } | undefined;
    const inst = makeMemoryInstance(stores, clock, {
      beforeTakeLease: async () => {
        const childLease = await stores.leases.acquire("default", "child-1", hours(1));
        if (childLease === undefined) throw new Error("child lease busy");
        liveChildLease = {
          tenantId: "default",
          leaseExecutionId: "child-1",
          token: childLease.token,
        };
        const row = [...stores.database.outboundCalls.entries()].find(
          ([, record]) => record.idempotencyKey === "call-1",
        );
        if (row === undefined) throw new Error("call-1 missing");
        stores.database.outboundCalls.set(row[0], {
          ...row[1],
          attempt: 2,
          attemptOwner: "new-live-owner",
          leaseExecutionId: "child-1",
          token: childLease.token,
        });
      },
    });

    const result = await inst.ask();

    if (liveChildLease === undefined) throw new Error("child lease missing");
    expect(await stores.calls.leaseStateOf(liveChildLease)).toBe(OutboundCallLeaseState.Live);
    expect(result.isLifted).toBe(false);
    expect(await isHeld(stores)).toBe(true);
    expect((await asksOf({ trees: stores.trees, tree: TREE }, "call-1")).times).toBe(0);
  });

  it("does not lift when another pending row for the same callId has a live lease", async () => {
    const clock = new VirtualClock(new Date("2026-01-01T00:00:00Z"));
    const stores = makeMemoryStores(clock);
    await sent(stores, "call-dup", { under: "child-1", isReleased: false });
    const entry = [...stores.database.outboundCalls.entries()][0];
    if (entry === undefined) throw new Error("child record missing");
    const [firstKey, childRecord] = entry;
    expect(firstKey).toBeDefined();
    const rootLease = await stores.leases.acquire("default", "root-1", hours(48));
    if (rootLease === undefined) throw new Error("root lease busy");
    stores.database.outboundCalls.set("step\u0000default\u0000root-row\u0000pay", {
      ...childRecord,
      leaseExecutionId: "root-1",
      token: rootLease.token,
      attemptOwner: "root-ended-owner",
    });
    await stores.leases.release(rootLease);
    await hold(stores, effect("call-dup"));
    await clock.advance(minutes(1));

    const result = await makeMemoryInstance(stores, clock).ask();

    expect(
      await stores.calls.leaseStateOf({
        tenantId: "default",
        leaseExecutionId: "child-1",
        token: childRecord.token,
      }),
    ).toBe(OutboundCallLeaseState.Live);
    expect(result.isLifted).toBe(false);
    expect(await isHeld(stores)).toBe(true);
    expect((await asksOf({ trees: stores.trees, tree: TREE }, "call-dup")).times).toBe(0);
  });

  it("does not lift when a pending row reports a live attempt in otherAttempts", async () => {
    const clock = new VirtualClock(new Date("2026-01-01T00:00:00Z"));
    const stores = makeMemoryStores(clock);
    await sent(stores, "call-other", { under: "root-1", isReleased: true });
    const childLease = await stores.leases.acquire("default", "child-1", hours(1));
    if (childLease === undefined) throw new Error("child lease busy");
    const origFindAll = stores.calls.findAllByTenantIdAndRootExecutionId.bind(stores.calls);
    stores.calls.findAllByTenantIdAndRootExecutionId = async (tenantId, rootId) =>
      (await origFindAll(tenantId, rootId)).map((record) =>
        record.idempotencyKey === "call-other"
          ? {
              ...record,
              otherAttempts: [
                {
                  tenantId: "default",
                  leaseExecutionId: "child-1",
                  token: childLease.token,
                  attemptOwner: "child-live-owner",
                },
              ],
            }
          : record,
      );
    await hold(stores, effect("call-other"));
    await clock.advance(minutes(1));

    const result = await makeMemoryInstance(stores, clock).ask();

    expect(result.isLifted).toBe(false);
    expect(await isHeld(stores)).toBe(true);
    expect((await asksOf({ trees: stores.trees, tree: TREE }, "call-other")).times).toBe(0);
  });

  it("an operator lift racing before latchHoldLift does not mark the epoch lifted and the next hold tells people", async () => {
    const clock = new VirtualClock(new Date("2026-01-01T00:00:00Z"));
    const stores = makeMemoryStores(clock);
    await sent(stores, "call-1");
    await hold(stores, effect("call-1"));
    const inst = makeMemoryInstance(stores, clock);

    await inst.look();
    const notices = () => inst.codes.filter((code) => code === "hold.escalation-due").length;
    expect(notices()).toBe(1);

    await clock.advance(minutes(1));
    const origLatch = stores.leases.latchHoldLift.bind(stores.leases);
    stores.leases.latchHoldLift = async (tree, epoch) => {
      stores.leases.latchHoldLift = origLatch;
      const { hold: held } = await stores.leases.pauseOf(TREE);
      if (held === undefined) throw new Error("not held");
      const operatorLifted = await liftedTree(
        surfaceOf(inst.sources),
        { ...TREE, hold: held },
        { ownerId: "alice", operatorReason: "manual retry" },
      );
      expect(operatorLifted).toBe(true);
      return origLatch(tree, epoch);
    };

    const asking = await inst.ask();
    expect(asking.isLifted).toBe(false);
    expect(await askLiftedOf({ trees: stores.trees, tree: TREE }, 1)).toBeUndefined();

    await hold(stores, effect("call-1"));
    expect((await stores.leases.pauseOf(TREE)).hold?.holdEpoch).toBe(2);
    await inst.look();
    expect(notices()).toBe(2);
  });

  it("an operator lift between beforeClear and clearFrameworkHold does not mark the epoch lifted and the next hold tells people", async () => {
    const clock = new VirtualClock(new Date("2026-01-01T00:00:00Z"));
    const stores = makeMemoryStores(clock);
    await sent(stores, "call-1");
    await hold(stores, effect("call-1"));
    const inst = makeMemoryInstance(stores, clock);

    await inst.look();
    const notices = () => inst.codes.filter((code) => code === "hold.escalation-due").length;
    expect(notices()).toBe(1);

    await clock.advance(minutes(1));
    const origLatch = stores.leases.latchHoldLift.bind(stores.leases);
    const origPauseOf = stores.leases.pauseOf.bind(stores.leases);
    const origFind = inst.sources.infrastructure.records.findByTenantIdAndRunId.bind(
      inst.sources.infrastructure.records,
    );
    let latched = false;
    let checkedBeforeClear = false;
    let raced = false;
    stores.leases.latchHoldLift = async (tree, epoch) => {
      latched = true;
      return origLatch(tree, epoch);
    };
    stores.leases.pauseOf = async (tree) => {
      const found = await origPauseOf(tree);
      if (latched) checkedBeforeClear = true;
      return found;
    };
    (
      inst.sources.infrastructure.records as {
        findByTenantIdAndRunId: typeof origFind;
      }
    ).findByTenantIdAndRunId = async (tenantId, runId) => {
      const rec = await origFind(tenantId, runId);
      if (checkedBeforeClear && !raced) {
        raced = true;
        const { hold: held } = await origPauseOf(TREE);
        if (held === undefined) throw new Error("not held");
        await liftedTree(
          surfaceOf(inst.sources),
          { ...TREE, hold: held },
          { ownerId: "alice", operatorReason: "manual retry" },
        );
      }
      return rec;
    };

    const result = await inst.ask();
    expect(raced).toBe(true);
    expect(result.isLifted).toBe(false);
    expect(await askLiftedOf({ trees: stores.trees, tree: TREE }, 1)).toBeUndefined();

    await hold(stores, effect("call-1"));
    expect((await stores.leases.pauseOf(TREE)).hold?.holdEpoch).toBe(2);
    await inst.look();
    expect(notices()).toBe(2);
  });

  it("a crash between counting the ask and clearing the hold finishes at once with no second ask and silences nothing", async () => {
    const clock = new VirtualClock(new Date("2026-01-01T00:00:00Z"));
    const stores = makeMemoryStores(clock);
    await sent(stores, "call-1");
    await hold(stores, effect("call-1"));
    const inst = makeMemoryInstance(stores, clock);

    await inst.look();
    const notices = () => inst.codes.filter((code) => code === "hold.escalation-due").length;
    expect(notices()).toBe(1);

    await clock.advance(minutes(1));
    const crashing = makeMemoryInstance(stores, clock, {
      afterAskSaved: () => Promise.reject(new Error("simulated crash before clear")),
    });
    await expect(crashing.ask()).rejects.toThrow("simulated crash before clear");
    expect((await asksOf({ trees: stores.trees, tree: TREE }, "call-1")).times).toBe(1);
    expect(await isHeld(stores)).toBe(true);

    // Operator finishes lifting epoch 1, and the step holds again at epoch 2.
    const { hold: held } = await stores.leases.pauseOf(TREE);
    if (held === undefined) throw new Error("not held");
    await liftedTree(
      surfaceOf(inst.sources),
      { ...TREE, hold: held },
      { ownerId: "alice", operatorReason: "manual lift after crash" },
    );
    await hold(stores, effect("call-1"));
    expect((await stores.leases.pauseOf(TREE)).hold?.holdEpoch).toBe(2);
    await inst.look();
    expect(notices()).toBe(2);
  });

  it("a stop requested during the lift leaves the hold standing and writes HELD_STOP_KEY", async () => {
    const clock = new VirtualClock(new Date("2026-01-01T00:00:00Z"));
    const stores = makeMemoryStores(clock);
    await sent(stores, "call-1");
    await hold(stores, effect("call-1"));
    await clock.advance(minutes(1));

    const inst = makeMemoryInstance(stores, clock, {
      afterAskSaved: async () => {
        const leases = executionLeasesOf(stores.leases, clock, NO_LOSS);
        await writeStopRequest({ leases, trees: stores.trees }, TREE, {
          mode: InterruptMode.Immediate,
          ownerId: "alice",
          requestedAt: clock.now().toISOString(),
        });
      },
    });

    const result = await inst.ask();

    expect(result.isLifted).toBe(false);
    expect((await stores.leases.markedOf(TREE)).stop).toBeDefined();
    expect(await isHeld(stores)).toBe(true);
    expect(await stores.trees.findByIdInTree(TREE, HELD_STOP_KEY)).toBeDefined();
  });

  it("writeStopRequest still writes HELD_STOP_KEY when the hold is cleared between requestStop and the second pauseOf", async () => {
    const clock = new VirtualClock(new Date("2026-01-01T00:00:00Z"));
    const stores = makeMemoryStores(clock);
    await hold(stores, effect("call-1"));

    const stopLeases = {
      requestStop: async (tree: typeof TREE, mode: InterruptMode) => {
        const accepted = await stores.leases.requestStop(tree, mode);
        await stores.leases.clearFrameworkHold(tree);
        return accepted;
      },
      markedOf: stores.leases.markedOf.bind(stores.leases),
    };

    await writeStopRequest({ leases: stopLeases as never, trees: stores.trees }, TREE, {
      mode: InterruptMode.Immediate,
      ownerId: "alice",
      requestedAt: clock.now().toISOString(),
    });

    expect(await stores.trees.findByIdInTree(TREE, HELD_STOP_KEY)).toBeDefined();
  });

  it("a cancel requested during the lift leaves the hold standing", async () => {
    const clock = new VirtualClock(new Date("2026-01-01T00:00:00Z"));
    const stores = makeMemoryStores(clock);
    await sent(stores, "call-1");
    await hold(stores, effect("call-1"));
    await clock.advance(minutes(1));

    const inst = makeMemoryInstance(stores, clock, {
      afterAskSaved: async () => {
        await stores.leases.requestCancel(TREE);
      },
    });

    const result = await inst.ask();

    expect(result.isLifted).toBe(false);
    expect((await stores.leases.markedOf(TREE)).isCancelRequested).toBe(true);
    expect(await isHeld(stores)).toBe(true);
  });

  it("a pause requested during the lift leaves the hold standing", async () => {
    const clock = new VirtualClock(new Date("2026-01-01T00:00:00Z"));
    const stores = makeMemoryStores(clock);
    await sent(stores, "call-1");
    await hold(stores, effect("call-1"));
    await clock.advance(minutes(1));

    const inst = makeMemoryInstance(stores, clock, {
      afterAskSaved: async () => {
        await stores.leases.requestPause(TREE, { mode: InterruptMode.Immediate });
      },
    });

    const result = await inst.ask();

    expect(result.isLifted).toBe(false);
    expect((await stores.leases.markedOf(TREE)).pause).toBeDefined();
    expect(await isHeld(stores)).toBe(true);
  });

  it("an unparseable attemptStartedAt never makes a call due, leaves it to a person, and logs it", async () => {
    const clock = new VirtualClock(new Date("2026-01-01T00:00:00Z"));
    const stores = makeMemoryStores(clock);
    await sent(stores, "call-nan", { timeout: minutes(5) });
    const entry = [...stores.database.outboundCalls.entries()][0];
    if (entry === undefined) throw new Error("call-nan missing");
    const [rowKey, rowVal] = entry;
    stores.database.outboundCalls.set(rowKey, { ...rowVal, attemptStartedAt: "not-a-date" });
    await hold(stores, effect("call-nan"));
    await clock.advance(hours(2));

    const inst = makeMemoryInstance(stores, clock);
    const result = await inst.ask();

    expect(result.isLifted).toBe(false);
    expect(result.askAt).toBeUndefined();
    expect(await isHeld(stores)).toBe(true);
    expect(inst.codes).toContain("hold.call-time-unreadable");
    expect((await asksOf({ trees: stores.trees, tree: TREE }, "call-nan")).times).toBe(0);
  });
});
