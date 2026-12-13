import { asFixture } from "../helpers/as-fixture.js";
import type { ResumeLaunch } from "../../src/resume/resume-snapshot.js";
import { describe, expect, it } from "vitest";
import { restingProblems } from "../../src/resume/resume-relation.js";
import {
  SNAPSHOT_FORMAT_VERSION,
  type ResumeAgentLoop,
  type ResumeNode,
  type ResumeSnapshot,
  type WorkflowResumeContract,
} from "../../src/resume/resume-snapshot.js";

/** #1465: channels 2 to 6 over two hand-built snapshots of `a → b → c`, the execution resting at `b`. */

const node = (over: Partial<ResumeNode> = {}): ResumeNode => ({
  kind: "step",
  reads: [],
  scopes: [],
  ...over,
});

const flow = (over: Partial<WorkflowResumeContract> = {}): WorkflowResumeContract => ({
  starts: ["a"],
  nodes: { a: node(), b: node(), c: node() },
  edges: [
    { from: "a", to: "b", kind: "next", writes: [] },
    { from: "b", to: "c", kind: "next", writes: [] },
  ],
  schemas: {},
  launches: [],
  errorHandlers: [],
  contexts: { tenant: {}, execution: {} },
  limits: { maxSteps: 10 },
  piiHandedDown: "",
  fileProcessors: {},
  ...over,
});

function lines(
  old: Partial<WorkflowResumeContract>,
  next: Partial<WorkflowResumeContract>,
  at = "b",
): string[] {
  const snapshot = (contract: WorkflowResumeContract): ResumeSnapshot => ({
    snapshotFormatVersion: SNAPSHOT_FORMAT_VERSION,
    application: "shop",
    workflows: { w: contract },
  });
  return restingProblems(snapshot(flow(old)), snapshot(flow(next)), {
    workflow: "w",
    node: at,
  }).map((one) => `${one.code} ${one.node}: ${one.message}`);
}

const object = (required: string[], properties: Record<string, unknown>) => ({
  type: "object",
  required,
  properties,
});
const text = { type: "string" };
const number = { type: "number" };

const loop = (over: Partial<ResumeAgentLoop> = {}): ResumeAgentLoop => ({
  tools: {},
  answerTools: [],
  maxModelCalls: 5,
  maxToolCalls: 5,
  ...over,
});
const withNode = (at: string, one: ResumeNode) => ({
  nodes: { a: node(), b: node(), c: node(), [at]: one },
});

describe("channel 2: the agent loop", () => {
  const agent = (over: Partial<ResumeAgentLoop> = {}) =>
    withNode("b", node({ kind: "agent", agent: loop(over) }));

  it("an agent that is none now, a tool that is gone or changed, an answer variant that is gone", () => {
    const old = agent({
      tools: { send: object(["to"], { to: text }), ping: object([], {}) },
      answerTools: ["Reply", "Other"],
    });

    expect(lines(old, withNode("b", node({ kind: "agent" })))).toEqual([
      "resume.incompatible-agent-loop b: b is no agent now",
    ]);
    expect(lines(old, old)).toEqual([]);
    expect(
      lines(old, agent({ tools: { send: object(["to"], { to: text }) }, answerTools: ["Reply"] })),
    ).toEqual([
      "resume.incompatible-agent-loop b: tool ping is gone, a call of it may be in flight",
      "resume.incompatible-agent-loop b: answer variant Other is gone",
    ]);
    expect(
      lines(
        old,
        agent({
          tools: { send: object(["to"], { to: number }), ping: object([], {}) },
          answerTools: ["Reply", "Other"],
        }),
      )[0],
    ).toMatch(/^resume\.incompatible-agent-loop b: tool send: /);
    // an old node that was no agent has no loop in flight: only the new ceilings are news
    expect(
      lines(withNode("b", node({ kind: "agent" })), agent()).filter((line) =>
        line.includes("agent-loop"),
      ),
    ).toEqual([]);
  });
});

