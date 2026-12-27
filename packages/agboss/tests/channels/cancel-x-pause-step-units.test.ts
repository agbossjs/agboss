import { usd } from "../../src/units/index.js";
/**
 * #1366 (shard `cancel-x-pauses`): the pause step's answer on its own (`pause.ts`) — a failing `send` is the asking
 * step's unless the pass was stopped, a reply that is no outcome is refused, a re-entry of a sent pause asks
 * nobody and stops at `interrupt()`, a pause that closed without an answer is a withdrawal or an expiry, a
 * resolved one is marked taken before the step acts (never by a stopped pass), a looked-for record only when the
 * deadline is in working time.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ChannelOutcome } from "../../src/channels/channel-outcome.js";
import { InMemoryPausedExecutionRepository } from "../../src/infrastructure/in-memory-paused-execution.repository.js";
import { NO_RECIPIENTS } from "../../src/infrastructure/pause-notices.js";
import {
  PauseKind,
  PauseResolution,
  PauseStatus,
  type PauseRecord,
} from "../../src/infrastructure/pause-record.js";
import { PauseExpirySignal } from "../../src/flow/runtime/pause-expiry-failure.js";
import {
  channelOfPause,
  checkedExternalRef,
  ChannelSendError,
  pauseStep,
  sendOnce,
  PauseWithdrawnError,
  sentBy,
  THREAD_OWNER,
} from "../../src/flow/runtime/pause.js";
import { hours, minutes, seconds, type Milliseconds } from "../../src/units/index.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { runInFrame } from "../../src/flow/context/frame.js";
import { testFrame } from "../helpers/frame.js";
import { PauseRespondent } from "../../src/pause/respondent.js";
import { targetOfChannel, type FlatChannel } from "../helpers/pause-target.js";

const mocks = vi.hoisted(() => ({ interrupt: vi.fn() }));
vi.mock("../../src/langchain-adapter/graph.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/langchain-adapter/graph.js")>()),
  interrupt: mocks.interrupt,
}));

const question = {
  kind: PauseKind.Approval,
  step: "desk-clerk-agent",
  input: { orderId: "7" },
  toolCall: { callId: "call-1", tool: "refund", summary: "refund 7" },
};

const clock = new VirtualClock();
const frame = testFrame();
const { tenantId } = frame.execution.tenant;

function setup(
  options: {
    send?: () => Promise<unknown>;
    signal?: AbortSignal;
    expiresIn?: number;
    pollInterval?: Milliseconds;
  } = {},
) {
  const pauses = new InMemoryPausedExecutionRepository();
  const send = vi.fn(options.send ?? (() => Promise.resolve(ChannelOutcome.awaitReply())));
  const channel: FlatChannel = {
    name: "refund-approval-channel",
    respondent: PauseRespondent.Delegate,
    sender: options.pollInterval === undefined ? { send } : { send, poll: vi.fn() },
    pollInterval: options.pollInterval,
    ...(options.expiresIn === undefined ? {} : { expiresIn: options.expiresIn as never }),
  };
  const savePauseAnswer = vi.fn(() => Promise.resolve());
  const delivered = vi.fn();
  const opened = vi.fn();
  const told = vi.fn();
  const onSend = vi.fn(() => Promise.resolve());
  const site = {
    pauses,
    answers: { savePauseAnswer },
    target: targetOfChannel(channel),
    frame,
    signal: options.signal,
    clock,
    validate: (decision: unknown): unknown => decision,
    onSend,
    notices: {
      recipientsOf: () => NO_RECIPIENTS,
      delivered,
      tally: { opened, closed: vi.fn(), answerNotTaken: vi.fn(), delivered: told },
    },
  } as never;
  return { pauses, send, channel, site, delivered, opened, onSend, told };
}

/** A stored pause of the step's key, in the state given. */
async function stored(
  pauses: InMemoryPausedExecutionRepository,
  overrides: Partial<PauseRecord> = {},
): Promise<PauseRecord> {
  return pauses.findOrCreateByStepKey({
    pauseId: "pause-1",
    tenantId,
    threadId: frame.execution.threadId,
    rootExecutionId: frame.execution.executionId,
    executionId: frame.execution.executionId,
    workflow: frame.execution.workflow.name,
    stepKey: frame.step.idempotencyKey,
    nodeId: frame.step.nodeId,
    visitNumber: frame.step.visitNumber,
    itemIndex: undefined,
    copyNumber: 1,
    kind: question.kind,
    step: question.step,
    target: "refund-tool-approval",
    channel: "refund-approval-channel",
    respondent: PauseRespondent.Delegate,
    input: question.input,
    toolCall: question.toolCall,
    trail: [],
    status: PauseStatus.Pending,
    isSent: false,
    askedAt: clock.now(),
    firstAskedAt: clock.now(),
    escalationLimits: {},
    ...overrides,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.interrupt.mockReset();
  // guard against a loop (e.g. a mutated `isLeft` in pauseStep) blowing the worker heap instead of failing the test
  mocks.interrupt.mockImplementation(() => {
    if (mocks.interrupt.mock.calls.length > 10)
      throw new Error("interrupt looped without a recorded decision");
  });
});

describe("#1366: a channel's send", () => {
  const channel: FlatChannel = {
    name: "refund-approval-channel",
    respondent: PauseRespondent.Delegate,
    sender: { send: () => Promise.reject(new Error("the channel failed")) },
  };
  const ask = { pauseId: "p-1", input: question.input, trail: [] } as never;

  it("a failure is the asking step's, the channel's error its cause — unless the pass was stopped, when it is the error itself", async () => {
    const failure = await sentBy(channel, ask, undefined).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ChannelSendError);
    expect((failure as Error).message).toBe("channel refund-approval-channel: send() failed");
    expect((failure as Error).cause).toMatchObject({ message: "the channel failed" });
    expect(
      await sentBy(channel, ask, new AbortController().signal).catch((e: unknown) => e),
    ).toBeInstanceOf(ChannelSendError);

    const stop = new AbortController();
    stop.abort();
    const raw = await sentBy(channel, ask, stop.signal).catch((error: unknown) => error);
    expect(raw).not.toBeInstanceOf(ChannelSendError);
    expect((raw as Error).message).toBe("the channel failed");
  });

  it("a reply that is no outcome is refused, naming the channel, and nothing is marked sent", async () => {
    const { site, pauses } = setup({ send: () => Promise.resolve("later") });

    await expect(pauseStep(site, question)).rejects.toThrow(
      new TypeError(
        "channel refund-approval-channel: send() must return ChannelOutcome.awaitReply() or ChannelOutcome.decided(…)",
      ),
    );

    const [pause] = await pauses.findAllByTenantIdAndRootExecutionId(
      tenantId,
      frame.execution.executionId,
    );
    expect(pause?.isSent).toBe(false);
  });
});

