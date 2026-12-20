/**
 * #1571 AC3 (ADR-0043, channel 1): `agboss check --against` accounts for a node that may rest at an ask for a missing
 * required input — the answer was validated as the old build's field DTO, so the new build must still read the field and
 * as a DTO that accepts what the old one did.
 */
import { describe, expect, it } from "vitest";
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
