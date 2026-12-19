import { describe, expect, it } from "vitest";
import { Tool } from "../../../src/components/decorators.js";
import {
  ExternalTask,
  PauseRespondent,
  ToolApproval,
} from "../../../src/channels/pause-targets.js";
import { Text } from "../../../src/dto/index.js";
import {
  PlainTextDto,
  WorkflowFinishTextDto,
  WorkflowStartTextDto,
} from "../../../src/dto/standard/framework.js";
import { addField } from "../../dto/fixtures-cycles.js";
import { Nested } from "../../../src/dto/index.js";
import { Action } from "../../../src/flow/decorators/action.js";
import { Agent } from "../../../src/flow/decorators/agent.js";
import { Workflow } from "../../../src/flow/decorators/workflow.js";
import { WorkflowFinish } from "../../../src/flow/decorators/workflow-finish.js";
import { WorkflowStart } from "../../../src/flow/decorators/workflow-start.js";
import { historyOf, oneOf, optional } from "../../../src/flow/dto-wrappers.js";
import { ComponentKind } from "../../../src/flow/runtime/records.js";
import { StepKind } from "../../../src/flow/ast.js";
import { analyseWorkflow, inputShapesOf } from "../../../src/flow/analyse/analyse.js";
import { ConfigError } from "../../../src/core/error-families/config-errors.js";
import { EdgeKind, outputOf } from "../../../src/flow/analyse/flow-graph.js";
import { NodeTable } from "../../../src/flow/analyse/nodes.js";
import { resolveOneOf, OneOfProblem } from "../../../src/flow/analyse/one-of.js";
import { remindBeforeWarnings } from "../../../src/flow/analyse/remind-before.js";
import { cycleRules } from "../../../src/flow/analyse/rules/cycles.js";
import { dtoCycleRules } from "../../../src/flow/analyse/rules/dto-cycles.js";
import { dtoOneOfRules } from "../../../src/flow/analyse/rules/dto-one-of.js";
import { answerToolName } from "../../../src/flow/analyse/rules/models.js";
import { nameRules } from "../../../src/flow/analyse/rules/names.js";
import { routeSetViolations } from "../../../src/flow/analyse/rules/routers.js";
import { judgeOutputRules, textAgentRules } from "../../../src/flow/analyse/rules/text-agents.js";
import { inline, Ttl } from "../../../src/index.js";
import { hours, seconds, workHours, days } from "../../../src/units/index.js";
import { LengthJudge } from "../../judges/fixtures/judge-family.workflow.js";
import { named as nameOf, node as nodeOf } from "./graph-fixture.js";
import { onStart } from "../fixtures/paths.js";

