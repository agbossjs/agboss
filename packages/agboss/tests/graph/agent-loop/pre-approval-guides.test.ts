/**
 * #1527 — a `before` hook's guide is kept with the prepared call, and only then: the call waiting at
 * its approval holds the guides it was given, a call whose hooks gave none holds no `guides` at all
 * (its checkpoint as before), and after the answer the model reads each guide once.
 */
import { describe, expect, it } from "vitest";
import { ToolCallDecision } from "../../../src/tool-interceptors/decision.js";
import { PiiKind } from "../../../src/pii/kinds.js";
import { PiiPolicySet } from "../../../src/pii/policy-set.js";
import { runtimePolicyOf } from "../../../src/pii/runtime-policy.js";
import type {
  RuntimeToolInterceptor,
  ToolInterceptorChains,
} from "../../../src/tool-interceptors/runtime.js";
import {
  callTools,
  decision,
  harness,
  replyWith,
  runLoop,
  startInput,
  stateOf,
  toolMessagesOf,
  write,
} from "./fixtures.js";

/** One interceptor on `write_file` whose catch-all decides with `decide`. */
function interceptors(decide: () => ToolCallDecision): ToolInterceptorChains {
  const chain: RuntimeToolInterceptor = {
    name: "desk-tool-interceptor",
    instance: { beforeAnyTool: () => decide() },
    toolType: undefined,
    beforeMethod: undefined,
    afterMethod: undefined,
    afterErrorMethod: undefined,
  };
  return (tool) => (tool === "write_file" ? [chain] : []);
}

describe("#1527: a before hook's guide at the approval", () => {
  it("the waiting call holds its guide; after the answer the model reads it once, framed", async () => {
    const h = harness({
      moves: [callTools(write("w1", "a.ts", "x")), replyWith("done")],
      interceptors: interceptors(() => ToolCallDecision.allow({ guide: "say what was written" })),
    });

    await runLoop(h.graph, startInput(), "t");
    const waiting = (await stateOf(h.graph, "t")).prepared.w1;
    await runLoop(h.graph, decision({ approved: true }), "t");

    expect(waiting).toMatchObject({ kind: "ready", guides: ["say what was written"] });
    const [[, content] = []] = toolMessagesOf(h.model.sent.at(-1));
    expect(content).toMatch(
      /\n<system-reminder token="[0-9a-f]{16}">\nsay what was written\n<\/system-reminder>$/u,
    );
    expect(content?.split("say what was written").length).toBe(2);
  });

  it("a call whose hooks gave no guide holds no guides: its prepared call is as before", async () => {
    const h = harness({
      moves: [callTools(write("w1", "a.ts", "x")), replyWith("done")],
      interceptors: interceptors(() => ToolCallDecision.allow()),
    });

    await runLoop(h.graph, startInput(), "t");

    const waiting = (await stateOf(h.graph, "t")).prepared.w1;
    expect(waiting?.kind).toBe("ready");
    expect(waiting).not.toHaveProperty("guides");
  });

  it("in a move a guide frames, a call the PII policies refused is the tool's error", async () => {
    const pii = new PiiPolicySet(
      [
        runtimePolicyOf({
          meta: {
            name: "contact-pii-policy",
            description: "d",
            rules: [PiiKind.Email.block("no emails")],
            deps: [],
          } as never,
          instance: {},
          key: "k",
        }),
      ],
      "field-key",
    );
    const h = harness({
      moves: [
        callTools(write("w1", "a.ts", "mail alice@example.com"), write("w2", "b.ts", "x")),
        replyWith("done"),
      ],
      pii,
      interceptors: interceptors(() => ToolCallDecision.allow({ guide: "say what was written" })),
    });

    await runLoop(h.graph, startInput(), "t");
    await runLoop(h.graph, decision({ approved: true }), "t");

    const [[, refused] = []] = toolMessagesOf(h.model.sent.at(-1));
    expect(refused).toMatch(
      /^<tool-data origin="tool:write_file" status="error">\nTool error: the call was refused/u,
    );
  });
});
