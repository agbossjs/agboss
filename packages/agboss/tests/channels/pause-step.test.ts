/**
 * #267 AC3 / S35 — the pause step on its own: a pause is recorded by its step's key before its
 * channel is asked, with a random 128-bit `pauseId` made once; a step tried again after a crash
 * between the record and `send` asks again with the same `pauseId`; a reply that resolved the pause
 * while `send` was still returning is taken at once; `decided(…)` closes the record at once (`Taken`,
 * `PauseResolution.Decided`, #267 S107) — nothing waits, a re-entry asks nobody. Through the
 * application: `tests/channels/parallel-pauses.test.ts` (no second `send` on re-entry) and
 * `tests/channels/concurrent-resume.test.ts`.
 */
import { NO_RECIPIENTS } from "../../src/infrastructure/pause-notices.js";
import { describe, expect, it } from "vitest";
import type { PauseAnswerRecord } from "../../src/flow/runtime/execution-record.js";
import { ChannelOutcome } from "../../src/channels/channel-outcome.js";
import type { ChannelSenderAsk } from "../../src/channels/channel-sender.js";
import { PauseKind, PauseResolution, PauseStatus } from "../../src/infrastructure/pause-record.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { InMemoryPausedExecutionRepository } from "../../src/infrastructure/in-memory-paused-execution.repository.js";
import { ChannelSendError, pauseStep, PauseWithdrawnError } from "../../src/flow/runtime/pause.js";
import { testFrame } from "../helpers/frame.js";
import { closeTreePauses } from "../../src/app/tree-end-pauses.js";
import { ExecutionCancelledError } from "../../src/core/errors.js";
import { PauseNoticeKind } from "../../src/infrastructure/pause-notices.js";
import { seconds } from "../../src/units/index.js";
import { PauseRespondent } from "../../src/pause/respondent.js";
import { targetOfChannel, type FlatChannel } from "../helpers/pause-target.js";

const question = {
  kind: PauseKind.Approval,
  step: "desk-clerk-agent",
  input: { orderId: "7" },
  toolCall: { callId: "call-1", tool: "refund", summary: "refund 7" },
};

/** A channel that answers with the outcomes given, one per `send`, and keeps what it was sent. */
function channelOf(...outcomes: readonly (() => Promise<unknown>)[]) {
  const sent: ChannelSenderAsk[] = [];
  const channel: FlatChannel = {
    name: "refund-approval-channel",
    respondent: PauseRespondent.Delegate,
    sender: {
      send: (ask) => {
        sent.push(ask);
        const next = outcomes[sent.length - 1];
        return next === undefined ? Promise.reject(new Error("asked too often")) : next();
      },
    },
  };
  return { channel, sent };
}

const clock = new VirtualClock();

/** The pause answer log: nothing to check here (the records are tested through the app). */
const answers = {
  savePauseAnswer: (): Promise<void> => Promise.resolve(),
  markPauseAnswerNotTaken: (): Promise<void> => Promise.resolve(),
  findPauseAnswersByTenantIdAndRootExecutionId: (): Promise<PauseAnswerRecord[]> =>
    Promise.resolve([]),
};

const siteOf = (pauses: InMemoryPausedExecutionRepository, channel: FlatChannel) => ({
  pauses,
  answers,
  target: targetOfChannel(channel),
  frame: testFrame(),
  signal: undefined,
  clock,
  validate: (decision: unknown): unknown => decision,
  onSend: () => Promise.resolve(),
});