describe("#1366: a step that waits", () => {
  it("a new pause: reported once, asked once, marked sent, its notices looked for and its tally told, then the step stops at interrupt() — which holds no answer", async () => {
    const { site, pauses, send, delivered, opened, onSend } = setup();

    await expect(pauseStep(site, question)).rejects.toThrow(
      /^pause [0-9a-f]{32} was resumed without a recorded decision$/,
    );

    const [pause] = await pauses.findAllByTenantIdAndRootExecutionId(
      tenantId,
      frame.execution.executionId,
    );
    expect(onSend).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledOnce();
    expect(pause?.isSent).toBe(true);
    expect(delivered).toHaveBeenCalledOnce();
    expect(opened).toHaveBeenCalledWith(expect.objectContaining({ pauseId: pause?.pauseId }));
    expect(mocks.interrupt).toHaveBeenCalledOnce();
    expect(mocks.interrupt).toHaveBeenCalledWith({ pauseId: pause?.pauseId });
  });

  it("a channel that polls has its first poll scheduled where its outcome says, else the interval after the send returned; a bad hint is told and the interval is used; a channel that does not poll has none (#1492)", async () => {
    const hinted = setup({
      pollInterval: minutes(2),
      send: () => Promise.resolve(ChannelOutcome.awaitReply({ nextPollIn: minutes(1) })),
    });
    const plain = setup({ pollInterval: minutes(2) });
    const silent = setup();

    for (const one of [hinted, plain, silent])
      await expect(pauseStep(one.site, question)).rejects.toThrow(/was resumed without/);

    const next = async (one: typeof hinted) =>
      (
        await one.pauses.findAllByTenantIdAndRootExecutionId(tenantId, frame.execution.executionId)
      )[0]?.nextPollAt;
    expect(await next(hinted)).toEqual(new Date(clock.now().getTime() + minutes(1)));
    expect(await next(plain)).toEqual(new Date(clock.now().getTime() + minutes(2)));
    expect(await next(silent)).toBeUndefined();
  });

  it("a re-entry of a sent pause asks nobody and goes straight to interrupt()", async () => {
    const { site, pauses, send, delivered, onSend } = setup();
    await stored(pauses, { isSent: true });
    const read = vi.spyOn(pauses, "findByTenantIdAndPauseId");

    await expect(pauseStep(site, question)).rejects.toThrow(
      "pause pause-1 was resumed without a recorded decision",
    );

    expect(onSend).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(delivered).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    expect(mocks.interrupt).toHaveBeenCalledWith({ pauseId: "pause-1" });
  });

  it("a pass that is stopped asks nobody and never reaches interrupt() — before the send, and after it", async () => {
    const stop = new AbortController();
    stop.abort(new Error("the pass was stopped"));
    const before = setup({ signal: stop.signal });
    await expect(pauseStep(before.site, question)).rejects.toThrow("the pass was stopped");
    expect(before.send).not.toHaveBeenCalled();

    const live = new AbortController();
    const after = setup({
      signal: live.signal,
      send: () => {
        live.abort(new Error("stopped while asking"));
        return Promise.resolve(ChannelOutcome.awaitReply());
      },
    });
    await expect(pauseStep(after.site, question)).rejects.toThrow("stopped while asking");
    expect(mocks.interrupt).not.toHaveBeenCalled();
  });

  it("a reply that resolved the pause while send was returning: re-read, the answer taken, no interrupt", async () => {
    const { site, pauses } = setup({
      send: async () => {
        await pauses.resolveByTenantIdAndPauseId(
          tenantId,
          (
            await pauses.findAllByTenantIdAndRootExecutionId(tenantId, frame.execution.executionId)
          )[0]?.pauseId ?? "",
          { decision: { approved: true }, actor: { id: "manager-17" } },
          clock.now(),
          NO_RECIPIENTS,
        );
        return ChannelOutcome.awaitReply();
      },
    });

    expect(await pauseStep(site, question)).toEqual({
      decision: { approved: true },
      by: "an approver",
      usage: [],
    });
    expect(mocks.interrupt).not.toHaveBeenCalled();
  });
});

