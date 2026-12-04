/**
 * #1457 (shard `flow-bounds`, S5): the timeout rules of user code and the depth rule on hand-built contexts — each message, each
 * node a violation names, the code routers and arbiters, and the order of the deepest node.
 */
import { describe, expect, it } from "vitest";
import {
  actionTimeoutRules,
  timeoutProblemOf,
  timeoutRequiredMessage,
} from "../../../src/flow/analyse/rules/action-timeout.js";
import { depthRules, DEFAULT_MAX_PATH_DEPTH } from "../../../src/flow/analyse/rules/depth.js";
import { Arbiter, Arbitrate } from "../../../src/flow/decorators/arbiter.js";
import { DecidedBy } from "../../../src/flow/decorators/router.js";
import { ComponentKind } from "../../../src/flow/runtime/records.js";
import { ScoreAAgent } from "../fixtures/quorum-agents.js";
import { ScoreDto } from "../fixtures/quorum-dtos.js";
import { MAX_TIMEOUT } from "../../../src/units/timer-limits.js";

describe("the problem of a timeout, as text", () => {
  it("what is no number is no duration, and the message shows what it is", () => {
    expect(timeoutProblemOf("timeout", "5")).toBe(
      "timeout is 5, not a duration — give it with units: seconds(30)",
    );
    expect(timeoutProblemOf("timeout", Number.NaN)).toBe(
      "timeout is NaN, not a duration — give it with units: seconds(30)",
    );
    expect(timeoutProblemOf("timeout", undefined)).toBe(
      "timeout is undefined, not a duration — give it with units: seconds(30)",
    );
  });

  it("zero and below are not above 0; the largest is 24 hours; a duration in between is none", () => {
    expect(timeoutProblemOf("timeout", 0)).toBe(
      "timeout is 0 ms, not above 0 — give it with units: seconds(30)",
    );
    expect(timeoutProblemOf("timeout", -5)).toBe(
      "timeout is -5 ms, not above 0 — give it with units: seconds(30)",
    );
    expect(timeoutProblemOf("timeout", 1)).toBeUndefined();
    expect(timeoutProblemOf("timeout", MAX_TIMEOUT)).toBeUndefined();
    expect(timeoutProblemOf("timeout", MAX_TIMEOUT + 1)).toContain("above its largest");
    expect(timeoutProblemOf("timeout", Number.POSITIVE_INFINITY)).toContain("Infinity");
  });

  it("a missing timeout names the component, what it is and both places of the cascade", () => {
    expect(timeoutRequiredMessage("pay", "@Action", "set its own timeout, or ")).toBe(
      "pay (@Action) has no timeout — set its own timeout, or " +
        "@Workflow({ defaults: { actions: { timeout: seconds(30) } } }) or " +
        "@Application({ defaults: { actions: { timeout: seconds(30) } } }) bounds it, with no built-in default",
    );
  });
});

@Arbiter({ name: "code-judge" })
class CodeJudge {
  @Arbitrate(ScoreAAgent)
  fromTarget(_answer: ScoreDto): boolean {
    return true;
  }
}

@Arbiter({ name: "model-judge", criteria: [], model: "typesafe/jev-1.13" } as never)
class ModelJudge {}

@Arbiter({ name: "slow-judge", timeout: 0 } as never)
class SlowJudge {
  @Arbitrate(ScoreAAgent)
  fromTarget(_answer: ScoreDto): boolean {
    return true;
  }
}

@Arbiter({ name: "quick-judge", timeout: 1000 } as never)
class QuickJudge {
  @Arbitrate(ScoreAAgent)
  fromTarget(_answer: ScoreDto): boolean {
    return true;
  }
}

class Plain {
  readonly plain = true;
}

const action = (name: string, timeout?: unknown) => ({
  name,
  declaration: { kind: ComponentKind.Action, options: { name, timeout } },
});
const router = (name: string, decidedBy: DecidedBy, timeout?: unknown) => ({
  name,
  declaration: { kind: ComponentKind.Router, options: { name, decidedBy, timeout } },
});
const context = (
  nodes: readonly { readonly name: string }[],
  more: {
    readonly edges?: readonly unknown[];
    readonly workflow?: Readonly<Record<string, unknown>>;
  } = {},
) =>
  ({
    graph: { nodes: new Map(nodes.map((node) => [node.name, node])), edges: more.edges ?? [] },
    workflow: { name: "wf", ...more.workflow },
  }) as never;
const launching = (arbitratedBy: unknown) => ({ launch: { arbitratedBy } });

