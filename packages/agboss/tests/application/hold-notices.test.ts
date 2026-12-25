/**
 * #1552 AC2 (b): a hold's notices go out once across the cluster. Two instances of one application share a lease
 * store and its outbound-call store (in memory and SQLite); each notice of a hold — `initial`, `escalated` — is
 * claimed through `OutboundCallRepository` under the held tree's own lease, so two pods never page twice, a send that
 * failed or whose sender died is tried again by one instance only, and a notice is given up after its attempts.
 */
import { NO_LOSS } from "../../src/testing/contracts/lease-taker.js";
import { TEST_TAKE } from "../helpers/lease-take.js";
import { describe, expect, it, vi } from "vitest";
import { executionLeasesOf } from "../../src/app/execution-leases.js";
import type { ChannelSender } from "../../src/channels/channel-sender.js";
import { HoldEscalationStage } from "../../src/channels/hold-targets.js";
import {
  MAX_NOTICE_ATTEMPTS,
  noticeInputOf,
  noticeKeyOf,
  NoticeOutcome,
  sentNotice,
  type HoldNotice,
  type NoticeSources,
} from "../../src/application/hold-notices.js";
import {
  HoldReason,
  type HeldTree,
  type ExecutionLeaseRepository,
  InMemoryExecutionLeaseRepository,
} from "../../src/infrastructure/execution-lease.repository.js";
import { InMemoryOutboundCallRepository } from "../../src/infrastructure/in-memory-outbound-call.repository.js";
import {
  OutboundCallStatus,
  type OutboundCallRepository,
} from "../../src/infrastructure/outbound-call.repository.js";
import { SqliteExecutionLeaseRepository } from "../../src/infrastructure/sqlite/sqlite-execution-lease.repository.js";
import { SqliteOutboundCallRepository } from "../../src/infrastructure/sqlite/sqlite-outbound-call.repository.js";
import { withTarget } from "../../src/testing/contracts/instance-context.js";
import type { VirtualClock } from "../../src/testing/clock.js";
import { LeaseGate } from "../../src/testing/leases.js";
import type { FrameworkLog } from "../../src/infrastructure/logger.js";
import { days, hours } from "../../src/units/index.js";
import { asFixture } from "../helpers/as-fixture.js";
import { storeTargets } from "../infrastructure/contracts/store-kinds.js";
import { storeClockOf } from "../helpers/store-clock.js";

/** One instance's stores: the lease store and the outbound-call store of its database. */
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

const ROOT = { tenantId: "acme", rootExecutionId: "root-1" };

/** A log that keeps what it was told. */
function logOf(): FrameworkLog & {
  readonly warned: string[];
  readonly entries: { code: string; message: string; subject: unknown }[];
} {
  const warned: string[] = [];
  const entries: { code: string; message: string; subject: unknown }[] = [];
  return {
    warned,
    entries,
    info: () => undefined,
    warn: (code, message, subject) => {
      warned.push(code);
      entries.push({ code, message, subject });
    },
    error: () => undefined,
  };
}

/** The notice sources of one instance: its lease timers on a gate held closed (they never fire). */
function sourcesOf(stores: Stores, clock: VirtualClock, log: FrameworkLog): NoticeSources {
  const gate = new LeaseGate();
  gate.close();
  const leases = executionLeasesOf(stores.leases, gate.clockOf(clock), NO_LOSS);
  return {
    outboundCalls: stores.calls,
    log,
    now: () => clock.now(),
    isStillHeld: async (tree) =>
      (await stores.leases.pauseOf(tree)).hold?.holdEpoch === tree.hold.holdEpoch,
    effectsOf: () => Promise.resolve([]),
    onLiftOf: () => Promise.resolve("continues"),
    takeLease: async (tree) => {
      const held = await leases.tryHold(tree, TEST_TAKE);
      if (held?.token === undefined) return undefined;
      return { token: held.token, release: () => held.release() };
    },
  };
}