describe("#1366: a pause that is no longer pending", () => {
  const answered = { decision: { approved: true }, actor: { id: "manager-17" } };

  it("withdrawn: its step stops with the withdrawal, naming the pause — whether the answer it held is kept or not", async () => {
    for (const answer of [undefined, answered]) {
      const { site, pauses } = setup();
      const made = await stored(pauses, { isSent: true });
      await pauses.cancelByTenantIdAndPauseId(
        tenantId,
        made.pauseId,
        PauseResolution.Withdrawn,
        clock.now(),
        NO_RECIPIENTS,
      );
      if (answer !== undefined)
        vi.spyOn(pauses, "findOrCreateByStepKey").mockResolvedValue({
          ...made,
          status: PauseStatus.Cancelled,
          resolution: PauseResolution.Withdrawn,
          answer,
        });

      const thrown = await pauseStep(site, question).catch((error: unknown) => error);

      expect(thrown).toBeInstanceOf(PauseWithdrawnError);
      expect((thrown as Error).message).toBe(
        "pause pause-1 was withdrawn: its branch was cancelled",
      );
    }
  });

  it("closed by its expiry: the step gets the expiry's signal, not a withdrawal", async () => {
    const { site, pauses } = setup();
    const made = await stored(pauses, { isSent: true });
    vi.spyOn(pauses, "findOrCreateByStepKey").mockResolvedValue({
      ...made,
      status: PauseStatus.Cancelled,
      resolution: PauseResolution.Expired,
    });

    const thrown = await pauseStep(site, question).catch((error: unknown) => error);

    expect(thrown).toBeInstanceOf(PauseExpirySignal);
  });

  it("taken with no answer on record (a store's own state): a withdrawal, never an answer made up", async () => {
    const { site, pauses } = setup();
    const made = await stored(pauses, { isSent: true });
    vi.spyOn(pauses, "findOrCreateByStepKey").mockResolvedValue({
      ...made,
      status: PauseStatus.Taken,
    });

    await expect(pauseStep(site, question)).rejects.toBeInstanceOf(PauseWithdrawnError);
  });

  it("an answer no step took yet: marked taken, durably, before the step acts; who answered, or the thread's owner, and what reading it cost", async () => {
    for (const [answer, by] of [
      [{ ...answered, usage: [{ costUsd: usd(1) }] }, "an approver"],
      [{ decision: { approved: true }, actor: undefined }, THREAD_OWNER],
    ] as const) {
      const { site, pauses } = setup();
      const made = await stored(pauses, { isSent: true });
      await pauses.resolveByTenantIdAndPauseId(
        tenantId,
        made.pauseId,
        answer as never,
        clock.now(),
        NO_RECIPIENTS,
      );
      const mark = vi.spyOn(pauses, "markTakenByTenantIdAndPauseId");

      const result = await pauseStep(site, question);

      expect(result).toEqual({
        decision: { approved: true },
        by,
        usage: "usage" in answer ? answer.usage : [],
      });
      expect(mark).toHaveBeenCalledWith(tenantId, "pause-1");
    }
  });

  it("a pass that was stopped does not take the answer: nothing is marked", async () => {
    const stop = new AbortController();
    stop.abort(new Error("the pass was stopped"));
    const { site, pauses } = setup({ signal: stop.signal });
    const made = await stored(pauses, { isSent: true });
    await pauses.resolveByTenantIdAndPauseId(
      tenantId,
      made.pauseId,
      answered,
      clock.now(),
      NO_RECIPIENTS,
    );
    const mark = vi.spyOn(pauses, "markTakenByTenantIdAndPauseId");

    // the stopped pass is refused before a pending check, like every step of it
    const resolved = await pauseStep(site, question).catch((error: unknown) => error);

    expect((resolved as Error).message).toBe("the pass was stopped");
    expect(mark).not.toHaveBeenCalled();
  });

  it("an answer a step took already (a re-entry): given again, not marked again", async () => {
    const { site, pauses } = setup();
    const made = await stored(pauses, { isSent: true });
    await pauses.resolveByTenantIdAndPauseId(
      tenantId,
      made.pauseId,
      answered,
      clock.now(),
      NO_RECIPIENTS,
    );
    await pauses.markTakenByTenantIdAndPauseId(tenantId, made.pauseId);
    const mark = vi.spyOn(pauses, "markTakenByTenantIdAndPauseId");

    expect(await pauseStep(site, question)).toEqual({
      decision: { approved: true },
      by: "an approver",
      usage: [],
    });
    expect(mark).not.toHaveBeenCalled();
  });

  it("a pass that was stopped still receives an answer taken already", async () => {
    const stop = new AbortController();
    stop.abort(new Error("the pass was stopped"));
    const { site, pauses } = setup({ signal: stop.signal });
    const made = await stored(pauses, { isSent: true });
    await pauses.resolveByTenantIdAndPauseId(
      tenantId,
      made.pauseId,
      answered,
      clock.now(),
      NO_RECIPIENTS,
    );
    await pauses.markTakenByTenantIdAndPauseId(tenantId, made.pauseId);

    expect(await pauseStep(site, question)).toEqual({
      decision: { approved: true },
      by: "an approver",
      usage: [],
    });
  });

  it.each([PauseResolution.Decided, PauseResolution.DecidedOnExpiry])(
    "the channel decided (%s): its decision, the channel its respondent, its spend counted already",
    async (resolution) => {
      const { site, pauses } = setup();
      const made = await stored(pauses, { isSent: true });
      vi.spyOn(pauses, "findOrCreateByStepKey").mockResolvedValue({
        ...made,
        status: PauseStatus.Taken,
        resolution,
        answer: {
          decision: { approved: false },
          actor: undefined,
          usage: [{ costUsd: usd(5) }],
        } as never,
      });

      expect(await pauseStep(site, question)).toEqual({
        decision: { approved: false },
        by: "refund-approval-channel",
        usage: [],
      });
    },
  );

  it.each([
    ["no actor (a CI run): the channel decided", undefined, "refund-approval-channel"],
    [
      "an actor its vendor verified (#1520): a delegate's fixed label",
      { id: "github:octocat" },
      "an approver",
    ],
  ])(
    "a poll's answer with %s; what reading its reply cost reaches the step, never the actor's id",
    async (_name, actor, by) => {
      const { site, pauses } = setup();
      const made = await stored(pauses, { isSent: true });
      vi.spyOn(pauses, "findOrCreateByStepKey").mockResolvedValue({
        ...made,
        status: PauseStatus.Taken,
        resolution: PauseResolution.DecidedOnPoll,
        answer: { decision: { approved: false }, actor, usage: [{ costUsd: usd(5) }] } as never,
      });

      const answer = await pauseStep(site, question);

      expect(answer).toEqual({ decision: { approved: false }, by, usage: [{ costUsd: usd(5) }] });
      expect(JSON.stringify(answer)).not.toContain("octocat");
    },
  );

  it("a poll's answer with no reply read carries no spend", async () => {
    const { site, pauses } = setup();
    const made = await stored(pauses, { isSent: true });
    vi.spyOn(pauses, "findOrCreateByStepKey").mockResolvedValue({
      ...made,
      status: PauseStatus.Taken,
      resolution: PauseResolution.DecidedOnPoll,
      answer: { decision: { approved: true }, actor: { id: "github:octocat" } },
    });

    expect(await pauseStep(site, question)).toEqual({
      decision: { approved: true },
      by: "an approver",
      usage: [],
    });
  });
});

