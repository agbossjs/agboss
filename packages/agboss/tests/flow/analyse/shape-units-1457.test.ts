import { describe, expect, it } from "vitest";
import { Judge, JudgeVerdict, type JudgeHandler } from "../../../src/index.js";
import {
  PlainTextDto,
  Text,
  WorkflowFinishTextDto,
  WorkflowStartTextDto,
} from "../../../src/dto/index.js";
import { StepError } from "../../../src/core/error-families/step-errors.js";
import { WorkflowStart } from "../../../src/flow/decorators/workflow-start.js";
import { analyseWorkflow, checkWorkflow } from "../../../src/flow/analyse/analyse.js";
import { ConfigError } from "../../../src/core/error-families/config-errors.js";
import { declaredDtos } from "../../../src/flow/analyse/rules/names.js";
import {
  edgeKey,
  isStrictItems,
  itemBoundOf,
  type FlowEdge,
} from "../../../src/flow/analyse/flow-graph.js";
import {
  classLabel,
  dtoLabel,
  pathLabel,
  shapeLabel,
  sourceCallOf,
  toCallOf,
} from "../../../src/flow/analyse/labels.js";
import { judgedShapeOf } from "../../../src/flow/analyse/rules/text-agents.js";
import { Action } from "../../../src/flow/decorators/action.js";
import { Agent } from "../../../src/flow/decorators/agent.js";
import { Workflow } from "../../../src/flow/decorators/workflow.js";
import { WorkflowFinish } from "../../../src/flow/decorators/workflow-finish.js";
import { historyOf, listOf, oneOf, optional } from "../../../src/flow/dto-wrappers.js";
import { ComponentKind } from "../../../src/flow/runtime/records.js";
import { inline, Ttl } from "../../../src/index.js";
import { seconds, days } from "../../../src/units/index.js";
import { DraftKitWorkflowFinish, KitWorkflowStart } from "../fixtures/kit.fixture.js";
import { onStart, toAction, toFinish } from "../fixtures/paths.js";

/**
 * #1457 (shard `flow-shape`): how rule messages spell things, the key of an edge, which launch bounds items strictly,
 * the judged shape of an output and what a text agent may lead to.
 */

class ADto {
  @Text({ prompt: "a" })
  a!: string;
}
class BDto {
  @Text({ prompt: "b" })
  b!: string;
}
class CDto {
  @Text({ prompt: "c" })
  c!: string;
}

describe("#1457 the spelling of labels", () => {
  it("an anonymous class has a label of its own", () => {
    const anonymous = (() =>
      class {
        readonly note = "anonymous";
      })();

    expect(dtoLabel(anonymous as never)).toBe("(anonymous class)");
    expect(classLabel(anonymous)).toBe("(anonymous class)");
    expect(dtoLabel(ADto)).toBe("ADto");
  });

  it("shapes are written as the flow writes them; a history with and without a bound", () => {
    expect(shapeLabel(historyOf(ADto))).toBe("historyOf(ADto)");
    expect(shapeLabel(historyOf(ADto, { maxPrevious: 2 }))).toBe(
      "historyOf(ADto, { maxPrevious: 2 })",
    );
    expect(shapeLabel(listOf(ADto))).toBe("listOf(ADto)");
    expect(shapeLabel(optional(ADto))).toBe("optional(ADto)");
    expect(shapeLabel(oneOf(BDto, ADto))).toBe("oneOf(ADto, BDto)");
  });

  it("each kind is entered, and has its own path started, with a call of its own", () => {
    expect(
      [
        ComponentKind.WorkflowStart,
        ComponentKind.Agent,
        ComponentKind.Router,
        ComponentKind.Action,
        ComponentKind.WorkflowFinish,
        ComponentKind.Workflow,
        ComponentKind.ExternalTask,
      ].map((kind) => [kind, toCallOf(kind as never), sourceCallOf(kind as never)]),
    ).toEqual([
      ["workflow-start", "onStart", "onStart"],
      ["agent", "toAgent", "onAgent"],
      ["router", "toRouter", "onRouter"],
      ["action", "toAction", "onAction"],
      ["workflow-finish", "toFinish", "toFinish"],
      ["workflow", "toWorkflow", "onWorkflow"],
      ["external-task", "toExternalTask", "onExternalTask"],
    ]);
    expect(pathLabel({ kind: ComponentKind.WorkflowStart, node: KitWorkflowStart })).toBe(
      "onStart(KitWorkflowStart)",
    );
  });
});

