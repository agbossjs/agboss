import { describe, expect, it } from "vitest";
import { LimitError } from "../../src/core/error-families/limit-errors.js";
import { DecisionModel, Judge, JudgeChatModel, Tool } from "../../src/index.js";
import { boundedJudgeModel } from "../../src/components/judge-call.js";
import {
  ModelCallBound,
  takeModelCall,
  withModelCalls,
} from "../../src/components/model-call-bound.js";
import {
  modelCallsProblemOf,
  modelCallsViolations,
} from "../../src/components/model-calls-rules.js";
import { adapt } from "../../src/components/runtime.js";
import { componentOf } from "../../src/components/metadata.js";
import { PlainTextDto } from "../../src/dto/index.js";

/**
 * #1462, decision 83: a component that asks its own model declares `maxModelCalls`, a whole number
 * from 1 (`[limits.max-model-calls-required]`): the call past it is refused before any request.
 */

describe("#1462: modelCallsProblemOf", () => {
  it("a missing value is required, a value that is no whole number from 1 is invalid", () => {
    expect(modelCallsProblemOf(undefined)?.code).toBe("limits.max-model-calls-required");
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "2", null])
      expect(modelCallsProblemOf(bad)?.code, String(bad)).toBe("limits.max-model-calls-invalid");
    for (const good of [1, 2, 50]) expect(modelCallsProblemOf(good)).toBeUndefined();
  });
});

describe("#1462: ModelCallBound", () => {
  it("lets the calls up to the limit through and refuses the next with LimitError.Agent", () => {
    const bound = new ModelCallBound("tools.paid-search-tool", 2);

    bound.take();
    bound.take();

    expect(() => {
      bound.take();
    }).toThrow(LimitError.Agent);
    try {
      bound.take();
    } catch (error) {
      expect(error).toMatchObject({
        key: "tools.paid-search-tool.maxModelCalls",
        limit: 2,
        actual: 4,
      });
    }
  });

  it("is per run: a new bound counts from zero, and no bound counts nothing", () => {
    expect(() => {
      takeModelCall();
    }).not.toThrow();
    for (let run = 0; run < 3; run += 1)
      withModelCalls("t", 1, () => {
        takeModelCall();
      });
    expect(() => {
      withModelCalls("t", 1, () => {
        takeModelCall();
        takeModelCall();
      });
    }).toThrow(LimitError.Agent);
  });

  it("a judge's model refuses the call past the limit before it reaches the model", async () => {
    const seen: string[] = [];
    const model = boundedJudgeModel(
      {
        model: "m",
        invoke: (input) => {
          seen.push(JSON.stringify(input));
          return Promise.resolve("ok");
        },
        decide: () => Promise.reject(new Error("not asked")),
      },
      "grounded-judge",
      2,
    );

    await model.invoke("a");
    await model.invoke("b");

    await expect(model.invoke("c")).rejects.toThrow(LimitError.Agent);
    expect(seen).toEqual([JSON.stringify("a"), JSON.stringify("b")]);
    expect(model.model).toBe("m");
  });
});

describe("#1462: a tool that injects DecisionModel counts its decisions per call", () => {
  @Tool({
    name: "counting-tool",
    description: "Asks twice",
    effect: "read-only",
    input: PlainTextDto,
    output: PlainTextDto,
    maxModelCalls: 2,
    deps: [DecisionModel],
  })
  class CountingTool {
    execute(): Promise<PlainTextDto> {
      return Promise.resolve({ text: "done" });
    }
  }

  it("is recorded on the component", () => {
    const meta = componentOf(CountingTool);
    expect(meta?.kind === "tool" ? meta.meta.maxModelCalls : undefined).toBe(2);
  });

  it("a run past the limit is an error result of the tool, and the next call counts afresh", async () => {
    let calls = 0;
    const handler = {
      execute: () => {
        calls += 1;
        takeModelCall();
        takeModelCall();
        takeModelCall();
        return Promise.resolve({ text: "never" });
      },
    };
    const meta = componentOf(CountingTool);
    if (meta?.kind !== "tool") throw new Error("not a tool");
    const tool = adapt(handler, meta.meta);

    const first = await tool.invoke({ text: "a" });
    const second = await tool.invoke({ text: "b" });

    expect(first.kind).toBe("error");
    expect(second.kind).toBe("error");
    expect(calls).toBe(2);
  });
});

describe("#1462: [limits.max-model-calls-required] for judges and tools", () => {
  it("a hybrid judge and a tool with DecisionModel that declare none are refused, naming them", () => {
    // @ts-expect-error -- maxModelCalls is required of a judge that injects a judge model
    @Judge({ name: "silent-judge", output: PlainTextDto, model: "m", deps: [JudgeChatModel] })
    class SilentJudge {
      judge(): never {
        throw new Error("unused");
      }
    }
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

    const found = modelCallsViolations([SilentJudge, SilentTool]);

    expect(found.map(({ code }) => code)).toEqual([
      "limits.max-model-calls-required",
      "limits.max-model-calls-required",
    ]);
    expect(found[0]?.message).toContain("SilentJudge (silent-judge, code @Judge)");
    expect(found[1]?.message).toContain("SilentTool (silent-tool, @Tool)");
  });

  it("a declared one passes, and a judge with no model of its own needs none", () => {
    @Judge({
      name: "counted-judge",
      output: PlainTextDto,
      model: "m",
      maxModelCalls: 3,
      deps: [JudgeChatModel],
    })
    class CountedJudge {
      judge(): never {
        throw new Error("unused");
      }
    }
    @Judge({ name: "plain-judge", output: PlainTextDto })
    class PlainJudge {
      judge(): never {
        throw new Error("unused");
      }
    }

    expect(modelCallsViolations([CountedJudge, PlainJudge])).toEqual([]);
  });
});
