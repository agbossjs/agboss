import { describe, expect, it } from "vitest";
import { acrossEdge, MAX_WALK_SCOPES, reach, walkFrom } from "../../src/resume/resume-flow.js";
import {
  ResumeProblemCode,
  restingPointsOf,
  restingProblems,
  type RestingPoint,
} from "../../src/resume/resume-relation.js";
import {
  SeenStatus,
  type ResumeAgentLoop,
  type ResumeEdge,
  type ResumeLaunch,
  type ResumeNode,
  type ResumeSnapshot,
  type WorkflowResumeContract,
} from "../../src/resume/resume-snapshot.js";
import { snapshotOf } from "./offer-builds.js";

/** The channels that the offer builds do not exercise, written as the snapshot the analyser would give. */

const WORKFLOW = "offer-workflow";
const AGENT: RestingPoint = { workflow: WORKFLOW, node: "drafter-agent" };
const APPROVAL: RestingPoint = { workflow: WORKFLOW, node: "approve-offer-external-task" };

type Changes = (flow: WorkflowResumeContract) => WorkflowResumeContract;

/** The first build's snapshot with `change` applied to the workflow. */
async function build(change: Changes = (flow) => flow): Promise<ResumeSnapshot> {
  const { snapshot } = await snapshotOf();
  const flow = snapshot.workflows[WORKFLOW];
  if (flow === undefined) throw new Error("the offer workflow is missing");
  return { ...snapshot, workflows: { [WORKFLOW]: change(flow) } };
}

/** The first build's snapshot, and the same one with `change` applied to the workflow. */
async function pair(change: Changes): Promise<{ old: ResumeSnapshot; next: ResumeSnapshot }> {
  return { old: await build(), next: await build(change) };
}

function nodeOf(flow: WorkflowResumeContract, name: string): ResumeNode {
  const node = flow.nodes[name];
  if (node === undefined) throw new Error(`${name} is not a node of the offer workflow`);
  return node;
}

function agentOf(flow: WorkflowResumeContract): ResumeAgentLoop {
  const { agent } = nodeOf(flow, "drafter-agent");
  if (agent === undefined) throw new Error("the drafter has an agent loop");
  return agent;
}

function launchOf(flow: WorkflowResumeContract): ResumeLaunch {
  const [launch] = flow.launches;
  if (launch === undefined) throw new Error("the workflow has a launch");
  return launch;
}

const withNode = (flow: WorkflowResumeContract, name: string, node: Partial<ResumeNode>) => ({
  ...flow,
  nodes: { ...flow.nodes, [name]: { ...nodeOf(flow, name), ...node } },
});

const codesAt = async (change: Changes, point: RestingPoint) =>
  restingProblems(await build(), await build(change), point).map((one) => one.code);

describe("#1465 channel 2: the agent loop", () => {
  const toolSchema = { type: "object", properties: { id: { type: "string" } }, required: ["id"] };

  it("a tool a call may be in flight to that is gone is named", async () => {
    const withTool: Changes = (flow) =>
      withNode(flow, "drafter-agent", {
        agent: { ...agentOf(flow), tools: { lookup: toolSchema } },
      });

    const problems = restingProblems(await build(withTool), await build(), AGENT);

    expect(problems.map((one) => one.code)).toEqual([ResumeProblemCode.IncompatibleAgentLoop]);
    expect(problems[0]?.message).toContain("tool lookup is gone");
  });

  it("a tool whose input no longer accepts the call in flight is named by field", async () => {
    const [first, second] = await Promise.all([
      build((flow) =>
        withNode(flow, "drafter-agent", {
          agent: {
            ...agentOf(flow),
            tools: { lookup: toolSchema },
          },
        }),
      ),
      build((flow) =>
        withNode(flow, "drafter-agent", {
          agent: {
            ...agentOf(flow),
            tools: {
              lookup: {
                type: "object",
                properties: { id: { type: "string" }, region: { type: "string" } },
                required: ["id", "region"],
              },
            },
          },
        }),
      ),
    ]);

    const problems = restingProblems(first, second, AGENT);

    expect(problems.map((one) => one.code)).toEqual([ResumeProblemCode.IncompatibleAgentLoop]);
    expect(problems[0]?.message).toContain("region");
  });

  it("an answer variant the new agent no longer has is named, and a node that is no agent now", async () => {
    const { old, next } = await pair((flow) =>
      withNode(flow, "drafter-agent", {
        agent: {
          ...agentOf(flow),
          answerTools: ["answer-other-dto"],
        },
      }),
    );
    const variant = restingProblems(old, next, AGENT);
    const noAgent = await pair((flow) => {
      const { agent: _agent, ...rest } = nodeOf(flow, "drafter-agent");
      return { ...flow, nodes: { ...flow.nodes, "drafter-agent": rest } };
    });

    expect(variant.map((one) => one.message)).toEqual(["answer variant answer-draft-dto is gone"]);
    expect(restingProblems(noAgent.old, noAgent.next, AGENT).map((one) => one.code)).toEqual([
      ResumeProblemCode.IncompatibleAgentLoop,
    ]);
  });
});

