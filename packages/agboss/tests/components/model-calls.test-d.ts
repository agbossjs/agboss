import { describe, it } from "vitest";
import {
  Arbiter,
  ArbiterChatModel,
  DecisionModel,
  Judge,
  JudgeChatModel,
  Tool,
} from "../../src/index.js";
import { PlainTextDto } from "../../src/dto/index.js";

describe("#1462: maxModelCalls", () => {
  it("is required of a judge that injects a judge model, and refused of one that does not", () => {
    Judge({ output: PlainTextDto, model: "m", maxModelCalls: 2, deps: [JudgeChatModel] });
    // @ts-expect-error -- a judge that asks its own model declares how many calls
    Judge({ output: PlainTextDto, model: "m", deps: [JudgeChatModel] });
    // @ts-expect-error -- a judge with no model of its own has no calls to bound
    Judge({ output: PlainTextDto, maxModelCalls: 2 });
  });

  it("is required of an arbiter that injects an arbiter model, and refused of one that does not", () => {
    Arbiter({ name: "hybrid-arbiter", model: "fast", maxModelCalls: 1, deps: [ArbiterChatModel] });
    // @ts-expect-error -- an arbiter that asks its own model declares how many calls
    Arbiter({ name: "silent-arbiter", model: "fast", deps: [ArbiterChatModel] });
    // @ts-expect-error -- an arbiter with no model of its own has no calls to bound
    Arbiter({ name: "code-arbiter", maxModelCalls: 1 });
  });

  it("is required of a tool that injects DecisionModel, and refused of one that does not", () => {
    Tool({
      name: "deciding-tool",
      description: "d",
      effect: "read-only",
      input: PlainTextDto,
      output: PlainTextDto,
      maxModelCalls: 3,
      deps: [DecisionModel],
    });
    // @ts-expect-error -- a tool that asks decisions declares how many per call
    Tool({
      name: "silent-tool",
      description: "d",
      effect: "read-only",
      input: PlainTextDto,
      output: PlainTextDto,
      deps: [DecisionModel],
    });
    Tool({
      name: "plain-tool",
      description: "d",
      effect: "read-only",
      input: PlainTextDto,
      output: PlainTextDto,
      // @ts-expect-error -- a tool with no DecisionModel has no calls to bound
      maxModelCalls: 3,
    });
  });
});
