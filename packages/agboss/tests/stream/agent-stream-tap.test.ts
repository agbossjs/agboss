/** #1613: what a visit's stream tells the tap that records it: each attempt, a tool call under its attempt's step, the held answer once it passed. */
import { describe, expect, it } from "vitest";
import { AgentStream } from "../../src/run/stream/agent-stream.js";
import { RunStream } from "../../src/run/stream/run-stream.js";
import type { AttemptTap, StreamTap } from "../../src/run/stream/stream-tap.js";
import { StreamDiscardReason } from "../../src/run/types.js";

const SITE = { agent: "desk", visit: 2, branch: "e1" };

function recorded() {
  const told: unknown[][] = [];
  const attemptTap: AttemptTap = {
    push: (token) => told.push(["push", token]),
    end: () => told.push(["end"]),
    discard: (reason) => told.push(["discard", reason]),
    release: (text) => told.push(["release", text]),
  };
  const tap: StreamTap = {
    attempt: (step, isHeld) => {
      told.push(["attempt", step, isHeld]);
      return attemptTap;
    },
    toolCall: (step, tool) => told.push(["toolCall", step, tool]),
  };
  const visit = new AgentStream(new RunStream(() => undefined, undefined, {}, tap), SITE, true);
  return { told, visit };
}

describe("a visit's stream, recorded (#1613)", () => {
  it("each attempt is told under its own number, whether its text is held", () => {
    const { told, visit } = recorded();

    visit.begin(1);
    visit.begin(2);

    expect(told).toStrictEqual([
      ["attempt", { ...SITE, attempt: 1 }, true],
      ["attempt", { ...SITE, attempt: 2 }, true],
    ]);
  });

  it("a tool call is told under the step of the attempt that asked for it", () => {
    const { told, visit } = recorded();

    visit.toolCall("search", 3);

    expect(told).toStrictEqual([["toolCall", { ...SITE, attempt: 3 }, "search"]]);
  });

  it("a held answer that passed is released to the recording, once, with its text", () => {
    const { told, visit } = recorded();
    const attempt = visit.begin(1);
    told.length = 0;

    attempt.release("the answer");
    attempt.release("again");

    expect(told).toStrictEqual([["release", "the answer"]]);
  });

  it("an attempt that was retracted is never released to the recording", () => {
    const { told, visit } = recorded();
    const attempt = visit.begin(1);
    attempt.discard(StreamDiscardReason.JudgeRejected);
    told.length = 0;

    attempt.release("the answer");

    expect(told).toStrictEqual([]);
  });
});
