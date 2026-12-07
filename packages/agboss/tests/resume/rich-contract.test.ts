import { asFixture } from "../helpers/as-fixture.js";
import { describe, expect, it } from "vitest";
import { versionOf } from "../../src/turns/index.js";
import { richParts, richSnapshot } from "./rich-build.js";
import { SNAPSHOT_FORMAT_VERSION } from "../../src/resume/resume-snapshot.js";

/** #1465: the contract a build writes of every part of a workflow, read from a build that uses them all. */

const HASH = /^[0-9a-f]{64}$/;
const lookup = {
  type: "object",
  properties: { term: { type: "string", description: "what to look up" } },
  required: ["term"],
};

async function contracts() {
  const snapshot = await richSnapshot();
  const rich = snapshot.workflows["rich-workflow"];
  if (rich === undefined) throw new Error("no rich-workflow in the snapshot");
  return { snapshot, rich, nodes: rich.nodes };
}

describe("the contract of a workflow: its nodes", () => {
  it("the snapshot is sorted by workflow name and carries the format", async () => {
    const { snapshot } = await contracts();

    expect(snapshot.snapshotFormatVersion).toBe(SNAPSHOT_FORMAT_VERSION);
    expect(snapshot.application).toBe("rich-application");
    expect(Object.keys(snapshot.workflows)).toEqual([
      "rich-child-workflow",
      "rich-split-workflow",
      "rich-workflow",
    ]);
  });

  it("an agent: its tools by name with the input schema, sorted; its answer variant and ceilings", async () => {
    const { nodes } = await contracts();
    const agent = nodes["rich-researcher-agent"];

    expect(agent?.agent).toEqual({
      tools: { "rich-hold-tool": lookup, "rich-lookup-tool": lookup },
      answerTools: ["answer-answer-dto"],
      maxModelCalls: 12,
      maxToolCalls: 20,
    });
    expect(Object.keys(agent?.agent?.tools ?? {})).toEqual(["rich-hold-tool", "rich-lookup-tool"]);
    expect(agent?.maxVisits).toBe(2);
    expect(agent?.piiFingerprint).toMatch(HASH);
    expect(nodes["rich-voter-agent"]?.agent?.tools).toEqual({});
    expect(nodes["rich-voter-agent"]).not.toHaveProperty("maxVisits");
    expect(nodes["rich-voter-agent"]).not.toHaveProperty("piiFingerprint");
  });

  it("a node that is no agent has no loop, no undo, no routes, no child, no answer", async () => {
    const { nodes } = await contracts();

    for (const name of ["rich-count-action", "rich-record-action", "rich-ask-workflow-start"]) {
      const node = nodes[name];
      expect(node).toBeDefined();
      for (const key of ["agent", "undo", "routes", "child", "answer", "maxVisits"])
        expect(node).not.toHaveProperty(key);
    }
  });

  it("an action with an undo: its compensator, its committer and the slots it reads", async () => {
    const { nodes } = await contracts();

    expect(nodes["rich-book-action"]?.undo).toEqual({
      compensator: "rich-cancel-action",
      committer: "rich-record-action",
      reads: ["AnswerDto", "BookingDto"],
    });
    expect(nodes["rich-record-action"]).not.toHaveProperty("undo");
  });

  it("an undo without a committer has none named", async () => {
    const { nodes } = await contracts();

    expect(nodes["rich-hold-action"]?.undo).toStrictEqual({
      compensator: "rich-release-action",
      reads: ["AnswerDto"],
    });
  });

  it("a child that answers with several DTOs: each once, by name", async () => {
    const { nodes } = await contracts();

    expect(nodes["rich-split-workflow"]?.child).toStrictEqual({
      workflow: "rich-split-workflow",
      outputs: ["AlphaDto", "ZetaDto"],
    });
  });

  it("an external task: the DTO of its answer", async () => {
    const { nodes } = await contracts();

    expect(nodes["rich-review-external-task"]?.answer).toStrictEqual(["AlphaDto"]);
    expect(nodes["rich-hold-action"]).not.toHaveProperty("answer");
  });

  it("a router: its routes, sorted, and its visit ceiling", async () => {
    const { nodes } = await contracts();
    const router = nodes["rich-gate-router"];

    expect(router?.routes).toEqual(["rich-refused-workflow-finish", "rich-researcher-agent"]);
    expect(router?.maxVisits).toBe(1);
    expect(nodes["rich-researcher-agent"]).not.toHaveProperty("routes");
  });

  it("a child workflow: its name and the answers its finishes give", async () => {
    const { nodes, snapshot } = await contracts();

    expect(nodes["rich-child-workflow"]?.child).toEqual({
      workflow: "rich-child-workflow",
      outputs: ["WorkflowFinishTextDto"],
    });
    expect(snapshot.workflows["rich-child-workflow"]?.nodes["rich-clerk-agent"]).not.toHaveProperty(
      "child",
    );
  });

  it("the reads of a node and the scope at its entry", async () => {
    const { nodes } = await contracts();

    expect(nodes["rich-count-action"]?.reads).toEqual([
      { slot: "list:AnswerDto", isRequired: true, isHistory: false },
    ]);
    expect(nodes["rich-text-workflow-finish"]?.scopes).toHaveLength(2);
    expect(nodes["rich-book-action"]?.scopes).toEqual([
      [
        { slot: "AnswerDto", status: "current" },
        { slot: "QuestionDto", status: "current" },
      ],
    ]);
  });
});