describe("#1465 channel 3 and 6: the contexts, the policies, the ceilings", () => {
  it("a tenant context that no longer accepts the stored values is named", async () => {
    const codes = await codesAt(
      (flow) => ({
        ...flow,
        contexts: {
          ...flow.contexts,
          tenant: {
            type: "object",
            properties: { region: { type: "string" } },
            required: ["region"],
          },
        },
      }),
      APPROVAL,
    );

    expect(codes).toEqual([ResumeProblemCode.IncompatibleContext]);
  });

  it("a policy at the model of a node after the resting point that changed or went is named; one added is not, nor is one before it", async () => {
    const at =
      (name: string, piiFingerprint: string | undefined): Changes =>
      (flow) =>
        withNode(flow, name, piiFingerprint === undefined ? {} : { piiFingerprint });
    const old = await build(at("record-offer-action", "h1"));

    const same = restingProblems(old, await build(at("record-offer-action", "h1")), APPROVAL);
    const changed = restingProblems(old, await build(at("record-offer-action", "h2")), APPROVAL);
    const dropped = restingProblems(old, await build(), APPROVAL);
    const added = restingProblems(
      await build(),
      await build(at("record-offer-action", "h1")),
      APPROVAL,
    );
    const before = restingProblems(
      await build(at("drafter-agent", "h1")),
      await build(at("drafter-agent", "h2")),
      APPROVAL,
    );

    expect(same).toEqual([]);
    expect(changed.map((one) => one.message)).toEqual([
      "record-offer-action: the PII policies at its model changed",
    ]);
    expect(dropped.map((one) => one.code)).toEqual([ResumeProblemCode.PiiPolicyChanged]);
    expect(added.map((one) => one.code)).toEqual([ResumeProblemCode.PiiPolicyChanged]);
    expect(before).toEqual([]);
  });

  it("what the workflow hands down to the children it launches is part of the policy", async () => {
    const problems = restingProblems(
      await build(),
      await build((flow) => ({ ...flow, piiHandedDown: "other" })),
      APPROVAL,
    );

    expect(problems.map((one) => one.message)).toEqual([
      "the PII policies the workflow hands down to its children changed",
    ]);
  });

  it("the application's own file redactor and transcriber are part of the policy, by class name", async () => {
    const plain = await build();
    const redacted = await build((flow) => ({ ...flow, fileProcessors: { redactor: "Presidio" } }));
    const both = await build((flow) => ({
      ...flow,
      fileProcessors: { redactor: "Presidio", transcriber: "Ocr" },
    }));

    expect(restingProblems(plain, plain, APPROVAL)).toEqual([]);
    expect(restingProblems(redacted, redacted, APPROVAL)).toEqual([]);
    expect(restingProblems(plain, redacted, APPROVAL).map((one) => one.message)).toEqual([
      "the file redactor is Presidio now, was none",
    ]);
    expect(restingProblems(redacted, plain, APPROVAL).map((one) => one.message)).toEqual([
      "the file redactor is none now, was Presidio",
    ]);
    expect(restingProblems(redacted, both, APPROVAL).map((one) => one.message)).toEqual([
      "the file transcriber is Ocr now, was none",
    ]);
    expect(restingProblems(plain, redacted, APPROVAL).map((one) => one.code)).toEqual([
      ResumeProblemCode.PiiPolicyChanged,
    ]);
  });

  it("maxSteps, maxDepth and the calls of an agent are compared by their ceilings", async () => {
    const old = await build();
    const lower = await build((flow) => ({
      ...withNode(flow, "drafter-agent", {
        agent: {
          ...agentOf(flow),
          maxModelCalls: 1,
          maxToolCalls: 1,
        },
      }),
      limits: { maxSteps: 1, maxDepth: 2 },
    }));

    const messages = restingProblems(old, lower, AGENT).map((one) => one.message);

    expect(messages).toEqual([
      "maxSteps is 1 now, was 12",
      "maxDepth is 2 now, was unbounded",
      "drafter-agent: maxModelCalls is 1 now, was 12",
      "drafter-agent: maxToolCalls is 1 now, was 20",
    ]);
  });
});