describe("#1366: the record of a step's pause", () => {
  it("with a deadline in working time the record is looked for first, and never made again; with none or a plain one it is not looked for", async () => {
    const plain = setup({ expiresIn: hours(1) });
    const lookedFor = vi.spyOn(plain.pauses, "findByTenantIdAndRootExecutionIdAndStepKey");
    await pauseStep(plain.site, question).catch(() => undefined);
    expect(lookedFor).not.toHaveBeenCalled();

    const none = setup();
    const lookedForNone = vi.spyOn(none.pauses, "findByTenantIdAndRootExecutionIdAndStepKey");
    await pauseStep(none.site, question).catch(() => undefined);
    expect(lookedForNone).not.toHaveBeenCalled();
  });
});

describe("#1356: the reference a channel gave its pause", () => {
  it("is a key's text, none at all, or refused naming the channel: a stored value nobody can read back is never kept", () => {
    expect(checkedExternalRef("refund-channel", undefined)).toBeUndefined();
    expect(checkedExternalRef("refund-channel", "TICKET-1")).toBe("TICKET-1");
    for (const given of [5, "", { id: "x" }, "x".repeat(1000)])
      expect(() => checkedExternalRef("refund-channel", given)).toThrow(
        new TypeError("channel refund-channel: externalRef of awaitReply() is a key's text"),
      );
  });

  it("an awaitReply's reference is the pause's, and a reply with none leaves it out", async () => {
    const pause = { pauseId: "p-1", input: {}, trail: [] } as never;
    const channel = (outcome: unknown) =>
      ({ name: "refund-channel", sender: { send: () => Promise.resolve(outcome) } }) as never;

    expect(
      await sendOnce(
        channel(ChannelOutcome.awaitReply({ externalRef: "TICKET-1" })),
        pause,
        undefined,
      ),
    ).toStrictEqual({ externalRef: "TICKET-1" });
    expect(await sendOnce(channel(ChannelOutcome.awaitReply()), pause, undefined)).toStrictEqual({
      externalRef: undefined,
    });
    expect(
      await sendOnce(channel(ChannelOutcome.decided({ approved: true })), pause, undefined),
    ).toStrictEqual({ decision: { approved: true } });
  });

  it("#1611: the send is a client span named after the channel, its question held back from the attributes", async () => {
    const specs: unknown[] = [];
    const tracing = {
      span: (_frame: unknown, spec: unknown, work: (handle: unknown) => Promise<unknown>) => {
        specs.push(spec);
        return work({});
      },
    };
    const traced = { ...frame, execution: { ...frame.execution, tracing } } as never;
    const channel = {
      name: "refund-channel",
      sender: { send: () => Promise.resolve(ChannelOutcome.awaitReply()) },
    } as never;

    await runInFrame(traced, () =>
      sendOnce(channel, { pauseId: "p-1", input: {}, trail: [] } as never, undefined),
    );

    expect(specs).toStrictEqual([
      {
        name: "channel.refund-channel.send",
        operation: "channel",
        kind: "client",
        safeAttributes: { "agboss.channel": "refund-channel" },
      },
    ]);
  });

  it("of a pause with no channel asks nobody: it waits for its owner", async () => {
    expect(await sendOnce(undefined, { pauseId: "p-1" } as never, undefined)).toStrictEqual({});
  });
});