/** A channel that counts its sends; `fail` makes the next sends throw. */
function channelOf(fail = 0): ChannelSender & { readonly sent: unknown[] } {
  const sent: unknown[] = [];
  let failures = fail;
  return {
    sent,
    send: (ask) => {
      sent.push(ask);
      if (failures > 0) {
        failures -= 1;
        return Promise.reject(new Error("the pager is down"));
      }
      return Promise.resolve({ reference: "ticket-1" });
    },
  };
}

/** The tree, held on `stores`. */
async function heldOn(stores: Stores, reason = HoldReason.NoCompatibleBuild): Promise<HeldTree> {
  const hold = await stores.leases.raiseFrameworkHold(ROOT, { reason, heldByBuildId: "build-2" });
  return { ...ROOT, hold };
}

const noticeOf = (
  tree: HeldTree,
  channel: ChannelSender | undefined,
  stage = HoldEscalationStage.Initial,
): HoldNotice => ({
  tree,
  record: { threadId: "thread-1", workflow: "desk-workflow" } as never,
  stage,
  channel,
  assignees: ["ops"],
});

describe.each(kinds)(
  "#1552 AC2 (b): one notice per hold and stage across instances ($name)",
  (target) => {
    it(
      "two instances race the initial notice: the channel is told once, the other finds it claimed",
      withTarget(target, async ({ clock, first, second }) => {
        const tree = await heldOn(first);
        const channel = channelOf();
        const outcomes = await Promise.all([
          sentNotice(sourcesOf(first, clock, logOf()), noticeOf(tree, channel)),
          sentNotice(sourcesOf(second, clock, logOf()), noticeOf(tree, channel)),
        ]);
        // and once both are done, either instance looking again finds it told
        const again = await sentNotice(sourcesOf(second, clock, logOf()), noticeOf(tree, channel));

        expect(channel.sent).toHaveLength(1);
        expect(outcomes.filter((outcome) => outcome === NoticeOutcome.Sent)).toHaveLength(1);
        expect(again).toBe(NoticeOutcome.Already);
        const [row] = await first.calls.findAllByTenantIdAndRootExecutionId("acme", "root-1");
        expect(row).toMatchObject({
          status: OutboundCallStatus.Completed,
          name: "hold-notice",
          idempotencyKey: "hold-notice:root-1:epoch-1:initial",
          operation: "initial",
          attempt: 1,
        });
      }),
    );

    it(
      "the escalated notice is a notice of its own, and a new hold of the tree (its next epoch) is told again",
      withTarget(target, async ({ clock, first, second }) => {
        const tree = await heldOn(first);
        const channel = channelOf();
        await sentNotice(sourcesOf(first, clock, logOf()), noticeOf(tree, channel));
        const escalated = await sentNotice(
          sourcesOf(second, clock, logOf()),
          noticeOf(tree, channel, HoldEscalationStage.Escalated),
        );
        await first.leases.clearFrameworkHold(ROOT);
        const again = await heldOn(second);
        const next = await sentNotice(sourcesOf(second, clock, logOf()), noticeOf(again, channel));

        expect(escalated).toBe(NoticeOutcome.Sent);
        expect(again.hold.holdEpoch).toBe(2);
        expect(next).toBe(NoticeOutcome.Sent);
        expect(channel.sent).toHaveLength(3);
        expect((channel.sent as { pauseId: string }[]).map((one) => one.pauseId)).toEqual([
          "hold-notice:root-1:epoch-1:initial",
          "hold-notice:root-1:epoch-1:escalated",
          "hold-notice:root-1:epoch-2:initial",
        ]);
      }),
    );

    it(
      "#1850: a tree held in its cancel is told all the same: its cancel mark refuses no notice",
      withTarget(target, async ({ clock, first, second }) => {
        await first.leases.requestCancel(ROOT);
        const tree = await heldOn(first, HoldReason.EffectOutcomeUnknown);
        const channel = channelOf();
        const outcome = await sentNotice(
          sourcesOf(second, clock, logOf()),
          noticeOf(tree, channel),
        );

        expect(outcome).toBe(NoticeOutcome.Sent);
        expect(channel.sent).toHaveLength(1);
      }),
    );

    it(
      "a tree whose lease another holder has is not told now (busy) and nothing is recorded",
      withTarget(target, async ({ clock, first, second }) => {
        const tree = await heldOn(first);
        const holder = await first.leases.acquire("acme", "root-1", hours(1));
        const channel = channelOf();
        const outcome = await sentNotice(
          sourcesOf(second, clock, logOf()),
          noticeOf(tree, channel),
        );

        expect(holder).toBeDefined();
        expect(outcome).toBe(NoticeOutcome.Busy);
        expect(channel.sent).toEqual([]);
        expect(await first.calls.findAllByTenantIdAndRootExecutionId("acme", "root-1")).toEqual([]);
      }),
    );

    it(
      "a send that failed is tried again by the next look — another instance's — and told once it goes through",
      withTarget(target, async ({ clock, first, second }) => {
        const tree = await heldOn(first);
        const channel = channelOf(1);
        const log = logOf();
        const failed = await sentNotice(sourcesOf(first, clock, log), noticeOf(tree, channel));
        const retried = await sentNotice(
          sourcesOf(second, clock, logOf()),
          noticeOf(tree, channel),
        );
        const after = await sentNotice(sourcesOf(first, clock, logOf()), noticeOf(tree, channel));

        expect(failed).toBe(NoticeOutcome.Failed);
        expect(log.warned).toEqual(["hold.notice-failed"]);
        expect(retried).toBe(NoticeOutcome.Sent);
        expect(after).toBe(NoticeOutcome.Already);
        expect(channel.sent).toHaveLength(2);
        const [row] = await first.calls.findAllByTenantIdAndRootExecutionId("acme", "root-1");
        expect(row).toMatchObject({ status: OutboundCallStatus.Completed, attempt: 2 });
      }),
    );

    it(
      "a notice whose sender died mid-send (its intent pending under an older token) is sent again by one instance",
      withTarget(target, async ({ clock, first, second }) => {
        const tree = await heldOn(first);
        // the dead sender: its claim recorded, the lease given back, nothing completed
        const dead = vi.fn<ChannelSender["send"]>(() => new Promise<never>(() => undefined));
        const dying = sourcesOf(first, clock, logOf());
        let released: (() => Promise<void>) | undefined;
        const claimed = sentNotice(
          {
            ...dying,
            effectsOf: () => Promise.resolve([]),
            onLiftOf: () => Promise.resolve("continues"),
            takeLease: async (held) => {
              const lease = await dying.takeLease(held);
              released = lease === undefined ? undefined : () => lease.release();
              return lease;
            },
          },
          noticeOf(tree, { send: dead }),
        );
        await vi.waitFor(() => {
          expect(dead).toHaveBeenCalledTimes(1);
        });
        await released?.();
        const channel = channelOf();
        const outcomes = await Promise.all([
          sentNotice(sourcesOf(second, clock, logOf()), noticeOf(tree, channel)),
          sentNotice(sourcesOf(first, clock, logOf()), noticeOf(tree, channel)),
        ]);

        expect(channel.sent).toHaveLength(1);
        expect(outcomes.filter((outcome) => outcome === NoticeOutcome.Sent)).toHaveLength(1);
        const [row] = await first.calls.findAllByTenantIdAndRootExecutionId("acme", "root-1");
        expect(row).toMatchObject({ status: OutboundCallStatus.Completed, attempt: 2 });
        void claimed;
      }),
    );

    it(
      `a notice that keeps failing is given up after ${String(MAX_NOTICE_ATTEMPTS)} attempts`,
      withTarget(target, async ({ clock, first, second }) => {
        const tree = await heldOn(first);
        const channel = channelOf(MAX_NOTICE_ATTEMPTS + 2);
        const outcomes: NoticeOutcome[] = [];
        for (let attempt = 0; attempt < MAX_NOTICE_ATTEMPTS + 2; attempt += 1)
          outcomes.push(
            await sentNotice(
              sourcesOf(attempt % 2 === 0 ? first : second, clock, logOf()),
              noticeOf(tree, channel),
            ),
          );

        expect(channel.sent).toHaveLength(MAX_NOTICE_ATTEMPTS);
        expect(outcomes.slice(0, MAX_NOTICE_ATTEMPTS)).toEqual(
          Array.from({ length: MAX_NOTICE_ATTEMPTS }, () => NoticeOutcome.Failed),
        );
        expect(outcomes.slice(MAX_NOTICE_ATTEMPTS)).toEqual([
          NoticeOutcome.Already,
          NoticeOutcome.Already,
        ]);
      }),
    );

    it(
      "without a channel the notice is the structured log, once across the instances",
      withTarget(target, async ({ clock, first, second }) => {
        const tree = await heldOn(first, HoldReason.CheckpointUnreadable);
        const firstLog = logOf();
        const secondLog = logOf();
        const outcomes = [
          await sentNotice(sourcesOf(first, clock, firstLog), noticeOf(tree, undefined)),
          await sentNotice(sourcesOf(second, clock, secondLog), noticeOf(tree, undefined)),
        ];

        expect(outcomes).toEqual([NoticeOutcome.Logged, NoticeOutcome.Already]);
        expect([...firstLog.warned, ...secondLog.warned]).toEqual(["hold.escalation-due"]);
      }),
    );
  },
);

