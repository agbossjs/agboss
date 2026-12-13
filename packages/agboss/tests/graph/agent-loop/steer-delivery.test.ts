/**
 * #1529: an operator's directive at the agent loop's boundaries (`steer-delivery.ts`): read before a model
 * call, or — when a model call answered while a directive for the agent waits and a model call is left —
 * set the answer aside and go back to the model; claimed under the call's own key, so a replay reads it
 * again and tells nothing twice, and no other call or agent reads it; a sealed text opened with the key, a
 * seal no key opens read as its masked text with a warning.
 */
import { AIMessage, HumanMessage, type BaseMessage } from "../../../src/langchain-adapter/index.js";
import { describe, expect, it, vi } from "vitest";
import {
  steeredAnswerCall,
  steeredModelCall,
  steeredReplyCall,
} from "../../../src/graph/agent-loop/steer-delivery.js";
import { instructionOf } from "../../../src/graph/agent-loop/steer-consumed.js";
import type { SteerSeam } from "../../../src/graph/agent-loop/steer-seam.js";
import type { PendingSteer } from "../../../src/infrastructure/execution-steer.js";
import { claimedSteerOf } from "../../../src/infrastructure/steer-rows.js";
import { sealedInstructionOf } from "../../../src/app/steer-seal.js";
import type { AgentLoopStateType, AgentLoopUpdate } from "../../../src/graph/agent-loop/state.js";
import { inTestFrame } from "../../helpers/frame.js";

const PENDING: PendingSteer = {
  steerId: "steer-1",
  maskedInstruction: "call ••••••42 in bullet points",
  createdAt: "2026-12-13T10:00:00.000Z",
};

/** A fence row of one directive, as the stores decide a claim, with what each call did. */
function seamOf(pending: PendingSteer | undefined) {
  const row: { steer: PendingSteer | undefined } = { steer: pending };
  const reports: unknown[] = [];
  const warnings: string[] = [];
  const warned: unknown[][] = [];
  const seam: SteerSeam = {
    leases: {
      recordSteer: () => Promise.reject(new Error("not recorded here")),
      pendingSteerOf: () => Promise.resolve(row.steer),
      claimSteer: (_tree, steerId, key) => {
        const claim = claimedSteerOf(row.steer, steerId, key);
        if (claim?.isFirst === true) row.steer = claim.steer;
        return Promise.resolve(claim);
      },
      clearSteer: () => Promise.resolve(undefined),
    },
    history: {
      recordSteer: (_tenant, _execution, entry) => {
        reports.push(entry);
        return Promise.resolve(true);
      },
    },
    clock: { now: () => new Date("2026-12-13T10:00:01.000Z") },
    log: {
      info: vi.fn(),
      warn: (code: string, ...rest: unknown[]) => {
        warnings.push(code);
        warned.push([code, ...rest]);
      },
      error: vi.fn(),
    },
  };
  return { seam, row, reports, warnings, warned };
}

const depsOf = (seam: SteerSeam, agent = "research-agent", modelCalls = 5) =>
  ({
    agent: { name: agent, limits: { modelCalls } },
    steering: seam,
    reminderTokens: () => "0123456789abcdef",
  }) as never;

const stateOf = (modelCalls: number, reminderToken = ""): AgentLoopStateType =>
  ({ modelCalls, messages: [new HumanMessage("research it")], reminderToken }) as never;

const textsOf = (messages: readonly BaseMessage[] | undefined): string[] =>
  (messages ?? []).map((message) => message.text);

/** A model node that records the state it was given and answers with a move. */
function modelNode() {
  const seen: AgentLoopStateType[] = [];
  const node = (state: AgentLoopStateType): Promise<AgentLoopUpdate> => {
    seen.push(state);
    return Promise.resolve({ move: new AIMessage("ok"), modelCalls: 1 });
  };
  return { node, seen };
}