describe("#1356: the channel of a pause", () => {
  it("is the one its record names on its target, none for an owner's pause or a name the target has not", () => {
    const refund = { name: "refund-channel" } as never;
    const other = { name: "other-channel" } as never;
    const target = {
      channels: new Map([
        ["other-channel", other],
        ["refund-channel", refund],
      ]),
    };

    expect(channelOfPause(target, { channel: "refund-channel" })).toBe(refund);
    expect(channelOfPause(target, { channel: undefined })).toBeUndefined();
    expect(channelOfPause(target, { channel: "moved-channel" })).toBeUndefined();
  });
});

describe("#1356: a send's time", () => {
  const pause = { pauseId: "p-1", input: {}, trail: [] } as never;
  const stalledChannel = (timeout?: number) =>
    ({
      name: "refund-channel",
      ...(timeout === undefined ? {} : { timeout: timeout as never }),
      sender: { send: () => new Promise<never>(() => undefined) },
    }) as never;
  const within = () => {
    const virtual = new VirtualClock();
    return { virtual, call: { frame, clock: virtual, interruption: undefined } as never };
  };

  it("is the channel's own timeout: a send that outlasts it is the channel's failure, naming it", async () => {
    const { virtual, call } = within();
    const sent = sendOnce(stalledChannel(seconds(5)), pause, undefined, call).catch(
      (error: unknown) => error,
    );

    await virtual.advance(seconds(6));

    const failure = await sent;
    expect(failure).toBeInstanceOf(ChannelSendError);
    expect((failure as Error).message).toBe("channel refund-channel: send() failed");
    expect((failure as Error).cause).toHaveProperty("message", "timed out after 5 s");
  });

  it("is thirty seconds when the channel names none", async () => {
    const { virtual, call } = within();
    let settled = false;
    const sent = sendOnce(stalledChannel(), pause, undefined, call).catch((error: unknown) => {
      settled = true;
      return error;
    });

    await virtual.advance(seconds(29));
    expect(settled).toBe(false);
    await virtual.advance(seconds(2));

    expect((await sent) as Error).toHaveProperty("cause.message", "timed out after 30 s");
  });

  it("is no one's when no call frame is given: the send runs bare", async () => {
    const channel = {
      name: "refund-channel",
      timeout: seconds(1),
      sender: { send: () => Promise.resolve(ChannelOutcome.awaitReply()) },
    } as never;

    expect(await sendOnce(channel, pause, undefined)).toStrictEqual({ externalRef: undefined });
  });
});

