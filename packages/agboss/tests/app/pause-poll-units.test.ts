/**
 * #1492: one workflow's poll of a pause, unit by unit — what leaves a pause alone (no channel or none that polls, a frozen
 * tree, a build that cannot continue it, a claim another took), the ask the channel gets, and what each outcome writes under
 * the claim's token: the next schedule, the failure with its backoff, the claim given back (a stop, a tree frozen meanwhile),
 * the hold of a checkpoint no key opens, the answer recorded or discarded.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ChannelOutcome, ChannelOutcomeKind } from "../../src/channels/channel-outcome.js";
import { HoldReason } from "../../src/infrastructure/execution-hold.js";
import { PauseStatus, type PauseRecord } from "../../src/infrastructure/pause-record.js";
import { StatusTrigger, ThreadStatus } from "../../src/turns/index.js";
import { minutes, seconds } from "../../src/units/index.js";
import { pauseOf } from "../../src/testing/contracts/paused-execution-data.js";
import { UnsealReason } from "../../src/app/sealed-checkpointer.js";
import { asFixture } from "../helpers/as-fixture.js";

const frames = vi.hoisted(() => ({ unseal: false }));
vi.mock("../../src/app/pause-frame.js", async () => {
  const { CheckpointUnsealError } = await import("../../src/app/sealed-checkpointer.js");
  return {
    treeStateOf: () =>
      frames.unseal
        ? Promise.reject(new CheckpointUnsealError({ reason: UnsealReason.KeyLost }))
        : Promise.resolve({}),
    pauseTreeOf: () => Promise.resolve({}),
    pauseFrameOf: () => ({}),
  };
});
vi.mock("../../src/run/versions.js", () => ({
  executionVersions: () => ({ configHash: "hash-of-the-config" }),
}));
vi.mock("../../src/app/pause-notice-call.js", () => ({
  callInFrame: (_call: unknown, hook: () => Promise<unknown>) => hook(),
}));

import { pollOf, type PollParts } from "../../src/app/pause-poll.js";

const at = (minute: number): Date =>
  new Date(`2026-01-05T11:${String(minute).padStart(2, "0")}:00.000Z`);
const NOW = at(10);

/** The pause as the claim returns it: attempt 2, a failure behind it. */
const claimed = (extra: Partial<PauseRecord> = {}): PauseRecord => ({
  ...pauseOf("p1"),
  isSent: true,
  nextPollAt: at(5),
  pollClaimToken: "token",
  pollClaimedUntil: at(11),
  pollAttempts: 2,
  pollConsecutiveFailures: 1,
  ...extra,
});

interface Setup {
  readonly parts: PollParts;
  readonly pauses: {
    claimPoll: ReturnType<typeof vi.fn>;
    reschedulePoll: ReturnType<typeof vi.fn>;
    releasePoll: ReturnType<typeof vi.fn>;
    findByTenantIdAndPauseId: ReturnType<typeof vi.fn>;
  };
  readonly leasing: {
    markedOf: ReturnType<typeof vi.fn>;
    raiseFrameworkHold: ReturnType<typeof vi.fn>;
  };
  readonly poll: ReturnType<typeof vi.fn>;
  readonly decide: ReturnType<typeof vi.fn>;
  readonly validate: ReturnType<typeof vi.fn>;
  readonly canContinue: ReturnType<typeof vi.fn>;
  readonly warn: ReturnType<typeof vi.fn>;
  readonly pollFailed: ReturnType<typeof vi.fn>;
}

function setup(
  over: { channel?: object | null; pollInterval?: number; hasBuild?: boolean } = {},
): Setup {
  const poll = vi.fn(() => Promise.resolve(ChannelOutcome.awaitReply()));
  const channel =
    over.channel === null
      ? undefined
      : (over.channel ?? {
          name: "refund-approval-channel",
          sender: { send: vi.fn(), poll },
          timeout: seconds(15),
          pollInterval: over.pollInterval ?? minutes(2),
          maxPollInterval: minutes(10),
        });
  const pauses = {
    claimPoll: vi.fn(() => Promise.resolve(claimed())),
    reschedulePoll: vi.fn(() => Promise.resolve(true)),
    releasePoll: vi.fn(() => Promise.resolve(true)),
    findByTenantIdAndPauseId: vi.fn(() => Promise.resolve(claimed())),
  };
  const leasing = {
    markedOf: vi.fn(() => Promise.resolve({ isCancelRequested: false })),
    raiseFrameworkHold: vi.fn(() => Promise.resolve({})),
  };
  const warn = vi.fn();
  const pollFailed = vi.fn();
  const decide = vi.fn(() => Promise.resolve(true));
  const validate = vi.fn();
  const canContinue = vi.fn(() => Promise.resolve(true));
  const deps = {
    config: { name: "order-workflow" },
    channelOf: () => channel,
    log: { warn },
    pause: { notices: { tally: { pollFailed } } },
    build: over.hasBuild === false ? undefined : { buildId: "build-7" },
  };
  const parts = asFixture<PollParts>({
    pauses,
    clock: { now: () => NOW },
    deps,
    leasing,
    canContinue,
    validate,
    decide,
  });
  return { parts, pauses, leasing, poll, decide, validate, canContinue, warn, pollFailed };
}