describe("channel 3: the contexts", () => {
  it("name the level and the reason", () => {
    const tenant = (type: unknown) => ({
      contexts: { tenant: object(["t"], { t: type }), execution: object(["e"], { e: text }) },
    });
    const both = (type: unknown) => ({
      contexts: { tenant: object(["t"], { t: type }), execution: object(["e"], { e: type }) },
    });

    expect(lines(tenant(text), tenant(text))).toEqual([]);
    expect(lines(tenant(text), tenant(number))).toEqual([
      expect.stringMatching(/^resume\.incompatible-context b: the tenant context: /),
    ]);
    expect(lines(both(text), both(number)).map((line) => line.slice(0, 50))).toEqual([
      "resume.incompatible-context b: the tenant context:",
      "resume.incompatible-context b: the execution conte",
    ]);
  });
});

describe("channel 4: open launches", () => {
  const launch = (over = {}) => ({
    launcher: "a",
    targets: ["b", "c"],
    isPerItem: false,
    ...over,
  });
  const opened = (one: object) => ({ launches: [asFixture<ResumeLaunch>(one)] });

  it("is open at a branch and after it, closed past a join, and says what changed", () => {
    const base = opened(launch());

    expect(lines(base, base)).toEqual([]);
    expect(lines(base, { launches: [] })).toEqual([
      "resume.incompatible-launch b: launch of a: is gone",
    ]);
    expect(lines(base, opened(launch({ launcher: "z" })))).toHaveLength(1);
    expect(lines(base, opened(launch({ targets: ["c", "b"] })))).toEqual([
      "resume.incompatible-launch b: launch of a: its branches are c, b now; a ticket indexes b, c",
    ]);
    expect(lines(base, opened(launch({ isPerItem: true })))).toEqual([
      "resume.incompatible-launch b: launch of a: a launch over items is a launch over targets now, or the reverse",
    ]);
    expect(lines(base, opened(launch({ quorum: "2" })))).toEqual([
      "resume.incompatible-launch b: launch of a: its quorum changed",
    ]);
    expect(lines(base, opened(launch({ arbiter: "judge" })))).toEqual([
      "resume.incompatible-launch b: launch of a: its arbiter is judge now, was none",
    ]);
    expect(lines(opened(launch({ arbiter: "judge" })), base)).toEqual([
      "resume.incompatible-launch b: launch of a: its arbiter is none now, was judge",
    ]);
    // c is after the branches: open there too
    expect(lines(base, { launches: [] }, "c")).toHaveLength(1);
    // a node that no branch reaches is no place of an open launch
    expect(lines(opened(launch({ targets: ["c"] })), { launches: [] }, "b")).toEqual([]);
  });

  it("a branch's way over a join or join-error edge is not an open launch", () => {
    for (const kind of ["join", "join-error"]) {
      const old = {
        launches: [asFixture<ResumeLaunch>(launch({ targets: ["b"] }))],
        edges: [
          { from: "a", to: "b", kind: "next", writes: [] },
          { from: "b", to: "c", kind, writes: [] },
        ],
      };

      expect(lines(old, { ...old, launches: [] }, "c")).toEqual([]);
      expect(lines(old, { ...old, launches: [] }, "b")).toHaveLength(1);
    }
  });
});

