/**
 * #1552 AC2: the hold policy's look over a lease store two instances share (in memory and SQLite). Per held tree it
 * lifts onto a proven build — through the operator's own `liftedTree`, attributed to `system:hold-policy` —, else
 * cancels it with its undo once its opt-in `ttl` passed (`HoldUndoBlocked` keeps it held and escalates at once), else
 * tells somebody once per stage across the instances. Two instances racing a lift lift once; an instance that
 * registered no build acts on nothing; the cursor goes on across ticks; one tree's failure leaves the others.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { executionLeasesOf } from "../../src/app/execution-leases.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { OwnBuild } from "../../src/app/own-build.js";
import type { ChannelSender } from "../../src/channels/channel-sender.js";
import {
  HOLD_POLICY_ACTOR,
  HOLD_POLICY_PAGE,
  HoldPolicyAction,
  holdPolicyLookOf,
  type HoldPolicyActionRecord,
  type HoldPolicySources,
  type HoldPolicyWorkflow,
} from "../../src/application/hold-policy-look.js";
import type { HoldPolicy } from "../../src/application/hold-policy.js";
import type { Infrastructure } from "../../src/infrastructure/contracts.js";
import {
  HoldReason,
  InMemoryExecutionLeaseRepository,
  type ExecutionLeaseRepository,
} from "../../src/infrastructure/execution-lease.repository.js";
import { InMemoryOutboundCallRepository } from "../../src/infrastructure/in-memory-outbound-call.repository.js";
import { InMemoryPausedExecutionRepository } from "../../src/infrastructure/in-memory-paused-execution.repository.js";
import type { FrameworkLog } from "../../src/infrastructure/logger.js";
import type { OutboundCallRepository } from "../../src/infrastructure/outbound-call.repository.js";
import { SqliteExecutionLeaseRepository } from "../../src/infrastructure/sqlite/sqlite-execution-lease.repository.js";
import { SqliteOutboundCallRepository } from "../../src/infrastructure/sqlite/sqlite-outbound-call.repository.js";
import { BuildStatus } from "../../src/manifest/build-status.js";
import {
  SNAPSHOT_FORMAT_VERSION,
  snapshotHashOf,
  type ResumeSnapshot,
} from "../../src/resume/resume-snapshot.js";
import { withTarget } from "../../src/testing/contracts/instance-context.js";
import type { VirtualClock } from "../../src/testing/clock.js";
import { LeaseGate } from "../../src/testing/leases.js";
import {
  StatusTrigger,
  ThreadStatus,
  type BuildStore,
  type ExecutionBuild,
} from "../../src/turns/index.js";
import { days, hours, minutes, ms } from "../../src/units/index.js";
import { asFixture } from "../helpers/as-fixture.js";
import { storeTargets } from "../infrastructure/contracts/store-kinds.js";
import { storeClockOf } from "../helpers/store-clock.js";

interface Stores {
  readonly leases: ExecutionLeaseRepository;
  readonly calls: OutboundCallRepository;
}

const kinds = storeTargets<Stores>(
  ({ clock, application, database }) => {
    const leases = new InMemoryExecutionLeaseRepository(storeClockOf(clock), application, database);
    return {
      leases,
      calls: new InMemoryOutboundCallRepository(storeClockOf(clock), database, leases),
    };
  },
  ({ clock, application, connection }) => ({
    leases: new SqliteExecutionLeaseRepository(connection(), storeClockOf(clock), application),
    calls: new SqliteOutboundCallRepository(connection(), storeClockOf(clock)),
  }),
);

const SNAPSHOT: ResumeSnapshot = {
  snapshotFormatVersion: SNAPSHOT_FORMAT_VERSION,
  application: "shop",
  workflows: {},
};

let taken: ExecutionBuild;

beforeEach(() => {
  const ref = { buildId: "build-1", snapshotHash: snapshotHashOf(SNAPSHOT), buildSequence: 1 };
  taken = { application: "shop", started: ref, latest: ref };
});

/** This instance's build: `build-3` (rank 3), or none registered. */
async function ownOf(
  clock: VirtualClock,
  buildId = "build-3",
  registers = true,
): Promise<OwnBuild> {
  const store = asFixture<BuildStore>({
    registerBuild: (one: { buildId: string; snapshotHash: string }) =>
      Promise.resolve({ ...one, buildSequence: 3, isNew: true, drift: [] }),
    heartbeatBuild: () => Promise.resolve(3),
    buildSequenceOf: () => Promise.resolve(3),
    executionBuild: () => Promise.resolve(taken),
    findSnapshot: () => Promise.resolve(undefined),
  });
  const own = new OwnBuild({
    application: "shop",
    instanceId: buildId,
    buildId,
    snapshot: SNAPSHOT,
    snapshotHash: snapshotHashOf(SNAPSHOT),
    records: store,
    clock,
    log: { info: () => undefined, warn: () => undefined, error: () => undefined },
    registers,
  });
  await own.register({});
  return own;
}