describe("#1457 edges and launches", () => {
  it("the key of an edge keeps what tells it apart, in a fixed order", () => {
    const edge = {
      from: "a-node",
      to: "b-node",
      kind: "case",
      writes: [
        { shape: ADto, isCase: true },
        { shape: listOf(BDto), isCase: false },
      ],
      caseKey: "ADto",
      error: { name: "Boom" },
    } as never;

    expect(edgeKey(edge)).toBe("a-node|b-node|case|Boom|ADto:true,listOf(BDto):false|ADto");
    expect(edgeKey({ from: "a-node", to: "b-node", kind: "next", writes: [] } as never)).toBe(
      "a-node|b-node|next|||",
    );
  });

  it("only a for-each-item launch with maxItems is strict; the bound is maxItems, else takeFirst", () => {
    expect(isStrictItems({ form: "for-each-item", maxItems: 3 })).toBe(true);
    expect(isStrictItems({ form: "for-each-item", maxItems: undefined })).toBe(false);
    expect(isStrictItems({ form: "in-parallel", maxItems: 3 } as never)).toBe(false);
    expect(itemBoundOf({ maxItems: 2, takeFirst: 5 })).toBe(2);
    expect(itemBoundOf({ maxItems: undefined, takeFirst: 5 })).toBe(5);
    expect(itemBoundOf({ maxItems: undefined, takeFirst: undefined })).toBeUndefined();
  });
});

describe("#1457 what a judge judges", () => {
  it("a list is judged by its element class, a oneOf by its variants, no output by text", () => {
    expect(judgedShapeOf(listOf(ADto))).toEqual({ isList: true, classes: [ADto] });
    expect(judgedShapeOf(oneOf(ADto, BDto))).toEqual({ isList: false, classes: [ADto, BDto] });
    expect(judgedShapeOf(ADto)).toEqual({ isList: false, classes: [ADto] });
    expect(judgedShapeOf(undefined)).toEqual({ isList: false, classes: [PlainTextDto] });
  });

  it("every class the judge leaves out is named, in the agent's order", () => {
    @Judge({ name: "a-only-1457-judge", output: ADto })
    class AOnlyJudge implements JudgeHandler<ADto> {
      judge = (): Promise<JudgeVerdict> => Promise.resolve(JudgeVerdict.passed());
    }
    @Agent({
      name: "abc-1457-agent",
      description: "x",
      prompt: inline("Answer."),
      model: "moonshotai/kimi-k2.6",
      output: oneOf(ADto, BDto, CDto),
      judges: [AOnlyJudge],
      executionLimits: { maxRetries: 1 },
    })
    class AbcAgent {}
    @WorkflowStart({
      name: "abc-1457-workflow-start",
      description: "x",
      input: WorkflowStartTextDto,
    })
    class AbcStart {}
    @WorkflowFinish({ name: "abc-1457-workflow-finish", description: "x", output: ADto })
    class AbcFinish {}
    @Workflow({
      defaults: { models: { maxTokens: 1000 } },
      name: "abc-1457-workflow",
      version: "1.0.0",
      runTtl: days(7),
      historyTtl: Ttl.Forever,
      flow: [onStart(AbcStart).toAgent(AbcAgent).toFinish(AbcFinish)],
    })
    class AbcWorkflow {}

    const wrong = checkWorkflow(AbcWorkflow).errors.filter(
      ({ code }) => code === "judge.wrong-output",
    );

    expect(wrong.map(({ message }) => message)).toEqual([
      expect.stringContaining("it does not judge BDto, CDto:"),
    ]);
  });
});

describe("#1457 a text agent leads only to a text finish", () => {
  @Agent({
    name: "text-1457-agent",
    description: "Answers text",
    prompt: inline("Answer."),
    model: "moonshotai/kimi-k2.6",
  })
  class TextAgent {}

  @Action({
    timeout: seconds(30),
    name: "after-text-1457-action",
    description: "x",
    effect: "read-only",
  })
  class AfterTextAction {
    execute(): Promise<void> {
      return Promise.resolve();
    }
  }

  @WorkflowFinish({
    name: "plain-text-1457-workflow-finish",
    description: "x",
    output: PlainTextDto,
  })
  class PlainTextFinish {}

  @WorkflowFinish({
    name: "reply-text-1457-workflow-finish",
    description: "x",
    output: WorkflowFinishTextDto,
  })
  class ReplyTextFinish {}

  const textAgentErrors = (name: string, flow: unknown) => {
    @Workflow({
      defaults: { models: { maxTokens: 1000 }, actions: { timeout: seconds(30) } },
      name,
      version: "1.0.0",
      runTtl: days(7),
      historyTtl: Ttl.Forever,
      flow: flow as never,
    })
    class TextWorkflow {}
    return checkWorkflow(TextWorkflow)
      .errors.filter(({ code }) => code === "flow.text-agent-target")
      .map(({ message, nodes }) => ({ message: message.replace(`${name}: `, ""), nodes }));
  };

  it("a text finish of either kind is fine; an action or another finish is named", () => {
    expect(
      textAgentErrors("text-plain-workflow", [
        onStart(KitWorkflowStart).toAgent(TextAgent).toFinish(PlainTextFinish),
      ]),
    ).toEqual([]);
    expect(
      textAgentErrors("text-reply-workflow", [
        onStart(KitWorkflowStart).toAgent(TextAgent).toFinish(ReplyTextFinish),
      ]),
    ).toEqual([]);
    expect(
      textAgentErrors("text-other-workflow", [
        onStart(KitWorkflowStart).toAgent(TextAgent).toFinish(DraftKitWorkflowFinish),
      ]),
    ).toEqual([
      {
        message:
          "text-1457-agent answers with text (it has no output), so it leads only to a finish with output: WorkflowFinishTextDto (or PlainTextDto), not to draft-kit-workflow-finish — give it an output, or end it there",
        nodes: ["text-1457-agent"],
      },
    ]);
    expect(
      textAgentErrors("text-action-workflow", [
        onStart(KitWorkflowStart).toAgent(TextAgent).toAction(AfterTextAction),
      ]).map(({ nodes }) => nodes),
    ).toEqual([["text-1457-agent"]]);
  });

  it("a failure of the text agent is no reply: its side path may lead anywhere", () => {
    const flow = [
      onStart(KitWorkflowStart)
        .toAgent(TextAgent)
        .onError(StepError, toAction(AfterTextAction).toFinish(ReplyTextFinish))
        .toFinish(ReplyTextFinish),
    ];

    expect(textAgentErrors("text-side-workflow", flow)).toEqual([]);
  });
});