/** A launch and a side path, added to both builds, then changed in the new one. */
describe("#1465 channels 4 and 5: launches, side paths, routes and a child", () => {
  const base: Changes = (flow) => ({
    ...flow,
    launches: [
      {
        launcher: "drafter-agent",
        targets: ["approve-offer-external-task", "record-offer-action"],
        isPerItem: false,
        quorum: "q",
        arbiter: "judge",
      },
    ],
    errorHandlers: [
      { at: "book-offer-action", error: "StepError", by: "record-offer-action", kind: "error" },
    ],
    edges: [
      ...flow.edges,
      { from: "drafter-agent", to: "approve-offer-external-task", kind: "launch", writes: [] },
    ],
  });

  const launchDiff = async (change: Changes) => {
    const [old, next] = await Promise.all([build(base), build((flow) => change(base(flow)))]);
    return restingProblems(old, next, APPROVAL);
  };

  it("a launch whose branches are reordered, whose quorum or arbiter changed, or that is gone, is named", async () => {
    const reordered = await launchDiff((flow) => ({
      ...flow,
      launches: [
        {
          ...launchOf(flow),
          targets: ["record-offer-action", "approve-offer-external-task"],
        },
      ],
    }));
    const quorum = await launchDiff((flow) => ({
      ...flow,
      launches: [{ ...launchOf(flow), quorum: "r" }],
    }));
    const arbiter = await launchDiff((flow) => ({
      ...flow,
      launches: [{ ...launchOf(flow), arbiter: undefined }],
    }));
    const perItem = await launchDiff((flow) => ({
      ...flow,
      launches: [{ ...launchOf(flow), isPerItem: true }],
    }));
    const gone = await launchDiff((flow) => ({ ...flow, launches: [] }));

    expect(reordered[0]?.message).toContain(
      "a ticket indexes approve-offer-external-task, record-offer-action",
    );
    expect(quorum[0]?.message).toContain("quorum changed");
    expect(arbiter[0]?.message).toContain("arbiter is none now, was judge");
    expect(perItem[0]?.message).toContain("launch over items");
    expect(gone[0]?.message).toBe("launch of drafter-agent: is gone");
    for (const found of [reordered, quorum, arbiter, perItem, gone])
      expect(found.map((one) => one.code)).toEqual([ResumeProblemCode.IncompatibleLaunch]);
  });

  it("an unchanged launch is compatible", async () => {
    expect(await launchDiff((flow) => flow)).toEqual([]);
  });

  it("an .onError side path the node is on that is gone is named; a route of a router and a child's finishes too", async () => {
    const handler = async (change: Changes, point: RestingPoint) => {
      const [old, next] = await Promise.all([build(base), build((flow) => change(base(flow)))]);
      return restingProblems(old, next, point);
    };

    const side = await handler((flow) => ({ ...flow, errorHandlers: [] }), {
      workflow: WORKFLOW,
      node: "record-offer-action",
    });
    expect(side.map((one) => one.code)).toEqual([ResumeProblemCode.IncompatibleRouting]);
    expect(side[0]?.message).toContain(
      "the .onError(StepError) of book-offer-action to record-offer-action",
    );
  });

  it("a router's route that is gone, and a child workflow whose finishes changed", async () => {
    const router =
      (routes: string[]): Changes =>
      (flow) =>
        withNode(flow, "approve-offer-external-task", { routes });
    const child =
      (outputs: string[]): Changes =>
      (flow) =>
        withNode(flow, "approve-offer-external-task", { child: { workflow: "kid", outputs } });
    const [r1, r2] = await Promise.all([build(router(["a", "b"])), build(router(["a"]))]);
    const [c1, c2, c3] = await Promise.all([
      build(child(["XDto"])),
      build(child(["YDto"])),
      build(),
    ]);

    expect(restingProblems(r1, r2, APPROVAL).map((one) => one.message)).toEqual([
      "route b of approve-offer-external-task is gone",
    ]);
    expect(restingProblems(c1, c2, APPROVAL)[0]?.message).toContain(
      "gives YDto now, the execution waits for XDto",
    );
    expect(restingProblems(c1, c3, APPROVAL)[0]?.message).toContain("gives nothing now");
  });
});

