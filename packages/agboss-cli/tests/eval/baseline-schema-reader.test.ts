/**
 * #864, #1467: the reader of a compact baseline fails closed on every field. A valid file is read as it is, and a file
 * with any one field broken — missing, of another type or out of range — is refused: a hand-edited or newer baseline
 * never reaches the gate half-read.
 */
import { describe, expect, it } from "vitest";
import type { CompactBaselineCase } from "../../src/eval/baseline-compact.js";
import { compactBaselineSchema } from "../../src/eval/baseline-schema.js";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import { baselineOf, caseOf, sectionOf } from "./baseline-fixtures.js";
import { ComponentKind } from "@agboss/core";
import type { EvalModelUse } from "@agboss/core/eval";

const nodes = {
  "desk-agent": {
    visits: 1,
    replayed: 0,
    usd: 0.5,
    tokens: 10,
    inputTokens: 6,
    outputTokens: 4,
    latencyMs: 20,
    retries: 0,
    judgeRetries: 0,
    assertions: { "tool-called": 1 },
  },
};

const modelUse = asFixture<EvalModelUse>({
  component: "desk-agent",
  kind: ComponentKind.Agent,
  model: "m",
  provider: "p",
});

const valid = (): Record<string, unknown> =>
  JSON.parse(
    JSON.stringify({
      ...baselineOf({
        full: {
          ...sectionOf([
            {
              ...caseOf("a"),
              nodes: asFixture<CompactBaselineCase["nodes"]>(nodes),
              branches: ["x"],
              isInvariant: true,
              stopReason: undefined,
            },
          ]),
          runtime: {
            coreVersion: "1",
            lockfileDigest: "l",
            projectPolicy: "p",
            applicationDigest: "d",
          },
          pendingRescore: true,
          profile: "ci",
          models: [modelUse],
          judges: [modelUse],
          waivers: [{ recordId: "r", expiresAt: "2031-01-01T00:00:00.000Z" }],
        },
        core: sectionOf([caseOf("a")]),
      }),
      target: { name: "desk-agent", kind: "agent" },
    }),
  ) as Record<string, unknown>;

const DELETE = Symbol("delete");

/** sets (or removes) the field a dotted path names in a parsed file */
function edit(file: unknown, path: string, value: unknown): void {
  const keys = path.split(".");
  const last = keys.pop() ?? "";
  const parent = keys.reduce<unknown>((node, key) => Reflect.get(Object(node), key), file);
  if (value === DELETE) Reflect.deleteProperty(Object(parent), last);
  else Reflect.set(Object(parent), last, value);
}

