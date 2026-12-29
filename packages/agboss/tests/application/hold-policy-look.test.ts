/**
 * #1552 AC2: the hold policy's look over a lease store two instances share (in memory and SQLite). Per held tree it
 * lifts onto a proven build — through the operator's own `liftedTree`, attributed to `system:hold-policy` —, else
 * cancels it with its undo once its opt-in `ttl` passed (`HoldUndoBlocked` keeps it held and escalates at once), else
 * tells somebody once per stage across the instances. Two instances racing a lift lift once; an instance that
 * registered no build acts on nothing; the cursor goes on across ticks; one tree's failure leaves the others.
 */
import { NO_LOSS } from "../../src/testing/contracts/lease-taker.js";
import { TEST_TAKE } from "../helpers/lease-take.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { executionLeasesOf } from "../../src/app/execution-leases.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { AGBossError } from "../../src/core/errors.js";
import { liftedTree } from "../../src/app/hold-changes.js";
import { OwnBuild } from "../../src/app/own-build.js";
import type { ChannelSender } from "../../src/channels/channel-sender.js";
import {
  HOLD_POLICY_PAGE,
  HoldPolicyAction,
  holdPolicyLookOf,
  type HoldPolicyActionRecord,
  type HoldPolicySources,
  type HoldPolicyWorkflow,
} from "../../src/application/hold-policy-look.js";
import { SettledNotices } from "../../src/application/settled-notices.js";
import type { HoldPolicy } from "../../src/application/hold-policy.js";
import type { Infrastructure } from "../../src/infrastructure/contracts.js";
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
import type { FrameworkLog } from "../../src/infrastructure/logger.js";
import type { OutboundCallRepository } from "../../src/infrastructure/outbound-call.repository.js";
import { SqliteExecutionLeaseRepository } from "../../src/infrastructure/sqlite/sqlite-execution-lease.repository.js";
import { SqliteExecutionTreeRepository } from "../../src/infrastructure/sqlite/sqlite-execution-tree.repository.js";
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
  readonly trees: ExecutionTreeRepository;
}

