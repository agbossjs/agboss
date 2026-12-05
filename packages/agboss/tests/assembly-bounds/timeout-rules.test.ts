/**
 * #1462 (decision 83) — the rules that every piece of user code has a bound, in the words they report: what a
 * timeout's problem says, which nodes of a graph are bounded code, and what each violation names.
 */
import { describe, expect, it } from "vitest";
import { codeTimeoutViolations } from "../../src/components/code-timeout-rules.js";
import type { Class } from "../../src/components/injection.js";
import { Judge } from "../../src/index.js";
import { PlainTextDto } from "../../src/dto/index.js";
import {
  actionTimeoutRules,
  timeoutProblemOf,
  timeoutRequiredMessage,
} from "../../src/flow/analyse/rules/action-timeout.js";
import type { AnalysisContext } from "../../src/flow/analyse/rules/context.js";
import { Arbiter } from "../../src/flow/decorators/arbiter.js";
import { ComponentKind } from "../../src/flow/runtime/records.js";
import { seconds } from "../../src/units/index.js";
import { asFixture } from "../helpers/as-fixture.js";

describe("a timeout's problem", () => {
  it("is none for a duration above 0 up to a day", () => {
    expect(timeoutProblemOf("f", seconds(1))).toBeUndefined();
    expect(timeoutProblemOf("f", 86_400_000)).toBeUndefined();
  });

  it("says what kind of value it is: no number, not above 0, or past the day", () => {
    expect(timeoutProblemOf("f", "30s")).toBe(
      "f is 30s, not a duration — give it with units: seconds(30)",
    );
    expect(timeoutProblemOf("f", undefined)).toBe(
      "f is undefined, not a duration — give it with units: seconds(30)",
    );
    expect(timeoutProblemOf("f", Number.NaN)).toBe(
      "f is NaN, not a duration — give it with units: seconds(30)",
    );
    expect(timeoutProblemOf("f", 0)).toBe(
      "f is 0 ms, not above 0 — give it with units: seconds(30)",
    );
    expect(timeoutProblemOf("f", -5)).toBe(
      "f is -5 ms, not above 0 — give it with units: seconds(30)",
    );
    expect(timeoutProblemOf("f", 86_400_001)).toContain("above its largest of 1 day");
  });

  it("is asked for, naming the component and both places of the cascade", () => {
    expect(timeoutRequiredMessage("x (y)", "@Action", "own, ")).toBe(
      "x (y) (@Action) has no timeout — own, @Workflow({ defaults: { actions: { timeout: seconds(30) } } }) or @Application({ defaults: { actions: { timeout: seconds(30) } } }) bounds it, with no built-in default",
    );
  });
});

const REQUIRED = (name: string, what: string): string =>
  `${name} (${what}) has no timeout — set its own timeout, or @Workflow({ defaults: { actions: { timeout: seconds(30) } } }) or @Application({ defaults: { actions: { timeout: seconds(30) } } }) bounds it, with no built-in default`;

@Arbiter()
class CodeArbiter {}
@Arbiter({ name: "own-arbiter", timeout: 0 } as never)
class OwnArbiter {}
@Arbiter({
  name: "model-arbiter",
  model: "m",
  prompt: "p",
  criteria: [],
} as never)
class ModelArbiter {}
class UndecoratedArbiter {
  readonly marker = "undecorated";
}

const node = (name: string, kind: ComponentKind, options: object) => [
  name,
  { name, declaration: { kind, options } },
];
const contextOf = (
  nodes: readonly (readonly [string, unknown])[] | unknown[],
  edges: readonly object[],
  defaults?: object,
): AnalysisContext =>
  asFixture<AnalysisContext>({
    workflow: { name: "w-workflow", ...(defaults === undefined ? {} : { defaults }) },
    graph: { nodes: new Map(nodes as [string, unknown][]), edges },
  });
const launching = (arbitratedBy: Class | undefined) => ({ launch: { arbitratedBy } });

