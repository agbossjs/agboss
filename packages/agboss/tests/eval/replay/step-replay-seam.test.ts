/**
 * #863, decision 142: the seam's own rules in the runtime — which nodes are asked, how a branch's quorum group is named, what the
 * digest of everything a step read is made of, and when the run's hook is asked at all (never without a hook or a frame).
 */
import { describe, expect, it } from "vitest";
import type { RunnableConfig } from "../../../src/langchain-adapter/index.js";
import { asFixture } from "../../helpers/as-fixture.js";
import { declarationOf } from "../../../src/flow/decorators/declaration.js";
import type { FrameSpec } from "../../../src/flow/context/frame.js";
import { runInFrame } from "../../../src/flow/context/frame.js";
import type { RuntimeGraph, RuntimeNode } from "../../../src/flow/runtime/graph-model.js";
import type { RuntimeLaunch } from "../../../src/flow/runtime/launch/runtime-launch.js";
import type { NodeOutcome, NodeRunner } from "../../../src/flow/runtime/node-runner.js";
import { ComponentKind } from "../../../src/flow/runtime/records.js";
import type { ExecutionStateType } from "../../../src/flow/runtime/state.js";
import {
  isReplayableNode,
  quorumGroupOf,
  replayedRunner,
  stepInputDigestOf,
  stepReplayOf,
  type StepReplay,
  type StepReplayAt,
} from "../../../src/flow/runtime/step-replay.js";
import { HelpDeskRouter } from "../../flow/fixtures/launch.fixture.js";
import { ParallelPanelRouter } from "../../flow/fixtures/in-parallel.fixture.js";

const hook: StepReplay = { run: (_at, live) => live() };

describe("the run's hook: configurable.agbossStepReplay", () => {
  it("is the hook there, and nothing for anything else", () => {
    expect(stepReplayOf({ configurable: { agbossStepReplay: hook } })).toBe(hook);
    expect(stepReplayOf(undefined)).toBeUndefined();
    expect(stepReplayOf({})).toBeUndefined();
    expect(stepReplayOf({ configurable: {} })).toBeUndefined();
    for (const wrong of [null, "hook", 3, {}, { run: "no" }, { run: null }])
      expect(stepReplayOf({ configurable: { agbossStepReplay: wrong } })).toBeUndefined();
  });
});

describe("the nodes that are asked: isReplayableNode", () => {
  const declared = (cls: new () => object) => {
    const declaration = declarationOf(cls);
    if (declaration === undefined) throw new Error("not a component");
    return declaration;
  };

  it("an agent and a router a model decides are; a router code decides and every node that costs nothing are not", () => {
    const declaration = declared(HelpDeskRouter);
    const node = (kind: ComponentKind, decl = declaration) =>
      asFixture<RuntimeNode>({ kind, declaration: decl });

    expect(isReplayableNode(node(ComponentKind.Agent))).toBe(true);
    expect(isReplayableNode(node(ComponentKind.Router))).toBe(true);
    expect(isReplayableNode(node(ComponentKind.Router, declared(ParallelPanelRouter)))).toBe(false);
    for (const kind of [
      ComponentKind.WorkflowStart,
      ComponentKind.WorkflowFinish,
      ComponentKind.Action,
      ComponentKind.Workflow,
      ComponentKind.ExternalTask,
    ])
      expect(isReplayableNode(node(kind)), kind).toBe(false);
  });
});

describe("the quorum group of a branch", () => {
  const launch = (over: object) => asFixture<RuntimeLaunch>({ groups: [], ...over });

  it("is none for a visit of the main path and for a launch without a quorum", () => {
    expect(quorumGroupOf(undefined, "a")).toBeNull();
    expect(quorumGroupOf(launch({}), "a")).toBeNull();
  });

  it("is the quorum for a plain one", () => {
    expect(quorumGroupOf(launch({ quorum: { min: 2 } }), "a")).toBe("quorum");
  });

  it("is the positions of the `.onGroup(…)`s that list the node, in the order they are listed", () => {
    const groups = [{ targets: ["a", "b"] }, { targets: ["c"] }, { targets: ["b", "a"] }];

    expect(quorumGroupOf(launch({ groups, quorum: { min: 1 } }), "a")).toBe("group:0,2");
    expect(quorumGroupOf(launch({ groups }), "c")).toBe("group:1");
    expect(quorumGroupOf(launch({ groups }), "z")).toBe("group:");
  });
});

/** A state with only what a step's digest reads. */
const stateOf = (over: Record<string, unknown> = {}): ExecutionStateType =>
  asFixture<ExecutionStateType>({
    history: [],
    memory: {},
    fileTranscripts: {},
    piiTokens: {},
    scope: {},
    contexts: { tenant: { tenantId: "t" }, execution: {} },
    launch: null,
    ...over,
  });

