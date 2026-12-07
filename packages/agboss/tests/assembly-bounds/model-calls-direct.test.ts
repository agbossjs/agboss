/** #1462 — `maxModelCalls`: the words of its problems, what a refused call carries, and a run that declares none. */
import { describe, expect, it } from "vitest";
import {
  ModelCallBound,
  takeModelCall,
  withModelCalls,
} from "../../src/components/model-call-bound.js";
import {
  modelCallsProblemOf,
  modelCallsViolations,
} from "../../src/components/model-calls-rules.js";
import { DecisionModel, Tool } from "../../src/index.js";
import { PlainTextDto } from "../../src/dto/index.js";
import { LimitError } from "../../src/core/error-families/limit-errors.js";

describe("what is wrong with a declared maxModelCalls", () => {
  it("says it is required, and says what the value was when it is no whole number from 1", () => {
    expect(modelCallsProblemOf(undefined)).toStrictEqual({
      code: "limits.max-model-calls-required",
      message:
        "it asks its own model, so it needs maxModelCalls — a whole number from 1: the model calls one run of its code may make",
    });
    expect(modelCallsProblemOf(0)).toStrictEqual({
      code: "limits.max-model-calls-invalid",
      message: "maxModelCalls is 0, not a whole number from 1",
    });
    expect(modelCallsProblemOf(1.5)?.message).toBe(
      "maxModelCalls is 1.5, not a whole number from 1",
    );
    expect(modelCallsProblemOf("2")?.code).toBe("limits.max-model-calls-invalid");
  });
});

describe("the call past the limit", () => {
  it("is refused with the limit, the count, and no path, spend or usage", () => {
    const bound = new ModelCallBound("tools.paid", 1);
    bound.take();
    let caught: unknown;
    try {
      bound.take();
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(LimitError.Agent);
    expect(caught).toMatchObject({
      key: "tools.paid.maxModelCalls",
      limit: 1,
      actual: 2,
      path: [],
      spentUsd: 0,
      usage: [],
    });
    expect((caught as { path: unknown[] }).path).toStrictEqual([]);
    expect((caught as { usage: unknown[] }).usage).toStrictEqual([]);
  });

  it("is no call at all of a run that declares no maxModelCalls", () => {
    expect(() => {
      withModelCalls("t", undefined, () => {
        takeModelCall();
        takeModelCall();
      });
    }).not.toThrow();
    expect(withModelCalls("t", undefined, () => "result")).toBe("result");
  });
});

describe("the violation of a tool that asks no bound", () => {
  it("names the tool as its node, and says what is wrong with it in these words", () => {
    // @ts-expect-error -- maxModelCalls is required of a tool that injects DecisionModel
    @Tool({
      name: "silent-tool",
      description: "Asks",
      effect: "read-only",
      input: PlainTextDto,
      output: PlainTextDto,
      deps: [DecisionModel],
    })
    class SilentTool {
      execute(): never {
        throw new Error("unused");
      }
    }
    const [found, ...rest] = modelCallsViolations([SilentTool]);
    expect(rest).toEqual([]);
    expect(found).toMatchObject({
      code: "limits.max-model-calls-required",
      nodes: ["silent-tool"],
      message: expect.stringContaining(
        "SilentTool (silent-tool, @Tool): it asks its own model, so it needs maxModelCalls",
      ),
    });
  });
});