@Agent({
  name: "text-only-1457-agent",
  description: "Answers text",
  prompt: inline("Answer."),
  model: "moonshotai/kimi-k2.6",
})
class TextAgentOnly {}

@WorkflowFinish({
  name: "reply-only-1457-workflow-finish",
  description: "x",
  output: WorkflowFinishTextDto,
})
class ReplyOnlyFinish {}

describe("#1457 the analysis of a class and of a workflow", () => {
  it("a class that is no workflow is one violation naming no node", () => {
    class Undecorated {
      readonly note = "no decorator";
    }

    for (const notAWorkflow of [Undecorated, KitWorkflowStart]) {
      const found = checkWorkflow(notAWorkflow);

      expect(found.analysis).toBeUndefined();
      expect(found.warnings).toEqual([]);
      expect(found.errors).toEqual([
        {
          code: "graph.not-a-node",
          message: `${notAWorkflow.name} has no @Workflow decorator — decorate it with @Workflow({ name, version, flow })`,
          nodes: [],
        },
      ]);
    }
  });

  it("a workflow with a violation is refused whole; one that is not recursive has no recursion", () => {
    @Workflow({
      defaults: { models: { maxTokens: 1000 } },
      name: "no-start-1457-workflow",
      version: "1.0.0",
      runTtl: days(7),
      historyTtl: Ttl.Forever,
      flow: [],
    })
    class NoStartWorkflow {}

    expect(() => analyseWorkflow(NoStartWorkflow)).toThrow(ConfigError.GraphRules);
    const found = checkWorkflow(NoStartWorkflow);
    expect(found.errors.map(({ code, message, nodes }) => ({ code, message, nodes }))).toEqual([
      {
        code: "graph.no-workflow-start",
        message:
          "no-start-1457-workflow: the flow has no workflow start — begin a path with onStart(…) of a @WorkflowStart",
        nodes: [],
      },
    ]);
    expect(found.analysis).not.toHaveProperty("recursion");
  });

  it("a path that stops at a node with only a failure edge is a dead end", () => {
    @Workflow({
      defaults: { models: { maxTokens: 1000 } },
      name: "only-error-1457-workflow",
      version: "1.0.0",
      runTtl: days(7),
      historyTtl: Ttl.Forever,
      flow: [
        onStart(KitWorkflowStart)
          .toAgent(TextAgentOnly)
          .onError(StepError, toFinish(ReplyOnlyFinish)),
      ],
    })
    class OnlyErrorWorkflow {}

    const dead = checkWorkflow(OnlyErrorWorkflow).errors.filter(
      ({ code }) => code === "graph.dead-end",
    );

    expect(dead.map(({ nodes }) => nodes)).toEqual([["text-only-1457-agent"]]);
  });
});

describe("#1457 the DTO classes a component declares", () => {
  it("each kind names its input and output classes; a history field its Dto", () => {
    const declared = (kind: ComponentKind, options: unknown) =>
      declaredDtos({ kind, options } as never);

    expect(declared(ComponentKind.Agent, { input: { h: historyOf(ADto) }, output: BDto })).toEqual([
      ADto,
      BDto,
    ]);
    expect(declared(ComponentKind.Action, { input: { l: listOf(ADto) } })).toEqual([ADto]);
    expect(
      declared(ComponentKind.ExternalTask, { input: { o: optional(ADto) }, output: CDto }),
    ).toEqual([ADto, CDto]);
    expect(declared(ComponentKind.WorkflowFinish, { output: oneOf(ADto, BDto) })).toEqual([
      ADto,
      BDto,
    ]);
    expect(declared(ComponentKind.Router, { input: { a: ADto } })).toEqual([ADto]);
    expect(declared(ComponentKind.WorkflowStart, { input: ADto })).toEqual([ADto]);
    expect(declared(ComponentKind.WorkflowStart, { input: { a: ADto, b: BDto } })).toEqual([
      ADto,
      BDto,
    ]);
    expect(declared(ComponentKind.Workflow, {})).toEqual([]);
  });
});

