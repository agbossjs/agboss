import { describe, expect, it } from "vitest";
import { ConfigError } from "../../../src/core/error-families/config-errors.js";
import { Agent } from "../../../src/flow/decorators/agent.js";
import { Workflow, type WorkflowOptions } from "../../../src/flow/decorators/workflow.js";
import { WorkflowFinish } from "../../../src/flow/decorators/workflow-finish.js";
import { WorkflowStart } from "../../../src/flow/decorators/workflow-start.js";
import { Text } from "../../../src/dto/index.js";
import { listOf } from "../../../src/flow/dto-wrappers.js";
import { declarationOf } from "../../../src/flow/decorators/declaration.js";
import { ChildPlacement } from "../../../src/flow/child-placement.js";
import { ComponentKind } from "../../../src/flow/runtime/records.js";
import { QuorumKind, StepKind } from "../../../src/flow/ast.js";
import {
  childWorkflowsOf,
  launchesQueued,
  placementOfWorkflow,
  subPathsOf,
  treeLaunchesQueued,
} from "../../../src/flow/analyse/child-placements.js";
import {
  childClassesOf,
  childrenFirst,
  childWorkflowOf,
  finishesOf,
  flowClassesOf,
  withChildWorkflows,
} from "../../../src/flow/analyse/child-workflow.js";
import { inline, Ttl } from "../../../src/index.js";
import { days } from "../../../src/units/index.js";

/**
 * #1457 (shard `flow-launch`): which children a flow names and where they run, and what a child workflow is to its parent —
 * its starts, finishes and output — on flows written as the data they are.
 */

type Flow = WorkflowOptions["flow"];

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

@WorkflowStart({ name: "unit-a-workflow-start", description: "A", input: ADto })
class UnitAStart {}
@WorkflowStart({ name: "unit-b-workflow-start", description: "B", input: { b: BDto, c: CDto } })
class UnitBStart {}

@WorkflowFinish({ name: "unit-a-workflow-finish", description: "A", output: ADto })
class UnitAFinish {}
@WorkflowFinish({ name: "unit-b-workflow-finish", description: "B", output: BDto })
class UnitBFinish {}
@WorkflowFinish({ name: "unit-b2-workflow-finish", description: "B again", output: BDto })
class UnitB2Finish {}
@WorkflowFinish({ name: "unit-c-workflow-finish", description: "C", output: CDto })
class UnitCFinish {}
@WorkflowFinish({ name: "unit-list-workflow-finish", description: "list", output: listOf(CDto) })
class UnitListFinish {}

@Agent({
  name: "unit-agent",
  description: "An agent",
  prompt: inline("Do."),
  model: "moonshotai/kimi-k2.6",
  input: { a: ADto },
  output: BDto,
})
class UnitAgent {}

class PlainClass {
  readonly marker = "plain";
}

let count = 0;
const workflowOf = (flow: Flow, placement?: ChildPlacement): abstract new () => unknown => {
  count += 1;
  @Workflow({
    name: `unit-${String(count)}-workflow`,
    version: "1.0.0",
    runTtl: days(7),
    historyTtl: Ttl.Forever,
    flow,
    ...(placement === undefined ? {} : { placement }),
  })
  class UnitWorkflow {}
  Object.defineProperty(UnitWorkflow, "name", { value: `UnitWorkflow${String(count)}` });
  return UnitWorkflow;
};

/** The flow of a workflow, set after the fact: workflows that launch each other. */
const setFlow = (workflow: abstract new () => unknown, flow: Flow): void => {
  const options = (declarationOf(workflow) as { options: object }).options;
  Object.defineProperty(options, "flow", { value: flow, configurable: true });
};

const path = (steps: readonly object[], node: abstract new () => unknown = UnitAStart) =>
  ({ source: { kind: ComponentKind.WorkflowStart, node }, steps }) as never;
const to = (target: abstract new () => unknown, targetKind: ComponentKind): object => ({
  kind: StepKind.To,
  target,
  targetKind,
});
const branchOf = (target: abstract new () => unknown, targetKind: ComponentKind): object => ({
  target,
  targetKind,
  skip: [],
});
const side = (...steps: readonly object[]): object => ({ steps });
const toWorkflow = (target: abstract new () => unknown): object =>
  to(target, ComponentKind.Workflow);