/** A log that keeps its codes. */
function logOf(): FrameworkLog & { readonly codes: string[] } {
  const codes: string[] = [];
  const keep = (code: string) => {
    codes.push(code);
  };
  return { codes, info: keep, warn: keep, error: keep };
}

/** A channel that counts its sends. */
function channelOf(): ChannelSender & { readonly sent: { pauseId: string; input: unknown }[] } {
  const sent: { pauseId: string; input: unknown }[] = [];
  return {
    sent,
    send: (ask) => {
      sent.push({ pauseId: ask.pauseId, input: ask.input });
      return Promise.resolve({});
    },
  };
}

class PagerChannel {
  readonly name = "PagerChannel";
}

/** The workflow `desk-workflow` of the build. */
function workflowOf(
  over: Partial<HoldPolicyWorkflow> & { readonly channel?: ChannelSender } = {},
): HoldPolicyWorkflow {
  const channel = over.channel ?? channelOf();
  return {
    probe: () => Promise.resolve({ isReadable: true, doValuesFit: true }),
    cancel: () => Promise.resolve({}),
    channelOf: () => channel,
    ...over,
  };
}

const pauses = new InMemoryPausedExecutionRepository();

interface Instance {
  readonly look: { readonly run: () => Promise<void> };
  readonly actions: HoldPolicyActionRecord[];
  readonly log: ReturnType<typeof logOf>;
}

/** One instance's look over its stores. */
async function instanceOf(
  stores: Stores,
  clock: VirtualClock,
  options: {
    readonly workflow?: HoldPolicyWorkflow;
    readonly application?: HoldPolicy;
    readonly buildId?: string;
    readonly registers?: boolean;
    readonly records?: Record<string, { threadId: string; workflow: string } | undefined>;
  } = {},
): Promise<Instance> {
  const gate = new LeaseGate();
  gate.close();
  const leases = executionLeasesOf(stores.leases, gate.clockOf(clock));
  const actions: HoldPolicyActionRecord[] = [];
  const log = logOf();
  const records = options.records;
  const infrastructure = asFixture<Infrastructure>({
    executionLeases: stores.leases,
    outboundCalls: stores.calls,
    pausedExecutions: pauses,
    records: {
      findByTenantIdAndRunId: (_: string, root: string) =>
        Promise.resolve(
          records === undefined
            ? { threadId: `thread-of-${root}`, workflow: "desk-workflow" }
            : records[root],
        ),
      lastTurns: () => Promise.resolve([]),
    },
    clock,
  });
  const sources: HoldPolicySources = {
    own: await ownOf(clock, options.buildId, options.registers),
    build: { status: BuildStatus.Attested, buildId: "manifest-3" },
    infrastructure,
    log,
    application: options.application,
    workflows: new Map([["desk-workflow", options.workflow ?? workflowOf()]]),
    configHashes: new Set(["config-3"]),
    takeLease: async (tree) => {
      const held = await leases.tryHold(tree);
      if (held?.token === undefined) return undefined;
      return { token: held.token, release: () => held.release() };
    },
    onAction: (record) => {
      actions.push(record);
    },
  };
  return { look: holdPolicyLookOf(sources), actions, log };
}

const ROOT = { tenantId: "default", rootExecutionId: "root-1" };