describe("#1457 answer tool names and placement of starts", () => {
  const dtoNamed = (name: string) => {
    class Named {
      @Text({ prompt: "x" })
      x!: string;
    }
    Object.defineProperty(Named, "name", { value: name });
    return Named;
  };
  // "answer-" is 7 characters: a 57-character kebab-case name makes 64, the longest a model API takes
  const atLimit = "A" + "b".repeat(56);
  const overLimit = "A" + "b".repeat(57);

  const toolNameErrors = (
    name: string,
    output: unknown,
    model?: string,
    canCallTools?: boolean,
  ) => {
    @Agent({
      name: `${name}-agent`,
      description: "x",
      prompt: inline("Answer."),
      ...(model === undefined ? {} : { model }),
      output: output as never,
    })
    class AnswerAgent {}
    @WorkflowStart({
      name: `${name}-workflow-start`,
      description: "x",
      input: WorkflowStartTextDto,
    })
    class AnswerStart {}
    @WorkflowFinish({ name: `${name}-workflow-finish`, description: "x", output: PlainTextDto })
    class AnswerFinish {}
    @Workflow({
      defaults: { models: { maxTokens: 1000 } },
      name: `${name}-workflow`,
      version: "1.0.0",
      runTtl: days(7),
      historyTtl: Ttl.Forever,
      flow: [onStart(AnswerStart).toAgent(AnswerAgent).toFinish(AnswerFinish)],
    })
    class AnswerWorkflow {}
    return checkWorkflow(AnswerWorkflow, {
      ...(canCallTools === undefined ? {} : { canCallTools: () => canCallTools }),
    })
      .errors.filter(({ code }) => code.startsWith("tool.") || code.startsWith("model.no-tool"))
      .map(({ code, nodes }) => ({ code, nodes }));
  };

  it("a 64-character answer tool name is fine, 65 is too long, for a Dto, a list and each variant", () => {
    const tooLong = (agent: string) => [{ code: "tool.name-too-long", nodes: [agent] }];

    expect(toolNameErrors("limit-one", dtoNamed(atLimit), "moonshotai/kimi-k2.6")).toEqual([]);
    expect(toolNameErrors("over-one", dtoNamed(overLimit), "moonshotai/kimi-k2.6")).toEqual(
      tooLong("over-one-agent"),
    );
    expect(
      toolNameErrors("over-list", listOf(dtoNamed(overLimit)), "moonshotai/kimi-k2.6"),
    ).toEqual(tooLong("over-list-agent"));
    expect(
      toolNameErrors(
        "over-variant",
        oneOf(dtoNamed(atLimit), dtoNamed(overLimit)),
        "moonshotai/kimi-k2.6",
      ),
    ).toEqual(tooLong("over-variant-agent"));
  });

  it("an agent whose model is named by its provider is not asked whether the model calls tools", () => {
    expect(toolNameErrors("no-model", dtoNamed("AnswerDto"), undefined, false)).toEqual([]);
    expect(toolNameErrors("a-model", dtoNamed("AnswerDto"), "moonshotai/kimi-k2.6", false)).toEqual(
      [{ code: "model.no-tool-calling", nodes: ["a-model-agent"] }],
    );
  });

  it("a start that begins two paths is placed by neither", () => {
    @Workflow({
      defaults: { models: { maxTokens: 1000 } },
      name: "twin-paths-1457-workflow",
      version: "1.0.0",
      runTtl: days(7),
      historyTtl: Ttl.Forever,
      flow: [
        onStart(KitWorkflowStart).toAgent(TextAgentOnly).toFinish(ReplyOnlyFinish),
        onStart(KitWorkflowStart).toAction(AfterTwinAction).toFinish(ReplyOnlyFinish),
      ],
    })
    class TwinPathsWorkflow {}

    expect(
      checkWorkflow(TwinPathsWorkflow).errors.filter(({ code }) =>
        code.startsWith("flow.continuation"),
      ),
    ).toEqual([]);
  });
});

@Action({
  timeout: seconds(30),
  name: "after-twin-1457-action",
  description: "x",
  effect: "read-only",
})
class AfterTwinAction {
  execute(): Promise<void> {
    return Promise.resolve();
  }
}