describe("the bounded code of a flow", () => {
  const nodes = [
    node("load-action", ComponentKind.Action, {}),
    node("pick-router", ComponentKind.Router, { decidedBy: "code" }),
    node("own-router", ComponentKind.Router, { decidedBy: "code", timeout: seconds(3) }),
    node("model-router", ComponentKind.Router, { decidedBy: "model" }),
    node("an-agent", ComponentKind.Agent, { decidedBy: "code" }),
  ];
  const edges = [
    launching(CodeArbiter),
    launching(CodeArbiter),
    {},
    { launch: {} },
    launching(UndecoratedArbiter),
    launching(ModelArbiter),
  ];

  it("asks a timeout of an action, a code router and a code arbiter, each once, and of nothing else", () => {
    const found = actionTimeoutRules(contextOf(nodes, edges));
    expect(found.map(({ code, message, nodes: named }) => ({ code, message, named }))).toEqual([
      {
        code: "limits.timeout-required",
        message: REQUIRED("load-action", "@Action"),
        named: ["load-action"],
      },
      {
        code: "limits.timeout-required",
        message: REQUIRED("pick-router", "code @Router"),
        named: ["pick-router"],
      },
      {
        code: "limits.timeout-required",
        message: REQUIRED("code-arbiter", "code @Arbiter"),
        named: ["code-arbiter"],
      },
    ]);
  });

  it("asks nothing of any of them once the cascade gives a timeout", () => {
    expect(
      actionTimeoutRules(contextOf(nodes, edges, { actions: { timeout: seconds(30) } })),
    ).toEqual([]);
  });

  it("names a timeout that is no duration with the component, as its own value, whatever the cascade says", () => {
    const own = (timeout: unknown) =>
      actionTimeoutRules(
        contextOf([node("bad-action", ComponentKind.Action, { timeout })], [], {
          actions: { timeout: seconds(30) },
        }),
      ).map(({ code, message, nodes: named }) => ({ code, message, named }));
    expect(own(0)).toEqual([
      {
        code: "limits.timeout-invalid",
        message: "bad-action: timeout is 0 ms, not above 0 — give it with units: seconds(30)",
        named: ["bad-action"],
      },
    ]);
    expect(own("x")).toEqual([
      {
        code: "limits.timeout-invalid",
        message: "bad-action: timeout is x, not a duration — give it with units: seconds(30)",
        named: ["bad-action"],
      },
    ]);
    expect(own(Number.NaN)[0]?.message).toBe(
      "bad-action: timeout is NaN, not a duration — give it with units: seconds(30)",
    );
    expect(own(seconds(1))).toEqual([]);
  });

  it("names an arbiter's own timeout that is no duration, by the arbiter", () => {
    const found = actionTimeoutRules(
      contextOf([], [launching(OwnArbiter)], { actions: { timeout: seconds(30) } }),
    );
    expect(found.map(({ message, nodes: named }) => ({ message, named }))).toEqual([
      {
        message: "own-arbiter: timeout is 0 ms, not above 0 — give it with units: seconds(30)",
        named: ["own-arbiter"],
      },
    ]);
  });

  it("names the cascade's own value that is no duration first, under the workflow", () => {
    const found = actionTimeoutRules(
      contextOf([node("load-action", ComponentKind.Action, {})], [], { actions: { timeout: 0 } }),
    );
    expect(found.map(({ code, message, nodes: named }) => ({ code, message, named }))).toEqual([
      {
        code: "limits.timeout-invalid",
        message: "defaults.actions.timeout is 0 ms, not above 0 — give it with units: seconds(30)",
        named: ["w-workflow"],
      },
    ]);
  });
});

@Judge({ name: "code-judge", output: PlainTextDto, timeout: 0 as never })
class BadOwnJudge {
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
class NotAComponent {
  assign(): string[] {
    return [];
  }
}

describe("the bounded code outside the flow", () => {
  it("names an own timeout that is no duration with the component, and the cascade's own value with no node", () => {
    const own = codeTimeoutViolations([BadOwnJudge], seconds(30));
    expect(own.map(({ code, message, nodes }) => ({ code, message, nodes }))).toEqual([
      {
        code: "limits.timeout-invalid",
        message: "code-judge: timeout is 0 ms, not above 0 — give it with units: seconds(30)",
        nodes: ["code-judge"],
      },
    ]);
    const cascade = codeTimeoutViolations([PlainJudge], 0);
    expect(cascade.map(({ code, message, nodes }) => ({ code, message, nodes }))).toEqual([
      {
        code: "limits.timeout-invalid",
        message: "defaults.actions.timeout is 0 ms, not above 0 — give it with units: seconds(30)",
        nodes: [],
      },
    ]);
  });

  it("lists the cascade's own value first, before what is asked of the components", () => {
    const found = codeTimeoutViolations([PlainJudge, BadOwnJudge], Number.NaN);
    expect(found.map(({ code }) => code)).toEqual([
      "limits.timeout-invalid",
      "limits.timeout-invalid",
    ]);
    expect(found[0]?.message).toBe(
      "defaults.actions.timeout is NaN, not a duration — give it with units: seconds(30)",
    );
  });

  it("asks nothing of a class that is no bounded code", () => {
    expect(codeTimeoutViolations([NotAComponent], undefined)).toEqual([]);
  });
});