/** each edit turns one field of a valid file into one the reader must refuse */
const BROKEN: readonly (readonly [string, string, unknown])[] = [
  ["kind", "kind", "other"],
  ["schemaVersion", "schemaVersion", 0],
  ["suite", "suite", DELETE],
  ["application", "application", 1],
  ["target without a name", "target.name", DELETE],
  ["target name not text", "target.name", 5],
  ["target kind unknown", "target.kind", "tool"],
  ["target kind missing", "target.kind", DELETE],
  ["target not an object", "target", "desk"],
  ["target null", "target", null],
  ["surfaces", "sections.full.surfaces", { a: 1 }],
  ["surfaces missing", "sections.full.surfaces", DELETE],
  ["runtime coreVersion", "sections.full.runtime.coreVersion", 1],
  ["runtime lockfileDigest", "sections.full.runtime.lockfileDigest", 1],
  ["runtime projectPolicy", "sections.full.runtime.projectPolicy", 1],
  ["runtime applicationDigest", "sections.full.runtime.applicationDigest", 1],
  ["pendingRescore false", "sections.full.pendingRescore", false],
  ["workflow name", "sections.full.workflow.name", DELETE],
  ["workflow version", "sections.full.workflow.version", DELETE],
  ["start", "sections.full.start", DELETE],
  ["configHash", "sections.full.configHash", DELETE],
  ["runs zero", "sections.full.runs", 0],
  ["runs fraction", "sections.full.runs", 1.5],
  ["mode", "sections.full.mode", "x"],
  ["cascade", "sections.full.cascade", "x"],
  ["summary field", "sections.full.summary.judgeCalls", DELETE],
  ["summary negative", "sections.full.summary.cases", -1],
  ["summary fraction", "sections.full.summary.unstable", 0.5],
  ["spend executionUsd", "sections.full.spend.executionUsd", -1],
  ["spend judgeUsd", "sections.full.spend.judgeUsd", "x"],
  ["spend totalUsd", "sections.full.spend.totalUsd", DELETE],
  ["profile", "sections.full.profile", 1],
  ["models without a text", "sections.full.models.0.model", DELETE],
  ["models not an object", "sections.full.models", ["x"]],
  ["models null", "sections.full.models", [null]],
  ["models provider", "sections.full.models.0.provider", 1],
  ["models component", "sections.full.models.0.component", DELETE],
  ["models kind", "sections.full.models.0.kind", DELETE],
  ["judges without a text", "sections.full.judges.0.model", DELETE],
  ["anchor metrics", "sections.full.anchor.a", {}],
  ["anchor tokens", "sections.full.anchor.a.tokens", DELETE],
  ["anchor retryRate", "sections.full.anchor.a.retryRate", DELETE],
  ["anchor latency", "sections.full.anchor.a.latencyMs", "x"],
  ["waiver recordId", "sections.full.waivers.0.recordId", DELETE],
  ["waiver expiresAt", "sections.full.waivers.0.expiresAt", 1],
  ["case caseId", "sections.full.cases.0.caseId", DELETE],
  ["case caseHash", "sections.full.cases.0.caseHash", DELETE],
  ["case tier", "sections.full.cases.0.tier", "x"],
  ["case cohorts", "sections.full.cases.0.cohorts", [1]],
  ["case isInvariant", "sections.full.cases.0.isInvariant", "yes"],
  ["case planned", "sections.full.cases.0.planned", -1],
  ["case executed", "sections.full.cases.0.executed", DELETE],
  ["case passed", "sections.full.cases.0.passed", 0.5],
  ["case failed", "sections.full.cases.0.failed", DELETE],
  ["case skipped", "sections.full.cases.0.skipped", DELETE],
  ["case stopReason", "sections.full.cases.0.stopReason", "x"],
  ["case passAtK", "sections.full.cases.0.passAtK", "maybe"],
  ["case passHatK", "sections.full.cases.0.passHatK", DELETE],
  ["case flaky", "sections.full.cases.0.flaky", DELETE],
  ["case avgSpendUsd", "sections.full.cases.0.avgSpendUsd", DELETE],
  ["case metrics", "sections.full.cases.0.metrics", { usd: 1 }],
  ["case verdictSummary", "sections.full.cases.0.verdictSummary", DELETE],
  ["case branches", "sections.full.cases.0.branches", [1]],
  ["node visits", "sections.full.cases.0.nodes.desk-agent.visits", DELETE],
  ["node replayed", "sections.full.cases.0.nodes.desk-agent.replayed", DELETE],
  ["node usd negative", "sections.full.cases.0.nodes.desk-agent.usd", -1],
  ["node tokens", "sections.full.cases.0.nodes.desk-agent.tokens", DELETE],
  ["node inputTokens", "sections.full.cases.0.nodes.desk-agent.inputTokens", -1],
  ["node outputTokens", "sections.full.cases.0.nodes.desk-agent.outputTokens", -1],
  ["node latencyMs", "sections.full.cases.0.nodes.desk-agent.latencyMs", -1],
  ["node retries", "sections.full.cases.0.nodes.desk-agent.retries", -1],
  ["node judgeRetries", "sections.full.cases.0.nodes.desk-agent.judgeRetries", -1],
  ["node assertions", "sections.full.cases.0.nodes.desk-agent.assertions", { a: -1 }],
  ["node assertions missing", "sections.full.cases.0.nodes.desk-agent.assertions", DELETE],
  ["section cases", "sections.full.cases", "x"],
  ["sections core", "sections.core", 1],
];

describe("the compact baseline reader", () => {
  it("reads a whole file as it is, and keeps a field it does not know", () => {
    const file = valid();
    edit(file, "sections.full.cases.0.future", "kept");

    const read = compactBaselineSchema.safeParse(file);

    expect(read.success).toBe(true);
    expect(JSON.parse(JSON.stringify(read.data))).toEqual(file);
  });

  it("reads a file with no target, no runtime and a plain section", () => {
    const file = valid();
    edit(file, "target", DELETE);
    edit(file, "sections.full.runtime", DELETE);

    expect(compactBaselineSchema.safeParse(file).success).toBe(true);
  });

  it("reads a target that is an agent or a router, and no other kind", () => {
    for (const [kind, ok] of [
      ["agent", true],
      ["router", true],
      ["workflow", false],
      ["", false],
    ] as const) {
      const file = valid();
      edit(file, "target.kind", kind);

      expect(compactBaselineSchema.safeParse(file).success, kind).toBe(ok);
    }
  });

  it.each(BROKEN)("refuses a file whose %s is broken", (_name, path, value) => {
    const file = valid();
    edit(file, path, value);

    expect(compactBaselineSchema.safeParse(file).success).toBe(false);
  });
});