const nodeOf = (over: Record<string, unknown> = {}): RuntimeNode =>
  asFixture<RuntimeNode>({ id: "n", kind: ComponentKind.Agent, fields: [], ...over });

const executionOf = (over: Record<string, unknown> = {}) => ({
  workflow: { name: "w" },
  signal: new AbortController().signal,
  ...over,
});

const frameOf = (execution = executionOf(), step: Record<string, unknown> = {}): FrameSpec =>
  asFixture<FrameSpec>({
    execution,
    step: { nodeId: "n", visitNumber: 1, copyNumber: 1, ...step },
  });

const graphOf = (over: Record<string, unknown> = {}): RuntimeGraph =>
  asFixture<RuntimeGraph>({ branchNodes: new Set<string>(), launches: [], ...over });

const digestOf = (state = stateOf(), frame = frameOf(), node = nodeOf()) =>
  stepInputDigestOf({ graph: graphOf(), node, frame }, state);

describe("the digest of everything a step read: stepInputDigestOf", () => {
  it("is a sha-256, the same for the same read", () => {
    expect(digestOf()).toMatch(/^[0-9a-f]{64}$/u);
    expect(digestOf()).toBe(digestOf());
  });

  it("is another for every part of what the step reads", () => {
    const changed: [string, string | null][] = [
      ["node", digestOf(stateOf(), frameOf(), nodeOf({ id: "m" }))],
      [
        "memory",
        digestOf(
          stateOf({
            memory: { n: { turns: 1, summaries: ["s"] } },
            history: [{ start: "s", finish: "f" }],
          }),
        ),
      ],
      ["summaries", digestOf(stateOf({ memory: { n: { turns: 0, summaries: ["s"] } } }))],
      ["files", digestOf(stateOf({ fileTranscripts: { f: "text" } }))],
      ["pii", digestOf(stateOf({ piiTokens: { "<a:123456>": "Ann" } }))],
      ["tenant", digestOf(stateOf({ contexts: { tenant: { tenantId: "u" }, execution: {} } }))],
      [
        "execution",
        digestOf(stateOf({ contexts: { tenant: { tenantId: "t" }, execution: { userId: "x" } } })),
      ],
      ["workflow", digestOf(stateOf(), frameOf(executionOf({ workflow: { name: "v" } })))],
      ["item of the execution", digestOf(stateOf(), frameOf(executionOf({ itemIndex: 2 })))],
    ];

    const same = digestOf();
    for (const [part, digest] of changed) {
      expect(digest, part).toMatch(/^[0-9a-f]{64}$/u);
      expect(digest, part).not.toBe(same);
    }
    expect(new Set(changed.map(([, digest]) => digest)).size).toBe(changed.length);
  });

  it("a child's place is the line of executions from the root: the item and the step that launched each", () => {
    const parent = (nodeId: string, visitNumber: number) => ({
      execution: executionOf({ workflow: { name: "root" } }),
      step: { nodeId, visitNumber },
    });
    const childOf = (launching: ReturnType<typeof parent> | undefined, itemIndex?: number) =>
      digestOf(
        stateOf(),
        frameOf(
          executionOf({
            workflow: { name: "child" },
            ...(launching === undefined ? {} : { parent: launching }),
            ...(itemIndex === undefined ? {} : { itemIndex }),
          }),
        ),
      );

    const digests = [
      childOf(parent("review", 1)),
      childOf(parent("review", 2)),
      childOf(parent("other", 1)),
      childOf(parent("review", 1), 0),
      childOf(parent("review", 1), 1),
      childOf(parent("review", 1), 2),
      childOf(undefined),
    ];

    expect(new Set(digests).size).toBe(digests.length);
    expect(childOf(parent("review", 1))).toBe(childOf(parent("review", 1)));
  });

  it("is none for a read JSON cannot write (a cycle, a bigint); any other failure is not hidden", () => {
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;

    expect(digestOf(stateOf({ fileTranscripts: cycle }))).toBeNull();
    expect(digestOf(stateOf({ piiTokens: { t: 1n } }))).toBeNull();
    const failing = stateOf();
    Object.defineProperty(failing, "memory", {
      get: () => {
        throw new RangeError("not JSON's");
      },
    });
    expect(() => digestOf(failing)).toThrow(RangeError);
  });
});