/**
 * #1457 (shard `flow-shape`): what the shape rules say on graphs written as the data they are — nodes of kinds a flow
 * would not build, classes that are no components — and how each message names what it is about.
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
class PlainClass {
  readonly marker = "plain";
}

const shown = (found: readonly { code: string; message: string; nodes: readonly string[] }[]) =>
  found.map(({ code, message, nodes }) => ({ code, message, nodes: [...nodes] }));

interface Bare {
  readonly name: ReturnType<typeof nameOf>;
  readonly kind: ComponentKind;
  readonly component: unknown;
  readonly declaration: { readonly kind: ComponentKind; readonly options: object };
}

const bare = (name: string, kind: ComponentKind, options: object = {}): Bare => ({
  name: nameOf(name),
  kind,
  component: PlainClass,
  declaration: { kind, options },
});

const graphOfNodes = (nodes: readonly Bare[], edges: readonly unknown[] = []) => ({
  graph: { nodes: new Map(nodes.map((one) => [one.name, one])), edges, starts: [] },
});

const graphWith = (nodes: readonly Bare[], edges: readonly unknown[] = []) =>
  graphOfNodes(nodes, edges) as never;

const edgeOf = (from: string, to: string, kind: EdgeKind = EdgeKind.Next) =>
  ({ from: nameOf(from), to: nameOf(to), kind, writes: [] }) as never;

describe("#1457 a cycle is bounded by an agent, a router or a question role, nothing else", () => {
  it("an action or a finish with a maxVisits of its own bounds nothing", () => {
    const found = cycleRules({
      graph: {
        nodes: new Map(
          [
            nodeOf("loop-a-action", ComponentKind.Action, 3),
            nodeOf("loop-b-action", ComponentKind.Action, 3),
          ].map((one) => [one.name, one]),
        ),
        edges: [edgeOf("loop-a-action", "loop-b-action"), edgeOf("loop-b-action", "loop-a-action")],
      },
    } as never);

    expect(shown(found).map((one) => [one.code, [...one.nodes].sort()])).toEqual([
      ["graph.cycle-without-max-visits", ["loop-a-action", "loop-b-action"]],
    ]);
  });
});

describe("#1457 an agent that answers text", () => {
  const textAgent = bare("text-agent", ComponentKind.Agent);
  const textFinish = bare("text-workflow-finish", ComponentKind.WorkflowFinish, {
    output: WorkflowFinishTextDto,
  });
  const plainFinish = bare("plain-workflow-finish", ComponentKind.WorkflowFinish, {
    output: PlainTextDto,
  });
  const otherFinish = bare("data-workflow-finish", ComponentKind.WorkflowFinish, { output: ADto });
  const lookalike = bare("lookalike-agent", ComponentKind.Agent, { output: WorkflowFinishTextDto });

  it("leads to a finish of text, nothing else: the message names the agent and where it leads", () => {
    const context = graphWith(
      [textAgent, textFinish, plainFinish, otherFinish, lookalike],
      [
        edgeOf("text-agent", "text-workflow-finish"),
        edgeOf("text-agent", "plain-workflow-finish", EdgeKind.Launch),
        edgeOf("text-agent", "data-workflow-finish"),
        edgeOf("text-agent", "lookalike-agent", EdgeKind.Join),
      ],
    );

    expect(shown(textAgentRules(context))).toEqual([
      {
        code: "flow.text-agent-target",
        message:
          "text-agent answers with text (it has no output), so it leads only to a finish with output: WorkflowFinishTextDto (or PlainTextDto), not to data-workflow-finish — give it an output, or end it there",
        nodes: ["text-agent"],
      },
      {
        code: "flow.text-agent-target",
        message:
          "text-agent answers with text (it has no output), so it leads only to a finish with output: WorkflowFinishTextDto (or PlainTextDto), not to lookalike-agent — give it an output, or end it there",
        nodes: ["text-agent"],
      },
    ]);
  });

  it("only the edges its reply leaves by; an edge from or to a node the graph lacks", () => {
    const context = graphWith(
      [textAgent, otherFinish],
      [
        edgeOf("text-agent", "data-workflow-finish", EdgeKind.Error),
        edgeOf("text-agent", "data-workflow-finish", EdgeKind.Case),
        edgeOf("ghost-agent", "data-workflow-finish"),
        edgeOf("text-agent", "ghost-workflow-finish"),
      ],
    );

    expect(
      shown(textAgentRules(context)).map((one) =>
        one.message.replace(/^.*not to /u, "").replace(/ —.*$/u, ""),
      ),
    ).toEqual(["ghost-workflow-finish"]);
  });
});

describe("#1457 a judge judges what its agent answers", () => {
  it("only an agent has judges: any other kind's, or an agent without any, are not read", () => {
    const wrong = { judges: [LengthJudge], output: ADto };
    const found = judgeOutputRules(
      graphWith([
        bare("odd-router", ComponentKind.Router, wrong),
        bare("odd-action", ComponentKind.Action, wrong),
        bare("lone-agent", ComponentKind.Agent, { output: ADto }),
        bare("plain-judged-agent", ComponentKind.Agent, { judges: [PlainClass], output: ADto }),
        bare("text-judged-agent", ComponentKind.Agent, { judges: [LengthJudge] }),
      ]),
    );

    expect(found).toEqual([]);
  });

  it("an agent whose answer its judge does not judge: the message and the agent", () => {
    const found = judgeOutputRules(
      graphWith([bare("odd-agent", ComponentKind.Agent, { judges: [LengthJudge], output: ADto })]),
    );

    expect(shown(found).map((one) => [one.code, one.nodes])).toEqual([
      ["judge.wrong-output", ["odd-agent"]],
    ]);
  });
});

describe("#1457 which branch of a oneOf reads which variant", () => {
  @Agent({
    name: "reads-a-agent",
    description: "a",
    prompt: inline("a"),
    model: "moonshotai/kimi-k2.6",
    input: { a: ADto },
    output: CDto,
  })
  class ReadsAAgent {}
  @Agent({
    name: "reads-b-agent",
    description: "b",
    prompt: inline("b"),
    model: "moonshotai/kimi-k2.6",
    input: { b: BDto },
    output: CDto,
  })
  class ReadsBAgent {}
  @Agent({
    name: "reads-history-agent",
    description: "h",
    prompt: inline("h"),
    model: "moonshotai/kimi-k2.6",
    input: { drafts: historyOf(ADto) },
    output: CDto,
  })
  class ReadsHistoryAgent {}
  @Agent({
    name: "reads-both-agent",
    description: "ab",
    prompt: inline("ab"),
    model: "moonshotai/kimi-k2.6",
    input: { a: ADto, b: BDto },
    output: CDto,
  })
  class ReadsBothAgent {}
  @Action({
    timeout: seconds(30),
    name: "no-input-action",
    description: "reads nothing",
    effect: "read-only",
  })
  class NoInputAction {
    async execute(): Promise<void> {
      await Promise.resolve();
    }
  }

  const to = (target: abstract new () => unknown, targetKind: ComponentKind) => ({
    kind: StepKind.To,
    target,
    targetKind,
  });
  const path = (...steps: readonly object[]) => ({ steps }) as never;
  const resolve = (
    variants: readonly (abstract new () => unknown)[],
    ...branches: readonly object[]
  ) => resolveOneOf(variants as never, { kind: StepKind.OneOf, branches } as never);
  const agent = (target: abstract new () => unknown) => to(target, ComponentKind.Agent);

  @Agent({
    name: "reads-optional-agent",
    description: "o",
    prompt: inline("o"),
    model: "moonshotai/kimi-k2.6",
    input: { a: optional(ADto) },
    output: CDto,
  })
  class ReadsOptionalAgent {}

  it("a branch that reads a variant takes it, so the other branch is left with the other one only when it reads nothing", () => {
    const loose = path(agent(PlainClass));

    // history, optional and plain fields all read their class: the loose branch is then left with the variant nobody read
    for (const reader of [ReadsHistoryAgent, ReadsOptionalAgent, ReadsAAgent]) {
      const found = resolve([ADto, BDto], path(agent(reader)), loose);
      expect(found.variants).toEqual([ADto, BDto]);
      expect(found.findings).toEqual([]);
    }
    // a path that leads with actions reading nothing reads what the first consumer does
    const through = resolve(
      [ADto, BDto],
      path(to(NoInputAction, ComponentKind.Action), agent(ReadsAAgent)),
      loose,
    );
    expect(through.variants).toEqual([ADto, BDto]);
    expect(through.findings).toEqual([]);
  });

  @Agent({
    name: "reads-text-agent",
    description: "t",
    prompt: inline("t"),
    model: "moonshotai/kimi-k2.6",
  })
  class ReadsTextAgent {}
  @Action({
    timeout: seconds(30),
    name: "empty-input-action",
    description: "an input with no field",
    effect: "read-only",
    input: {},
  })
  class EmptyInputAction {
    async execute(): Promise<void> {
      await Promise.resolve();
    }
  }

  it("a text agent reads the text of the start; an action with an input of no field reads nothing", () => {
    const loose = path(agent(PlainClass));

    const text = resolve([WorkflowStartTextDto, BDto], path(agent(ReadsTextAgent)), loose);
    const empty = resolve(
      [ADto, BDto],
      path(to(EmptyInputAction, ComponentKind.Action), agent(ReadsAAgent)),
      loose,
    );

    expect(text.variants).toEqual([WorkflowStartTextDto, BDto]);
    expect(text.findings).toEqual([]);
    expect(empty.variants).toEqual([ADto, BDto]);
    expect(empty.findings).toEqual([]);
  });

  it("a step that is no step to a node does not lead: what is named in it is not read", () => {
    const odd = {
      kind: StepKind.InParallel,
      branches: [],
      target: ReadsAAgent,
      targetKind: ComponentKind.Agent,
    };

    const found = resolve([ADto, BDto], path(odd), path(agent(PlainClass)));

    expect(found.variants).toEqual([undefined, undefined]);
  });

  it("a field that is the history of a class reads that class", () => {
    const found = resolve([ADto, BDto], path(agent(ReadsHistoryAgent)), path(agent(ReadsBAgent)));

    expect(found.variants).toEqual([ADto, BDto]);
    expect(found.findings).toEqual([]);
  });

  it("an agent reads its input fields; the branch's label is its first step", () => {
    const found = resolve([ADto, BDto], path(agent(ReadsAAgent)), path(agent(ReadsAAgent)));

    expect(found.findings.map((one) => [one.problem, one.message])).toEqual([
      [
        OneOfProblem.Ambiguous,
        "toAgent(ReadsAAgent) and toAgent(ReadsAAgent) both read ADto — a variant has one branch",
      ],
      [OneOfProblem.Missing, "no branch reads BDto — add one whose first step takes it as input"],
    ]);
  });

  it("leading actions that read nothing are skipped; the first consumer is the branch's", () => {
    const found = resolve(
      [ADto, BDto],
      path(agent(ReadsAAgent)),
      path(
        to(NoInputAction, ComponentKind.Action),
        to(NoInputAction, ComponentKind.Action),
        agent(ReadsBAgent),
      ),
    );

    expect(found.variants).toEqual([ADto, BDto]);
    expect(found.findings).toEqual([]);
  });

  it("a class that is no component is a first consumer that reads nothing, and stops the look", () => {
    const found = resolve(
      [ADto, BDto, CDto],
      path(agent(PlainClass), agent(ReadsAAgent)),
      path(agent(ReadsBAgent)),
    );

    expect(found.variants).toEqual([undefined, BDto]);
    expect(found.findings.map((one) => one.problem)).toEqual([OneOfProblem.Ambiguous]);
    expect(found.findings[0]?.message).toContain("ADto, CDto are left");
  });

  it("a workflow branch that is no workflow reads nothing; a branch with no step either", () => {
    const found = resolve(
      [ADto, BDto],
      path(to(PlainClass, ComponentKind.Workflow)),
      path(agent(ReadsBAgent)),
    );

    expect(found.variants).toEqual([ADto, BDto]);
    expect(resolve([ADto], path()).variants).toEqual([ADto]);
  });

  it("a step that is no step to a node reads nothing", () => {
    const found = resolve(
      [ADto, BDto],
      path({ kind: StepKind.OnError, error: Error, path: { steps: [] } }),
      path(agent(ReadsBAgent)),
    );

    expect(found.variants).toEqual([ADto, BDto]);
  });

  it("a branch that reads two variants gets none, even when it is the one left over", () => {
    const found = resolve([ADto, BDto, CDto], path(agent(ReadsBothAgent)), path(agent(PlainClass)));

    expect(found.variants).toEqual([undefined, CDto]);
    expect(found.findings.map((one) => one.message)).toEqual([
      "toAgent(ReadsBothAgent) reads ADto and BDto, variants of one oneOf — a branch takes exactly one",
    ]);
  });
});

describe("#1457 a DTO that holds itself", () => {
  class Q {
    @Text({ prompt: "q" })
    q!: string;
  }
  class ST {
    @Text({ prompt: "st" })
    st!: string;
  }
  class QS {
    @Text({ prompt: "qs" })
    qs!: string;
  }
  class T {
    @Text({ prompt: "t" })
    t!: string;
  }
  addField(Q, "other", Nested(ST, { optional: true }));
  addField(ST, "other", Nested(Q, { optional: true }));
  addField(QS, "other", Nested(T, { optional: true }));
  addField(T, "other", Nested(QS, { optional: true }));

  const agentOf = (output: unknown) =>
    bare("cyclic-agent", ComponentKind.Agent, { input: {}, output });

  it("a loop met from each of its DTOs counts once, told from the first; two loops are two", () => {
    expect(shown(dtoCycleRules(graphWith([agentOf(oneOf(ST, Q))])))).toEqual([
      {
        code: "dto.cyclic",
        message: expect.stringContaining("cyclic-agent: ST → Q → ST") as unknown,
        nodes: ["cyclic-agent"],
      },
    ]);
    // the names of the first loop and the second, written together, are the same text
    expect(
      shown(dtoCycleRules(graphWith([agentOf(oneOf(Q, ST, QS, T))]))).map((one) => one.nodes),
    ).toEqual([["cyclic-agent"], ["cyclic-agent"]]);
  });
});

describe("#1457 an action's oneOf of classes one value could satisfy", () => {
  it("names the node and both classes; a class output, no output and a node that is no action have none", () => {
    class Alike1Dto {
      @Text({ prompt: "x" })
      x!: string;
    }
    class Alike2Dto {
      @Text({ prompt: "x" })
      x!: string;
    }
    const found = dtoOneOfRules(
      graphWith([
        bare("alike-action", ComponentKind.Action, { output: oneOf(Alike1Dto, Alike2Dto) }),
        bare("class-action", ComponentKind.Action, { output: Alike1Dto }),
        bare("void-action", ComponentKind.Action, {}),
        bare("agent-node", ComponentKind.Agent, { output: oneOf(Alike1Dto, Alike2Dto) }),
      ]),
    );

    expect(shown(found).map((one) => [one.code, one.nodes])).toEqual([
      ["dto.ambiguous-one-of", ["alike-action"]],
    ]);
  });
});

describe("#1457 the names the assembly checks", () => {
  it("a node name without its kind's suffix, a DTO without Dto, two classes of one DTO name: each names its own", () => {
    class ClashDto {
      @Text({ prompt: "1" })
      one!: string;
    }
    class OtherClashDto {
      @Text({ prompt: "2" })
      two!: string;
    }
    Object.defineProperty(OtherClashDto, "name", { value: "ClashDto" });
    class Wrong {
      @Text({ prompt: "w" })
      w!: string;
    }
    const context = {
      ...graphOfNodes(
        [bare("oops", ComponentKind.Agent, { input: { a: ClashDto, b: OtherClashDto, c: Wrong } })],
        [],
      ),
      workflow: { name: "desk-workflow" },
      options: {},
    } as never;

    const found = nameRules(context);

    expect(shown(found).map((one) => [one.code, one.nodes])).toEqual([
      ["name.kind-suffix", ["oops"]],
      ["dto.duplicate-name", ["ClashDto"]],
      ["dto.name", ["Wrong"]],
    ]);
  });
});

describe("#1457 the table of nodes", () => {
  it("a question role that is no component says what a role is; every other kind says only to decorate it", () => {
    const task = new NodeTable();
    const agent = new NodeTable();

    expect(task.resolve(PlainClass, ComponentKind.ExternalTask)).toBeUndefined();
    expect(agent.resolve(PlainClass, ComponentKind.Agent)).toBeUndefined();

    expect(shown(task.violations).map((one) => one.message)).toEqual([
      "toExternalTask(PlainClass): PlainClass has no @WorkflowStart / @Agent / @Action / @Router / @WorkflowFinish / @Workflow decorator — decorate it; a question is a @ChannelRole class — name the role, not a @Channel class that extends it",
    ]);
    expect(shown(agent.violations).map((one) => one.message)).toEqual([
      "toAgent(PlainClass): PlainClass has no @WorkflowStart / @Agent / @Action / @Router / @WorkflowFinish / @Workflow decorator — decorate it",
    ]);
  });

  it("a class undefined while the flow is built is one report, however many steps name it", () => {
    const table = new NodeTable();

    expect(table.resolve(undefined, ComponentKind.Agent)).toBeUndefined();
    expect(table.resolve(undefined, ComponentKind.Action)).toBeUndefined();

    expect(table.violations.map((one) => one.code)).toEqual(["graph.mutual-recursion"]);
  });
});

describe("#1457 what a node gives", () => {
  it("a workflow node that is no workflow gives nothing; so does a node that gives none", () => {
    expect(outputOf(bare("odd-workflow", ComponentKind.Workflow) as never)).toBeUndefined();
    expect(outputOf(bare("pick-router", ComponentKind.Router) as never)).toBeUndefined();
    expect(outputOf(bare("give-agent", ComponentKind.Agent, { output: ADto }) as never)).toBe(ADto);
  });
});

describe("#1457 the routes a flow lists against the ones a router declares", () => {
  it("each target listed twice is told once, in a fixed order", () => {
    class FirstTarget {
      readonly marker = "first";
    }
    const router = bare("pick-router", ComponentKind.Router);
    const declaration = {
      kind: ComponentKind.Router,
      options: { decidedBy: "code", routes: [FirstTarget] },
    } as never;

    const found = routeSetViolations(
      router as never,
      declaration,
      ["z-agent", "z-agent", "a-agent", "a-agent", "FirstTarget"],
      {
        call: ".onRoute(…)",
        item: "",
      },
    );

    expect(
      shown(found)
        .filter((one) => one.code === "router.duplicate-route")
        .map((one) => one.message),
    ).toEqual([
      "pick-router: a-agent is listed twice in .onRoute(…) — list each target once",
      "pick-router: z-agent is listed twice in .onRoute(…) — list each target once",
    ]);
  });
});

describe("#1457 the answer tool of a class, and what a finished analysis says", () => {
  it("an answer tool is named after the class", () => {
    expect(answerToolName(ADto)).toBe("answer-a-dto");
  });

  @WorkflowStart({ name: "shape-1-workflow-start", description: "x", input: ADto })
  class ShapeStart {}
  @WorkflowFinish({ name: "shape-1-workflow-finish", description: "x", output: ADto })
  class ShapeFinish {}
  @Workflow({
    name: "shape-1-workflow",
    version: "1.0.0",
    runTtl: days(7),
    historyTtl: Ttl.Forever,
    flow: [onStart(ShapeStart).toFinish(ShapeFinish)],
  })
  class ShapeWorkflow {}
  @Workflow({
    name: "shape-2-workflow",
    version: "1.0.0",
    runTtl: days(7),
    historyTtl: Ttl.Forever,
    flow: [
      onStart(ShapeStart)
        .toAgent(PlainClass as never)
        .toFinish(ShapeFinish),
    ],
  })
  class BrokenShapeWorkflow {}

  it("the shape of a node's input where it reads no field is the empty one", () => {
    const analysis = analyseWorkflow(ShapeWorkflow);

    // a start reads nothing: one scope, one empty shape; a node no path reaches, none
    expect(inputShapesOf(analysis, "shape-1-workflow-start")).toEqual([[]]);
    expect(inputShapesOf(analysis, "nobody-agent")).toEqual([]);
  });

  it("an analysis is given for a workflow with no error, and one error stops it", () => {
    expect(analyseWorkflow(ShapeWorkflow).workflow).toBe("shape-1-workflow");
    expect(() => analyseWorkflow(BrokenShapeWorkflow)).toThrow(ConfigError.GraphRules);
    expect(() => analyseWorkflow(PlainClass)).toThrow(ConfigError.GraphRules);
  });
});

describe("#1457 the pauses a workflow's targets ask", () => {
  let count = 0;
  const target = (remindBefore: unknown) => {
    count += 1;
    const n = String(count);
    @ToolApproval({
      description: "x",
      respondent: PauseRespondent.Owner,
      timeout: hours(1),
      remindBefore,
      name: `shape-${n}-tool-approval`,
    } as never)
    class ShapeToolApproval {}
    @Tool({
      name: `shape-${n}-tool`,
      description: "x",
      effect: "read-only",
      input: ADto,
      output: BDto,
      approval: ShapeToolApproval,
    })
    class ShapeTool {
      execute(): Promise<BDto> {
        return Promise.resolve({ b: "x" });
      }
    }
    @ExternalTask({
      description: "x",
      respondent: PauseRespondent.Owner,
      timeout: hours(1),
      remindBefore,
      name: `shape-${n}-external-task`,
      input: ADto,
      output: BDto,
    } as never)
    class ShapeTask {}
    return {
      tool: ShapeTool,
      task: ShapeTask,
      name: `shape-${n}-tool-approval`,
      taskName: `shape-${n}-external-task`,
    };
  };

  const warnings = (nodes: readonly Bare[]) =>
    shown(remindBeforeWarnings(graphWith(nodes))).map((one) => [one.code, one.nodes]);

  it("a tool of an agent is asked, a tool of anything else is not", () => {
    const below = target(1000);

    expect(warnings([bare("pick-agent", ComponentKind.Agent, { tools: [below.tool] })])).toEqual([
      ["pause.remind-before-below-tick", [below.name]],
    ]);
    expect(warnings([bare("pick-router", ComponentKind.Router, { tools: [below.tool] })])).toEqual(
      [],
    );
  });

  it("a tool that is no component, an agent with no tools, a node of an agent's kind that is a task: nothing to ask", () => {
    const below = target(1000);

    expect(
      warnings([
        bare("pick-agent", ComponentKind.Agent, { tools: [PlainClass] }),
        bare("lone-agent", ComponentKind.Agent),
        { ...bare("task-agent", ComponentKind.Agent), component: below.task },
      ]),
    ).toEqual([]);
  });

  it("a question role that is no target asks nobody", () => {
    expect(warnings([bare("ask-external-task", ComponentKind.ExternalTask)])).toEqual([]);
  });

  it("a question role is asked; the same target twice is one", () => {
    const below = target(1000);
    const role = {
      ...bare("ask-external-task", ComponentKind.ExternalTask),
      component: below.task,
    };

    expect(warnings([role, { ...role, name: nameOf("ask-again-external-task") }])).toEqual([
      ["pause.remind-before-below-tick", [below.taskName]],
    ]);
  });

  it("only a plain amount of time above nothing and below the tick is too short", () => {
    const case_ = (remindBefore: unknown) => {
      const found = target(remindBefore);
      return warnings([bare("pick-agent", ComponentKind.Agent, { tools: [found.tool] })]);
    };

    expect(case_(4999)).toHaveLength(1);
    expect(case_(5000)).toEqual([]);
    expect(case_(0)).toEqual([]);
    expect(case_(-10)).toEqual([]);
    expect(case_(undefined)).toEqual([]);
    expect(case_({ valueOf: () => 1000 })).toEqual([]);
    // a span of working time that reads as a small number is no plain amount
    expect(case_(Object.create(workHours(1), { valueOf: { value: () => 1000 } }))).toEqual([]);
  });
});