describe("#1356: a pause a write found changed meanwhile", () => {
  const decided = (decision: unknown) => ChannelOutcome.decided(decision);

  it("a channel's decision that lost its write to a change in place: the pause stays pending, is marked sent unasked again, and the step stops at interrupt()", async () => {
    const { site, pauses } = setup({ send: () => Promise.resolve(decided({ approved: true })) });
    vi.spyOn(pauses, "decideByTenantIdAndPauseId").mockResolvedValue(false);

    await expect(pauseStep(site, question)).rejects.toThrow(
      /was resumed without a recorded decision/,
    );

    const [pause] = await pauses.findAllByTenantIdAndRootExecutionId(
      tenantId,
      frame.execution.executionId,
    );
    expect(pause?.isSent).toBe(true);
    expect(pause?.status).toBe(PauseStatus.Pending);
    expect(mocks.interrupt).toHaveBeenCalledOnce();
  });

  it("a pause that is marked sent by the time its write is lost is not marked again", async () => {
    const { site, pauses, delivered } = setup({
      send: () => Promise.resolve(decided({ approved: true })),
    });
    vi.spyOn(pauses, "decideByTenantIdAndPauseId").mockImplementation(async (_t, id) => {
      await pauses.markSentByTenantIdAndPauseId(tenantId, id, NO_RECIPIENTS);
      delivered.mockClear();
      return false;
    });

    await expect(pauseStep(site, question)).rejects.toThrow(
      /was resumed without a recorded decision/,
    );

    expect(delivered).not.toHaveBeenCalled();
  });

  it("a decision that lost its write to an answer recorded meanwhile: the answer recorded meanwhile is the step's, not the channel's own", async () => {
    const { site, pauses } = setup({ send: () => Promise.resolve(decided({ approved: true })) });
    const decide = pauses.decideByTenantIdAndPauseId.bind(pauses);
    vi.spyOn(pauses, "decideByTenantIdAndPauseId").mockImplementation(
      async (_t, id, _answer, at, seen) => {
        await decide(
          tenantId,
          id,
          { decision: { approved: false }, actor: { id: "ann" } },
          at,
          seen,
        );
        return false;
      },
    );

    expect(await pauseStep(site, question)).toEqual({
      decision: { approved: false },
      by: "refund-approval-channel",
      usage: [],
    });
  });

  it("a decision the store took is the channel's, never read again", async () => {
    const { site, pauses } = setup({ send: () => Promise.resolve(decided({ approved: true })) });
    const read = vi.spyOn(pauses, "findByTenantIdAndPauseId");

    expect(await pauseStep(site, question)).toEqual({
      decision: { approved: true },
      by: "refund-approval-channel",
      usage: [],
    });
    expect(read).not.toHaveBeenCalled();
  });
});