describe("#267 S35: the pause step", () => {
  it("a crash between the record and send: the next try asks again with the same pauseId", async () => {
    const pauses = new InMemoryPausedExecutionRepository();
    const died = new Error("the process died");
    const { channel, sent } = channelOf(
      () => Promise.reject(died),
      () => Promise.resolve(ChannelOutcome.decided({ approved: true })),
    );
    const site = siteOf(pauses, channel);

    // the channel's failure is the asking step's, its error kept as the cause
    const failed: unknown = await pauseStep(site, question).catch((error: unknown) => error);
    expect(failed).toBeInstanceOf(ChannelSendError);
    expect(failed).toHaveProperty("cause", died);
    const answer = await pauseStep(site, question);

    expect(sent).toHaveLength(2);
    expect(sent[0]?.pauseId).toMatch(/^[0-9a-f]{32}$/);
    expect(sent[1]?.pauseId).toBe(sent[0]?.pauseId);
    expect(answer).toEqual({
      decision: { approved: true },
      by: "refund-approval-channel",
      usage: [],
    });
  });

  it("decided(…) closes the reserved record at once: nothing waits, a re-entry asks nobody", async () => {
    const pauses = new InMemoryPausedExecutionRepository();
    const { channel, sent } = channelOf(() =>
      Promise.resolve(ChannelOutcome.decided({ approved: false })),
    );

    await pauseStep(siteOf(pauses, channel), question);
    const again = await pauseStep(siteOf(pauses, channel), question);

    const frame = testFrame();
    const tree = await pauses.findAllByTenantIdAndRootExecutionId(
      frame.execution.tenant.tenantId,
      frame.execution.executionId,
    );
    expect(tree).toMatchObject([
      {
        status: PauseStatus.Taken,
        resolution: PauseResolution.Decided,
        answer: { decision: { approved: false }, actor: undefined },
        askedAt: new Date("2026-01-05T09:00:00.000Z"),
        resolvedAt: new Date("2026-01-05T09:00:00.000Z"),
      },
    ]);
    expect(again).toEqual({
      decision: { approved: false },
      by: "refund-approval-channel",
      usage: [],
    });
    expect(sent).toHaveLength(1);
  });

  it("a reply that resolved the pause while send was returning is taken: no interrupt", async () => {
    const pauses = new InMemoryPausedExecutionRepository();
    const { tenantId } = testFrame().execution.tenant;
    const { channel } = channelOf(async () => {
      const [pause] = await pauses.findAllByTenantIdAndRootExecutionId(
        tenantId,
        testFrame().execution.executionId,
      );
      if (pause === undefined) throw new Error("no record before send");
      const answer = { decision: { approved: true }, actor: { id: "manager-17" } };
      await pauses.resolveByTenantIdAndPauseId(
        tenantId,
        pause.pauseId,
        answer,
        clock.now(),
        NO_RECIPIENTS,
      );
      return ChannelOutcome.awaitReply();
    });

    const answer = await pauseStep(siteOf(pauses, channel), question);

    expect(answer).toEqual({ decision: { approved: true }, by: "an approver", usage: [] });
  });

  it("#1614: a reply another build recorded while send was returning, not of this build's form, is not taken", async () => {
    const pauses = new InMemoryPausedExecutionRepository();
    const { tenant, executionId } = testFrame().execution;
    const found = () => pauses.findAllByTenantIdAndRootExecutionId(tenant.tenantId, executionId);
    const { channel } = channelOf(async () => {
      const [pause] = await found();
      if (pause === undefined) throw new Error("no record before send");
      const answer = { decision: { approved: true, limit: 5 }, actor: { id: "manager-17" } };
      const now = clock.now();
      await pauses.resolveByTenantIdAndPauseId(
        tenant.tenantId,
        pause.pauseId,
        answer,
        now,
        NO_RECIPIENTS,
      );
      return ChannelOutcome.awaitReply();
    });
    const site = { ...siteOf(pauses, channel), validate: () => ({ approved: true }) };

    // the step goes on to wait: outside a graph, `interrupt()` has nowhere to stop
    await expect(pauseStep(site, question)).rejects.toThrow(/interrupt|runnable context/i);

    expect((await found()).map((pause) => pause.status)).toEqual([PauseStatus.Resolved]);
  });

  it("a withdrawn pause answers nothing: its step stops (its branch was cancelled)", async () => {
    const pauses = new InMemoryPausedExecutionRepository();
    const frame = testFrame();
    const { channel, sent } = channelOf();
    const made = await pauses.findOrCreateByStepKey({
      pauseId: "withdrawn-pause",
      tenantId: frame.execution.tenant.tenantId,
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
      target: "refund-approval-tool-approval",
      channel: channel.name,
      respondent: PauseRespondent.Delegate,
      input: question.input,
      toolCall: question.toolCall,
      trail: [],
      status: PauseStatus.Pending,
      isSent: true,
      askedAt: clock.now(),
      firstAskedAt: clock.now(),
      escalationLimits: {},
    });
    await pauses.cancelByTenantIdAndPauseId(
      made.tenantId,
      made.pauseId,
      PauseResolution.Withdrawn,
      clock.now(),
      NO_RECIPIENTS,
    );

    await expect(pauseStep(siteOf(pauses, channel), question)).rejects.toBeInstanceOf(
      PauseWithdrawnError,
    );
    expect(sent).toEqual([]);
  });
});

