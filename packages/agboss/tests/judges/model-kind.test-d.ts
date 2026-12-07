/**
 * #1463 type pins: the token a judge or an arbiter injects names the kind of model its code calls, so a
 * call of the other kind does not compile. `JudgeModel` and `ArbiterModel` are gone.
 */
import { describe, expectTypeOf, it } from "vitest";
import {
  ArbiterChatModel,
  ArbiterDecisionModel,
  Judge,
  JudgeChatModel,
  JudgeDecisionModel,
} from "../../src/index.js";
import * as root from "../../src/index.js";
import { PlainTextDto } from "../../src/dto/index.js";

describe("#1463: the model token names the kind", () => {
  it("a chat token shows invoke, a decision token decide", () => {
    expectTypeOf<JudgeChatModel>().toHaveProperty("invoke");
    expectTypeOf<JudgeChatModel>().not.toHaveProperty("decide");
    expectTypeOf<JudgeDecisionModel>().toHaveProperty("decide");
    expectTypeOf<JudgeDecisionModel>().not.toHaveProperty("invoke");
    expectTypeOf<ArbiterChatModel>().toHaveProperty("invoke");
    expectTypeOf<ArbiterChatModel>().not.toHaveProperty("decide");
    expectTypeOf<ArbiterDecisionModel>().toHaveProperty("decide");
    expectTypeOf<ArbiterDecisionModel>().not.toHaveProperty("invoke");
  });

  it("the single tokens are removed", () => {
    expectTypeOf(root).not.toHaveProperty("JudgeModel");
    expectTypeOf(root).not.toHaveProperty("ArbiterModel");
  });

  it("model / modelProvider need one of the judge model tokens in deps", () => {
    // @ts-expect-error — no judge model injected: a code judge has no model
    Judge({ name: "no-model-judge", output: PlainTextDto, model: "m" });
    Judge({
      name: "chat-judge",
      output: PlainTextDto,
      model: "m",
      maxModelCalls: 2,
      deps: [JudgeChatModel],
    });
    Judge({
      name: "deciding-judge",
      output: PlainTextDto,
      model: "m",
      maxModelCalls: 2,
      deps: [JudgeDecisionModel],
    });
  });
});