describe("the contract of a workflow: edges, launches, errors, contexts, limits, files", () => {
  it("every edge with what it writes; a join also its values; an error edge its class", async () => {
    const { rich } = await contracts();
    const edge = (from: string, to: string) =>
      rich.edges.find((one) => one.from === from && one.to === to);

    expect(edge("rich-vote-workflow-start", "rich-count-action")).toEqual({
      from: "rich-vote-workflow-start",
      to: "rich-count-action",
      kind: "join",
      writes: [{ slot: "QuestionDto", isOptional: false }],
      joinWrites: [{ slot: "list:AnswerDto", isOptional: false }],
    });
    expect(edge("rich-child-workflow", "rich-declined-workflow-finish")).toEqual({
      from: "rich-child-workflow",
      to: "rich-declined-workflow-finish",
      kind: "error",
      writes: [],
      error: "DeclinedError",
    });
    expect(edge("rich-book-action", "rich-record-action")).toEqual({
      from: "rich-book-action",
      to: "rich-record-action",
      kind: "next",
      writes: [{ slot: "BookingDto", isOptional: false }],
    });
    expect(rich.edges).toHaveLength(19);
    const hashes = rich.edges.map((one) => versionOf(one));
    expect(hashes).toEqual([...hashes].sort((left, right) => left.localeCompare(right)));
  });

  it("the starts, sorted; the launches with the quorum and the arbiter; the error handlers", async () => {
    const { rich } = await contracts();

    expect(rich.starts).toEqual([
      "rich-ask-workflow-start",
      "rich-call-workflow-start",
      "rich-hold-workflow-start",
      "rich-review-workflow-start",
      "rich-spread-workflow-start",
      "rich-vote-workflow-start",
    ]);
    expect(rich.launches).toEqual([
      {
        launcher: "rich-vote-workflow-start",
        targets: ["rich-voter-agent", "rich-voter-agent"],
        isPerItem: false,
        quorum: '{"kind":"count","max":2,"min":2}',
        arbiter: "rich-vote-arbiter",
      },
    ]);
    expect(rich.errorHandlers).toEqual([
      {
        at: "rich-child-workflow",
        error: "DeclinedError",
        by: "rich-declined-workflow-finish",
        kind: "error",
      },
    ]);
  });

  it("the contexts, the ceilings, the PII handed down and the application's file processors", async () => {
    const { rich } = await contracts();

    expect(rich.contexts).toEqual({
      tenant: { type: "object", properties: {} },
      execution: { type: "object", properties: {} },
    });
    expect(rich.limits).toEqual({ maxSteps: 24 });
    expect(rich.piiHandedDown).toMatch(HASH);
    expect(rich.fileProcessors).toEqual({ redactor: "OwnRedactor", transcriber: "OwnTranscriber" });
    expect(rich.schemas).toHaveProperty("AnswerDto");
  });
});

describe("the contract of a workflow read from facts that say less", () => {
  it("facts of no nodes: an agent has no loop, a router no routes", async () => {
    const { facts, contractOf } = await richParts();

    const { nodes } = contractOf({ ...facts, nodes: [] });

    expect(nodes["rich-researcher-agent"]).not.toHaveProperty("agent");
    expect(nodes["rich-gate-router"]).not.toHaveProperty("routes");
    expect(nodes["rich-gate-router"]?.maxVisits).toBe(1);
  });

  it("a tool with no schema in the facts is no tool of the loop", async () => {
    const { facts, contractOf } = await richParts();
    const { "rich-hold-tool": _gone, ...tools } = facts.schemas.tools;

    const agent = contractOf({ ...facts, schemas: { ...facts.schemas, tools } }).nodes[
      "rich-researcher-agent"
    ]?.agent;

    expect(Object.keys(agent?.tools ?? {})).toEqual(["rich-lookup-tool"]);
  });

  it("a launch without a quorum or an arbiter names neither; a launch over items says so", async () => {
    const { facts, contractOf } = await richParts();
    const launch = asFixture({ launcher: "l", targets: ["t"], isPerItem: true });

    expect(contractOf({ ...facts, launches: [launch] }).launches).toStrictEqual([
      { launcher: "l", targets: ["t"], isPerItem: true },
    ]);
  });

  it("a ceiling of depth is carried when the facts have one, and absent when they have none", async () => {
    const { facts, contractOf } = await richParts();

    expect(contractOf({ ...facts, limits: { ...facts.limits, maxDepth: 4 } }).limits).toStrictEqual(
      { maxSteps: 24, maxDepth: 4 },
    );
    expect(contractOf(facts).limits).toStrictEqual({ maxSteps: 24 });
  });
});