/** The ask the channel's poll was called with first. */
const askOf = (unit: Setup): Record<string, unknown> => {
  const call: readonly unknown[] = unit.poll.mock.calls[0] ?? [];
  return asFixture<Record<string, unknown>>(call[0] as object);
};

const run = async (
  at: Setup,
  signal: AbortSignal = new AbortController().signal,
): Promise<{ readonly claims: number }> => {
  const claims = vi.fn();
  await pollOf(at.parts)(pauseOf("p1"), signal, claims);
  return { claims: claims.mock.calls.length };
};

beforeEach(() => {
  frames.unseal = false;
});

describe("#1492 a pause left alone: nothing is claimed, nothing written", () => {
  it.each([
    ["no channel (gone, or an owner's pause)", { channel: null }],
    [
      "a channel with no poll",
      { channel: { name: "c", sender: { send: vi.fn() }, pollInterval: minutes(2) } },
    ],
    [
      "a channel with no pollInterval",
      { channel: { name: "c", sender: { send: vi.fn(), poll: vi.fn() }, timeout: seconds(15) } },
    ],
  ])("%s", async (_name, over) => {
    const unit = setup(over);

    const result = await run(unit);

    expect(result.claims).toBe(0);
    expect(unit.leasing.markedOf).not.toHaveBeenCalled();
    expect(unit.pauses.claimPoll).not.toHaveBeenCalled();
  });

  it.each([
    ["a hold", { isCancelRequested: false, hold: { reason: HoldReason.CheckpointUnreadable } }],
    ["an operator's pause", { isCancelRequested: false, pause: { mode: "after-step" } }],
    ["a cancel asked", { isCancelRequested: true }],
    ["a stop asked", { isCancelRequested: false, stop: { mode: "after-step" } }],
  ])("a tree under %s is not polled", async (_name, marks) => {
    const unit = setup();
    unit.leasing.markedOf.mockResolvedValue(marks);

    const result = await run(unit);

    expect(result.claims).toBe(0);
    expect(unit.canContinue).not.toHaveBeenCalled();
    expect(unit.pauses.claimPoll).not.toHaveBeenCalled();
    expect(unit.leasing.markedOf).toHaveBeenCalledWith({
      tenantId: "default",
      rootExecutionId: "run-1",
    });
  });

  it("a build that cannot continue the execution does not poll it", async () => {
    const unit = setup();
    unit.canContinue.mockResolvedValue(false);

    const result = await run(unit);

    expect(result.claims).toBe(0);
    expect(unit.canContinue).toHaveBeenCalledWith(pauseOf("p1"));
    expect(unit.pauses.claimPoll).not.toHaveBeenCalled();
  });

  it("a claim another instance took first: the channel is never asked", async () => {
    const unit = setup();
    unit.pauses.claimPoll.mockResolvedValue(undefined);

    const result = await run(unit);

    expect(result.claims).toBe(0);
    expect(unit.poll).not.toHaveBeenCalled();
  });
});

