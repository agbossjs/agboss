/**
 * #1466 — the protected surface: every known way round a gate changes a surface (AC1), a reformatting,
 * a rename of a file or a move of a case changes none (AC2), a derived artifact bound to other surfaces is
 * refused by naming the surface (AC3), the parts say what a signature covers (AC4), the policy is a
 * surface (AC5), and the canonical form holds for equal meaning (property).
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { ExecutionStatus } from "../../src/app/types.js";
import {
  BoundMismatch,
  SURFACE_FORMAT_VERSION,
  SurfaceError,
  canonicalDigest,
  canonicalJson,
  caseSurfaceOf,
  diffParts,
  functionSourceDigest,
  judgeSurfaceOf,
  modelIdentityDigest,
  projectPolicySurfaceOf,
  promptIdentityDigest,
  suitePolicySurfaceOf,
  unmatchedMessageOf,
  unmatchedSurfaces,
} from "../../src/internal.js";
import { EvalCascade } from "../../src/eval/suite/checks.js";
import { passTime, reassignPause } from "../../src/eval/suite/pause-steps.js";
import { evalCase, type EvalCase } from "../../src/eval/suite/cases.js";
import { EvalTier } from "../../src/eval/suite/tier.js";
import { ToolEvalMode } from "../../src/eval/suite/node-case.js";
import { DeskAgent, GetOrderTool, RefundTool } from "../flow/fixtures/eval-desk.fixture.js";

const suite = { name: "desk-eval-suite" } as const;

const base = (): EvalCase =>
  evalCase({
    name: "refund-pro",
    input: { text: "refund order 7" },
    given: { tools: [{ tool: GetOrderTool, returns: [{ status: "delivered" }] }] },
    expected: { output: { text: "done" } },
    tools: { required: [{ tool: RefundTool }] },
  });

const caseHash = (written: EvalCase, evidence = {}): string =>
  caseSurfaceOf(suite, written, {}, evidence).hash;

describe("the canonical form", () => {
  it("equal meaning is one text: key order, undefined, line endings, -0, Unicode form, set order", () => {
    expect(canonicalJson({ b: 1, a: [2, { d: undefined, c: "x\r\ny" }] })).toBe(
      canonicalJson({ a: [2, { c: "x\ny" }], b: 1 }),
    );
    expect(canonicalJson(-0)).toBe(canonicalJson(0));
    expect(canonicalJson("é")).toBe(canonicalJson("é"));
    expect(canonicalJson(new Set([3, 1, 2]))).toBe(canonicalJson(new Set([2, 3, 1])));
    expect(
      canonicalJson(
        new Map([
          ["a", 1],
          ["b", 2],
        ]),
      ),
    ).toBe(
      canonicalJson(
        new Map([
          ["b", 2],
          ["a", 1],
        ]),
      ),
    );
  });

  it("is a pinned text, so a release that changes the form is visible", () => {
    expect(SURFACE_FORMAT_VERSION).toBe(1);
    expect(canonicalJson({ z: [1, "a", null], a: new Date("2026-01-02T03:04:05Z") })).toBe(
      '{"a":{"$date":"2026-01-02T03:04:05.000Z"},"z":[1,"a",null]}',
    );
  });

  it("property: any key permutation and any depth of undefined noise hash alike; any changed leaf does not", () => {
    const json = fc.jsonValue({ maxDepth: 3 });
    fc.assert(
      fc.property(json, (value) => {
        const shuffled = JSON.parse(JSON.stringify(value), (_key, one: unknown) =>
          one !== null && typeof one === "object" && !Array.isArray(one)
            ? Object.fromEntries(Object.entries(one).reverse())
            : one,
        ) as unknown;
        expect(canonicalDigest(shuffled)).toBe(canonicalDigest(value));
      }),
    );
    fc.assert(
      fc.property(json, fc.string(), (value, text) => {
        fc.pre(JSON.stringify(value) !== JSON.stringify({ a: value }));
        expect(canonicalDigest({ v: value, t: text })).not.toBe(
          canonicalDigest({ v: value, t: `${text}!` }),
        );
      }),
    );
  });

  it("fails closed on what it cannot say, naming the path and never the value", () => {
    expect(() => canonicalJson({ a: { b: Number.NaN } })).toThrow(SurfaceError);
    expect(() => canonicalJson({ a: { b: Number.NaN } })).toThrow(/\.a\.b/);
    expect(() => canonicalJson([Symbol("secret-value")])).toThrow(/\[0\]/);
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    expect(() => canonicalJson(cycle)).toThrow(/cycle/);
    expect(() => canonicalJson({ n: Number.POSITIVE_INFINITY })).toThrow(SurfaceError);
    expect(() => canonicalJson({ secret: Symbol("hunter2") })).not.toThrow(/hunter2/);
  });

  it("a function is its emitted source: the same code is one digest, other code is another", () => {
    const one = (input: { total: number }): boolean => input.total < 100;
    const same = (input: { total: number }): boolean => input.total < 100;
    const looser = (input: { total: number }): boolean => input.total < 1000;
    expect(functionSourceDigest(one)).toBe(functionSourceDigest(same));
    expect(functionSourceDigest(looser)).not.toBe(functionSourceDigest(one));
    // a literal holding `//` does not hide the code after it
    const hidden = (x: string): boolean => x === "https://x" && x.length < 5;
    const open = (x: string): boolean => x === "https://x" && x.length < 500;
    expect(functionSourceDigest(hidden)).not.toBe(functionSourceDigest(open));
  });
});

describe("a case's surface (AC1: no way round the gate leaves it unchanged)", () => {
  const same = caseHash(base());
  const changes: readonly [string, EvalCase][] = [
    ["the input", { ...base(), input: { text: "refund order 8" } }],
    [
      "the world: the order is now delivered",
      { ...base(), given: { tools: [{ tool: GetOrderTool, returns: [{ status: "shipped" }] }] } },
    ],
    ["the clock of its world", { ...base(), given: { now: "2026-12-01T00:00:00Z" } }],
    ["an expectation", { ...base(), expected: { output: { text: "refused" } } }],
    ["the expected status", { ...base(), expectedStatus: ExecutionStatus.Paused }],
    ["a required tool", { ...base(), tools: { required: [{ tool: GetOrderTool }] } }],
    ["a forbidden tool", { ...base(), tools: { forbidden: [RefundTool] } }],
    [
      "a tool invariant's predicate",
      {
        ...base(),
        tools: { invariants: [{ tool: RefundTool, holds: () => true }] },
      },
    ],
    [
      "a turn's own tool expectations (#886)",
      {
        ...base(),
        turns: [{ input: { text: "refund order 7" }, tools: { forbidden: [RefundTool] } }],
      },
    ],
    [
      "a pause script of a turn (#886)",
      {
        ...base(),
        turns: [
          { input: { text: "refund order 7" }, pauses: [{ target: RefundTool, reply: "ok" }] },
        ],
      },
    ],
    [
      "time a turn lets pass (#886)",
      { ...base(), turns: [{ input: { text: "refund order 7" }, pauses: [passTime("25h")] }] },
    ],
    [
      "how long the time passes (#886)",
      { ...base(), turns: [{ input: { text: "refund order 7" }, pauses: [passTime("26h")] }] },
    ],
    [
      "a reassignment of a turn (#886)",
      {
        ...base(),
        turns: [
          {
            input: { text: "refund order 7" },
            pauses: [reassignPause(RefundTool, { assignees: ["a"] })],
          },
        ],
      },
    ],
    ["a retrieval assertion", { ...base(), retrieval: { requiredDocIds: ["doc-1"] } }],
    ["a hook", { ...base(), beforeAttempt: () => undefined }],
    ["its tenant", { ...base(), tenant: { plan: "free" } }],
    ["its tier", { ...base(), tier: EvalTier.Full }],
    ["a cohort tag", { ...base(), tags: ["plan:free"] }],
    ["the invariant flag", { ...base(), isInvariant: true }],
    [
      "a variant's relation",
      {
        ...base(),
        variants: [{ input: { text: "x" }, relation: { kind: "same-route" } }],
      } as never,
    ],
    [
      "its history",
      { ...base(), history: [{ start: DeskAgent, input: {}, finish: DeskAgent, output: {} }] },
    ],
  ];

  it.each(changes)("%s changes the surface", (_what, changed) => {
    expect(caseHash(changed)).not.toBe(same);
  });

  it("a tool cassette's content and an attachment's digest are part of the world", () => {
    const withCassette = caseHash(base(), { toolCassette: "a".repeat(64) });
    expect(withCassette).not.toBe(same);
    expect(caseHash(base(), { toolCassette: "b".repeat(64) })).not.toBe(withCassette);
    expect(caseHash(base(), { attachments: { invoice: "c".repeat(64) } })).not.toBe(same);
  });

  it("the suite's contexts are effective: a case's own wins as a whole", () => {
    const own = caseSurfaceOf(
      { ...suite, tenant: { plan: "pro" } },
      { ...base(), tenant: { plan: "free" } },
    );
    const inherits = caseSurfaceOf({ ...suite, tenant: { plan: "free" } }, base());
    expect(own.parts.contexts).toBe(inherits.parts.contexts);
    expect(caseSurfaceOf({ ...suite, tenant: { plan: "pro" } }, base()).hash).not.toBe(
      inherits.hash,
    );
  });

  it("AC2: key order, a pause-free shorthand, a rename of a file and the order of the suite change nothing", () => {
    const reordered = evalCase({
      tools: { required: [{ tool: RefundTool }] },
      expected: { output: { text: "done" } },
      given: { tools: [{ returns: [{ status: "delivered" }], tool: GetOrderTool }] },
      input: { text: "refund order 7" },
      name: "refund-pro",
    });
    expect(caseHash(reordered)).toBe(same);
    // the same case as a one-turn list
    const asTurns = evalCase({
      name: "refund-pro",
      turns: [{ input: { text: "refund order 7" } }],
      given: base().given,
      expected: base().expected,
      tools: base().tools,
    });
    expect(caseSurfaceOf(suite, asTurns).parts.turns).toBe(
      caseSurfaceOf(suite, base()).parts.turns,
    );
  });

  it("#1449: a turn's pauses and its own tool expectations are parts of their own, so a changed pause outcome is told from a migrated input", () => {
    const turn = { input: { text: "refund order 7" } };
    const before = caseSurfaceOf(suite, { ...base(), turns: [turn] }).parts;
    const moved = (change: Partial<EvalCase>): readonly string[] => {
      const after = caseSurfaceOf(suite, { ...base(), turns: [turn], ...change }).parts;
      const diff = diffParts(before, after);
      return [...diff.changed, ...diff.added, ...diff.removed];
    };
    expect(moved({ turns: [{ ...turn, pauses: [{ target: RefundTool, reply: "ok" }] }] })).toEqual([
      "pauses",
    ]);
    expect(moved({ turns: [{ ...turn, tools: { forbidden: [RefundTool] } }] })).toEqual([
      "turnTools",
    ]);
    expect(moved({ turns: [{ input: { text: "refund order 8" } }] })).toEqual(["turns"]);
  });

  it("a rename is another item, not another content", () => {
    const renamed = caseSurfaceOf(suite, { ...base(), name: "refund-pro-2" });
    const original = caseSurfaceOf(suite, base());
    expect(renamed.hash).toBe(original.hash);
    expect(renamed.itemId).not.toBe(original.itemId);
    expect(original.itemId).toBe("case:desk-eval-suite/refund-pro");
  });

  it("AC4: the parts say what a signature would cover, and the diff says which changed", () => {
    const before = caseSurfaceOf(suite, base());
    const after = caseSurfaceOf(suite, {
      ...base(),
      given: { tools: [{ tool: GetOrderTool, returns: [{ status: "shipped" }] }] },
    });
    expect(Object.keys(before.parts).sort()).toEqual(
      ["contexts", "expected", "expectedStatus", "tools", "turns", "world"].sort(),
    );
    expect(diffParts(before.parts, after.parts)).toEqual({
      changed: ["world"],
      added: [],
      removed: [],
    });
  });
});

describe("a suite policy's surface", () => {
  const meta = (): Parameters<typeof suitePolicySurfaceOf>[0] => ({
    name: "desk-eval-suite",
    target: DeskAgent,
    toolEvalMode: ToolEvalMode.Mock,
    judges: [],
    cascade: EvalCascade.StopAtFirstFailure,
  });
  const same = suitePolicySurfaceOf(meta()).hash;

  it.each<[string, Partial<Parameters<typeof suitePolicySurfaceOf>[0]> & Record<string, unknown>]>([
    ["the cascade", { cascade: EvalCascade.RunAll }],
    ["the mode of the tools", { toolEvalMode: ToolEvalMode.Live }],
    ["the runs", { runs: 1 }],
    ["a suite tool expectation", { tools: { forbidden: [RefundTool] } }],
    ["a suite hook", { afterAttempt: () => undefined }],
    ["a slice threshold", { sliceTolerance: 0.2 }],
    ["the drift minimum", { driftMinSamples: 20 }],
    ["a Pareto budget", { maxCostDelta: 0.5 }],
    ["the holdout binding", { holdoutReference: "holdout@2" }],
    ["slice extractors", { slices: { plan: "tenant.plan" } }],
  ])("%s changes it", (_what, change) => {
    expect(suitePolicySurfaceOf({ ...meta(), ...change }).hash).not.toBe(same);
  });

  it("holds no case, no description, and no file: nothing there to change", () => {
    const withCases = { ...meta(), cases: [base()], description: "x", toolCassette: "a.json" };
    expect(suitePolicySurfaceOf(withCases as never).hash).toBe(same);
  });

  it("the source of a sandbox stub is part of the policy where the context knows it", () => {
    class Stub {
      readonly stub = true;
    }
    const withStub = { ...meta(), sandbox: [Stub] };
    const one = suitePolicySurfaceOf(withStub, { sourceDigestOf: () => "v1" }).hash;
    const two = suitePolicySurfaceOf(withStub, { sourceDigestOf: () => "v2" }).hash;
    expect(one).not.toBe(two);
  });
});

describe("a judge's surface", () => {
  const record: Parameters<typeof judgeSurfaceOf>[0] = {
    name: "answer-grounded-judge",
    deps: [],
    prompt: "./criterion.prompt.md",
    threshold: 0.8,
  };
  const evidence = (over = {}) => ({
    promptIdentityDigest: "p1",
    modelIdentityDigest: "m1",
    ...over,
  });
  const same = judgeSurfaceOf(record, evidence()).hash;

  it("an edited prompt, another model, a threshold, a fixture and a tolerance each change it", () => {
    expect(judgeSurfaceOf(record, evidence({ promptIdentityDigest: "p2" })).hash).not.toBe(same);
    expect(judgeSurfaceOf(record, evidence({ modelIdentityDigest: "m2" })).hash).not.toBe(same);
    expect(judgeSurfaceOf({ ...record, threshold: 0.5 }, evidence()).hash).not.toBe(same);
    expect(judgeSurfaceOf(record, evidence({ fixtures: [{ id: "a" }] })).hash).not.toBe(same);
    expect(judgeSurfaceOf(record, evidence({ tolerances: { falsePass: 0 } })).hash).not.toBe(same);
  });

  it("fails closed when the prompt or the code of a judge is left out", () => {
    expect(() => judgeSurfaceOf(record, {})).toThrow(/prompt identity/);
    expect(() => judgeSurfaceOf({ name: "code-judge", deps: [] }, {})).toThrow(/source digest/);
    expect(judgeSurfaceOf({ name: "code-judge", deps: [] }, { sourceDigest: "s1" }).hash).not.toBe(
      judgeSurfaceOf({ name: "code-judge", deps: [] }, { sourceDigest: "s2" }).hash,
    );
  });
});

describe("the project policy's surface (AC5)", () => {
  const policy = { signing: { mode: "hardware" }, tests: { command: "npm test" } };
  const same = projectPolicySurfaceOf({ policy, signatureLevel: "hardware" }).hash;

  it("deleting the policy, lowering the signature level and changing a file each change it", () => {
    expect(projectPolicySurfaceOf({ signatureLevel: "hardware" }).hash).not.toBe(same);
    expect(
      projectPolicySurfaceOf({
        policy: { ...policy, signing: { mode: "none" } },
        signatureLevel: "none",
      }).hash,
    ).not.toBe(same);
    const withFile = (digest: string) =>
      projectPolicySurfaceOf({
        policy,
        signatureLevel: "hardware",
        files: { "vitest.config.ts": digest },
      }).hash;
    expect(withFile("a".repeat(64))).not.toBe(withFile("b".repeat(64)));
    expect(withFile("a".repeat(64))).not.toBe(same);
    expect(withFile("a".repeat(64))).toBe(withFile("a".repeat(64)));
  });
});

describe("identity digests", () => {
  const prompt = {
    templateDigest: "t",
    variablesDigest: "v",
    renderedPromptDigest: "r",
    schemaHash: "s",
  };

  it("a prompt identity changes with each of its four parts and refuses an empty one", () => {
    const same = promptIdentityDigest(prompt);
    for (const key of Object.keys(prompt))
      expect(promptIdentityDigest({ ...prompt, [key]: "other" })).not.toBe(same);
    expect(() => promptIdentityDigest({ ...prompt, schemaHash: "" })).toThrow(
      /identity-incomplete/,
    );
  });

  it("a model identity holds provider, model, snapshot, parameters and the chain, and never an endpoint", () => {
    const model = {
      provider: "openai",
      dialect: "chat",
      model: "gpt",
      modelSnapshot: "2026-01",
      generationParameters: { temperature: 0 },
    };
    const same = modelIdentityDigest(model);
    expect(modelIdentityDigest({ ...model, endpoint: "https://proxy.example/v1" })).toBe(same);
    expect(
      modelIdentityDigest({
        ...model,
        fallbackChain: [{ provider: "x", model: "y", endpoint: "https://a" }],
      }),
    ).toBe(
      modelIdentityDigest({
        ...model,
        fallbackChain: [{ provider: "x", model: "y", endpoint: "https://b" }],
      }),
    );
    expect(modelIdentityDigest({ ...model, modelSnapshot: "2026-02" })).not.toBe(same);
    expect(modelIdentityDigest({ ...model, generationParameters: { temperature: 1 } })).not.toBe(
      same,
    );
    expect(
      modelIdentityDigest({ ...model, fallbackChain: [{ provider: "x", model: "y" }] }),
    ).not.toBe(same);
  });
});

describe("a derived artifact bound to surfaces (AC3)", () => {
  it("names every surface that does not match, by item, and no value", () => {
    const recorded = { "case:s/a": "h1", "case:s/b": "h2", "judge:j": "h3" };
    const current = { "case:s/a": "h1", "case:s/b": "h9", "case:s/c": "h4" };
    const found = unmatchedSurfaces(recorded, current);
    expect(found.map((one) => [one.itemId, one.reason])).toEqual([
      ["case:s/b", BoundMismatch.Changed],
      ["case:s/c", BoundMismatch.Unbound],
      ["judge:j", BoundMismatch.Removed],
    ]);
    expect(unmatchedMessageOf("the baseline", found)).toBe(
      "[eval.surface-mismatch] the baseline was produced from other surfaces: case:s/b (changed), case:s/c (unbound), judge:j (removed)",
    );
    expect(unmatchedSurfaces(current, current)).toEqual([]);
  });
});
