/** #1449 — an intent change's file: what it must say, what its surface covers, who it covers, the draft mining writes. */
import { describe, expect, it } from "vitest";
import {
  intentCovers,
  intentDraftOf,
  intentItemIdOf,
  intentPathOf,
  intentSurfaceOf,
  intentTextOf,
  isInvariantCohort,
  parseIntentChange,
  scopeProblemsOf,
  type IntentChange,
} from "../../src/eval/intent/index.js";
import type { IntentChangeProposal } from "../../src/eval/mine/mine-types.js";
import { diffParts } from "../../src/trust/surface.js";

const WHERE = { workflow: "desk", id: "refunds" };
const TEXT = `id: refunds
workflow: desk
statement: refunds over 100 no longer need a manager
scope:
  cohorts: [region:eu, "tag:refund"]
  nodes: [desk-agent]
evidence:
  - mineRunId: mine-1
    clusterId: desk/route-a
    executionIds: [e1, e2]
    summary: 7 negative feedback
supersedes: refunds-old
`;

const read = (text: string, where = WHERE): IntentChange => {
  const parsed = parseIntentChange(text, where);
  if (!parsed.ok) throw new Error(parsed.reason);
  return parsed.intent;
};

describe("reading an intent change file", () => {
  it("reads the statement, the scope, the evidence and what it supersedes", () => {
    const intent = read(TEXT);
    expect(intent).toMatchObject({
      id: "refunds",
      workflow: "desk",
      scope: { cohorts: ["region:eu", "tag:refund"], nodes: ["desk-agent"] },
      supersedes: "refunds-old",
    });
    expect(intent.evidence?.[0]).toEqual({
      mineRunId: "mine-1",
      clusterId: "desk/route-a",
      executionIds: ["e1", "e2"],
      summary: "7 negative feedback",
    });
    expect(intentItemIdOf(intent)).toBe("intent-change:desk/refunds");
  });

  it("has no status field: a file that says it is approved is refused, like any key it does not know", () => {
    const parsed = parseIntentChange(`${TEXT}status: approved\n`, WHERE);
    expect(parsed.ok).toBe(false);
    expect(parsed.ok ? "" : parsed.reason).toContain("status");
  });

  it("refuses a file that is not YAML, has no statement or has a cohort that is no cohort id, and says what", () => {
    expect(parseIntentChange("a: [", WHERE).ok).toBe(false);
    expect(parseIntentChange(TEXT.replace(/statement:.*\n/u, ""), WHERE).ok).toBe(false);
    expect(parseIntentChange(TEXT.replace("region:eu", "not a cohort"), WHERE).ok).toBe(false);
  });

  it("the folder is the workflow and the file name is the id: a file that names another place is refused", () => {
    const parsed = parseIntentChange(TEXT, { workflow: "other", id: "refunds" });
    expect(parsed.ok ? "" : parsed.reason).toContain("the folder is the workflow");
    expect(parseIntentChange(TEXT, { workflow: "desk", id: "x" }).ok).toBe(false);
  });
});

describe("the surface of an intent change", () => {
  it("covers every word of the file: statement, scope, nodes, evidence and supersedes each move a part", () => {
    const base = read(TEXT);
    const moved = (change: Partial<IntentChange>): readonly string[] =>
      diffParts(intentSurfaceOf(base).parts, intentSurfaceOf({ ...base, ...change }).parts).changed;
    expect(moved({ statement: "other" })).toEqual(["statement"]);
    expect(moved({ scope: { cohorts: ["*"] } })).toEqual(["scope"]);
    expect(moved({ evidence: [] })).toEqual(["evidence"]);
    expect(moved({ supersedes: "x" })).toEqual(["supersedes"]);
    expect(intentSurfaceOf(base).itemId).toBe("intent-change:desk/refunds");
  });

  it("is the same for the same meaning written with other spacing or key order", () => {
    const reordered = TEXT.split("\n").slice(0, 4).join("\n");
    expect(reordered).toContain("workflow");
    const a = intentSurfaceOf(read(TEXT));
    const b = intentSurfaceOf(
      read(TEXT.replace("id: refunds\nworkflow: desk\n", "workflow: desk\nid: refunds\n")),
    );
    expect(b.hash).toBe(a.hash);
  });
});