const kinds = storeTargets<Stores>(
  ({ clock, application, database }) => {
    const leases = new InMemoryExecutionLeaseRepository(storeClockOf(clock), application, database);
    return {
      leases,
      calls: new InMemoryOutboundCallRepository(storeClockOf(clock), database, leases),
      trees: new InMemoryExecutionTreeRepository(database),
    };
  },
  ({ clock, application, connection }) => ({
    leases: new SqliteExecutionLeaseRepository(connection(), storeClockOf(clock), application),
    calls: new SqliteOutboundCallRepository(connection(), storeClockOf(clock)),
    trees: new SqliteExecutionTreeRepository(connection()),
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
    ensureSnapshot: () => Promise.resolve(),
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
function logOf(): FrameworkLog & {
  readonly codes: string[];
  readonly entries: { code: string; message: string; subject: unknown }[];
} {
  const codes: string[] = [];
  const entries: { code: string; message: string; subject: unknown }[] = [];
  const keep = (code: string, message: string, subject?: unknown) => {
    codes.push(code);
    entries.push({ code, message, subject });
  };
  return { codes, entries, info: keep, warn: keep, error: keep };
}

/** A channel that counts its sends. */
function channelOf(): ChannelSender & { readonly sent: { pauseId: string; input: unknown }[] } {
  const sent: { pauseId: string; input: unknown }[] = [];
  return {
    sent,
    send: (ask) => {
      sent.push({ pauseId: ask.pauseId, input: ask.input });
      return Promise.resolve({ cancelled: true });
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
    cancel: () => Promise.resolve({ cancelled: true }),
    channelOf: () => channel,
    ...over,
  };
}

const pauses = new InMemoryPausedExecutionRepository();

/** A failure of a store, with its code. */
class StoreDownError extends AGBossError {
  static override readonly code: string = "store.down-for-test";
}

interface Instance {
  readonly look: { readonly name: string; readonly run: () => Promise<void> };
  /** How many times the look took a tree's lease. */
  readonly leasesTaken: { count: number };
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
    /** No meter: nothing counts the actions. */
    readonly isUnmetered?: boolean;
  } = {},
): Promise<Instance> {
  const gate = new LeaseGate();
  gate.close();
  const leases = executionLeasesOf(stores.leases, gate.clockOf(clock), NO_LOSS);
  const actions: HoldPolicyActionRecord[] = [];
  const leasesTaken = { count: 0 };
  const log = logOf();
  const records = options.records;
  const infrastructure = asFixture<Infrastructure>({
    executionLeases: stores.leases,
    outboundCalls: stores.calls,
    executionTrees: stores.trees,
    pausedExecutions: pauses,
    records: {
      findByTenantIdAndRunId: (_: string, root: string) =>
        Promise.resolve(
          records === undefined
            ? { threadId: `thread-of-${root}`, workflow: "desk-workflow" }
            : records[root],
        ),
      findOpenRootsByThread: () => Promise.resolve([]),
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
      leasesTaken.count += 1;
      const held = await leases.tryHold(tree, TEST_TAKE);
      if (held?.token === undefined) return undefined;
      return { token: held.token, release: () => held.release() };
    },
    onAction:
      options.isUnmetered === true
        ? undefined
        : (record) => {
            actions.push(record);
          },
  };
  return { look: holdPolicyLookOf(sources), actions, log, leasesTaken };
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
        actor: "system:hold-policy",
        reason: "auto-lift: compatible build build-3",
      });
    }),
  );

  it(
    "a lift another began after the look (a latched lift, the same epoch) is not this policy's to finish: no lift, no clear",
    withTarget(target, async ({ clock, first }) => {
      await first.leases.raiseFrameworkHold(ROOT, {
        reason: HoldReason.NoCompatibleBuild,
        heldByBuildId: "build-2",
      });
      const listed = first.leases.listFrameworkHolds.bind(first.leases);
      vi.spyOn(first.leases, "listFrameworkHolds").mockImplementationOnce(async (query) => {
        const page = await listed(query);
        await first.leases.latchHoldLift(ROOT);
        return page;
      });
      const cleared = vi.spyOn(first.leases, "clearFrameworkHold");
      const one = await instanceOf(first, clock);
      await one.look.run();

      expect(cleared).not.toHaveBeenCalled();
      expect((await first.leases.pauseOf(ROOT)).hold).toMatchObject({ holdEpoch: 1 });
      expect(one.actions.filter((record) => record.outcome === "lifted")).toEqual([]);
      expect(one.log.codes).not.toContain("hold.auto-lifted");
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
        return { cancelled: true };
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
        actor: { id: "system:hold-policy" },
        anyOwner: true,
        reason: `hold-ttl-expired (${String(days(1))}ms)`,
        heldBy: { rootExecutionId: "root-1", holdEpoch: 1 },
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

  describe("what each step of the look leaves behind", () => {
    const held = (
      stores: Stores,
      heldByBuildId = "build-2",
      reason = HoldReason.NoCompatibleBuild,
    ) => stores.leases.raiseFrameworkHold(ROOT, { reason, heldByBuildId });

    it(
      "the look is named; an instance without a meter acts the same, uncounted; the lift is logged with the build and the tree",
      withTarget(target, async ({ clock, first }) => {
        await held(first);
        const one = await instanceOf(first, clock, { isUnmetered: true });
        await one.look.run();

        expect(one.look.name).toBe("hold-policy");
        expect(one.actions).toEqual([]);
        expect((await first.leases.pauseOf(ROOT)).hold).toBeUndefined();
        expect(one.log.entries).toContainEqual({
          code: "hold.auto-lifted",
          message: expect.stringContaining(
            "lifted execution root-1 (no-compatible-build, epoch 1) onto build build-3",
          ) as string,
          subject: { executionId: "root-1", tenantId: "default" },
        });
      }),
    );

    it(
      "a lifted tree is done for the tick: no timed cancel though its ttl passed, and the lease is given back",
      withTarget(target, async ({ clock, first, second }) => {
        await held(first);
        const cancel = vi.fn<HoldPolicyWorkflow["cancel"]>(() =>
          Promise.resolve({ cancelled: true }),
        );
        const application: HoldPolicy = { [HoldReason.NoCompatibleBuild]: { ttl: minutes(1) } };
        const one = await instanceOf(first, clock, {
          workflow: workflowOf({ cancel }),
          application,
        });
        await clock.advance(minutes(1));
        await one.look.run();

        expect(cancel).not.toHaveBeenCalled();
        expect(one.actions.map((record) => record.action)).toEqual([HoldPolicyAction.AutoLift]);
        expect(await second.leases.acquire("default", "root-1", minutes(1))).toBeDefined();
      }),
    );

    it(
      "a proven tree whose lease another holds is not lifted, cancelled nor told this tick",
      withTarget(target, async ({ clock, first }) => {
        await held(first);
        await first.leases.acquire("default", "root-1", hours(1));
        const cancel = vi.fn<HoldPolicyWorkflow["cancel"]>(() =>
          Promise.resolve({ cancelled: true }),
        );
        const application: HoldPolicy = { [HoldReason.NoCompatibleBuild]: { ttl: minutes(1) } };
        const one = await instanceOf(first, clock, {
          workflow: workflowOf({ cancel }),
          application,
        });
        await clock.advance(minutes(1));
        await one.look.run();

        expect(cancel).not.toHaveBeenCalled();
        expect((await first.leases.pauseOf(ROOT)).hold).toBeDefined();
        expect(one.log.codes).not.toContain("hold.policy-failed");
        expect(one.actions).toEqual([
          {
            workflow: "desk-workflow",
            reason: HoldReason.NoCompatibleBuild,
            action: HoldPolicyAction.AutoLift,
            outcome: "gone",
          },
        ]);
      }),
    );

    it(
      "lifted and held again between the proof and the lift: the new hold is not lifted",
      withTarget(target, async ({ clock, first }) => {
        await held(first);
        const probe = vi.fn<HoldPolicyWorkflow["probe"]>(async () => {
          await first.leases.latchHoldLift(ROOT);
          await first.leases.clearFrameworkHold(ROOT);
          await held(first);
          return { isReadable: true, doValuesFit: true };
        });
        const one = await instanceOf(first, clock, { workflow: workflowOf({ probe }) });
        await one.look.run();

        expect((await first.leases.pauseOf(ROOT)).hold).toMatchObject({
          holdEpoch: 2,
          liftAt: null,
        });
      }),
    );

    it(
      "the escalated notice goes to escalateTo's channel and assignees",
      withTarget(target, async ({ clock, first }) => {
        await held(first, "build-3");
        class OnCallChannel {
          readonly name = "on-call";
        }
        const pager = channelOf();
        const onCall = channelOf();
        const workflow = workflowOf({
          channelOf: (cls) => (cls === OnCallChannel ? onCall : pager),
        });
        const application: HoldPolicy = {
          escalation: {
            channel: PagerChannel,
            assignees: ["ops"],
            escalateTo: { channel: OnCallChannel, assignees: ["cto"] },
          },
        };
        const one = await instanceOf(first, clock, { workflow, application });
        await clock.advance(hours(4));
        await one.look.run();

        expect(pager.sent.map((sent) => sent.pauseId)).toEqual([
          "hold-notice:root-1:epoch-1:initial",
        ]);
        expect(onCall.sent.map((sent) => sent.pauseId)).toEqual([
          "hold-notice:root-1:epoch-1:escalated",
        ]);
        expect(onCall.sent[0]?.input).toMatchObject({ assignees: ["cto"] });
        expect(pager.sent[0]?.input).toMatchObject({ assignees: ["ops"] });
      }),
    );

    it(
      "a tree whose root workflow this build does not have is told through the log, never lifted",
      withTarget(target, async ({ clock, first }) => {
        await held(first);
        const channelOfCalls = vi.fn<HoldPolicyWorkflow["channelOf"]>(() => channelOf());
        const one = await instanceOf(first, clock, {
          workflow: workflowOf({ channelOf: channelOfCalls }),
          application: { escalation: { channel: PagerChannel } },
          records: { "root-1": { threadId: "t-1", workflow: "other-workflow" } },
        });
        await one.look.run();

        expect((await first.leases.pauseOf(ROOT)).hold).toBeDefined();
        expect(channelOfCalls).not.toHaveBeenCalled();
        expect(one.log.codes).toEqual(["hold.escalation-due"]);
        expect(one.actions).toEqual([
          {
            workflow: "other-workflow",
            reason: HoldReason.NoCompatibleBuild,
            action: HoldPolicyAction.Escalation,
            outcome: "initial-logged",
          },
        ]);
      }),
    );

    it(
      "each instance takes the held tree's lease once for a notice, not at every tick; the next stage and the next hold once more",
      withTarget(target, async ({ clock, first, second }) => {
        const pager = channelOf();
        const application: HoldPolicy = {
          escalation: { channel: PagerChannel, escalateAfter: hours(1) },
        };
        const options = { workflow: workflowOf({ channel: pager }), application };
        const one = await instanceOf(first, clock, options);
        const two = await instanceOf(second, clock, options);
        const taken = () => [one.leasesTaken.count, two.leasesTaken.count];
        const ticks = async (): Promise<void> => {
          for (const { look } of [one, two, one, two, one, two]) await look.run();
        };
        await held(first, "build-3", HoldReason.RequiredInputMissing);
        await ticks();
        expect(taken()).toEqual([1, 1]);

        await clock.advance(hours(1));
        await ticks();
        expect(taken()).toEqual([2, 2]);

        await first.leases.clearFrameworkHold(ROOT);
        await held(first, "build-3", HoldReason.RequiredInputMissing);
        await ticks();
        expect(taken()).toEqual([3, 3]);
        expect(pager.sent).toHaveLength(3);
      }),
    );

    it(
      "a notice whose channel fails takes the lease again until it is told",
      withTarget(target, async ({ clock, first }) => {
        const send = vi
          .fn<ChannelSender["send"]>()
          .mockRejectedValueOnce(new Error("the pager is down"))
          .mockResolvedValue({ cancelled: true });
        const one = await instanceOf(first, clock, {
          workflow: workflowOf({ channel: { send } }),
          application: { escalation: { channel: PagerChannel } },
        });
        await held(first, "build-3", HoldReason.RequiredInputMissing);
        for (let tick = 0; tick < 4; tick += 1) await one.look.run();

        expect(send).toHaveBeenCalledTimes(2);
        expect(one.leasesTaken.count).toBe(2);
      }),
    );

    it(
      "an automatic lift that finds the lease taken by a notice lifts at the next tick",
      withTarget(target, async ({ clock, first, second }) => {
        await held(first);
        const notice = await second.leases.acquire("default", "root-1", hours(1));
        const one = await instanceOf(first, clock);
        await one.look.run();
        expect((await first.leases.pauseOf(ROOT)).hold).toBeDefined();

        if (notice !== undefined) await second.leases.release(notice);
        await one.look.run();
        expect((await first.leases.pauseOf(ROOT)).hold).toBeUndefined();
        expect(one.actions.map((record) => record.outcome)).toEqual(["gone", "lifted"]);
      }),
    );

    it(
      "an operator's lift goes through while a notice has the lease",
      withTarget(target, async ({ clock, first, second }) => {
        const hold = await held(first);
        const notice = await second.leases.acquire("default", "root-1", hours(1));
        const lifted = await liftedTree(
          {
            leases: first.leases,
            pauses,
            trees: {
              saveIfAbsentInTree: () => Promise.resolve(true),
              findByIdInTree: () => Promise.resolve(undefined),
            },
            records: {
              findByTenantIdAndRunId: () => Promise.resolve(undefined),
              findOpenRootsByThread: () => Promise.resolve([]),
            },
            clock,
          },
          { ...ROOT, hold },
        );

        expect(notice).toBeDefined();
        expect(lifted).toBe(true);
        expect((await first.leases.pauseOf(ROOT)).hold).toBeUndefined();
      }),
    );

    it(
      "a tree cancelled by its ttl is not told after: no lease is taken for a notice",
      withTarget(target, async ({ clock, first }) => {
        await held(first, "build-3", HoldReason.RequiredInputMissing);
        const cancel = vi.fn<HoldPolicyWorkflow["cancel"]>(async () => {
          await first.leases.clearFrameworkHold(ROOT);
          return { cancelled: true };
        });
        const application: HoldPolicy = { [HoldReason.RequiredInputMissing]: { ttl: minutes(1) } };
        const one = await instanceOf(first, clock, {
          workflow: workflowOf({ cancel }),
          application,
        });
        await clock.advance(minutes(1));
        await one.look.run();

        expect(cancel).toHaveBeenCalledTimes(1);
        expect(one.leasesTaken.count).toBe(0);
      }),
    );

    it(
      "a failed look is logged with the tree's ids; a ttl failure with its code",
      withTarget(target, async ({ clock, first }) => {
        await held(first, "build-3");
        const cancel = vi.fn<HoldPolicyWorkflow["cancel"]>(() =>
          Promise.reject(new StoreDownError("the store is down")),
        );
        const application: HoldPolicy = { [HoldReason.NoCompatibleBuild]: { ttl: minutes(1) } };
        const one = await instanceOf(first, clock, {
          workflow: workflowOf({ cancel }),
          application,
        });
        await clock.advance(minutes(1));
        await one.look.run();
        vi.spyOn(first.leases, "pauseOf").mockRejectedValue(new Error("the lease store is down"));
        await one.look.run();

        expect(one.log.entries).toContainEqual({
          code: "hold.ttl-failed",
          message:
            "the hold policy could not cancel held execution root-1 after its ttl (store.down-for-test): it stays held",
          subject: { executionId: "root-1", tenantId: "default" },
        });
        expect(one.log.entries).toContainEqual({
          code: "hold.policy-failed",
          message: expect.stringContaining(
            "could not look at held execution root-1: Error: the lease store is down",
          ) as string,
          subject: { executionId: "root-1", tenantId: "default" },
        });
      }),
    );
  });

  it(
    "a tree lifted between the listing and its notice is told nothing and nothing is counted",
    withTarget(target, async ({ clock, first }) => {
      await first.leases.raiseFrameworkHold(ROOT, {
        reason: HoldReason.RequiredInputMissing,
        heldByBuildId: "build-2",
      });
      const listed = first.leases.listFrameworkHolds.bind(first.leases);
      vi.spyOn(first.leases, "listFrameworkHolds").mockImplementationOnce(async (query) => {
        const page = await listed(query);
        await first.leases.latchHoldLift(ROOT);
        await first.leases.clearFrameworkHold(ROOT);
        return page;
      });
      const one = await instanceOf(first, clock);
      await clock.advance(hours(5));
      await one.look.run();

      expect(one.actions).toEqual([]);
      expect(one.log.codes).toEqual([]);
      expect(await first.calls.findAllByTenantIdAndRootExecutionId("default", "root-1")).toEqual(
        [],
      );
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
      // a cancel as `app.cancel` makes it, as far as the bound goes: the lease store's mark under the hold's epoch, then the tree's end
      const cancel = vi.fn<HoldPolicyWorkflow["cancel"]>(async (_thread, options) => {
        const marked = await stores.leases.requestCancel(ROOT, undefined, {
          expectedHoldEpoch: options.heldBy.holdEpoch,
        });
        if (marked) await stores.leases.clearFrameworkHold(ROOT);
        return { cancelled: marked };
      });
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

          expect(await first.leases.isCancelRequested(ROOT)).toBe(false);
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

        expect(reads).toBeGreaterThanOrEqual(1);
        // the cancel was asked and the lease store refused its mark under the row's lock: nothing written
        expect(cancel).toHaveBeenCalledTimes(1);
        expect(cancel.mock.calls[0]?.[1].heldBy).toEqual({
          rootExecutionId: "root-1",
          holdEpoch: 1,
        });
        expect(await first.leases.isCancelRequested(ROOT)).toBe(false);
        expect((await first.leases.pauseOf(ROOT)).hold).toMatchObject({ holdEpoch: 2 });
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

          expect(await first.leases.isCancelRequested(ROOT)).toBe(false);
          expect((await first.leases.pauseOf(ROOT)).hold).toBeUndefined();
          expect(one.log.codes).not.toContain("hold.policy-failed");
          expect(one.actions).toContainEqual({
            workflow: "desk-workflow",
            reason: HoldReason.RequiredInputMissing,
            action: HoldPolicyAction.TtlCancel,
            outcome: "gone",
          });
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

        expect(await first.leases.isCancelRequested(ROOT)).toBe(false);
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
      const cancel = vi.fn<HoldPolicyWorkflow["cancel"]>(() =>
        Promise.resolve({ cancelled: true }),
      );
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

  /** What an autoscaler reads of the tree: when the policy acts on it next. */
  const nextActionOf = async (leases: ExecutionLeaseRepository) =>
    (await leases.listFrameworkHolds({ limit: 1 })).items[0]?.nextActionAt;
  const QUIET_LIFT = { [HoldReason.NoCompatibleBuild]: { autoLift: false } } as const;

  it(
    "#786: due as it is raised; told, it is due again at the second notice, and never after it; written only when it changes",
    withTarget(target, async ({ clock, first }) => {
      await first.leases.raiseFrameworkHold(ROOT, { reason: HoldReason.NoCompatibleBuild });
      const heldAt = clock.now().getTime();
      expect(await nextActionOf(first.leases)).toBe(heldAt);
      const planned = vi.spyOn(first.leases, "planHoldAction");
      const application: HoldPolicy = { ...QUIET_LIFT, escalation: { escalateAfter: hours(1) } };
      const one = await instanceOf(first, clock, { application });

      await one.look.run();
      expect(await nextActionOf(first.leases)).toBe(heldAt + hours(1));
      await one.look.run();
      expect(planned).toHaveBeenCalledTimes(1);

      await clock.advance(hours(1));
      await one.look.run();
      expect(await nextActionOf(first.leases)).toBeNull();
      await one.look.run();
      expect(planned).toHaveBeenCalledTimes(2);
    }),
  );

  it(
    "#786: a notice whose channel failed is due again a while later, until it is told or given up",
    withTarget(target, async ({ clock, first }) => {
      await first.leases.raiseFrameworkHold(ROOT, { reason: HoldReason.NoCompatibleBuild });
      const heldAt = clock.now().getTime();
      const channel: ChannelSender = { send: () => Promise.reject(new Error("the pager is down")) };
      const application: HoldPolicy = {
        ...QUIET_LIFT,
        escalation: { channel: PagerChannel, escalateAfter: hours(1) },
      };
      const one = await instanceOf(first, clock, {
        application,
        workflow: workflowOf({ channel }),
      });

      await one.look.run();
      expect(await nextActionOf(first.leases)).toBe(heldAt + minutes(5));
      // the fifth try is the last: from then on the notice is the log's and the operator's
      for (let look = 0; look < 5; look += 1) await one.look.run();
      expect(await nextActionOf(first.leases)).toBe(heldAt + hours(1));
    }),
  );

  it(
    "#786: a build without the tree's workflow does not know its policy: it keeps nothing",
    withTarget(target, async ({ clock, first }) => {
      await first.leases.raiseFrameworkHold(ROOT, { reason: HoldReason.NoCompatibleBuild });
      const heldAt = clock.now().getTime();
      const one = await instanceOf(first, clock, {
        records: { "root-1": { threadId: "t", workflow: "other-workflow" } },
      });

      await one.look.run();

      expect(await nextActionOf(first.leases)).toBe(heldAt);
    }),
  );

  it(
    "#1851: a hold this build cannot name: its due instant stays as a newer build left it, told, late or failed",
    withTarget(target, async ({ clock, first }) => {
      const { leases } = first;
      await leases.raiseFrameworkHold(ROOT, { reason: HoldReason.Unrecognised });
      const heldAt = clock.now().getTime();
      const planned = vi.spyOn(leases, "planHoldAction");
      const one = await instanceOf(first, clock);
      const failing = await instanceOf(first, clock, {
        workflow: workflowOf({
          channelOf: () => {
            throw new StoreDownError("the channels are down");
          },
        }),
        application: { escalation: { channel: PagerChannel } },
      });

      await failing.look.run();
      expect(failing.log.codes).toContain("hold.policy-failed");
      expect(await nextActionOf(leases)).toBe(heldAt);
      // the first notice, then the second: neither is a newer build's action
      await one.look.run();
      expect(await nextActionOf(leases)).toBe(heldAt);
      await clock.advance(hours(4));
      await one.look.run();

      expect(one.actions.map((record) => record.action)).toEqual([
        HoldPolicyAction.Escalation,
        HoldPolicyAction.Escalation,
      ]);
      expect(await nextActionOf(leases)).toBe(heldAt);
      expect(planned).not.toHaveBeenCalled();
    }),
  );

  it(
    "#786: a plan is kept for its own hold only: not over a newer epoch, not once a lift began, not on a tree that is not held",
    withTarget(target, async ({ clock, first }) => {
      const { leases } = first;
      await leases.raiseFrameworkHold(ROOT, { reason: HoldReason.NoCompatibleBuild });
      await leases.clearFrameworkHold(ROOT);
      await leases.planHoldAction?.(ROOT, { holdEpoch: 1, at: 7 });
      await clock.advance(minutes(1));
      const again = await leases.raiseFrameworkHold(ROOT, { reason: HoldReason.NoCompatibleBuild });
      expect(await nextActionOf(leases)).toBe(again.heldAt);

      await leases.planHoldAction?.(ROOT, { holdEpoch: 1, at: 7 });
      expect(await nextActionOf(leases)).toBe(again.heldAt);
      await leases.planHoldAction?.(ROOT, { holdEpoch: 2, at: null });
      expect(await nextActionOf(leases)).toBeNull();
      // a repeat on a held tree changes nothing
      await leases.raiseFrameworkHold(ROOT, { reason: HoldReason.CheckpointUnreadable });
      expect(await nextActionOf(leases)).toBeNull();

      await leases.latchHoldLift(ROOT);
      await leases.planHoldAction?.(ROOT, { holdEpoch: 2, at: 9 });
      expect(await nextActionOf(leases)).toBeNull();
    }),
  );
});

describe("the notices an instance found settled", () => {
  it("are bounded: the oldest is forgotten first", () => {
    const settled = new SettledNotices(2);
    for (const key of ["a", "b", "b", "c"]) settled.add(key);

    expect(["a", "b", "c"].map((key) => settled.has(key))).toEqual([false, true, true]);
  });
});