/** Who hears of a pause in these tests: its channel and one listener. */
const RECIPIENTS = {
  channel: "refund-approval-channel",
  listeners: ["audit-pause-listener"],
};

describe("#940: the pause's notices are written by its changes", () => {
  it("AC2: not for a pause its channel decided at once: the tree's end writes no notice", async () => {
    const pauses = new InMemoryPausedExecutionRepository();
    const { channel } = channelOf(() =>
      Promise.resolve(ChannelOutcome.decided({ approved: true })),
    );
    const written: string[] = [];
    const notices = { recipientsOf: () => RECIPIENTS, delivered: () => written.push("looked") };
    await pauseStep({ ...siteOf(pauses, channel), notices }, question);
    const { execution } = testFrame();
    const site = {
      tenantId: execution.tenant.tenantId,
      threadId: execution.threadId,
      rootExecutionId: execution.executionId,
    };

    await closeTreePauses(
      { stores: { pauses, answers, notices } },
      site,
      { cause: new ExecutionCancelledError() },
      clock.now(),
    );

    expect(await pauses.countNotices()).toEqual({ live: 0, dead: 0 });
    expect(written).toEqual([]);
  });

  it("AC2: a pause withdrawn while send was returning: markSent writes opened and closed, and the instance looks at once", async () => {
    const pauses = new InMemoryPausedExecutionRepository();
    const frame = testFrame();
    const { channel } = channelOf(async () => {
      const [pause] = await pauses.findAllByTenantIdAndRootExecutionId(
        frame.execution.tenant.tenantId,
        frame.execution.executionId,
      );
      await pauses.cancelByTenantIdAndPauseId(
        frame.execution.tenant.tenantId,
        pause?.pauseId ?? "",
        PauseResolution.Withdrawn,
        clock.now(),
        NO_RECIPIENTS,
      );
      return ChannelOutcome.awaitReply();
    });
    const looks: string[] = [];
    const notices = { recipientsOf: () => RECIPIENTS, delivered: () => looks.push("looked") };

    await expect(
      pauseStep({ ...siteOf(pauses, channel), frame, notices }, question),
    ).rejects.toBeInstanceOf(PauseWithdrawnError);

    expect(looks).toEqual(["looked"]);
    const claims = await pauses.claimNoticesDue(
      new Date(clock.now().getTime() + 1),
      10,
      seconds(60),
      ["channel:refund-approval-channel", "listener:audit-pause-listener"],
    );
    const kinds = Object.fromEntries(
      claims.map(({ mailbox }) => [mailbox.recipient, mailbox.notices.map((one) => one.kind)]),
    );
    expect(kinds).toEqual({
      "channel:refund-approval-channel": [PauseNoticeKind.Closed],
      "listener:audit-pause-listener": [PauseNoticeKind.Opened, PauseNoticeKind.Closed],
    });
  });

  it("#939: an aborted pass does not take the answer: the pause stays Resolved; a live pass takes it, Taken", async () => {
    const pauses = new InMemoryPausedExecutionRepository();
    const { channel } = channelOf(() => Promise.resolve(ChannelOutcome.awaitReply()));
    // the first pass sends and stops at its interrupt (outside a graph, a throw is all it can do)
    await pauseStep(siteOf(pauses, channel), question).catch(() => undefined);
    const { execution } = testFrame();
    const { tenantId } = execution.tenant;
    const rootExecutionId = execution.executionId;
    const [waiting] = await pauses.findAllByTenantIdAndRootExecutionId(tenantId, rootExecutionId);
    if (waiting === undefined) throw new Error("the pause was not recorded");
    await pauses.resolveByTenantIdAndPauseId(
      tenantId,
      waiting.pauseId,
      { decision: { approved: true }, actor: { id: "manager-17" } },
      clock.now(),
      NO_RECIPIENTS,
    );
    const aborted = new AbortController();
    aborted.abort();

    await expect(
      pauseStep({ ...siteOf(pauses, channel), signal: aborted.signal }, question),
    ).rejects.toBeDefined();
    expect((await pauses.findByTenantIdAndPauseId(tenantId, waiting.pauseId))?.status).toBe(
      PauseStatus.Resolved,
    );

    const taken = await pauseStep(siteOf(pauses, channel), question);

    expect(taken.decision).toEqual({ approved: true });
    expect((await pauses.findByTenantIdAndPauseId(tenantId, waiting.pauseId))?.status).toBe(
      PauseStatus.Taken,
    );
  });
});
