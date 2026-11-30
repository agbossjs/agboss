/**
 * #1356 (shard `assembly-rules`): an agent's `maxModelCalls` is a count like the others, named by its field.
 */
import { describe, expect, it } from "vitest";
import { countLimitRules } from "../../../src/flow/analyse/rules/options.js";
import { ComponentKind } from "../../../src/flow/runtime/records.js";
import type { AnalysisContext } from "../../../src/flow/analyse/rules/context.js";
import { graphOf, node } from "./graph-fixture.js";

describe("#1356: the count limits of an agent", () => {
  it("names a maxModelCalls that is no whole number from 0, and takes one that is", () => {
    const agentWith = (maxModelCalls: number) => ({
      ...node("busy-agent", ComponentKind.Agent),
      declaration: { kind: ComponentKind.Agent, options: { executionLimits: { maxModelCalls } } },
    });
    const contextOf = (maxModelCalls: number): AnalysisContext =>
      ({
        workflow: { name: "limited-workflow", defaults: undefined },
        graph: graphOf([agentWith(maxModelCalls)] as never, [], []),
        options: { modules: undefined },
      }) as never;

    expect(
      countLimitRules(contextOf(-1)).map(({ code, message, nodes }) => ({ code, message, nodes })),
    ).toEqual([
      {
        code: "limits.count-invalid",
        message:
          "busy-agent: executionLimits.maxModelCalls is -1, not a whole number from 0 — maxModelCalls: 6 sets it; leave it out for no limit",
        nodes: ["busy-agent"],
      },
    ]);
    expect(countLimitRules(contextOf(0))).toEqual([]);
  });
});