describe("the runner of a visit: replayedRunner", () => {
  const outcome: NodeOutcome = { read: [] };
  const runner: NodeRunner = () => Promise.resolve(outcome);

  const run = async (
    wrapped: NodeRunner,
    over: {
      config?: RunnableConfig | undefined;
      frame?: FrameSpec | undefined;
      state?: ExecutionStateType;
    },
  ): Promise<NodeOutcome> => {
    const state = over.state ?? stateOf();
    return over.frame === undefined
      ? wrapped(state, over.config)
      : runInFrame(over.frame, () => wrapped(state, over.config));
  };

  const asked = () => {
    const seen: StepReplayAt[] = [];
    const spy: StepReplay = {
      run: (at, live) => {
        seen.push(at);
        return live().then((result) => ({ ...result, isReplayed: true }));
      },
    };
    return { seen, config: { configurable: { agbossStepReplay: spy } } };
  };

  it("a node that costs nothing keeps its runner as it is: no wrapper at all", () => {
    for (const kind of [
      ComponentKind.Action,
      ComponentKind.WorkflowStart,
      ComponentKind.WorkflowFinish,
    ])
      expect(replayedRunner(runner, { graph: graphOf(), node: nodeOf({ kind }) }), kind).toBe(
        runner,
      );
  });

  it("without a hook, or outside a frame, the runner runs as it is and nothing is asked", async () => {
    const wrapped = replayedRunner(runner, { graph: graphOf(), node: nodeOf() });
    const { seen, config } = asked();

    expect(await run(wrapped, { frame: frameOf() })).toBe(outcome);
    expect(await run(wrapped, { frame: frameOf(), config: { configurable: {} } })).toBe(outcome);
    expect(await run(wrapped, { config })).toBe(outcome);
    expect(seen).toEqual([]);
  });

  it("with a hook and a frame the hook is asked first, with the step's place and what it read, and may run the runner", async () => {
    const wrapped = replayedRunner(runner, { graph: graphOf(), node: nodeOf() });
    const { seen, config } = asked();

    const result = await run(wrapped, {
      config,
      frame: frameOf(executionOf(), { nodeId: "n#2", visitNumber: 3, copyNumber: 2 }),
    });

    expect(result).toEqual({ read: [], isReplayed: true });
    expect(seen).toEqual([
      {
        node: "n",
        nodeId: "n#2",
        visitNumber: 3,
        copyNumber: 2,
        itemIndex: null,
        quorumGroup: null,
        stepInputDigest: expect.stringMatching(/^[0-9a-f]{64}$/u) as unknown,
      },
    ]);
  });

  it("a per-item step says its item", async () => {
    const wrapped = replayedRunner(runner, { graph: graphOf(), node: nodeOf() });
    const { seen, config } = asked();

    await run(wrapped, { config, frame: frameOf(executionOf(), { itemIndex: 3 }) });

    expect(seen[0]?.itemIndex).toBe(3);
  });

  it("a step that read what has no digest is asked with none, and the hook decides", async () => {
    const wrapped = replayedRunner(runner, { graph: graphOf(), node: nodeOf() });
    const { seen, config } = asked();
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;

    await run(wrapped, {
      config,
      frame: frameOf(),
      state: stateOf({ fileTranscripts: cycle }),
    });

    expect(seen[0]?.stepInputDigest).toBeNull();
  });

  describe("a branch of a launch", () => {
    const quorum = { key: "panel", groups: [{ targets: ["n"] }], quorum: { min: 1 } };
    const other = { key: "other", groups: [], quorum: undefined };
    const branchGraph = (names: string[]) =>
      graphOf({ branchNodes: new Set(names), launches: [other, quorum] });

    it("takes the quorum group of the launch in flight, not of another", async () => {
      const wrapped = replayedRunner(runner, { graph: branchGraph(["n"]), node: nodeOf() });
      const { seen, config } = asked();

      await run(wrapped, {
        config,
        frame: frameOf(),
        state: stateOf({ launch: { key: "panel" } }),
      });
      await run(wrapped, {
        config,
        frame: frameOf(),
        state: stateOf({ launch: { key: "other" } }),
      });

      expect(seen.map((at) => at.quorumGroup)).toEqual(["group:0", null]);
    });

    it("has none without a launch in flight, and a node of the main path has none whatever the state says", async () => {
      const { seen, config } = asked();
      const branch = replayedRunner(runner, { graph: branchGraph(["n"]), node: nodeOf() });
      const main = replayedRunner(runner, { graph: branchGraph([]), node: nodeOf() });

      await run(branch, { config, frame: frameOf(), state: stateOf({ launch: null }) });
      await run(main, { config, frame: frameOf(), state: stateOf({ launch: { key: "panel" } }) });

      expect(seen.map((at) => at.quorumGroup)).toEqual([null, null]);
    });
  });
});
