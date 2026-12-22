/**
 * #1571 AC3 (ADR-0043, channel 1): `agboss check --against` accounts for a node that may rest at an ask for a missing
 * required input — the answer was validated as the old build's field DTO, so the new build must still read the field and
 * as a DTO that accepts what the old one did.
 */
import { describe, expect, it } from "vitest";
import { describeApplicationData } from "../../src/describe/index.js";
import { resumeSnapshotOf } from "../../src/resume/resume-contracts.js";
import { HoldReason } from "../../src/infrastructure/execution-hold.js";
import { Application } from "../../src/index.js";
import { minutes } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { sqliteTestStorage } from "../infrastructure/sqlite/fixtures/sqlite-test-storage.js";
import {
  AskE2eApplication,
  AskE2eWorkflow,
  AskOpsChannel,
} from "../app/fixtures/missing-input-ask.fixture.js";
import { SpinApplication } from "../graph/agent-loop/fixtures/loop-policy.fixture.js";
import { ResumeProblemCode, restingProblems } from "../../src/resume/resume-relation.js";
import { SeenStatus } from "../../src/resume/resume-snapshot.js";
import type {
  ResumeNode,
  ResumeSnapshot,
  WorkflowResumeContract,
} from "../../src/resume/resume-snapshot.js";

const schema = (required: readonly string[], properties: readonly string[]) => ({
  type: "object",
  required: [...required],
  properties: Object.fromEntries(properties.map((name) => [name, { type: "string" }])),
});

const node = (extra: Partial<ResumeNode>): ResumeNode => ({
  kind: "action",
  reads: [{ slot: "AmountDto", isRequired: true, isHistory: false }],
  scopes: [[{ slot: "AmountDto", status: SeenStatus.Current }]],
  ...extra,
});

const snapshot = (nodeOf: ResumeNode, dto: ReturnType<typeof schema>): ResumeSnapshot => ({
  snapshotFormatVersion: 2,
  application: "ask-application",
  workflows: {
    "ask-workflow": {
      starts: ["start"],
      nodes: { "pay-action": nodeOf },
      edges: [],
      schemas: { AmountDto: dto },
      launches: [],
      errorHandlers: [],
      contexts: { tenant: {}, execution: {} },
      limits: { maxSteps: 10 },
      piiHandedDown: "x",
      fileProcessors: {},
    },
  },
});

const point = { workflow: "ask-workflow", node: "pay-action" };
const codes = (old: ResumeSnapshot, next: ResumeSnapshot) =>
  restingProblems(old, next, point).map((one) => one.code);

describe("#1571 AC3: a node that may rest at an ask for a missing input", () => {
  const old = snapshot(node({ askMissingInput: true }), schema(["amount"], ["amount"]));

  it("a build that reads the same field as the same DTO is compatible", () => {
    expect(
      codes(old, snapshot(node({ askMissingInput: true }), schema(["amount"], ["amount"]))),
    ).toEqual([]);
  });

  it("a build that no longer reads the asked field is an incompatible answer", () => {
    const next = snapshot(
      node({ askMissingInput: true, reads: [] }),
      schema(["amount"], ["amount"]),
    );

    const found = restingProblems(old, next, point);

    expect(found.map((one) => one.code)).toContain(ResumeProblemCode.IncompatibleAnswer);
    expect(found.map((one) => one.message).join(" ")).toContain("no longer reads it");
  });

  it("a build whose DTO no longer takes what the old one did is an incompatible answer", () => {
    const next = snapshot(
      node({ askMissingInput: true }),
      schema(["amount", "currency"], ["amount", "currency"]),
    );

    expect(codes(old, next)).toContain(ResumeProblemCode.IncompatibleAnswer);
  });

  it("a node of a build that asks nobody is not checked this way", () => {
    const plain = snapshot(node({}), schema(["amount"], ["amount"]));
    const next = snapshot(node({ reads: [] }), schema(["amount"], ["amount"]));

    expect(restingProblems(plain, next, point).map((one) => one.code)).not.toContain(
      ResumeProblemCode.IncompatibleAnswer,
    );
  });
});

describe("#1571 AC3: the contract a build writes for a node that may rest at an ask", () => {
  @Application({
    name: "ask-off-application",
    version: "1.0.0",
    storage: sqliteTestStorage({ keyed: false }),
    workflows: [AskE2eWorkflow],
    providers: [AskOpsChannel],
    budgets: TEST_BUDGETS,
    holdPolicy: {
      [HoldReason.RequiredInputMissing]: {
        ask: { channel: AskOpsChannel, enabled: false, timeout: minutes(30) },
      },
    },
  })
  class AskOffApplication {}

  const nodesOf = async (application: new () => unknown, workflow: string) => {
    const data = await describeApplicationData(application);
    return resumeSnapshotOf(data.application.name, data.workflows).workflows[workflow]?.nodes ?? {};
  };

  it("every node of a workflow whose ask is on says so", async () => {
    const nodes = Object.values(await nodesOf(AskE2eApplication, "ask-e2e-workflow"));

    expect(nodes.length).toBeGreaterThan(3);
    for (const one of nodes) expect(one.askMissingInput).toBe(true);
  });

  it("a workflow whose ask is off, or that has none, says nothing of it", async () => {
    for (const nodes of [
      await nodesOf(AskOffApplication, "ask-e2e-workflow"),
      await nodesOf(SpinApplication, "lenient-workflow"),
    ]) {
      expect(Object.keys(nodes).length).toBeGreaterThan(0);
      for (const one of Object.values(nodes)) expect(one).not.toHaveProperty("askMissingInput");
    }
  });
});

describe("#1571 AC3: what the check tells of an ask that may be open", () => {
  const old = snapshot(node({ askMissingInput: true }), schema(["amount"], ["amount"]));

  it("only a required read is held: an optional one the new build drops is no problem", () => {
    const optional = node({
      askMissingInput: true,
      reads: [{ slot: "AmountDto", isRequired: false, isHistory: false }],
    });
    const next = snapshot(
      node({ askMissingInput: true, reads: [] }),
      schema(["amount"], ["amount"]),
    );

    expect(codes(snapshot(optional, schema(["amount"], ["amount"])), next)).toEqual([]);
  });

  it("the new build reads another slot, not the asked one: it no longer reads it", () => {
    const next = snapshot(
      node({
        askMissingInput: true,
        reads: [{ slot: "NoteDto", isRequired: true, isHistory: false }],
      }),
      schema(["amount"], ["amount"]),
    );

    const found = restingProblems(old, next, point);

    expect(found.map((one) => one.message).join(" ")).toContain(
      "the ask for AmountDto may be open, and pay-action no longer reads it",
    );
  });

  it("a DTO that no longer accepts the old answer names the slot's ask in the problem", () => {
    const next = snapshot(
      node({ askMissingInput: true }),
      schema(["amount", "currency"], ["amount", "currency"]),
    );

    const messages = restingProblems(old, next, point).map((one) => one.message);

    expect(messages.some((message) => message.includes("the ask for AmountDto: "))).toBe(true);
    expect(messages.join(" ")).not.toContain("the ask for AmountDto: undefined");
  });
});