describe.each(kinds)("#1552: a notice of a hold that is gone ($name)", (target) => {
  it(
    "a tree lifted (or held again) since it was listed is told nothing, read under its lease",
    withTarget(target, async ({ clock, first, second }) => {
      const tree = await heldOn(first);
      const channel = channelOf();
      await first.leases.clearFrameworkHold(ROOT);
      const lifted = await sentNotice(sourcesOf(second, clock, logOf()), noticeOf(tree, channel));
      await heldOn(first);
      const stale = await sentNotice(sourcesOf(second, clock, logOf()), noticeOf(tree, channel));

      expect([lifted, stale]).toEqual([NoticeOutcome.Gone, NoticeOutcome.Gone]);
      expect(channel.sent).toEqual([]);
      expect(await first.calls.findAllByTenantIdAndRootExecutionId("acme", "root-1")).toEqual([]);
    }),
  );
});

describe.each(kinds)("#1552: what a notice's row and log keep ($name)", (target) => {
  it(
    "the row names the tree's workflow, the target and the hold's epoch as its step; a told one keeps its outcome for 30 days",
    withTarget(target, async ({ clock, first }) => {
      const tree = await heldOn(first);
      const channel = channelOf();
      await sentNotice(sourcesOf(first, clock, logOf()), noticeOf(tree, channel));
      const [row] = await first.calls.findAllByTenantIdAndRootExecutionId("acme", "root-1");

      expect(row).toMatchObject({
        workflow: "desk-workflow",
        target: "hold-escalation",
        executionId: "root-1",
        rootExecutionId: "root-1",
        step: { nodeId: "hold-policy", visitNumber: 1 },
        result: JSON.stringify({ outcome: NoticeOutcome.Sent }),
      });
      expect(channel.sent[0]).toMatchObject({ trail: [], assignees: ["ops"] });
      expect(await first.calls.deleteExpired(new Date(clock.now().getTime() + days(29)))).toBe(0);
      expect(await first.calls.deleteExpired(new Date(clock.now().getTime() + days(31)))).toBe(1);
    }),
  );

  it(
    "a failed send keeps its failure by code; the log names the tree",
    withTarget(target, async ({ clock, first }) => {
      const tree = await heldOn(first);
      const log = logOf();
      await sentNotice(sourcesOf(first, clock, log), noticeOf(tree, channelOf(1)));
      const [row] = await first.calls.findAllByTenantIdAndRootExecutionId("acme", "root-1");

      expect(row?.failure).toMatchObject({ name: "HoldNoticeFailed", code: "hold.notice-failed" });
      expect(log.entries).toEqual([
        {
          code: "hold.notice-failed",
          message: "the initial notice of held execution root-1 failed; a later tick tries again",
          subject: { executionId: "root-1", tenantId: "acme" },
        },
      ]);
    }),
  );

  it(
    "a tree whose record is gone is told with no workflow; the log notice names the tree and its advice",
    withTarget(target, async ({ clock, first }) => {
      const tree = await heldOn(first);
      const log = logOf();
      await sentNotice(sourcesOf(first, clock, log), {
        ...noticeOf(tree, undefined),
        record: undefined,
      });
      const [row] = await first.calls.findAllByTenantIdAndRootExecutionId("acme", "root-1");

      expect(row?.workflow).toBe("");
      expect(log.entries).toEqual([
        {
          code: "hold.escalation-due",
          message: expect.stringContaining(
            "execution root-1 is held (no-compatible-build, initial notice, held 0 ms) and no escalation channel is wired",
          ) as string,
          subject: { executionId: "root-1", tenantId: "acme" },
        },
      ]);
    }),
  );
});

