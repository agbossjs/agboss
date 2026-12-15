/**
 * The bounds of an intent change's `eval-triage` evidence (#1558): each field at its last accepted size and one past it,
 * each refusal told on the field it is in, a piece of evidence that is no object refused rather than thrown on, and the
 * kinds the triage's plan and result say they are.
 */
import { stringify } from "yaml";
import { describe, expect, it } from "vitest";
import {
  parseIntentChange,
  TRIAGE_PLAN_KIND,
  TRIAGE_RESULT_KIND,
} from "../../../src/eval/intent/index.js";

const TRIAGE = {
  kind: "eval-triage",
  runId: "refunds@2026-12-13T00:00:00.000Z",
  clusterId: "c-1a2b3c",
  caseIds: ["case:refunds/w1"],
  answers: { ruleChanged: "yes", cohorts: ["region:eu"], newBehaviourWanted: "yes" },
  summary: "1 approved case of refunds sorted by a person as an intended change (eval triage)",
};

/** What the file that carries `evidence` reads as. */
const readWith = (evidence: unknown) =>
  parseIntentChange(
    stringify({
      id: "refund-30",
      workflow: "refund-workflow",
      statement: "refunds are 30 days",
      scope: { cohorts: ["region:eu"] },
      evidence: [evidence],
    }),
    { workflow: "refund-workflow", id: "refund-30" },
  );

const reasonOf = (evidence: unknown): string => {
  const parsed = readWith(evidence);
  return parsed.ok ? "(accepted)" : parsed.reason;
};

const cohorts = (count: number): string[] =>
  Array.from({ length: count }, (_, index) => `region:r${String(index)}`);
const caseIds = (count: number): string[] =>
  Array.from({ length: count }, (_, index) => `case:refunds/w${String(index)}`);

/** Evidence at its last accepted size: each a change of `TRIAGE`. */
const ACCEPTED: [string, Record<string, unknown>][] = [
  ["a run id of 1 character", { runId: "r" }],
  ["a run id of 200 characters", { runId: "r".repeat(200) }],
  ["a cluster id of 1 character", { clusterId: "c" }],
  ["a cluster id of 200 characters", { clusterId: "c".repeat(200) }],
  ["a case id of 1 character", { caseIds: ["c"] }],
  ["a case id of 300 characters", { caseIds: ["c".repeat(300)] }],
  ["500 case ids", { caseIds: caseIds(500) }],
  ["64 cohorts", { answers: { ...TRIAGE.answers, cohorts: cohorts(64) } }],
  ["the whole suite as its cohort", { answers: { ...TRIAGE.answers, cohorts: ["*"] } }],
  ["an empty summary", { summary: "" }],
  ["a summary of 500 characters", { summary: "s".repeat(500) }],
];

/** Evidence one past a bound, and the field its refusal is told on. */
const REFUSED: [string, Record<string, unknown>, string][] = [
  ["an empty run id", { runId: "" }, "evidence.0.runId "],
  ["a run id of 201 characters", { runId: "r".repeat(201) }, "evidence.0.runId "],
  ["an empty cluster id", { clusterId: "" }, "evidence.0.clusterId "],
  ["a cluster id of 201 characters", { clusterId: "c".repeat(201) }, "evidence.0.clusterId "],
  ["an empty case id", { caseIds: [""] }, "evidence.0.caseIds.0 "],
  ["a case id of 301 characters", { caseIds: ["c".repeat(301)] }, "evidence.0.caseIds.0 "],
  ["501 case ids", { caseIds: caseIds(501) }, "evidence.0.caseIds "],
  [
    "65 cohorts",
    { answers: { ...TRIAGE.answers, cohorts: cohorts(65) } },
    "evidence.0.answers.cohorts ",
  ],
  [
    "a rule that did not change",
    { answers: { ...TRIAGE.answers, ruleChanged: "" } },
    "evidence.0.answers.ruleChanged ",
  ],
  [
    "a new behaviour nobody wanted",
    { answers: { ...TRIAGE.answers, newBehaviourWanted: "" } },
    "evidence.0.answers.newBehaviourWanted ",
  ],
  ["a summary of 501 characters", { summary: "s".repeat(501) }, "evidence.0.summary "],
  ["an empty kind", { kind: "" }, "evidence.0.kind "],
];

describe("the bounds of eval-triage evidence", () => {
  it.each(ACCEPTED)("accepts %s", (_, change) => {
    const evidence = { ...TRIAGE, ...change };

    const parsed = readWith(evidence);

    expect(parsed.ok && parsed.intent.evidence).toEqual([evidence]);
  });

  it.each(REFUSED)("refuses %s, on its field", (_, change, field) => {
    const reason = reasonOf({ ...TRIAGE, ...change });

    expect(reason).toMatch(/^does not fit the intent change shape: /u);
    expect(reason).toContain(field);
  });

  it("refuses a mine-traces kind that carries a triage's fields: the kind picks the shape", () => {
    const reason = reasonOf({ ...TRIAGE, kind: "mine-traces" });

    expect(reason).toContain("evidence.0.mineRunId ");
    expect(reason).toContain("evidence.0 Unrecognized keys");
  });

  it.each([
    ["nothing", null],
    ["a number", 7],
    ["a text", "eval-triage"],
  ])("refuses a piece of evidence that is %s, without throwing", (_, evidence) => {
    const reason = reasonOf(evidence);

    expect(reason).toMatch(/^does not fit the intent change shape: evidence\.0 /u);
  });
});

describe("what a triage's plan and result say they are", () => {
  it("names each by its own kind: an agent reads a file by it", () => {
    expect(TRIAGE_PLAN_KIND).toBe("agboss.eval-triage-plan");
    expect(TRIAGE_RESULT_KIND).toBe("agboss.eval-triage-result");
  });
});