describe("#1529: the model boundary", () => {
  it("delivers a pending directive in this very call — the model reads it, the update keeps it first with the run's new token — and tells its consumption once; a replay of the call reads it again and tells nothing", async () => {
    const { seam, row, reports } = seamOf(PENDING);
    const { node, seen } = modelNode();

    const update = await inTestFrame(() =>
      steeredModelCall(node, stateOf(1), undefined, depsOf(seam)),
    );

    const reminder =
      '<system-reminder token="0123456789abcdef">\nOperator directive: call ••••••42 in bullet points\n</system-reminder>';
    expect(textsOf(seen[0]?.messages)).toEqual(["research it", reminder]);
    expect(seen[0]?.reminderToken).toBe("0123456789abcdef");
    expect(textsOf(update.messages as BaseMessage[])).toEqual([reminder]);
    expect(update).toMatchObject({ reminderToken: "0123456789abcdef", modelCalls: 1 });
    expect(row.steer?.claimKey).toMatch(/#model:1$/u);
    expect(reports).toEqual([
      expect.objectContaining({
        steerId: "steer-1",
        status: "consumed",
        consumedBy: "research-agent",
      }),
    ]);

    // the run's token is kept: a replay reads the directive under it, minting none
    const replay = await inTestFrame(() =>
      steeredModelCall(node, stateOf(1, "fedcba9876543210"), undefined, depsOf(seam)),
    );
    expect(textsOf(replay.messages as BaseMessage[])).toEqual([
      reminder.replace("0123456789abcdef", "fedcba9876543210"),
    ]);
    expect(replay.reminderToken).toBeUndefined();
    expect(reports).toHaveLength(1);
  });

  it("a directive for another agent, one another call claimed, or none: the node runs on the state as it is, nothing claimed or told", async () => {
    for (const pending of [
      { ...PENDING, targetAgent: "summary-agent" },
      { ...PENDING, claimKey: "other-step#model:1" },
      undefined,
    ]) {
      const { seam, row, reports } = seamOf(pending);
      const { node, seen } = modelNode();
      const state = stateOf(1);

      const update = await inTestFrame(() =>
        steeredModelCall(node, state, undefined, depsOf(seam)),
      );

      expect(seen[0]).toBe(state);
      expect(update.messages).toBeUndefined();
      expect(row.steer).toEqual(pending);
      expect(reports).toEqual([]);
    }
  });

  it("outside a step (a unit runner's agent) nothing is read", async () => {
    const { seam, row } = seamOf(PENDING);
    const { node, seen } = modelNode();
    const state = stateOf(1);

    await steeredModelCall(node, state, undefined, depsOf(seam));

    expect(seen[0]).toBe(state);
    expect(row.steer).toEqual(PENDING);
  });

  it("a directive replaced between the read and the claim is read again and the new one claimed", async () => {
    const { seam, row } = seamOf(PENDING);
    const read = seam.leases.pendingSteerOf;
    let reads = 0;
    const racing: SteerSeam = {
      ...seam,
      leases: {
        ...seam.leases,
        pendingSteerOf: (tree) => {
          reads += 1;
          // the first read sees steer-1; by the claim another operator replaced it with steer-2
          if (reads === 1) {
            const first = row.steer;
            row.steer = { ...PENDING, steerId: "steer-2", maskedInstruction: "the second" };
            return Promise.resolve(first);
          }
          return read(tree);
        },
      },
    };
    const { node, seen } = modelNode();

    await inTestFrame(() => steeredModelCall(node, stateOf(1), undefined, depsOf(racing)));

    expect(reads).toBe(2);
    expect(textsOf(seen[0]?.messages).at(-1)).toContain("Operator directive: the second");
    expect(row.steer).toMatchObject({ steerId: "steer-2" });
    expect(row.steer?.claimKey).toBeDefined();
  });
});

describe("#1529: claims that do not land", () => {
  it("a directive another call claimed is not claimed again: no claim is asked", async () => {
    const { seam } = seamOf({ ...PENDING, claimKey: "other-step#model:1" });
    const claimSteer = vi.fn(seam.leases.claimSteer);
    const { node } = modelNode();

    await inTestFrame(() =>
      steeredModelCall(
        node,
        stateOf(1),
        undefined,
        depsOf({ ...seam, leases: { ...seam.leases, claimSteer } }),
      ),
    );

    expect(claimSteer).not.toHaveBeenCalled();
  });

  it("a claim that never lands is read again three times, then the call goes on without a directive", async () => {
    const { seam } = seamOf(PENDING);
    const pendingSteerOf = vi.fn(seam.leases.pendingSteerOf);
    const claimSteer = vi.fn(() => Promise.resolve(undefined));
    const { node, seen } = modelNode();
    const state = stateOf(1);

    await inTestFrame(() =>
      steeredModelCall(
        node,
        state,
        undefined,
        depsOf({ ...seam, leases: { ...seam.leases, pendingSteerOf, claimSteer } }),
      ),
    );

    expect(pendingSteerOf).toHaveBeenCalledTimes(3);
    expect(claimSteer).toHaveBeenCalledTimes(3);
    expect(seen[0]).toBe(state);
  });
});

describe("#1529: the reply and answer boundaries", () => {
  const answered: AgentLoopUpdate = {
    messages: [new AIMessage("done")],
    move: null,
    reply: "done",
  };
  const answering = (): Promise<AgentLoopUpdate> => Promise.resolve(answered);

  it.each([
    ["reply", steeredReplyCall],
    ["answer", steeredAnswerCall],
  ] as const)(
    "a %s taken while a directive waits, with a model call left: the answer is set aside, the directive follows it and the loop calls the model again",
    async (phase, call) => {
      const { seam, row, reports } = seamOf(PENDING);

      const update = await inTestFrame(() =>
        call(answering, stateOf(2), undefined, depsOf(seam, "research-agent", 3)),
      );

      expect(update.reply).toBeNull();
      expect(update.move).toBeNull();
      expect(textsOf(update.messages as BaseMessage[])).toEqual([
        "done",
        '<system-reminder token="0123456789abcdef">\nOperator directive: call ••••••42 in bullet points\n</system-reminder>',
      ]);
      expect(update).toMatchObject({ reminderToken: "0123456789abcdef" });
      expect(update.answer).toBeUndefined();
      expect(row.steer?.claimKey).toMatch(new RegExp(`#${phase}:2$`, "u"));
      expect(reports).toHaveLength(1);
    },
  );

  it("an answer set aside under the run's own token adds no token of its own", async () => {
    const { seam } = seamOf(PENDING);

    const update = await inTestFrame(() =>
      steeredAnswerCall(answering, stateOf(1, "fedcba9876543210"), undefined, depsOf(seam)),
    );

    expect(update.reply).toBeNull();
    expect(Object.keys(update)).toStrictEqual(["messages", "move", "reply"]);
    expect(textsOf(update.messages as BaseMessage[]).at(-1)).toContain('token="fedcba9876543210"');
  });

  it("never past maxModelCalls, and never when the node took no answer: the update is the node's, nothing claimed", async () => {
    const { seam, row } = seamOf(PENDING);
    const atLimit = await inTestFrame(() =>
      steeredReplyCall(answering, stateOf(3), undefined, depsOf(seam, "research-agent", 3)),
    );
    expect(atLimit).toBe(answered);
    const invalid: AgentLoopUpdate = { messages: [], move: null, invalidAnswers: 1 };
    const retried = await inTestFrame(() =>
      steeredAnswerCall(() => Promise.resolve(invalid), stateOf(1), undefined, depsOf(seam)),
    );
    expect(retried).toBe(invalid);
    expect(row.steer).toEqual(PENDING);
  });

  it("a directive for another agent leaves the answer as the node took it", async () => {
    const { seam, row } = seamOf({ ...PENDING, targetAgent: "summary-agent" });

    const update = await inTestFrame(() =>
      steeredReplyCall(answering, stateOf(1), undefined, depsOf(seam)),
    );

    expect(update).toBe(answered);
    expect(row.steer?.claimKey).toBeUndefined();
  });
});

describe("#1529: the instruction an agent reads", () => {
  const tree = { tenantId: "default", rootExecutionId: "root-1" };
  const keys = { key: "the-pii-secret" };

  it("is the raw text a seal holds when the key opens it, the masked text when nothing seals", () => {
    const { seam } = seamOf(PENDING);
    const sealedInstruction = sealedInstructionOf(
      keys,
      { ...tree, steerId: "steer-1" },
      "call 555-0142",
    );
    const sealed = { ...PENDING, sealedInstruction };

    expect(instructionOf({ ...seam, seal: keys }, tree, sealed)).toBe("call 555-0142");
    expect(
      instructionOf({ ...seam, seal: { key: "new", previousKey: "the-pii-secret" } }, tree, sealed),
    ).toBe("call 555-0142");
    expect(instructionOf(seam, tree, sealed)).toBe(PENDING.maskedInstruction);
    expect(instructionOf({ ...seam, seal: keys }, tree, PENDING)).toBe(PENDING.maskedInstruction);
  });

  it("a seal no key opens, or one moved to another tree or directive, is read as the masked text with a warning", () => {
    const { seam, warnings, warned } = seamOf(PENDING);
    const sealedInstruction = sealedInstructionOf(
      keys,
      { ...tree, steerId: "steer-1" },
      "call 555-0142",
    );

    expect(
      instructionOf({ ...seam, seal: { key: "lost" } }, tree, { ...PENDING, sealedInstruction }),
    ).toBe(PENDING.maskedInstruction);
    expect(
      instructionOf(
        { ...seam, seal: keys },
        { ...tree, rootExecutionId: "root-2" },
        { ...PENDING, sealedInstruction },
      ),
    ).toBe(PENDING.maskedInstruction);
    expect(
      instructionOf({ ...seam, seal: keys }, tree, {
        ...PENDING,
        steerId: "steer-2",
        sealedInstruction,
      }),
    ).toBe(PENDING.maskedInstruction);
    expect(
      instructionOf({ ...seam, seal: keys }, tree, { ...PENDING, sealedInstruction: "AAAA" }),
    ).toBe(PENDING.maskedInstruction);
    expect(warned[0]).toStrictEqual([
      "steer.unsealable",
      "operator directive steer-1 is sealed under a key this instance does not hold: its masked text is read",
      { executionId: "root-1", tenantId: "default" },
    ]);
    expect(warnings).toEqual([
      "steer.unsealable",
      "steer.unsealable",
      "steer.unsealable",
      "steer.unsealable",
    ]);
    expect(sealedInstruction).not.toContain("555");
  });
});