describe("the timeouts of user code", () => {
  it("an action with no timeout is required one, naming itself and offering its own first", () => {
    const found = actionTimeoutRules(context([action("pay")]));
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      code: "limits.timeout-required",
      message: timeoutRequiredMessage("pay", "@Action", "set its own timeout, or "),
      nodes: ["pay"],
    });
  });

  it("a code router and a code arbiter are required one too, and are offered an own timeout like an action", () => {
    const found = actionTimeoutRules(
      context([router("pick", DecidedBy.Code)], { edges: [launching(CodeJudge)] }),
    );
    expect(found.map((one) => [one.code, one.message, one.nodes])).toEqual([
      [
        "limits.timeout-required",
        timeoutRequiredMessage("pick", "code @Router", "set its own timeout, or "),
        ["pick"],
      ],
      [
        "limits.timeout-required",
        timeoutRequiredMessage("code-judge", "code @Arbiter", "set its own timeout, or "),
        ["code-judge"],
      ],
    ]);
    // the arbiter is reported once, however many launches name it
    expect(
      actionTimeoutRules(context([], { edges: [launching(CodeJudge), launching(CodeJudge)] })),
    ).toHaveLength(1);
  });

  it("a model router, a model arbiter, a class that is no arbiter and an edge that launches nothing are not user code", () => {
    expect(
      actionTimeoutRules(
        context([router("model", DecidedBy.Model)], {
          edges: [launching(ModelJudge), launching(Plain), {}, launching(undefined)],
        }),
      ),
    ).toEqual([]);
  });

  it("an own timeout that is no duration is refused with the node; a good one, or a default, is not", () => {
    const found = actionTimeoutRules(context([action("pay", 0), action("fine", 1000)]));
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      code: "limits.timeout-invalid",
      message: "pay: timeout is 0 ms, not above 0 — give it with units: seconds(30)",
      nodes: ["pay"],
    });
    const defaulted = actionTimeoutRules(
      context([action("pay"), router("pick", DecidedBy.Code)], {
        workflow: { defaults: { actions: { timeout: 1000 } } },
      }),
    );
    expect(defaulted).toEqual([]);
  });

  it("a code router's and a code arbiter's own timeout is held to the same rule; a good one needs no default", () => {
    const found = actionTimeoutRules(
      context(
        [router("slow-pick", DecidedBy.Code, 0), router("quick-pick", DecidedBy.Code, 1000)],
        {
          edges: [launching(SlowJudge), launching(QuickJudge)],
        },
      ),
    );
    expect(found.map((one) => [one.code, one.message, one.nodes])).toEqual([
      [
        "limits.timeout-invalid",
        "slow-pick: timeout is 0 ms, not above 0 — give it with units: seconds(30)",
        ["slow-pick"],
      ],
      [
        "limits.timeout-invalid",
        "slow-judge: timeout is 0 ms, not above 0 — give it with units: seconds(30)",
        ["slow-judge"],
      ],
    ]);
  });

  it("a default that is no duration is reported once, with the workflow, before the actions", () => {
    const found = actionTimeoutRules(
      context([action("pay", 0)], { workflow: { defaults: { actions: { timeout: "soon" } } } }),
    );
    expect(found.map((one) => [one.code, one.message, one.nodes])).toEqual([
      [
        "limits.timeout-invalid",
        "defaults.actions.timeout is soon, not a duration — give it with units: seconds(30)",
        ["wf"],
      ],
      [
        "limits.timeout-invalid",
        "pay: timeout is 0 ms, not above 0 — give it with units: seconds(30)",
        ["pay"],
      ],
    ]);
  });
});

class StartNode {
  readonly node = true;
}
const path = { kind: ComponentKind.WorkflowStart, node: StartNode };
const placed = (node: string, depth: number, source = path) => ({ node, depth, path: source });
const walked = (...placements: readonly unknown[]) =>
  ({ placements, workflow: undefined }) as never;
const depthContext = (placements: readonly unknown[], limit?: number) =>
  ({
    workflow: {
      name: "wf",
      ...(limit === undefined ? {} : { executionLimits: { maxPathDepth: limit } }),
    },
    walked: walked(...placements),
  }) as never;

describe("the depth of a path", () => {
  it("the limit is 4 by default; a path that nests more is reported once, at its deepest node", () => {
    expect(DEFAULT_MAX_PATH_DEPTH).toBe(4);
    const found = depthRules(depthContext([placed("a", 5), placed("b", 7), placed("c", 6)]));
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ code: "flow.path-too-deep", nodes: ["b"] });
    expect(found[0]?.message).toBe(
      "wf: the path onStart(StartNode) nests 7 levels at b (limit 4) — move the branch into a child workflow (agboss generate workflow …)",
    );
    expect(depthRules(depthContext([placed("a", 4)]))).toEqual([]);
  });

  it("at equal depth the first by name is the deepest, whatever the order the nodes come in", () => {
    for (const order of [
      [placed("m", 6), placed("b", 6), placed("z", 6)],
      [placed("z", 6), placed("b", 6), placed("m", 6)],
      [placed("b", 6), placed("z", 6), placed("m", 6)],
    ])
      expect(depthRules(depthContext(order))[0]?.nodes).toEqual(["b"]);
  });

  it("a deeper node after a shallower one wins, a shallower one after a deeper one does not", () => {
    expect(depthRules(depthContext([placed("a", 5), placed("b", 6)]))[0]?.nodes).toEqual(["b"]);
    expect(depthRules(depthContext([placed("a", 6), placed("b", 5)]))[0]?.nodes).toEqual(["a"]);
  });

  it("the limit of the workflow replaces the default, and each path is reported with its own deepest node", () => {
    expect(depthRules(depthContext([placed("a", 5)], 5))).toEqual([]);
    expect(depthRules(depthContext([placed("a", 3)], 2))).toHaveLength(1);
    const other = { kind: ComponentKind.Agent, node: Plain };
    const found = depthRules(depthContext([placed("a", 6), placed("x", 9, other as never)]));
    expect(found.map((one) => one.nodes)).toEqual([["a"], ["x"]]);
    expect(found[1]?.message).toContain("onAgent(Plain)");
  });
});