describe("channel 5: routing, side paths, the child's finish", () => {
  const handler = { at: "a", error: "Oops", by: "b", kind: "error" };

  it("an .onError the node is on that is gone or changed", () => {
    const old = { errorHandlers: [handler] };

    expect(lines(old, old)).toEqual([]);
    expect(lines(old, { errorHandlers: [] })).toEqual([
      "resume.incompatible-routing b: the .onError(Oops) of a to b is gone or changed",
    ]);
    expect(lines(old, { errorHandlers: [{ ...handler, error: "Other" }] })).toHaveLength(1);
    // not on that path: the handler's own side path does not reach the node
    expect(lines({ errorHandlers: [{ ...handler, by: "c" }] }, { errorHandlers: [] }, "b")).toEqual(
      [],
    );
  });

  it("a route of a router that is gone", () => {
    const routed = (routes: string[]) => withNode("b", node({ kind: "router", routes }));

    expect(lines(routed(["c", "d"]), routed(["c", "d"]))).toEqual([]);
    expect(lines(routed(["c", "d"]), routed(["c"]))).toEqual([
      "resume.incompatible-routing b: route d of b is gone",
    ]);
    expect(lines(routed(["c"]), withNode("b", node({ kind: "router" })))).toEqual([
      "resume.incompatible-routing b: route c of b is gone",
    ]);
    expect(lines(withNode("b", node({ kind: "router" })), routed(["c"]))).toEqual([]);
  });

  it("the finish of a child workflow", () => {
    const child = (workflow: string, outputs: string[]) =>
      withNode("b", node({ kind: "workflow", child: { workflow, outputs } }));

    expect(lines(child("k", ["X"]), child("k", ["X"]))).toEqual([]);
    expect(lines(child("k", ["X"]), child("k", ["Y", "Z"]))).toEqual([
      "resume.incompatible-routing b: the child workflow k gives Y, Z now, the execution waits for X",
    ]);
    expect(lines(child("k", ["X"]), child("other", ["X"]))).toHaveLength(1);
    expect(lines(child("k", ["X"]), withNode("b", node({ kind: "workflow" })))).toEqual([
      "resume.incompatible-routing b: the child workflow k gives nothing now, the execution waits for X",
    ]);
    expect(lines(withNode("b", node({ kind: "workflow" })), child("k", ["X"]))).toEqual([]);
  });
});