const ChildOne = workflowOf([]);
const ChildTwo = workflowOf([]);
const ChildThree = workflowOf([]);
const ChildFour = workflowOf([]);
const ChildFive = workflowOf([]);
const ChildSix = workflowOf([]);
const ChildSeven = workflowOf([]);

describe("#1457 the children a flow names", () => {
  it("a step names a workflow, never an agent or a finish", () => {
    expect([
      ...childWorkflowsOf([
        path([
          to(UnitAgent, ComponentKind.Agent),
          toWorkflow(ChildOne),
          to(UnitAFinish, ComponentKind.WorkflowFinish),
        ]),
      ]),
    ]).toEqual([ChildOne]);
  });

  it("a parallel launch names its workflow branches and not the others; a per-item launch names its branch", () => {
    expect([
      ...childWorkflowsOf([
        path([
          {
            kind: StepKind.InParallel,
            branches: [
              branchOf(UnitAgent, ComponentKind.Agent),
              branchOf(ChildOne, ComponentKind.Workflow),
              branchOf(ChildTwo, ComponentKind.Workflow),
            ],
          },
        ]),
      ]),
    ]).toEqual([ChildOne, ChildTwo]);
    expect([
      ...childWorkflowsOf([
        path([
          { kind: StepKind.ForEachItem, branch: branchOf(ChildThree, ComponentKind.Workflow) },
        ]),
      ]),
    ]).toEqual([ChildThree]);
    expect([
      ...childWorkflowsOf([
        path([{ kind: StepKind.ForEachItem, branch: branchOf(UnitAgent, ComponentKind.Agent) }]),
      ]),
    ]).toEqual([]);
  });

  it("a route to a workflow names it, a route to anything else does not, and the route's own steps are read", () => {
    expect([
      ...childWorkflowsOf([
        path([
          {
            kind: StepKind.ChooseOne,
            routes: [
              { target: ChildOne, path: side() },
              { target: UnitAgent, path: side(toWorkflow(ChildTwo)) },
              { target: PlainClass, path: side() },
            ],
          },
        ]),
      ]),
    ]).toEqual([ChildTwo, ChildOne]);
  });

  it("every side path of a step is read: one-of branches, finish, error, join handlers and quorum groups", () => {
    const named = [
      ChildOne,
      ChildTwo,
      ChildThree,
      ChildFour,
      ChildFive,
      ChildSix,
      ChildSeven,
    ] as const;
    expect([
      ...childWorkflowsOf([
        path([
          {
            kind: StepKind.OneOf,
            branches: [side(toWorkflow(named[0])), side(toWorkflow(named[1]))],
          },
          { kind: StepKind.OnFinish, finish: UnitAFinish, path: side(toWorkflow(named[2])) },
          { kind: StepKind.OnError, error: Error, path: side(toWorkflow(named[3])) },
          {
            kind: StepKind.Join,
            onError: [{ error: Error, path: side(toWorkflow(named[4])) }],
            quorum: {
              kind: QuorumKind.Groups,
              groups: [
                { targets: [], path: side(toWorkflow(named[5])) },
                { targets: [], path: side(toWorkflow(named[6])) },
              ],
            },
          },
        ]),
      ]),
    ]).toEqual(named);
  });

  it("the sub-paths of a step, in the order a reader meets them", () => {
    const first = side();
    const second = side();
    const third = side();
    expect(
      subPathsOf({
        kind: StepKind.ChooseOne,
        routes: [
          { target: ChildOne, path: first },
          { target: ChildTwo, path: second },
        ],
      } as never),
    ).toEqual([first, second]);
    expect(subPathsOf({ kind: StepKind.OneOf, branches: [first, second] } as never)).toEqual([
      first,
      second,
    ]);
    expect(
      subPathsOf({ kind: StepKind.OnFinish, finish: UnitAFinish, path: first } as never),
    ).toEqual([first]);
    expect(subPathsOf({ kind: StepKind.OnError, error: Error, path: second } as never)).toEqual([
      second,
    ]);
    const handler = { error: Error, path: first };
    const group = { targets: [], path: third };
    expect(
      subPathsOf({
        kind: StepKind.Join,
        onError: [handler],
        quorum: { kind: QuorumKind.Groups, groups: [group] },
      } as never),
    ).toEqual([first, third]);
    expect(
      subPathsOf({
        kind: StepKind.Join,
        onError: [handler],
        quorum: { kind: QuorumKind.Count, min: 1 },
      } as never),
    ).toEqual([first]);
    expect(subPathsOf({ kind: StepKind.Join, onError: [handler] } as never)).toEqual([first]);
  });
});