describe.each(kinds)("#1552 AC2: the hold policy's look ($name)", (target) => {
  it(
    "a compatible build lifts the tree once — two instances racing — through the operator's lift, attributed to system:hold-policy",
    withTarget(target, async ({ clock, first, second }) => {
      await first.leases.raiseFrameworkHold(ROOT, {
        reason: HoldReason.NoCompatibleBuild,
        heldByBuildId: "build-2",
      });
      const cleared = vi.spyOn(first.leases, "clearFrameworkHold");
      const one = await instanceOf(first, clock);
      const two = await instanceOf(second, clock);
      await Promise.all([one.look.run(), two.look.run()]);

      expect((await first.leases.pauseOf(ROOT)).hold).toBeUndefined();
      const lifted = [...one.actions, ...two.actions].filter(
        (record) => record.outcome === "lifted",
      );
      expect(lifted).toEqual([
        {
          workflow: "desk-workflow",
          reason: HoldReason.NoCompatibleBuild,
          action: HoldPolicyAction.AutoLift,
          outcome: "lifted",
        },
      ]);
      expect(
        [...one.log.codes, ...two.log.codes].filter((code) => code === "hold.auto-lifted"),
      ).toHaveLength(1);
      // the history row of the lift: the same trigger as an operator's, the system as the actor
      const transitions = cleared.mock.calls.map(([, transition]) => transition);
      expect(transitions).toContainEqual({
        tenantId: "default",
        threadId: "thread-of-root-1",
        toStatus: ThreadStatus.Paused,
        trigger: StatusTrigger.LiftHold,
        actor: HOLD_POLICY_ACTOR,
        reason: "auto-lift: compatible build build-3",
      });
    }),
  );

  it(
    "the build that held the tree never lifts it: it tells somebody instead, once, and the escalated notice after 4 hours",
    withTarget(target, async ({ clock, first, second }) => {
      await first.leases.raiseFrameworkHold(ROOT, {
        reason: HoldReason.NoCompatibleBuild,
        heldByBuildId: "build-2",
      });
      const channel = channelOf();
      const workflow = workflowOf({ channel });
      const application: HoldPolicy = { escalation: { channel: PagerChannel, assignees: ["ops"] } };
      const one = await instanceOf(first, clock, { buildId: "build-2", workflow, application });
      const two = await instanceOf(second, clock, { buildId: "build-2", workflow, application });
      await Promise.all([one.look.run(), two.look.run()]);
      await clock.advance(ms(hours(4) - 1));
      await Promise.all([one.look.run(), two.look.run()]);
      expect(channel.sent.map((one) => one.pauseId)).toEqual([
        "hold-notice:root-1:epoch-1:initial",
      ]);
      await clock.advance(ms(1));
      await Promise.all([one.look.run(), two.look.run()]);
      await one.look.run();

      expect((await first.leases.pauseOf(ROOT)).hold).toBeDefined();
      expect(channel.sent.map((one) => one.pauseId)).toEqual([
        "hold-notice:root-1:epoch-1:initial",
        "hold-notice:root-1:epoch-1:escalated",
      ]);
      expect(channel.sent[1]?.input).toMatchObject({
        stage: "escalated",
        assignees: ["ops"],
        workflow: "desk-workflow",
      });
      expect([...one.actions, ...two.actions].map((record) => record.outcome).sort()).toEqual([
        "escalated-sent",
        "initial-sent",
      ]);
    }),
  );

  it(
    "an opt-in ttl cancels the tree with its undo once it passed, attributed to the system — and nothing is told",
    withTarget(target, async ({ clock, first }) => {
      await first.leases.raiseFrameworkHold(ROOT, {
        reason: HoldReason.RequiredInputMissing,
        heldByBuildId: "build-2",
      });
      const cancel = vi.fn<HoldPolicyWorkflow["cancel"]>(async () => {
        await first.leases.clearFrameworkHold(ROOT);
        return {};
      });
      const channel = channelOf();
      const application: HoldPolicy = {
        [HoldReason.RequiredInputMissing]: { ttl: days(1), escalation: { channel: PagerChannel } },
      };
      const one = await instanceOf(first, clock, {
        workflow: workflowOf({ cancel, channel }),
        application,
      });
      await one.look.run();
      expect(cancel).not.toHaveBeenCalled();
      await clock.advance(days(1));
      await one.look.run();

      expect(cancel).toHaveBeenCalledWith("thread-of-root-1", {
        tenantId: "default",
        ownerId: HOLD_POLICY_ACTOR,
        reason: `hold-ttl-expired (${String(days(1))}ms)`,
      });
      expect(one.actions).toContainEqual({
        workflow: "desk-workflow",
        reason: HoldReason.RequiredInputMissing,
        action: HoldPolicyAction.TtlCancel,
        outcome: "cancelled",
      });
      // the initial notice went out before the ttl; nothing after the cancel
      expect(channel.sent.map((one) => one.pauseId)).toEqual([
        "hold-notice:root-1:epoch-1:initial",
      ]);
    }),
  );

  it(
    "a ttl cancel whose undo is blocked fails closed: the tree stays held, the system is told at once (both notices)",
    withTarget(target, async ({ clock, first }) => {
      await first.leases.raiseFrameworkHold(ROOT, {
        reason: HoldReason.NoCompatibleBuild,
        heldByBuildId: "build-3",
      });
      const blocked = new ExecutionError.HoldUndoBlocked({
        message: "its checkpoint cannot be unsealed",
      });
      const channel = channelOf();
      const cancel = vi.fn<HoldPolicyWorkflow["cancel"]>(() => Promise.reject(blocked));
      const application: HoldPolicy = {
        escalation: { channel: PagerChannel },
        [HoldReason.NoCompatibleBuild]: { ttl: hours(1) },
      };
      const one = await instanceOf(first, clock, {
        workflow: workflowOf({ cancel, channel }),
        application,
      });
      await clock.advance(hours(1));
      await one.look.run();

      expect(cancel).toHaveBeenCalledTimes(1);
      expect((await first.leases.pauseOf(ROOT)).hold).toBeDefined();
      expect(one.log.codes).toContain("hold.ttl-undo-blocked");
      expect(one.actions).toContainEqual({
        workflow: "desk-workflow",
        reason: HoldReason.NoCompatibleBuild,
        action: HoldPolicyAction.TtlCancel,
        outcome: "undo-blocked",
      });
      expect(channel.sent.map((one) => one.pauseId)).toEqual([
        "hold-notice:root-1:epoch-1:initial",
        "hold-notice:root-1:epoch-1:escalated",
      ]);
    }),
  );

  it(
    "a ttl cancel that fails otherwise keeps the tree held and is told only when it is due",
    withTarget(target, async ({ clock, first }) => {
      await first.leases.raiseFrameworkHold(ROOT, {
        reason: HoldReason.NoCompatibleBuild,
        heldByBuildId: "build-3",
      });
      const channel = channelOf();
      const cancel = vi.fn<HoldPolicyWorkflow["cancel"]>(() =>
        Promise.reject(Object.assign(new Error("down"), { code: "store.call-timeout" })),
      );
      const application: HoldPolicy = {
        escalation: { channel: PagerChannel },
        [HoldReason.NoCompatibleBuild]: { ttl: hours(1) },
      };
      const one = await instanceOf(first, clock, {
        workflow: workflowOf({ cancel, channel }),
        application,
      });
      await clock.advance(hours(1));
      await one.look.run();

      expect(one.log.codes).toContain("hold.ttl-failed");
      expect(one.actions.map((record) => record.outcome)).toEqual(["failed", "initial-sent"]);
      expect(channel.sent).toHaveLength(1);
    }),
  );

  describe("a timed cancel is bound to the hold whose ttl passed", () => {
    const application: HoldPolicy = {
      escalation: { enabled: false },
      [HoldReason.RequiredInputMissing]: { ttl: hours(1) },
      [HoldReason.RestoredValueInvalid]: { ttl: days(30), autoLift: false },
    };

    /** The tree held for `reason` an hour ago, the look's instance, and its cancel. */
    async function heldAnHour(stores: Stores, clock: VirtualClock) {
      await stores.leases.raiseFrameworkHold(ROOT, {
        reason: HoldReason.RequiredInputMissing,
        heldByBuildId: "build-2",
      });
      const cancel = vi.fn<HoldPolicyWorkflow["cancel"]>(() => Promise.resolve({}));
      const one = await instanceOf(stores, clock, {
        workflow: workflowOf({ cancel }),
        application,
      });
      await clock.advance(hours(1));
      return { one, cancel };
    }

    /** Lifted, then held again (a new epoch), as a lift and a later pass would. */
    async function liftedAndHeldAgain(stores: Stores, reason: HoldReason): Promise<void> {
      await stores.leases.latchHoldLift(ROOT);
      await stores.leases.clearFrameworkHold(ROOT);
      await stores.leases.raiseFrameworkHold(ROOT, { reason, heldByBuildId: "build-2" });
    }

    it.each([HoldReason.RequiredInputMissing, HoldReason.RestoredValueInvalid])(
      "lifted and held again (%s, epoch 2) between the look and the cancel: nothing is cancelled",
      (reason) =>
        withTarget(target, async ({ clock, first }) => {
          const { one, cancel } = await heldAnHour(first, clock);
          const listed = first.leases.listFrameworkHolds.bind(first.leases);
          vi.spyOn(first.leases, "listFrameworkHolds").mockImplementationOnce(async (query) => {
            const page = await listed(query);
            await liftedAndHeldAgain(first, reason);
            return page;
          });
          await one.look.run();

          expect(cancel).not.toHaveBeenCalled();
          expect((await first.leases.pauseOf(ROOT)).hold).toMatchObject({ reason, holdEpoch: 2 });
        })(),
    );

    it(
      "lifted and held again in the narrowest window — after the cancel selected the tree, before it cancels: nothing is cancelled",
      withTarget(target, async ({ clock, first }) => {
        const { one, cancel } = await heldAnHour(first, clock);
        const read = first.leases.pauseOf.bind(first.leases);
        let reads = 0;
        vi.spyOn(first.leases, "pauseOf").mockImplementation(async (tree) => {
          const marks = await read(tree);
          reads += 1;
          // the cancel's selection is the first read of the tree: the hold moves on right after it
          if (reads === 1) await liftedAndHeldAgain(first, HoldReason.RequiredInputMissing);
          return marks;
        });
        await one.look.run();

        expect(reads).toBeGreaterThanOrEqual(2);
        expect(cancel).not.toHaveBeenCalled();
        expect(one.actions).toContainEqual({
          workflow: "desk-workflow",
          reason: HoldReason.RequiredInputMissing,
          action: HoldPolicyAction.TtlCancel,
          outcome: "gone",
        });
      }),
    );

    it.each([
      ["an operator's lift", "lift"],
      ["an operator's cancel", "cancel"],
    ] as const)(
      "%s between the look and the cancel: exactly one outcome — the operator's",
      (_, operator) =>
        withTarget(target, async ({ clock, first }) => {
          const { one, cancel } = await heldAnHour(first, clock);
          const listed = first.leases.listFrameworkHolds.bind(first.leases);
          vi.spyOn(first.leases, "listFrameworkHolds").mockImplementationOnce(async (query) => {
            const page = await listed(query);
            // a lift latches then clears; a cancel's end clears the hold with the tree
            if (operator === "lift") await first.leases.latchHoldLift(ROOT);
            await first.leases.clearFrameworkHold(ROOT);
            return page;
          });
          await one.look.run();

          expect(cancel).not.toHaveBeenCalled();
          expect((await first.leases.pauseOf(ROOT)).hold).toBeUndefined();
        })(),
    );

    it(
      "a lift begun by another (lift_at latched, not finished) is not cancelled under it",
      withTarget(target, async ({ clock, first }) => {
        const { one, cancel } = await heldAnHour(first, clock);
        const listed = first.leases.listFrameworkHolds.bind(first.leases);
        vi.spyOn(first.leases, "listFrameworkHolds").mockImplementationOnce(async (query) => {
          const page = await listed(query);
          await first.leases.latchHoldLift(ROOT);
          return page;
        });
        await one.look.run();

        expect(cancel).not.toHaveBeenCalled();
      }),
    );
  });

  it(
    "an instance that registered no build (an operator's read) changes and tells nothing",
    withTarget(target, async ({ clock, first }) => {
      await first.leases.raiseFrameworkHold(ROOT, {
        reason: HoldReason.NoCompatibleBuild,
        heldByBuildId: "build-2",
      });
      const listed = vi.spyOn(first.leases, "listFrameworkHolds");
      const channel = channelOf();
      const one = await instanceOf(first, clock, {
        registers: false,
        workflow: workflowOf({ channel }),
      });
      await one.look.run();

      expect(listed).not.toHaveBeenCalled();
      expect((await first.leases.pauseOf(ROOT)).hold).toBeDefined();
      expect(channel.sent).toEqual([]);
      expect(await first.calls.findAllByTenantIdAndRootExecutionId("default", "root-1")).toEqual(
        [],
      );
    }),
  );

  it(
    "the held trees are read a page per tick: the cursor goes on, then starts over",
    withTarget(target, async ({ clock, first }) => {
      for (let n = 0; n < HOLD_POLICY_PAGE + 5; n += 1)
        await first.leases.raiseFrameworkHold(
          { tenantId: "default", rootExecutionId: `root-${String(n).padStart(3, "0")}` },
          { reason: HoldReason.CheckpointUnreadable, heldByBuildId: "build-2" },
        );
      const listed = vi.spyOn(first.leases, "listFrameworkHolds");
      const one = await instanceOf(first, clock);
      await one.look.run();
      await one.look.run();
      await one.look.run();

      expect(listed.mock.calls.map(([query]) => query)).toEqual([
        { limit: HOLD_POLICY_PAGE, after: undefined },
        { limit: HOLD_POLICY_PAGE, after: expect.any(String) as string },
        { limit: HOLD_POLICY_PAGE, after: undefined },
      ]);
      const told = await first.calls.findAllByTenantIdAndRootExecutionId("default", "root-054");
      expect(told).toHaveLength(1);
      expect(one.log.codes.filter((code) => code === "hold.escalation-due")).toHaveLength(
        HOLD_POLICY_PAGE + 5,
      );
    }),
  );

  it(
    "one tree whose look fails is logged; the others are looked at",
    withTarget(target, async ({ clock, first }) => {
      await first.leases.raiseFrameworkHold(
        { tenantId: "default", rootExecutionId: "root-a" },
        { reason: HoldReason.RestoredValueInvalid, heldByBuildId: "build-2" },
      );
      await first.leases.raiseFrameworkHold(
        { tenantId: "default", rootExecutionId: "root-b" },
        { reason: HoldReason.RestoredValueInvalid, heldByBuildId: "build-2" },
      );
      const probe = vi.fn<HoldPolicyWorkflow["probe"]>((tree) =>
        tree.rootExecutionId === "root-a"
          ? Promise.reject(new Error("the checkpoint store is down"))
          : Promise.resolve({ isReadable: true, doValuesFit: true }),
      );
      const one = await instanceOf(first, clock, { workflow: workflowOf({ probe }) });
      await one.look.run();

      expect(one.log.codes).toContain("hold.policy-failed");
      expect(
        (await first.leases.pauseOf({ tenantId: "default", rootExecutionId: "root-a" })).hold,
      ).toBeDefined();
      expect(
        (await first.leases.pauseOf({ tenantId: "default", rootExecutionId: "root-b" })).hold,
      ).toBeUndefined();
    }),
  );

  it(
    "a tree whose record is gone is never lifted nor cancelled: the defaults tell somebody",
    withTarget(target, async ({ clock, first }) => {
      await first.leases.raiseFrameworkHold(ROOT, {
        reason: HoldReason.NoCompatibleBuild,
        heldByBuildId: "build-2",
      });
      const cancel = vi.fn<HoldPolicyWorkflow["cancel"]>(() => Promise.resolve({}));
      const application: HoldPolicy = { [HoldReason.NoCompatibleBuild]: { ttl: minutes(1) } };
      const one = await instanceOf(first, clock, {
        records: {},
        application,
        workflow: workflowOf({ cancel }),
      });
      await clock.advance(minutes(1));
      await one.look.run();

      expect(cancel).not.toHaveBeenCalled();
      expect((await first.leases.pauseOf(ROOT)).hold).toBeDefined();
      expect(one.actions).toEqual([
        {
          workflow: "unknown",
          reason: HoldReason.NoCompatibleBuild,
          action: HoldPolicyAction.Escalation,
          outcome: "initial-logged",
        },
      ]);
    }),
  );

  it(
    "escalation off for a reason: nothing is told, nothing recorded",
    withTarget(target, async ({ clock, first }) => {
      await first.leases.raiseFrameworkHold(ROOT, {
        reason: HoldReason.CheckpointUnreadable,
        heldByBuildId: "build-2",
      });
      const one = await instanceOf(first, clock, {
        application: { [HoldReason.CheckpointUnreadable]: { escalation: false } },
      });
      await clock.advance(hours(5));
      await one.look.run();

      expect(one.actions).toEqual([]);
      expect(await first.calls.findAllByTenantIdAndRootExecutionId("default", "root-1")).toEqual(
        [],
      );
    }),
  );

  it(
    "an auto-lift that finds the hold gone (another instance or the operator lifted it first) is counted gone",
    withTarget(target, async ({ clock, first }) => {
      await first.leases.raiseFrameworkHold(ROOT, {
        reason: HoldReason.NoCompatibleBuild,
        heldByBuildId: "build-2",
      });
      const probe = vi.fn<HoldPolicyWorkflow["probe"]>(async () => {
        // the operator's lift lands between the proof and the lift
        await first.leases.latchHoldLift(ROOT);
        await first.leases.clearFrameworkHold(ROOT);
        return { isReadable: true, doValuesFit: true };
      });
      const one = await instanceOf(first, clock, { workflow: workflowOf({ probe }) });
      await one.look.run();

      expect(one.actions).toContainEqual({
        workflow: "desk-workflow",
        reason: HoldReason.NoCompatibleBuild,
        action: HoldPolicyAction.AutoLift,
        outcome: "gone",
      });
      expect(one.log.codes).not.toContain("hold.auto-lifted");
    }),
  );
});