describe("#1356: a pause that is not this step's target's to send", () => {
  it("one of another target's channel (moved by an expiry or an operator) is asked nobody and not marked sent: the re-send look asks it", async () => {
    const { site, pauses, send, onSend } = setup();
    await stored(pauses, { channel: "moved-channel" });
    const marked = vi.spyOn(pauses, "markSentByTenantIdAndPauseId");

    await expect(pauseStep(site, question)).rejects.toThrow(
      /was resumed without a recorded decision/,
    );

    expect(onSend).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(marked).not.toHaveBeenCalled();
    expect(mocks.interrupt).toHaveBeenCalledWith({ pauseId: "pause-1" });
  });

  it("an owner's pause (no channel) is reported, asks nobody, and is marked sent", async () => {
    const { site, pauses, send, onSend } = setup();
    await stored(pauses, { channel: undefined });
    const marked = vi.spyOn(pauses, "markSentByTenantIdAndPauseId");

    await expect(pauseStep(site, question)).rejects.toThrow(
      /was resumed without a recorded decision/,
    );

    expect(onSend).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
    expect(marked).toHaveBeenCalledOnce();
  });

  it("a new pause that waits is not read again, and one a reply resolved while `send` returned is taken with its answer", async () => {
    const waiting = setup();
    const read = vi.spyOn(waiting.pauses, "findByTenantIdAndPauseId");
    await pauseStep(waiting.site, question).catch(() => undefined);
    expect(read).not.toHaveBeenCalled();

    const { site, pauses } = setup();
    const mark = pauses.markSentByTenantIdAndPauseId.bind(pauses);
    vi.spyOn(pauses, "markSentByTenantIdAndPauseId").mockImplementation(
      async (t, id, recipients, ref) => {
        await pauses.resolveByTenantIdAndPauseId(
          t,
          id,
          { decision: { approved: false }, actor: { id: "ann" } },
          clock.now(),
          recipients,
        );
        return mark(t, id, recipients, ref);
      },
    );

    expect(await pauseStep(site, question)).toEqual({
      decision: { approved: false },
      by: "an approver",
      usage: [],
    });
  });

  it("a replacement that waits after a lost write is not marked sent in the place of the pause this step asked", async () => {
    const { site, pauses } = setup({
      send: () => Promise.resolve(ChannelOutcome.decided({ ok: 1 })),
    });
    vi.spyOn(pauses, "decideByTenantIdAndPauseId").mockResolvedValue(false);
    const original = await stored(pauses);
    const moved = { ...original, status: PauseStatus.Cancelled, reassignedTo: "pause-2" };
    const replacement = { ...original, pauseId: "pause-2", stepKey: "k~r1", isSent: false };
    vi.spyOn(pauses, "findByTenantIdAndPauseId").mockResolvedValue(moved);
    vi.spyOn(pauses, "findAllByTenantIdAndRootExecutionId").mockResolvedValue([moved, replacement]);
    const marked = vi.spyOn(pauses, "markSentByTenantIdAndPauseId");

    await expect(pauseStep(site, question)).rejects.toThrow(
      /was resumed without a recorded decision/,
    );

    expect(marked).not.toHaveBeenCalled();
  });
});