describe("#1552: a notice's claim against a store that answers otherwise", () => {
  const tree: HeldTree = {
    tenantId: "acme",
    rootExecutionId: "root-1",
    hold: { reason: HoldReason.NoCompatibleBuild, heldAt: 0, liftAt: null, holdEpoch: 1 },
  };

  /** Sources over a store whose key is taken and whose row reads `found`. */
  const sourcesOver = (found: unknown, isClaimed = true): NoticeSources => ({
    outboundCalls: asFixture<OutboundCallRepository>({
      saveIfAbsent: () => Promise.resolve(false),
      findByKey: () => Promise.resolve(found),
      markPending: () => Promise.resolve(isClaimed),
      markCompleted: () => Promise.resolve(true),
    }),
    log: logOf(),
    now: () => new Date(0),
    isStillHeld: () => Promise.resolve(true),
    effectsOf: () => Promise.resolve([]),
    onLiftOf: () => Promise.resolve("continues"),
    takeLease: () => Promise.resolve({ token: 7, release: () => Promise.resolve() }),
  });

  it.each([
    ["a row gone between the claim and its read (swept)", undefined],
    [
      "a pending row written under this very lease's token",
      { status: OutboundCallStatus.Pending, attempt: 1, attemptOwner: "x", token: 7 },
    ],
  ])("%s: not sent now, a later look asks again", async (_, found) => {
    const channel = channelOf();

    expect(await sentNotice(sourcesOver(found), noticeOf(tree, channel))).toBe(NoticeOutcome.Busy);
    expect(channel.sent).toEqual([]);
  });

  it("a failed row another instance claims in between: not sent now, a later look asks again", async () => {
    const channel = channelOf();
    const found = { status: OutboundCallStatus.Failed, attempt: 1, attemptOwner: "x", token: 6 };

    expect(await sentNotice(sourcesOver(found, false), noticeOf(tree, channel))).toBe(
      NoticeOutcome.Busy,
    );
    expect(channel.sent).toEqual([]);
  });

  it("a pending row of an older token is sent again", async () => {
    const channel = channelOf();
    const found = { status: OutboundCallStatus.Pending, attempt: 1, attemptOwner: "x", token: 6 };

    expect(await sentNotice(sourcesOver(found), noticeOf(tree, channel))).toBe(NoticeOutcome.Sent);
    expect(channel.sent).toHaveLength(1);
  });

  it("a non-pending, non-failed row under an older token is not retried", async () => {
    const channel = channelOf();
    const found = { status: "unknown", attempt: 1, attemptOwner: "x", token: 6 };

    expect(await sentNotice(sourcesOver(found), noticeOf(tree, channel))).toBe(NoticeOutcome.Busy);
    expect(channel.sent).toEqual([]);
  });

  it("queries onLiftOf only when the hold has unknown effects", async () => {
    const onLiftOf = vi.fn(() => Promise.resolve("ends" as const));
    const effect = { name: "charge", callId: "k-1", executionId: "root-1" };
    const withEffects: NoticeSources = {
      outboundCalls: asFixture<OutboundCallRepository>({
        saveIfAbsent: () => Promise.resolve(true),
        markCompleted: () => Promise.resolve(true),
      }),
      log: logOf(),
      now: () => new Date(0),
      isStillHeld: () => Promise.resolve(true),
      effectsOf: () => Promise.resolve([effect]),
      onLiftOf,
      takeLease: () => Promise.resolve({ token: 7, release: () => Promise.resolve() }),
    };
    const channel = channelOf();

    await sentNotice(withEffects, noticeOf(tree, channel));
    expect(onLiftOf).toHaveBeenCalledTimes(1);
    const inputWithEffects = (channel.sent[0] as { input: { recommendedAction: string } }).input;
    expect(inputWithEffects.recommendedAction).toContain("charge");

    onLiftOf.mockClear();
    const withoutEffects: NoticeSources = {
      ...withEffects,
      effectsOf: () => Promise.resolve([]),
    };
    await sentNotice(withoutEffects, noticeOf(tree, channel));
    expect(onLiftOf).not.toHaveBeenCalled();

    // Direct default onLift parameter of noticeInputOf
    const defaulted = noticeInputOf(noticeOf(tree, undefined), new Date(0), [effect]);
    expect(defaulted.recommendedAction).toContain("goes on from where it stopped");
  });
});