describe("#1492 the claim and the ask", () => {
  it("claims at the clock's now until the channel's timeout and ten seconds, under a fresh random token, then tells it claimed", async () => {
    const unit = setup();

    const result = await run(unit);

    expect(result.claims).toBe(1);
    const [tenantId, pauseId, now, until, token] = unit.pauses.claimPoll.mock.calls[0] ?? [];
    expect([tenantId, pauseId, now]).toEqual(["default", "p1", NOW]);
    expect(until).toEqual(new Date(NOW.getTime() + seconds(25)));
    expect(token).toMatch(/^[0-9a-f]{32}$/);
    await run(unit);
    expect(unit.pauses.claimPoll.mock.calls[1]?.[4]).not.toBe(token);
  });

  it("a channel with no timeout of its own is given 30 s and the grace", async () => {
    const unit = setup({
      channel: {
        name: "c",
        sender: { send: vi.fn(), poll: vi.fn(() => Promise.resolve(ChannelOutcome.awaitReply())) },
        pollInterval: minutes(2),
      },
    });

    await run(unit);

    expect(unit.pauses.claimPoll.mock.calls[0]?.[3]).toEqual(new Date(NOW.getTime() + seconds(40)));
  });

  it("asks the channel with the pause as it is claimed: its attempt, reference, question, times and a signal", async () => {
    const unit = setup();
    unit.pauses.claimPoll.mockResolvedValue(
      claimed({ externalRef: "ci-1", expiresAt: at(50), lastPolledAt: at(3) }),
    );

    await run(unit);

    const ask = askOf(unit);
    expect(ask).toEqual({
      pauseId: "p1",
      input: { text: "10 USD" },
      toolCall: { callId: "call-1", tool: "charge", summary: "charge" },
      externalRef: "ci-1",
      askedAt: pauseOf("p1").askedAt,
      expiresAt: at(50),
      attempt: 2,
      lastPolledAt: at(3),
      signal: expect.any(AbortSignal),
    });
  });

  it("leaves out what the pause does not have: no reference, deadline or last poll, an external task's no tool call", async () => {
    const unit = setup();
    const { toolCall: _call, ...task } = claimed();
    unit.pauses.claimPoll.mockResolvedValue({ ...task, pollAttempts: undefined });

    await run(unit);

    const ask = askOf(unit);
    expect(Object.keys(ask).sort()).toEqual(["askedAt", "attempt", "input", "pauseId", "signal"]);
    expect(ask.attempt).toBe(1);
  });
});

describe("#1492 a poll that waits on", () => {
  it("writes the next poll where the channel said, held to the limits, resets the failures and keeps the reference it gave", async () => {
    const unit = setup();
    unit.poll.mockResolvedValue(
      ChannelOutcome.awaitReply({ nextPollIn: minutes(3), externalRef: "ci-9" }),
    );

    await run(unit);

    expect(unit.pauses.reschedulePoll).toHaveBeenCalledWith("default", "p1", expect.any(String), {
      at: NOW,
      nextPollAt: new Date(NOW.getTime() + minutes(3)),
      failures: 0,
      externalRef: "ci-9",
    });
    expect(unit.pauses.reschedulePoll.mock.calls[0]?.[2]).toBe(
      unit.pauses.claimPoll.mock.calls[0]?.[4],
    );
    expect(unit.warn).not.toHaveBeenCalled();
  });

  it("with no hint, the interval; with a hint past the ceiling, the ceiling", async () => {
    const unit = setup();
    unit.poll.mockResolvedValueOnce(ChannelOutcome.awaitReply());
    unit.poll.mockResolvedValueOnce(ChannelOutcome.awaitReply({ nextPollIn: minutes(60) }));

    await run(unit);
    await run(unit);

    const nexts = unit.pauses.reschedulePoll.mock.calls.map(
      (call) => (call[3] as { nextPollAt: Date }).nextPollAt,
    );
    expect(nexts).toEqual([
      new Date(NOW.getTime() + minutes(2)),
      new Date(NOW.getTime() + minutes(10)),
    ]);
    expect(unit.pauses.reschedulePoll.mock.calls[0]?.[3]).toHaveProperty("externalRef", undefined);
  });

  it.each([
    ["a delay of NaN", { kind: ChannelOutcomeKind.AwaitReply, nextPollIn: Number.NaN }],
    ["a negative delay", { kind: ChannelOutcomeKind.AwaitReply, nextPollIn: -1 }],
    ["a delay of zero", { kind: ChannelOutcomeKind.AwaitReply, nextPollIn: 0 }],
    ["a delay that is no number", { kind: ChannelOutcomeKind.AwaitReply, nextPollIn: "1m" }],
    ["a reference with a NUL", { kind: ChannelOutcomeKind.AwaitReply, externalRef: "a\0b" }],
  ])(
    "%s is an invalid outcome: told by its own code, counted, backed off",
    async (_name, outcome) => {
      const unit = setup();
      unit.poll.mockResolvedValue(outcome);

      await run(unit);

      expect(unit.warn).toHaveBeenCalledWith(
        "pause.poll-invalid-outcome",
        expect.stringContaining("(invalid-outcome)"),
        { tenantId: "default", executionId: "run-1" },
      );
      expect(unit.pollFailed).toHaveBeenCalledTimes(1);
      expect(unit.pauses.reschedulePoll).toHaveBeenCalledWith("default", "p1", expect.any(String), {
        at: NOW,
        nextPollAt: new Date(NOW.getTime() + minutes(4)),
        failures: 2,
      });
    },
  );
});