describe("#1457 where a child runs", () => {
  it("its own placement, else the application's, else the current process; a profile's wins over all", () => {
    const placed = workflowOf([], ChildPlacement.OtherWorker);
    expect(placementOfWorkflow(placed, ChildPlacement.AnyWorker, undefined)).toBe(
      ChildPlacement.OtherWorker,
    );
    expect(placementOfWorkflow(ChildOne, ChildPlacement.AnyWorker, undefined)).toBe(
      ChildPlacement.AnyWorker,
    );
    expect(placementOfWorkflow(ChildOne, undefined, undefined)).toBe(ChildPlacement.CurrentProcess);
    expect(
      placementOfWorkflow(placed, undefined, new Map([[placed, ChildPlacement.IsolatedWorker]])),
    ).toBe(ChildPlacement.IsolatedWorker);
  });

  it("a class that is no workflow has no placement of its own", () => {
    expect(placementOfWorkflow(PlainClass, ChildPlacement.AnyWorker, undefined)).toBe(
      ChildPlacement.AnyWorker,
    );
    expect(placementOfWorkflow(UnitAgent, undefined, undefined)).toBe(
      ChildPlacement.CurrentProcess,
    );
  });

  it("a graph launches through the queue when one of its nodes does", () => {
    expect(launchesQueued([{}, { placement: ChildPlacement.CurrentProcess }])).toBe(false);
    expect(launchesQueued([{}, { placement: ChildPlacement.OtherWorker }])).toBe(true);
    expect(launchesQueued([])).toBe(false);
  });

  it("a tree launches through the queue when a child anywhere below it is placed away", () => {
    const grandchild = workflowOf([], ChildPlacement.AnyWorker);
    const child = workflowOf([path([toWorkflow(grandchild)])]);
    const root = workflowOf([path([toWorkflow(child)])]);

    expect(treeLaunchesQueued(root, undefined, undefined)).toBe(true);
    expect(treeLaunchesQueued(child, undefined, undefined)).toBe(true);
    expect(treeLaunchesQueued(grandchild, undefined, undefined)).toBe(false);
  });

  it("a tree of children kept in the process does not, unless the application's default or a profile places one", () => {
    const grandchild = workflowOf([]);
    const child = workflowOf([path([toWorkflow(grandchild)])]);
    const root = workflowOf([path([toWorkflow(child)])]);

    expect(treeLaunchesQueued(root, undefined, undefined)).toBe(false);
    expect(treeLaunchesQueued(root, ChildPlacement.AnyWorker, undefined)).toBe(true);
    expect(
      treeLaunchesQueued(root, undefined, new Map([[grandchild, ChildPlacement.OtherWorker]])),
    ).toBe(true);
    expect(
      treeLaunchesQueued(
        root,
        ChildPlacement.AnyWorker,
        new Map([
          [child, ChildPlacement.CurrentProcess],
          [grandchild, ChildPlacement.CurrentProcess],
        ]),
      ),
    ).toBe(false);
  });

  it("a child that is named a workflow and is none has no flow of its own", () => {
    const root = workflowOf([path([toWorkflow(PlainClass), toWorkflow(UnitAgent)])]);

    expect(treeLaunchesQueued(root, undefined, undefined)).toBe(false);
    expect(treeLaunchesQueued(root, ChildPlacement.AnyWorker, undefined)).toBe(true);
  });

  it("a tree that comes back to itself is walked once", () => {
    const first = workflowOf([]);
    const second = workflowOf([]);
    setFlow(first, [path([toWorkflow(second)])]);
    setFlow(second, [path([toWorkflow(first)])]);

    expect(treeLaunchesQueued(first, undefined, undefined)).toBe(false);
    expect(treeLaunchesQueued(first, ChildPlacement.AnyWorker, undefined)).toBe(true);
  });

  it("what is known of a tree is kept, for the declarations and the default alone", () => {
    const child = workflowOf([]);
    const root = workflowOf([path([toWorkflow(child)])]);
    const options = (declarationOf(child) as { options: { placement?: ChildPlacement } }).options;
    const set = (placement: ChildPlacement | undefined): void => {
      Object.defineProperty(options, "placement", { value: placement, configurable: true });
    };

    expect(treeLaunchesQueued(root, undefined, undefined)).toBe(false);
    set(ChildPlacement.AnyWorker);
    // the memo answers
    expect(treeLaunchesQueued(root, undefined, undefined)).toBe(false);
    expect(treeLaunchesQueued(root, undefined, new Map())).toBe(false);
    // another default is another question
    expect(treeLaunchesQueued(root, ChildPlacement.OtherWorker, undefined)).toBe(true);
    // profiles are asked afresh each time
    expect(
      treeLaunchesQueued(root, undefined, new Map([[workflowOf([]), ChildPlacement.AnyWorker]])),
    ).toBe(true);
    set(undefined);
    expect(
      treeLaunchesQueued(root, undefined, new Map([[workflowOf([]), ChildPlacement.AnyWorker]])),
    ).toBe(false);
  });
});