describe("#1612: an ask of a channel is a counted delivery", () => {
  it("a send that waits for a reply is `await-reply`; one that decides at once is `decided`; by the channel's name, kind `ask`", async () => {
    const waiting = setup();
    const deciding = setup({
      send: () => Promise.resolve(ChannelOutcome.decided({ approved: true })),
    });

    await expect(pauseStep(waiting.site, question)).rejects.toThrow(/without a recorded decision/);
    await pauseStep(deciding.site, question).catch(() => undefined);

    expect(waiting.told).toHaveBeenCalledExactlyOnceWith({
      channel: "refund-approval-channel",
      kind: "ask",
      outcome: "await-reply",
      seconds: 0,
    });
    expect(deciding.told).toHaveBeenCalledOnce();
    expect(deciding.told.mock.calls[0]?.[0]).toMatchObject({ kind: "ask", outcome: "decided" });
  });

  it("a send that fails is `failed`; an owner's pause, which asks nobody, counts nothing", async () => {
    const failing = setup({ send: () => Promise.reject(new Error("down")) });
    const owners = setup();
    await stored(owners.pauses, { channel: undefined });

    await pauseStep(failing.site, question).catch(() => undefined);
    await pauseStep(owners.site, question).catch(() => undefined);

    expect(failing.told).toHaveBeenCalledOnce();
    expect(failing.told.mock.calls[0]?.[0]).toMatchObject({ outcome: "failed" });
    expect(owners.told).not.toHaveBeenCalled();
  });
});