describe("#1492 a poll that fails", () => {
  it("a throw: told without its message, counted, the next poll after the interval doubled per failure up to the ceiling", async () => {
    const unit = setup();
    unit.poll.mockRejectedValue(new Error("the ci says: token abc-123"));

    await run(unit);

    expect(unit.warn).toHaveBeenCalledWith(
      "pause.poll-failed",
      "the poll of a pause of execution run-1 failed (threw): it is retried after a growing pause",
      { tenantId: "default", executionId: "run-1" },
    );
    expect(JSON.stringify(unit.warn.mock.calls)).not.toContain("abc-123");
    expect(unit.pollFailed).toHaveBeenCalledWith(claimed());
    expect(unit.pauses.reschedulePoll).toHaveBeenCalledWith("default", "p1", expect.any(String), {
      at: NOW,
      nextPollAt: new Date(NOW.getTime() + minutes(4)),
      failures: 2,
    });
  });

  it("the first failure waits the interval; the ceiling holds however many failed", async () => {
    const unit = setup();
    unit.poll.mockRejectedValue(new Error("x"));
    unit.pauses.claimPoll.mockResolvedValueOnce(claimed({ pollConsecutiveFailures: undefined }));
    unit.pauses.claimPoll.mockResolvedValueOnce(claimed({ pollConsecutiveFailures: 40 }));

    await run(unit);
    await run(unit);

    const written = unit.pauses.reschedulePoll.mock.calls.map(
      (call) => call[3] as { nextPollAt: Date; failures: number },
    );
    expect(written.map((one) => [one.nextPollAt, one.failures])).toEqual([
      [new Date(NOW.getTime() + minutes(2)), 1],
      [new Date(NOW.getTime() + minutes(10)), 41],
    ]);
  });

  it("a value that is no outcome is an invalid outcome", async () => {
    const unit = setup();
    unit.poll.mockResolvedValue("done");

    await run(unit);

    expect(unit.warn).toHaveBeenCalledWith(
      "pause.poll-invalid-outcome",
      expect.any(String),
      expect.anything(),
    );
  });

  it("an instance that stopped gives its claim back and counts nothing as failed", async () => {
    const stop = new AbortController();
    const unit = setup();
    unit.poll.mockImplementation(() => {
      stop.abort();
      return Promise.reject(new Error("cut"));
    });

    await run(unit, stop.signal);

    expect(unit.pauses.releasePoll).toHaveBeenCalledWith(
      "default",
      "p1",
      unit.pauses.claimPoll.mock.calls[0]?.[4],
    );
    expect(unit.pauses.reschedulePoll).not.toHaveBeenCalled();
    expect(unit.pollFailed).not.toHaveBeenCalled();
    expect(unit.warn).not.toHaveBeenCalled();
  });

  it("a release that itself fails is no failure of the look", async () => {
    const stop = new AbortController();
    const unit = setup();
    unit.pauses.releasePoll.mockRejectedValue(new Error("down"));
    unit.poll.mockImplementation(() => {
      stop.abort();
      return Promise.reject(new Error("cut"));
    });

    await expect(run(unit, stop.signal)).resolves.toEqual({ claims: 1 });
  });

  it("a hold of an instance with no build of its own names the workflow's config hash", async () => {
    frames.unseal = true;
    const unit = setup({ hasBuild: false });

    await run(unit);

    expect(unit.leasing.raiseFrameworkHold.mock.calls[0]?.[1]).toEqual({
      reason: HoldReason.CheckpointUnreadable,
      heldByBuildId: "hash-of-the-config",
    });
  });

  it("a checkpoint no key opens holds the tree instead of backing off, and gives the claim back", async () => {
    frames.unseal = true;
    const unit = setup();

    await run(unit);

    expect(unit.leasing.raiseFrameworkHold).toHaveBeenCalledWith(
      { tenantId: "default", rootExecutionId: "run-1" },
      { reason: HoldReason.CheckpointUnreadable, heldByBuildId: "build-7" },
      {
        tenantId: "default",
        threadId: "thread-1",
        toStatus: ThreadStatus.Held,
        trigger: StatusTrigger.Hold,
        reason: HoldReason.CheckpointUnreadable,
      },
    );
    expect(unit.warn).toHaveBeenCalledWith(
      "execution.held",
      expect.stringContaining("held by the framework (checkpoint-unreadable)"),
      { executionId: "run-1", tenantId: "default" },
    );
    expect(unit.poll).not.toHaveBeenCalled();
    expect(unit.pauses.releasePoll).toHaveBeenCalledTimes(1);
    expect(unit.pauses.reschedulePoll).not.toHaveBeenCalled();
    expect(unit.pollFailed).not.toHaveBeenCalled();
  });
});