describe("#1457 the flows a workflow names", () => {
  it("every class a flow names: its sources and every target, a route, a branch and a quorum group's steps", () => {
    const steps = [
      to(UnitAgent, ComponentKind.Agent),
      {
        kind: StepKind.InParallel,
        branches: [
          branchOf(ChildOne, ComponentKind.Workflow),
          branchOf(UnitAgent, ComponentKind.Agent),
        ],
      },
      { kind: StepKind.ForEachItem, branch: branchOf(ChildTwo, ComponentKind.Workflow) },
      {
        kind: StepKind.ChooseOne,
        routes: [
          { target: UnitBFinish, path: side(to(UnitCFinish, ComponentKind.WorkflowFinish)) },
        ],
      },
      {
        kind: StepKind.OnFinish,
        finish: UnitAFinish,
        path: side(to(ChildThree, ComponentKind.Workflow)),
      },
      {
        kind: StepKind.Join,
        onError: [{ error: Error, path: side(to(ChildFour, ComponentKind.Workflow)) }],
        quorum: {
          kind: QuorumKind.Groups,
          groups: [{ targets: [], path: side(to(ChildFive, ComponentKind.Workflow)) }],
        },
      },
      { kind: StepKind.Join, onError: [], quorum: { kind: QuorumKind.Count, min: 1 } },
      { kind: StepKind.Join, onError: [] },
    ];

    expect(flowClassesOf([path(steps, UnitAStart)])).toEqual([
      UnitAStart,
      UnitAgent,
      ChildOne,
      UnitAgent,
      ChildTwo,
      UnitBFinish,
      UnitCFinish,
      ChildThree,
      ChildFour,
      ChildFive,
    ]);
  });

  it("the workflows a flow launches: no class else, and not the workflow itself", () => {
    const flow = [
      path([
        toWorkflow(ChildOne),
        to(UnitAgent, ComponentKind.Agent),
        toWorkflow(ChildTwo),
        toWorkflow(PlainClass),
      ]),
    ];

    expect(childClassesOf(flow)).toEqual([ChildOne, ChildTwo]);
    expect(childClassesOf(flow, ChildOne)).toEqual([ChildTwo]);
  });

  it("a workflow and every child below it, each once, a parent before its children; a cycle ends", () => {
    const first = workflowOf([]);
    const second = workflowOf([]);
    const leaf = workflowOf([]);
    setFlow(first, [path([toWorkflow(second), toWorkflow(leaf)])]);
    setFlow(second, [path([toWorkflow(first), toWorkflow(leaf)])]);

    expect(withChildWorkflows([first])).toEqual([first, second, leaf]);
    expect(withChildWorkflows([leaf, first, leaf])).toEqual([leaf, first, second]);
    expect(withChildWorkflows([UnitAgent, PlainClass])).toEqual([UnitAgent, PlainClass]);
  });

  it("every child before the workflow that launches it, each once; a cycle ends", () => {
    const first = workflowOf([]);
    const second = workflowOf([]);
    const leaf = workflowOf([]);
    setFlow(first, [path([toWorkflow(second), toWorkflow(leaf)])]);
    setFlow(second, [path([toWorkflow(first), toWorkflow(leaf)])]);

    expect(childrenFirst([first])).toEqual([leaf, second, first]);
    expect(childrenFirst([first, second, leaf])).toEqual([leaf, second, first]);
    expect(childrenFirst([UnitAgent, PlainClass])).toEqual([UnitAgent, PlainClass]);
    expect(childrenFirst([])).toEqual([]);
  });
});

