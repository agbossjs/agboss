/**
 * #1571 (re-review LOW 3): a step that asks two pauses in one pass, inside a real LangGraph graph. The first is
 * answered and taken without an interrupt; the resume that answered it names it, so the second waits at the step's
 * next interrupt, and its own answer then ends the step. A resume whose value names no spent pause of the step — an
 * unknown id — is a bug: the step throws, it never waits on silently.
 *
 * The interrupt's own id says nothing here (#1553): LangGraph 1.4 (the floor) gives every interrupt of a task the same
 * one, 1.8 (the ceiling) one each. What tells the two apart on both is the pause each carries.
 */
import { describe, expect, it } from "vitest";
import { ChannelOutcome } from "../../src/channels/channel-outcome.js";
import type { PauseAnswerRecord } from "../../src/flow/runtime/execution-record.js";
import { pauseStep, type PauseStepSite } from "../../src/flow/runtime/pause.js";
import { InMemoryPausedExecutionRepository } from "../../src/infrastructure/in-memory-paused-execution.repository.js";
import { NO_RECIPIENTS } from "../../src/infrastructure/pause-notices.js";
import { PauseKind, PauseStatus } from "../../src/infrastructure/pause-record.js";
import { MemorySaver } from "../../src/langchain-adapter/checkpoints.js";
import { Annotation, Command, END, START, StateGraph } from "../../src/langchain-adapter/graph.js";
import { PauseRespondent } from "../../src/pause/respondent.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { testFrame } from "../helpers/frame.js";
import { targetOfChannel } from "../helpers/pause-target.js";

const clock = new VirtualClock();
const answers = {
  savePauseAnswer: (): Promise<void> => Promise.resolve(),
  markPauseAnswerNotTaken: (): Promise<void> => Promise.resolve(),
  findPauseAnswersByTenantIdAndRootExecutionId: (): Promise<PauseAnswerRecord[]> =>
    Promise.resolve([]),
};

/** One tool call's approval of the agent's move: its own step key, as the agent loop gives each call. */
const approvalOf = (callId: string) => ({
  kind: PauseKind.Approval,
  step: "desk-clerk-agent",
  input: { orderId: callId },
  toolCall: { callId, tool: "refund", summary: `refund ${callId}` },
});

function setup() {
  const pauses = new InMemoryPausedExecutionRepository();
  const sent: string[] = [];
  const target = targetOfChannel({
    name: "refund-approval-channel",
    respondent: PauseRespondent.Delegate,
    sender: {
      send: (ask) => {
        sent.push(ask.pauseId);
        return Promise.resolve(ChannelOutcome.awaitReply());
      },
    },
  });
  const frame = testFrame();
  const siteOf = (callId: string): PauseStepSite => ({
    pauses,
    answers,
    target,
    frame: {
      ...frame,
      step: { ...frame.step, idempotencyKey: `${frame.step.idempotencyKey}:${callId}` },
    },
    signal: undefined,
    clock,
    validate: (decision: unknown): unknown => decision,
    onSend: () => Promise.resolve(),
  });
  const State = Annotation.Root({ decisions: Annotation<unknown[]>() });
  // the agent's move: two approvals, one after the other, in one task
  const graph = new StateGraph(State)
    .addNode("move", async () => {
      const first = await pauseStep(siteOf("call-1"), approvalOf("call-1"));
      const second = await pauseStep(siteOf("call-2"), approvalOf("call-2"));
      return { decisions: [first.decision, second.decision] };
    })
    .addEdge(START, "move")
    .addEdge("move", END)
    .compile({ checkpointer: new MemorySaver() });
  const config = { configurable: { thread_id: "move-1" } };
  /** The interrupt the move waits at now: its id and the pause it carries. */
  const waiting = async () => {
    const state = await graph.getState(config);
    const interrupts = state.tasks.flatMap((task) => task.interrupts);
    const last = interrupts.at(-1);
    if (last?.id === undefined) throw new Error("the move waits at no interrupt");
    return { id: last.id, pauseId: (last.value as { pauseId: string }).pauseId };
  };
  const answer = async (pauseId: string, decision: unknown) => {
    await pauses.resolveByTenantIdAndPauseId(
      frame.execution.tenant.tenantId,
      pauseId,
      { decision, actor: { id: "alice" } },
      clock.now(),
      NO_RECIPIENTS,
    );
  };
  return { pauses, sent, graph, config, waiting, answer };
}

describe("#1571: two pauses of one step in one pass", () => {
  it("the first answered returns without an interrupt; the second waits at the next one, then its answer ends the move", async () => {
    const { sent, graph, config, waiting, answer, pauses } = setup();
    await graph.invoke({ decisions: [] }, config);
    const first = await waiting();
    expect(sent).toEqual([first.pauseId]);
    await answer(first.pauseId, { approved: true });

    await graph.invoke(new Command({ resume: { [first.id]: first.pauseId } }), config);

    const second = await waiting();
    expect(second.pauseId).not.toBe(first.pauseId);
    expect(sent).toEqual([first.pauseId, second.pauseId]);
    expect((await pauses.findByTenantIdAndPauseId("default", first.pauseId))?.status).toBe(
      PauseStatus.Taken,
    );
    await answer(second.pauseId, { approved: false });

    const done = await graph.invoke(
      new Command({ resume: { [second.id]: second.pauseId } }),
      config,
    );

    expect(done.decisions).toEqual([{ approved: true }, { approved: false }]);
    expect(sent).toHaveLength(2);
  });

  it("the first's answer delivered again while the second waits leaves the second waiting, asked once", async () => {
    const { sent, graph, config, waiting, answer } = setup();
    await graph.invoke({ decisions: [] }, config);
    const first = await waiting();
    await answer(first.pauseId, { approved: true });
    await graph.invoke(new Command({ resume: { [first.id]: first.pauseId } }), config);
    const second = await waiting();

    // under the floor's one id per task, an answer replayed for the first reaches the second's interrupt
    await graph.invoke(new Command({ resume: { [second.id]: first.pauseId } }), config);

    expect((await waiting()).pauseId).toBe(second.pauseId);
    expect(sent).toEqual([first.pauseId, second.pauseId]);
    await answer(second.pauseId, { approved: false });
    const last = await waiting();
    const done = await graph.invoke(new Command({ resume: { [last.id]: second.pauseId } }), config);
    expect(done.decisions).toEqual([{ approved: true }, { approved: false }]);
  });

  it("a resume that names no spent pause of the step — an unknown id — throws, never waits on silently", async () => {
    const { graph, config, waiting } = setup();
    await graph.invoke({ decisions: [] }, config);
    const first = await waiting();

    await expect(
      graph.invoke(new Command({ resume: { [first.id]: "no-such-pause" } }), config),
    ).rejects.toThrow(`pause ${first.pauseId} was resumed without a recorded decision`);
  });

  it("a resume that names a pause of the step still waiting is no earlier one's either: it throws", async () => {
    const { graph, config, waiting } = setup();
    await graph.invoke({ decisions: [] }, config);
    const first = await waiting();

    // the value names this very pause, still pending: no answer is recorded
    await expect(
      graph.invoke(new Command({ resume: { [first.id]: first.pauseId } }), config),
    ).rejects.toThrow("was resumed without a recorded decision");
  });
});