describe("#1492 a poll that decides", () => {
  const decided = ChannelOutcome.decided({ approved: true });

  it("validates the decision against the pause, checks the tree still moves, records it under the claim's token", async () => {
    const unit = setup();
    unit.poll.mockResolvedValue(decided);

    await run(unit);

    expect(unit.validate).toHaveBeenCalledWith(claimed(), { approved: true });
    expect(unit.decide).toHaveBeenCalledWith(
      claimed(),
      { approved: true },
      unit.pauses.claimPoll.mock.calls[0]?.[4],
    );
    expect(unit.leasing.markedOf).toHaveBeenCalledTimes(2);
    expect(unit.pauses.reschedulePoll).not.toHaveBeenCalled();
    expect(unit.pauses.releasePoll).not.toHaveBeenCalled();
  });

  it("an answer that fits no DTO is an invalid outcome: not recorded, backed off", async () => {
    const unit = setup();
    unit.poll.mockResolvedValue(decided);
    unit.validate.mockImplementation(() => {
      throw new Error("approved is not a boolean");
    });

    await run(unit);

    expect(unit.decide).not.toHaveBeenCalled();
    expect(unit.warn).toHaveBeenCalledWith(
      "pause.poll-invalid-outcome",
      expect.any(String),
      expect.anything(),
    );
    expect(unit.pauses.reschedulePoll).toHaveBeenCalledTimes(1);
  });

  it("a tree frozen while the poll ran: nothing is recorded, the claim is given back, the schedule kept", async () => {
    const unit = setup();
    unit.poll.mockResolvedValue(decided);
    unit.leasing.markedOf
      .mockResolvedValueOnce({ isCancelRequested: false })
      .mockResolvedValueOnce({
        isCancelRequested: false,
        hold: { reason: HoldReason.CheckpointUnreadable },
      });

    await run(unit);

    expect(unit.decide).not.toHaveBeenCalled();
    expect(unit.pauses.releasePoll).toHaveBeenCalledWith(
      "default",
      "p1",
      unit.pauses.claimPoll.mock.calls[0]?.[4],
    );
    expect(unit.pauses.reschedulePoll).not.toHaveBeenCalled();
  });

  it("an answer that could not be applied, the pause still waiting under this claim: told, counted as a failure, backed off", async () => {
    const unit = setup();
    unit.poll.mockResolvedValue(decided);
    unit.decide.mockRejectedValue(new Error("the store is down"));
    unit.pauses.findByTenantIdAndPauseId.mockResolvedValue(claimed({ pollClaimToken: "x" }));
    const token = "mine";
    unit.pauses.claimPoll.mockImplementation(
      (_t: string, _p: string, _n: Date, _u: Date, given: string) =>
        Promise.resolve(claimed({ pollClaimToken: given })),
    );
    unit.pauses.findByTenantIdAndPauseId.mockImplementation(() =>
      Promise.resolve(
        claimed({ pollClaimToken: String(unit.pauses.claimPoll.mock.calls[0]?.[4] ?? token) }),
      ),
    );

    await run(unit);

    expect(unit.warn).toHaveBeenCalledWith(
      "pause.poll-failed",
      "the answer a poll found for execution run-1 could not be applied (Error)",
      { tenantId: "default", executionId: "run-1" },
    );
    expect(unit.warn).toHaveBeenCalledWith(
      "pause.poll-failed",
      expect.stringContaining("(answer-not-recorded)"),
      expect.anything(),
    );
    expect(unit.pollFailed).toHaveBeenCalledTimes(1);
    expect(unit.pauses.reschedulePoll).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["closed meanwhile", () => Promise.resolve({ ...claimed(), status: PauseStatus.Resolved })],
    ["gone", () => Promise.resolve(undefined)],
    ["claimed by a peer", () => Promise.resolve(claimed({ pollClaimToken: "peer" }))],
  ])(
    "an answer that could not be applied, the pause %s: told, nothing is rescheduled",
    async (_name, found) => {
      const unit = setup();
      unit.poll.mockResolvedValue(decided);
      unit.decide.mockRejectedValue(new Error("the store is down"));
      unit.pauses.findByTenantIdAndPauseId.mockImplementation(found);

      await run(unit);

      expect(unit.warn).toHaveBeenCalledTimes(1);
      expect(unit.pauses.reschedulePoll).not.toHaveBeenCalled();
      expect(unit.pollFailed).not.toHaveBeenCalled();
    },
  );
});