describe("#1457 a child workflow as its parent sees it", () => {
  const nested = (target: abstract new () => unknown): object =>
    to(target, ComponentKind.WorkflowFinish);

  it("the finishes of a flow: by a step, a route, and in every side path; each once, a finish and nothing else", () => {
    const steps = [
      nested(UnitAFinish),
      nested(UnitAFinish),
      to(UnitAgent, ComponentKind.Agent),
      {
        kind: StepKind.ChooseOne,
        routes: [
          { target: UnitBFinish, path: side(nested(UnitCFinish)) },
          { target: UnitAgent, path: side() },
        ],
      },
      {
        kind: StepKind.Join,
        onError: [],
        quorum: {
          kind: QuorumKind.Groups,
          groups: [{ targets: [], path: side(nested(UnitListFinish)) }],
        },
      },
      { kind: StepKind.OnFinish, finish: UnitAFinish, path: side(nested(UnitB2Finish)) },
      { kind: StepKind.OnError, error: Error, path: side(nested(UnitListFinish)) },
      {
        kind: StepKind.OneOf,
        branches: [side(to(PlainClass, ComponentKind.WorkflowFinish))],
      },
      {
        kind: StepKind.Join,
        onError: [{ error: Error, path: side(nested(UnitCFinish)) }],
      },
    ];

    expect(finishesOf([path(steps)])).toEqual([
      UnitAFinish,
      UnitBFinish,
      UnitCFinish,
      UnitListFinish,
      UnitB2Finish,
    ]);
  });

  it("a plain class is no workflow", () => {
    expect(childWorkflowOf(PlainClass)).toBeUndefined();
    expect(childWorkflowOf(UnitAgent)).toBeUndefined();
  });

  it("its starts by name, its finishes and outputs sorted, one output when two finishes give one", () => {
    const flow = [
      path([nested(UnitCFinish), nested(UnitBFinish), nested(UnitB2Finish)], UnitBStart),
      path([nested(UnitAFinish)], UnitAStart),
      path([nested(UnitAFinish)], UnitAStart),
    ];
    const child = childWorkflowOf(workflowOf(flow));

    expect(child?.starts.map((start) => start.name)).toEqual([
      "unit-a-workflow-start",
      "unit-b-workflow-start",
    ]);
    expect(child?.starts.map((start) => start.fields.map((field) => field.name))).toEqual([
      ["unit-a-workflow-start"],
      ["b", "c"],
    ]);
    expect(child?.starts[0]?.component).toBe(UnitAStart);
    expect(child?.finishes).toEqual(
      [UnitB2Finish, UnitBFinish, UnitCFinish, UnitAFinish].sort((first, second) =>
        first.name.localeCompare(second.name),
      ),
    );
    expect(child?.outputs).toEqual([ADto, BDto, CDto]);
    expect(child?.output).toEqual({ kind: "one-of", variants: [ADto, BDto, CDto] });
  });

  it("the output of one finish is its output; of none, there is none; a list among several cannot be", () => {
    const one = childWorkflowOf(workflowOf([path([nested(UnitBFinish)])]));
    const none = childWorkflowOf(workflowOf([path([to(UnitAgent, ComponentKind.Agent)])]));

    expect(one?.output).toBe(BDto);
    expect(none?.outputs).toEqual([]);
    expect(none && "output" in none).toBe(false);
    expect(none?.finishes).toEqual([]);
    expect(() =>
      childWorkflowOf(workflowOf([path([nested(UnitCFinish), nested(UnitListFinish)])])),
    ).toThrow(
      /its finishes give CDto and listOf\(CDto\) — a list output cannot be one of several; give every finish the same list, or end the lists in one finish/u,
    );
    expect(() =>
      childWorkflowOf(workflowOf([path([nested(UnitCFinish), nested(UnitListFinish)])])),
    ).toThrow(ConfigError.FlowSyntax);
  });

  it("a path that starts at a class that is no start adds none", () => {
    const flow = [
      path([nested(UnitAFinish)], PlainClass),
      path([nested(UnitAFinish)], UnitAgent),
      path([], UnitAStart),
    ];
    const child = childWorkflowOf(workflowOf(flow));

    expect(child?.starts.map((start) => start.component)).toEqual([UnitAStart]);
  });

  it("the summary of a workflow is made once", () => {
    const flow = workflowOf([path([nested(UnitAFinish)])]);

    expect(childWorkflowOf(flow)).toBe(childWorkflowOf(flow));
  });
});