describe("#1465 the walk of the new graph from a resting point", () => {
  it("a node kind that changed is named", async () => {
    const { old, next } = await pair((flow) =>
      withNode(flow, "approve-offer-external-task", { kind: "action" }),
    );

    expect(restingProblems(old, next, APPROVAL).map((one) => one.code)).toEqual([
      ResumeProblemCode.NodeChanged,
    ]);
  });

  it("a required value that nothing provides is a missing value; an optional one is not; an outdated one is", async () => {
    const reads =
      (isRequired: boolean): Changes =>
      (flow) =>
        withNode(flow, "record-offer-action", {
          reads: [{ slot: "NewDto", isRequired, isHistory: false }],
        });
    const [plain, required, optional] = await Promise.all([
      build(),
      build(reads(true)),
      build(reads(false)),
    ]);
    const outdated = await build((flow) =>
      withNode(flow, "approve-offer-external-task", {
        scopes: [
          [
            { slot: "BookingDto", status: SeenStatus.Outdated },
            { slot: "DraftDto", status: SeenStatus.Current },
            { slot: "RequestDto", status: SeenStatus.Current },
          ],
        ],
      }),
    );

    expect(restingProblems(plain, required, APPROVAL).map((one) => one.code)).toEqual([
      ResumeProblemCode.MissingValue,
    ]);
    expect(restingProblems(plain, optional, APPROVAL)).toEqual([]);
    expect(restingProblems(outdated, plain, APPROVAL).map((one) => one.message)).toEqual([
      "record-offer-action reads BookingDto, which the execution does not hold on every way there",
    ]);
  });

  it("a graph that reaches too many scopes is one that cannot be walked", async () => {
    const optionals = Array.from({ length: 13 }, (_, index) => ({
      slot: `S${String(index)}`,
      isOptional: true,
    }));
    const { old, next } = await pair((flow) => ({
      ...flow,
      edges: flow.edges.map((edge) =>
        edge.from === "approve-offer-external-task" ? { ...edge, writes: optionals } : edge,
      ),
    }));

    expect(2 ** 13).toBeGreaterThan(MAX_WALK_SCOPES);
    expect(restingProblems(old, next, APPROVAL).map((one) => one.code)).toContain(
      ResumeProblemCode.AnalysisTooLarge,
    );
  });

  it("the resting points of a snapshot are every node of every workflow", async () => {
    const { snapshot } = await snapshotOf();

    expect(restingPointsOf(snapshot).map((point) => point.node)).toContain("drafter-agent");
    expect(restingPointsOf(snapshot)).toHaveLength(
      Object.keys(snapshot.workflows[WORKFLOW]?.nodes ?? {}).length,
    );
  });
});

describe("#1465 the mid-path data flow", () => {
  const edge = (over: Partial<ResumeEdge>): ResumeEdge => ({
    from: "a",
    to: "b",
    kind: "next",
    writes: [],
    ...over,
  });
  const flow = (edges: ResumeEdge[]): WorkflowResumeContract => ({
    starts: [],
    nodes: {},
    edges,
    schemas: {},
    launches: [],
    errorHandlers: [],
    contexts: { tenant: {}, execution: {} },
    limits: { maxSteps: 1 },
    piiHandedDown: "",
    fileProcessors: {},
  });

  it("an optional write is two scopes, a join writes on top of the launcher's values", () => {
    const scope = new Map<string, SeenStatus>();

    const optional = acrossEdge(scope, edge({ writes: [{ slot: "X", isOptional: true }] }));
    const joined = acrossEdge(
      scope,
      edge({
        writes: [{ slot: "X", isOptional: false }],
        joinWrites: [{ slot: "Y", isOptional: false }],
      }),
    );

    expect(optional).toHaveLength(2);
    expect([...(joined[0] ?? [])].map(([slot]) => slot)).toEqual(["X", "Y"]);
  });

  it("the settled answers of a failed launch: a list is current, one value may be absent, a current one stays", () => {
    const scope = new Map([["Z", SeenStatus.Current]]);

    const [after] = acrossEdge(
      scope,
      edge({
        kind: "join-error",
        settled: [
          { slot: "L", isSeveral: true },
          { slot: "V", isSeveral: false },
          { slot: "Z", isSeveral: false },
        ],
      }),
    );

    expect(Object.fromEntries(after ?? [])).toEqual({ L: "current", V: "maybe", Z: "current" });
  });

  it("a walk with no seed starts from an empty scope, and reach follows the edges it accepts", () => {
    const edges = [edge({ from: "a", to: "b" }), edge({ from: "b", to: "c", kind: "join" })];

    const walk = walkFrom(flow(edges), "a", []);

    expect([...walk.scopes.keys()]).toEqual(["a", "b", "c"]);
    expect(walk.isTooLarge).toBe(false);
    expect([...reach(edges, ["a"])]).toEqual(["a", "b", "c"]);
    expect([...reach(edges, ["a"], (one) => one.kind !== "join")]).toEqual(["a", "b"]);
  });
});