describe("what an intent change covers", () => {
  it("names a cohort or the whole suite; an invariant case is covered by none", () => {
    const eu = read(TEXT);
    expect(intentCovers(eu, ["*", "region:eu"])).toBe(true);
    expect(intentCovers(eu, ["*", "region:us"])).toBe(false);
    // every case is in `*`: only an intent change for the whole suite names it
    expect(intentCovers(eu, ["*"])).toBe(false);
    expect(intentCovers({ ...eu, scope: { cohorts: ["*"] } }, ["*", "region:us"])).toBe(true);
    expect(intentCovers({ ...eu, scope: { cohorts: ["*"] } }, ["*", "invariant:true"])).toBe(false);
    expect(
      intentCovers({ ...eu, scope: { cohorts: ["tag:security"] } }, ["*", "tag:security"]),
    ).toBe(false);
  });

  it("an invariant cohort is invariant:true, a security or a tenancy rule, by tag or by dimension", () => {
    for (const one of [
      "invariant:true",
      "tag:invariant",
      "tag:Security",
      "security:x",
      "pii:email",
      "budget:b",
      "path-scope:p",
      "compensation:c",
      "tenancy:t",
    ])
      expect(isInvariantCohort(one), one).toBe(true);
    for (const one of ["*", "region:eu", "tag:refund", "tenant:acme", "plan:pro"])
      expect(isInvariantCohort(one), one).toBe(false);
  });

  it("a scope with no cohort or one that names an invariant is a problem", () => {
    const eu = read(TEXT);
    expect(scopeProblemsOf(eu)).toEqual([]);
    expect(scopeProblemsOf({ ...eu, scope: { cohorts: [] } })).toEqual([
      "its scope names no cohort",
    ]);
    expect(
      scopeProblemsOf({ ...eu, scope: { cohorts: ["invariant:true", "region:eu"] } }),
    ).toHaveLength(1);
  });
});

describe("the draft that mining proposes", () => {
  const proposal: IntentChangeProposal = {
    status: "draft",
    workflow: "desk",
    routeSignature: "route A/b",
    route: ["desk-agent", "refund-tool"],
    evidence: {
      negativeFeedback: 4,
      toolApprovalCorrections: 3,
      firstSeen: "2026-11-01T00:00:00.000Z",
      lastSeen: "2026-11-20T10:00:00.000Z",
      executionIds: ["e1", "e2"],
    },
  };

  it("names the route's nodes, leaves the cohorts and the statement for a person, and carries pseudonymized evidence only", () => {
    const draft = intentDraftOf(proposal, "mine-7");
    expect(draft).toMatchObject({
      id: "route-a-b-2026-11-20",
      workflow: "desk",
      scope: { cohorts: [], nodes: ["desk-agent", "refund-tool"] },
      evidence: [{ mineRunId: "mine-7", clusterId: "desk/route A/b", executionIds: ["e1", "e2"] }],
    });
    expect(draft.statement).toContain("TODO");
    expect(intentPathOf(draft)).toBe(
      "eval-suites/intent-changes/desk/route-a-b-2026-11-20.intent.yaml",
    );
  });

  it("is written as a file that reads back, is not signable until a person gives it a cohort, and never has a status", () => {
    const draft = intentDraftOf(proposal, "mine-7");
    const text = intentTextOf(draft);
    expect(text).not.toContain("status");
    const back = read(text, { workflow: "desk", id: draft.id });
    expect(back).toEqual(draft);
    expect(scopeProblemsOf(back)).toEqual(["its scope names no cohort"]);
  });
});
