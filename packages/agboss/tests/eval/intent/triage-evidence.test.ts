/** The `eval-triage` evidence of an intent change (#1558): a person's answers inside the signed surface, and every older file as it was. */
import { stringify } from "yaml";
import { describe, expect, it } from "vitest";
import {
  intentSurfaceOf,
  intentTextOf,
  parseIntentChange,
  type IntentChange,
} from "../../../src/eval/intent/index.js";
import { AttributionSchema } from "../../../src/eval/run/read-report-attribution.js";
import { itemIdOf, surfaceOf, SurfaceKind } from "../../../src/trust/surface.js";

const MINE = `id: order-8
workflow: lookup-workflow
statement: customers now get order 8
scope:
  cohorts: [region:eu]
evidence:
  - mineRunId: mine-1
    clusterId: lookup/route
    executionIds: [e1, e2]
    summary: 5 corrections
`;
const TRIAGE = {
  kind: "eval-triage",
  runId: "refunds@2026-12-13T00:00:00.000Z",
  clusterId: "c-1a2b3c",
  caseIds: ["case:refunds/w1", "case:refunds/w2"],
  answers: { ruleChanged: "yes", cohorts: ["region:eu"], newBehaviourWanted: "yes" },
  summary: "2 approved case(s) of refunds sorted by a person as an intended change (eval triage)",
};
const textWith = (evidence: unknown): string =>
  stringify({
    id: "refund-30",
    workflow: "refund-workflow",
    statement: "refunds are 30 days",
    scope: { cohorts: ["region:eu"] },
    evidence,
  });
const read = (text: string, id = "refund-30", workflow = "refund-workflow") =>
  parseIntentChange(text, { workflow, id });

describe("a mine-traces file without a kind", () => {
  it("parses as it did and hashes as the object a person wrote, kind-less", () => {
    const parsed = read(MINE, "order-8", "lookup-workflow");
    expect(parsed.ok).toBe(true);
    const intent = parsed.ok ? parsed.intent : (undefined as never);
    expect(intent.evidence).toEqual([
      {
        mineRunId: "mine-1",
        clusterId: "lookup/route",
        executionIds: ["e1", "e2"],
        summary: "5 corrections",
      },
    ]);
    expect(Object.keys(intent.evidence?.[0] ?? {})).not.toContain("kind");
    expect(intentSurfaceOf(intent).hash).toBe(
      surfaceOf(SurfaceKind.IntentChange, itemIdOf.intentChange("lookup-workflow", "order-8"), {
        workflow: "lookup-workflow",
        statement: "customers now get order 8",
        scope: { cohorts: ["region:eu"] },
        evidence: [
          {
            mineRunId: "mine-1",
            clusterId: "lookup/route",
            executionIds: ["e1", "e2"],
            summary: "5 corrections",
          },
        ],
        supersedes: undefined,
      }).hash,
    );
    expect(read(intentTextOf(intent), "order-8", "lookup-workflow")).toEqual(parsed);
  });

  it("accepts the kind when it is written", () => {
    expect(
      read(
        MINE.replace("  - mineRunId", "  - kind: mine-traces\n    mineRunId"),
        "order-8",
        "lookup-workflow",
      ).ok,
    ).toBe(true);
  });
});

describe("eval-triage evidence", () => {
  it("is read, kept next to mine-traces evidence, and is part of the signed surface", () => {
    const parsed = read(textWith([TRIAGE]));
    expect(parsed.ok && parsed.intent.evidence).toEqual([TRIAGE]);
    const mixed = read(
      textWith([{ mineRunId: "m", clusterId: "c", executionIds: ["e"], summary: "s" }, TRIAGE]),
    );
    expect(mixed.ok && mixed.intent.evidence?.map((one) => one.kind ?? "mine-traces")).toEqual([
      "mine-traces",
      "eval-triage",
    ]);
    const base = parsed.ok ? parsed.intent : (undefined as never);
    const edited: IntentChange = {
      ...base,
      evidence: [{ ...TRIAGE, caseIds: ["case:refunds/w1"] } as never],
    };
    expect(intentSurfaceOf(edited).hash).not.toBe(intentSurfaceOf(base).hash);
    expect(read(intentTextOf(base))).toEqual(parsed);
  });

  it.each([
    ["an answer that is not yes", { ...TRIAGE, answers: { ...TRIAGE.answers, ruleChanged: "no" } }],
    [
      "a new behaviour that is not yes",
      { ...TRIAGE, answers: { ...TRIAGE.answers, newBehaviourWanted: "not-sure" } },
    ],
    ["no case", { ...TRIAGE, caseIds: [] }],
    ["no cohort", { ...TRIAGE, answers: { ...TRIAGE.answers, cohorts: [] } }],
    ["a cohort that is no cohort", { ...TRIAGE, answers: { ...TRIAGE.answers, cohorts: ["eu"] } }],
    ["a key it does not know", { ...TRIAGE, text: "raw" }],
    ["a missing run", { ...TRIAGE, runId: undefined }],
    ["a summary too long", { ...TRIAGE, summary: "x".repeat(501) }],
    ["another kind", { ...TRIAGE, kind: "other" }],
  ])("refuses %s", (_, evidence) => {
    const parsed = read(textWith([evidence]));
    expect(parsed.ok).toBe(false);
    expect(parsed.ok ? "" : parsed.reason).toContain("evidence");
  });

  it("is seen by a report that carries it in intentDriftSuspected", () => {
    const attribution = {
      kind: "RegressionDetected",
      intentDriftSuspected: { intentChangeIds: ["intent-change:w/x"], evidence: [TRIAGE] },
    };
    expect(AttributionSchema.safeParse(attribution).success).toBe(true);
    expect(
      AttributionSchema.safeParse({
        ...attribution,
        intentDriftSuspected: {
          intentChangeIds: [],
          evidence: [{ kind: "eval-triage", runId: "r" }],
        },
      }).success,
    ).toBe(false);
  });
});