describe("channel 6: PII policies and ceilings", () => {
  it("what the workflow hands down, and the policy at the model of a node after the resting point", () => {
    expect(lines({ piiHandedDown: "x" }, { piiHandedDown: "y" })).toEqual([
      "resume.pii-policy-changed b: the PII policies the workflow hands down to its children changed",
    ]);
    const policy = (at: string, piiFingerprint: string | undefined) =>
      withNode(at, node(piiFingerprint === undefined ? {} : { piiFingerprint }));

    expect(lines(policy("c", "p"), policy("c", "p"))).toEqual([]);
    expect(lines(policy("c", "p"), policy("c", "q"))).toEqual([
      "resume.pii-policy-changed b: c: the PII policies at its model changed",
    ]);
    expect(lines(policy("c", "p"), policy("c", undefined))).toHaveLength(1);
    expect(lines(policy("c", undefined), policy("c", "p"))).toHaveLength(1);
    // before the resting point: not reached from it
    expect(lines(policy("a", "p"), policy("a", "q"))).toEqual([]);
    // a node the old build did not have is no policy changed
    const added = { ...policy("c", "q"), nodes: { ...policy("c", "q").nodes } };
    expect(lines({ nodes: { a: node(), b: node() } }, added)).toEqual([]);
  });

  it("the ceilings of the workflow: tightened or newly set, never loosened", () => {
    expect(lines({ limits: { maxSteps: 10 } }, { limits: { maxSteps: 10 } })).toEqual([]);
    expect(lines({ limits: { maxSteps: 10 } }, { limits: { maxSteps: 20 } })).toEqual([]);
    expect(lines({ limits: { maxSteps: 10 } }, { limits: { maxSteps: 3 } })).toEqual([
      "resume.tightened-limit b: maxSteps is 3 now, was 10",
    ]);
    expect(lines({ limits: { maxSteps: 10 } }, { limits: { maxSteps: 10, maxDepth: 2 } })).toEqual([
      "resume.tightened-limit b: maxDepth is 2 now, was unbounded",
    ]);
    expect(lines({ limits: { maxSteps: 10, maxDepth: 2 } }, { limits: { maxSteps: 10 } })).toEqual(
      [],
    );
  });

  it("the ceilings of a node after the resting point", () => {
    const at = (over: Partial<ResumeNode>, where = "c") => withNode(where, node(over));
    const calls = (maxModelCalls: number, maxToolCalls: number) =>
      node({ kind: "agent", agent: loop({ maxModelCalls, maxToolCalls }) });

    expect(lines(at({ maxVisits: 5 }), at({ maxVisits: 5 }))).toEqual([]);
    expect(lines(at({ maxVisits: 5 }), at({ maxVisits: 1 }))).toEqual([
      "resume.tightened-limit b: c: maxVisits is 1 now, was 5",
    ]);
    expect(lines(at({}), at({ maxVisits: 1 }))).toEqual([
      "resume.tightened-limit b: c: maxVisits is 1 now, was unbounded",
    ]);
    expect(lines(at({ maxVisits: 1 }), at({ maxVisits: 5 }))).toEqual([]);
    expect(lines(at({ maxVisits: 1 }), at({ maxVisits: 1 }, "a"))).toEqual([]);
    expect(lines(withNode("c", calls(5, 5)), withNode("c", calls(2, 5)))).toEqual([
      "resume.tightened-limit b: c: maxModelCalls is 2 now, was 5",
    ]);
    expect(lines(withNode("c", calls(5, 5)), withNode("c", calls(5, 2)))).toEqual([
      "resume.tightened-limit b: c: maxToolCalls is 2 now, was 5",
    ]);
    // the resting node itself counts too; a node before it does not
    expect(lines(at({ maxVisits: 5 }, "b"), at({ maxVisits: 1 }, "b"))).toHaveLength(1);
    expect(lines(at({ maxVisits: 5 }, "a"), at({ maxVisits: 1 }, "a"))).toEqual([]);
    // a node the new build dropped from its nodes is no ceiling
    expect(lines(at({ maxVisits: 5 }), { nodes: { a: node(), b: node() } })).toEqual([]);
  });

  it("#1525: adding or tightening a loop policy on an agent at or after the resting point", () => {
    type Policy = NonNullable<ResumeAgentLoop["loopPolicy"]>;
    const policy = (over: Partial<Policy> = {}): Policy => ({
      identicalCalls: { remindAt: 2, failAt: 3 },
      consecutiveErrors: { failAt: 4 },
      windowSize: 5,
      ignoreTools: ["poll"],
      ...over,
    });
    const agent = (loopPolicy?: Policy, where = "c") =>
      withNode(
        where,
        node({ kind: "agent", agent: loop(loopPolicy === undefined ? {} : { loopPolicy }) }),
      );

    expect(lines(agent(policy()), agent(policy()))).toEqual([]);
    expect(lines(agent(), agent(policy()))).toEqual([
      "resume.tightened-limit b: c: loopPolicy.identicalCalls.failAt is 3 now, was unbounded",
      "resume.tightened-limit b: c: loopPolicy.identicalCalls.remindAt is 2 now, was unbounded",
      "resume.tightened-limit b: c: loopPolicy.consecutiveErrors.failAt is 4 now, was unbounded",
    ]);
    // dropping or loosening it is no problem
    expect(lines(agent(policy()), agent())).toEqual([]);
    expect(
      lines(
        agent(policy()),
        agent(
          policy({
            identicalCalls: { failAt: 4 },
            consecutiveErrors: { remindAt: 3, failAt: 5 },
            windowSize: 4,
            ignoreTools: ["poll", "ping"],
          }),
        ),
      ),
    ).toEqual([
      "resume.tightened-limit b: c: loopPolicy.consecutiveErrors.remindAt is 3 now, was unbounded",
    ]);
    expect(
      lines(
        agent(policy()),
        agent(
          policy({
            identicalCalls: { remindAt: 2, failAt: 2 },
            windowSize: 6,
            ignoreTools: [],
          }),
        ),
      ),
    ).toEqual([
      "resume.tightened-limit b: c: loopPolicy.identicalCalls.failAt is 2 now, was 3",
      "resume.tightened-limit b: c: loopPolicy.windowSize is 6 now, was 5",
      "resume.tightened-limit b: c: loopPolicy counts poll now, it ignored it",
    ]);
    // the resting node counts, a node before it does not
    expect(lines(agent(undefined, "b"), agent(policy(), "b"))).toHaveLength(3);
    expect(lines(agent(undefined, "a"), agent(policy(), "a"))).toEqual([]);
    expect(lines(agent(policy({ windowSize: 1 }), "a"), agent(policy(), "a"))).toEqual([]);
  });
});