describe("#1552: what a notice says", () => {
  const tree: HeldTree = {
    tenantId: "acme",
    rootExecutionId: "root-1",
    hold: {
      reason: HoldReason.RestoredValueInvalid,
      heldByBuildId: "build-2",
      heldAt: Date.parse("2026-01-01T00:00:00.000Z"),
      liftAt: null,
      holdEpoch: 3,
    },
  };

  it("ids, the reason, the age and the advice — never a value of the run; the key names the hold and the stage", () => {
    const input = noticeInputOf(
      noticeOf(tree, undefined, HoldEscalationStage.Escalated),
      new Date("2026-01-01T04:00:00.000Z"),
    );

    expect(input).toEqual({
      executionId: "root-1",
      threadId: "thread-1",
      tenantId: "acme",
      workflow: "desk-workflow",
      reason: HoldReason.RestoredValueInvalid,
      heldByBuildId: "build-2",
      heldAt: "2026-01-01T00:00:00.000Z",
      holdAge: hours(4),
      holdEpoch: 3,
      stage: HoldEscalationStage.Escalated,
      recommendedAction: expect.stringContaining("backward-compatible DTO") as string,
      recommendedCommand:
        "agboss holds lift --reason restored-value-invalid --dry-run --tenant acme --execution root-1",
      assignees: ["ops"],
    });
    expect(noticeKeyOf(tree, HoldEscalationStage.Escalated)).toBe(
      "hold-notice:root-1:epoch-3:escalated",
    );
  });

  it("a tree whose record is gone is told with empty thread and workflow, and a hold clock ahead of now gives age 0", () => {
    const input = noticeInputOf(
      {
        tree: { ...tree, hold: { ...tree.hold, heldByBuildId: undefined } },
        stage: HoldEscalationStage.Initial,
        assignees: [],
      },
      new Date("2025-12-31T23:00:00.000Z"),
    );

    expect(input).toMatchObject({
      threadId: "",
      workflow: "",
      heldByBuildId: "",
      holdAge: 0,
      assignees: [],
    });
  });
});
