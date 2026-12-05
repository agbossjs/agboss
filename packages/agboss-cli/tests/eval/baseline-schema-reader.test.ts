/**
 * #864, #1467: the reader of a compact baseline fails closed on every field. A valid file is read as it is, and a file
 * with any one field broken — missing, of another type or out of range — is refused: a hand-edited or newer baseline
 * never reaches the gate half-read.
 */
import { describe, expect, it } from "vitest";
import { compactBaselineSchema } from "../../src/eval/baseline-schema.js";
import { baselineOf, caseOf, sectionOf } from "./baseline-fixtures.js";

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

const modelUse = { component: "desk-agent", kind: "chat", model: "m", provider: "p" };

const valid = (): Record<string, unknown> =>
  JSON.parse(
    JSON.stringify({
      ...baselineOf({
        full: {
          ...sectionOf([
            { ...caseOf("a"), nodes, branches: ["x"], isInvariant: true, stopReason: undefined },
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

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const full = (file: Json): Json => (file.sections as Json).full as Json;

/** each edit turns one field of a valid file into one the reader must refuse */
const BROKEN: readonly (readonly [string, (file: Json) => void])[] = [
  ["kind", (f) => (f.kind = "other")],
  ["schemaVersion", (f) => (f.schemaVersion = 0)],
  ["suite", (f) => delete f.suite],
  ["application", (f) => (f.application = 1)],
  ["target without a name", (f) => delete f.target.name],
  ["target name not text", (f) => (f.target.name = 5)],
  ["target kind unknown", (f) => (f.target.kind = "tool")],
  ["target kind missing", (f) => delete f.target.kind],
  ["target not an object", (f) => (f.target = "desk")],
  ["target null", (f) => (f.target = null)],
  ["surfaces", (f) => (full(f).surfaces = { a: 1 })],
  ["surfaces missing", (f) => delete full(f).surfaces],
  ["runtime coreVersion", (f) => (full(f).runtime.coreVersion = 1)],
  ["runtime lockfileDigest", (f) => (full(f).runtime.lockfileDigest = 1)],
  ["runtime projectPolicy", (f) => (full(f).runtime.projectPolicy = 1)],
  ["runtime applicationDigest", (f) => (full(f).runtime.applicationDigest = 1)],
  ["pendingRescore false", (f) => (full(f).pendingRescore = false)],
  ["workflow name", (f) => delete full(f).workflow.name],
  ["workflow version", (f) => delete full(f).workflow.version],
  ["start", (f) => delete full(f).start],
  ["configHash", (f) => delete full(f).configHash],
  ["runs zero", (f) => (full(f).runs = 0)],
  ["runs fraction", (f) => (full(f).runs = 1.5)],
  ["mode", (f) => (full(f).mode = "x")],
  ["cascade", (f) => (full(f).cascade = "x")],
  ["summary field", (f) => delete full(f).summary.judgeCalls],
  ["summary negative", (f) => (full(f).summary.cases = -1)],
  ["summary fraction", (f) => (full(f).summary.unstable = 0.5)],
  ["spend executionUsd", (f) => (full(f).spend.executionUsd = -1)],
  ["spend judgeUsd", (f) => (full(f).spend.judgeUsd = "x")],
  ["spend totalUsd", (f) => delete full(f).spend.totalUsd],
  ["profile", (f) => (full(f).profile = 1)],
  ["models without a text", (f) => delete full(f).models[0].model],
  ["models not an object", (f) => (full(f).models = ["x"])],
  ["models null", (f) => (full(f).models = [null])],
  ["models provider", (f) => (full(f).models[0].provider = 1)],
  ["models component", (f) => delete full(f).models[0].component],
  ["models kind", (f) => delete full(f).models[0].kind],
  ["judges without a text", (f) => delete full(f).judges[0].model],
  ["anchor metrics", (f) => (full(f).anchor.a = {})],
  ["anchor tokens", (f) => delete full(f).anchor.a.tokens],
  ["anchor retryRate", (f) => delete full(f).anchor.a.retryRate],
  ["anchor latency", (f) => (full(f).anchor.a.latencyMs = "x")],
  ["waiver recordId", (f) => delete full(f).waivers[0].recordId],
  ["waiver expiresAt", (f) => (full(f).waivers[0].expiresAt = 1)],
  ["case caseId", (f) => delete full(f).cases[0].caseId],
  ["case caseHash", (f) => delete full(f).cases[0].caseHash],
  ["case tier", (f) => (full(f).cases[0].tier = "x")],
  ["case cohorts", (f) => (full(f).cases[0].cohorts = [1])],
  ["case isInvariant", (f) => (full(f).cases[0].isInvariant = "yes")],
  ["case planned", (f) => (full(f).cases[0].planned = -1)],
  ["case executed", (f) => delete full(f).cases[0].executed],
  ["case passed", (f) => (full(f).cases[0].passed = 0.5)],
  ["case failed", (f) => delete full(f).cases[0].failed],
  ["case skipped", (f) => delete full(f).cases[0].skipped],
  ["case stopReason", (f) => (full(f).cases[0].stopReason = "x")],
  ["case passAtK", (f) => (full(f).cases[0].passAtK = "maybe")],
  ["case passHatK", (f) => delete full(f).cases[0].passHatK],
  ["case flaky", (f) => delete full(f).cases[0].flaky],
  ["case avgSpendUsd", (f) => delete full(f).cases[0].avgSpendUsd],
  ["case metrics", (f) => (full(f).cases[0].metrics = { usd: 1 })],
  ["case verdictSummary", (f) => delete full(f).cases[0].verdictSummary],
  ["case branches", (f) => (full(f).cases[0].branches = [1])],
  ["node visits", (f) => delete full(f).cases[0].nodes["desk-agent"].visits],
  ["node replayed", (f) => delete full(f).cases[0].nodes["desk-agent"].replayed],
  ["node usd negative", (f) => (full(f).cases[0].nodes["desk-agent"].usd = -1)],
  ["node tokens", (f) => delete full(f).cases[0].nodes["desk-agent"].tokens],
  ["node inputTokens", (f) => (full(f).cases[0].nodes["desk-agent"].inputTokens = -1)],
  ["node outputTokens", (f) => (full(f).cases[0].nodes["desk-agent"].outputTokens = -1)],
  ["node latencyMs", (f) => (full(f).cases[0].nodes["desk-agent"].latencyMs = -1)],
  ["node retries", (f) => (full(f).cases[0].nodes["desk-agent"].retries = -1)],
  ["node judgeRetries", (f) => (full(f).cases[0].nodes["desk-agent"].judgeRetries = -1)],
  ["node assertions", (f) => (full(f).cases[0].nodes["desk-agent"].assertions = { a: -1 })],
  ["node assertions missing", (f) => delete full(f).cases[0].nodes["desk-agent"].assertions],
  ["section cases", (f) => (full(f).cases = "x")],
  ["sections core", (f) => ((f.sections as Json).core = 1)],
];

describe("the compact baseline reader", () => {
  it("reads a whole file as it is, and keeps a field it does not know", () => {
    const file = valid();
    (file as Json).sections.full.cases[0].future = "kept";

    const read = compactBaselineSchema.safeParse(file);

    expect(read.success).toBe(true);
    expect(JSON.parse(JSON.stringify(read.data))).toEqual(file);
  });

  it("reads a file with no target, no runtime and a plain section", () => {
    const file = valid();
    delete (file as Json).target;
    delete (file as Json).sections.full.runtime;

    expect(compactBaselineSchema.safeParse(file).success).toBe(true);
  });

  it.each(BROKEN)("refuses a file whose %s is broken", (_name, edit) => {
    const file = valid();
    edit(file);

    expect(compactBaselineSchema.safeParse(file).success).toBe(false);
  });
});
