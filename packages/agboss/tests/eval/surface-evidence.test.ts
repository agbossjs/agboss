/**
 * #1466 — the protected surfaces, part by part: each part of each kind of surface is the digest of exactly
 * the value the gate decides on, no more and no less (a part that a behaviour change leaves out is a hole in
 * the signature), and what a surface reads from files and from the context is read the way it says.
 */
import { resolve } from "node:path";
import { asFixture } from "../helpers/as-fixture.js";
import { describe, expect, it } from "vitest";
import { Judge, inline } from "../../src/index.js";
import { InjectionToken } from "../../src/components/injection.js";
import { componentOf } from "../../src/components/metadata.js";
import type { JudgeRecord } from "../../src/components/judge-decorators.js";
import {
  RUNTIME_COMPILER_OPTIONS,
  SURFACE_FORMAT_VERSION,
  SurfaceError,
  canonicalDigest,
  canonicalJson,
  caseSurfaceOf,
  classIdOf,
  functionSourceDigest,
  judgeEvidenceOf,
  judgeFixturesPartOf,
  judgeSurfaceOf,
  modelIdentityDigest,
  projectPolicySurfaceOf,
  promptIdentityDigest,
  sha256Hex,
  suitePolicySurfaceOf,
  surfacesOfSuite,
} from "../../src/internal.js";
import { canonicalOptionsOf, runnableClassOf } from "../../src/eval/surface/context.js";
import { dtoSchemaHashOf } from "../../src/flow/runtime/join-keys.js";
import { JUDGE_GATE_TOLERANCES } from "../../src/eval/judge-gate/gate.js";
import { EvalCascade } from "../../src/eval/suite/checks.js";
import { evalCase, type EvalCase } from "../../src/eval/suite/cases.js";
import { retrievalDataOf } from "../../src/eval/suite/retrieval-expectations.js";
import { ToolEvalMode } from "../../src/eval/suite/node-case.js";
import type { EvalSuiteMeta } from "../../src/eval/suite/eval-suite.decorator.js";
import { ExecutionStatus } from "../../src/app/types.js";
import {
  DeskAgent,
  DeskAnswerDto,
  GetOrderTool,
  RefundTool,
} from "../flow/fixtures/eval-desk.fixture.js";
import { ModelProvider, OpenAiCompatibleDriver } from "../../src/models/index.js";
import { minutes, seconds } from "../../src/units/index.js";
import { EvalTier } from "../../src/eval/suite/tier.js";
import { VariantRelationKind } from "../../src/eval/suite/variant-relation.js";

const suite = { name: "desk-eval-suite" } as const;
const options = canonicalOptionsOf({});
const digest = (value: unknown): string => canonicalDigest(value, options);

describe("a case's surface, part by part", () => {
  const minimal = caseSurfaceOf(suite, evalCase({ name: "a", input: "x" }));

  it("a minimal case has its turns, its contexts and the status it expects, and nothing else", () => {
    expect(minimal.parts).toEqual({
      turns: digest([{ input: "x" }]),
      contexts: digest({}),
      expectedStatus: digest(ExecutionStatus.Finished),
    });
    expect(minimal.itemId).toBe("case:desk-eval-suite/a");
    expect(minimal.formatVersion).toBe(SURFACE_FORMAT_VERSION);
  });

  it("every part a case writes is there with its value", () => {
    const hook = (): undefined => undefined;
    const later = (): boolean => true;
    const written = evalCase(
      asFixture<EvalCase>({
        name: "b",
        turns: [
          { input: "one", pauses: [{ target: RefundTool, reply: "ok" }] },
          { input: "two", tools: { forbidden: [RefundTool] } },
        ],
        history: [{ start: DeskAgent, input: {}, finish: DeskAgent, output: {} }],
        tenant: { plan: "free" },
        execution: { locale: "fr" },
        given: { now: "2026-12-01T00:00:00Z" },
        expected: { output: { text: "done" } },
        expectedStatus: ExecutionStatus.Paused,
        tools: {
          required: [{ tool: GetOrderTool }],
          forbidden: [RefundTool],
          invariants: [{ tool: RefundTool, holds: later }],
        },
        retrieval: { requiredDocIds: ["b", "a"], k: 3 },
        judges: [DeskAgent],
        beforeAttempt: hook,
        afterAttempt: later,
        tier: EvalTier.Full,
        tags: ["plan:free"],
        cohorts: ["c"],
        isInvariant: true,
        security: true,
        variants: [{ input: "x", relation: { kind: VariantRelationKind.SameRoute } }],
      }),
    );
    const parts = caseSurfaceOf(suite, written, {}, { toolCassette: "t" }).parts;
    expect(parts.turns).toBe(digest([{ input: "one" }, { input: "two" }]));
    // what a turn's pauses answer and what its own tool calls must be are parts of their own: they say what is right (#1449)
    expect(parts.pauses).toBe(digest([[{ target: RefundTool, reply: "ok" }], undefined]));
    expect(parts.turnTools).toBe(
      digest([undefined, { required: undefined, forbidden: [RefundTool], invariants: undefined }]),
    );
    expect(parts.history).toBe(digest(written.history));
    expect(parts.contexts).toBe(digest({ tenant: { plan: "free" }, execution: { locale: "fr" } }));
    expect(parts.world).toBe(digest({ now: "2026-12-01T00:00:00Z" }));
    expect(parts.worldFiles).toBe(
      digest({ toolCassette: "t", modelCassette: undefined, attachments: undefined }),
    );
    expect(parts.expected).toBe(digest({ output: { text: "done" } }));
    expect(parts.expectedStatus).toBe(digest(ExecutionStatus.Paused));
    expect(parts.tools).toBe(
      digest({
        required: [{ tool: GetOrderTool }],
        forbidden: [RefundTool],
        invariants: [{ tool: RefundTool, holds: later }],
      }),
    );
    expect(parts.retrieval).toBe(digest(retrievalDataOf({ requiredDocIds: ["a", "b"], k: 3 })));
    expect(parts.judges).toBe(digest([DeskAgent]));
    expect(parts.hooks).toBe(digest({ before: hook, after: later }));
    expect(parts.tier).toBe(digest("full"));
    expect(parts.tags).toBe(digest(["plan:free"]));
    expect(parts.cohorts).toBe(digest(["c"]));
    expect(parts.isInvariant).toBe(digest(true));
    expect(parts.security).toBe(digest(true));
    expect(parts.variants).toBe(digest(written.variants));
  });

  it("a tool invariant keeps its tool and its predicate, each", () => {
    const base = { name: "c", input: "x" } as const;
    const holds = (): boolean => true;
    const withInvariant = evalCase({
      ...base,
      tools: { invariants: [{ tool: RefundTool, holds }] },
    });
    expect(caseSurfaceOf(suite, withInvariant).parts.tools).toBe(
      digest({
        required: undefined,
        forbidden: undefined,
        invariants: [{ tool: RefundTool, holds }],
      }),
    );
    expect(
      caseSurfaceOf(
        suite,
        evalCase({ ...base, tools: { invariants: [{ tool: GetOrderTool, holds }] } }),
      ).parts.tools,
    ).not.toBe(caseSurfaceOf(suite, withInvariant).parts.tools);
  });

  it("a hook alone is a hook: only the one written is there", () => {
    const hook = (): undefined => undefined;
    expect(
      caseSurfaceOf(suite, evalCase({ name: "d", input: "x", beforeAttempt: hook })).parts.hooks,
    ).toBe(digest({ before: hook, after: undefined }));
    expect(
      caseSurfaceOf(suite, evalCase({ name: "d", input: "x", afterAttempt: hook })).parts.hooks,
    ).toBe(digest({ before: undefined, after: hook }));
    expect(minimal.parts.hooks).toBeUndefined();
  });

  it("the world's files: each of the three alone is there, none is no part", () => {
    const written = evalCase({ name: "e", input: "x" });
    const files = (evidence: object): string | undefined =>
      caseSurfaceOf(suite, written, {}, evidence).parts.worldFiles;
    expect(files({})).toBeUndefined();
    expect(files({ toolCassette: "t" })).toBe(
      digest({ toolCassette: "t", modelCassette: undefined, attachments: undefined }),
    );
    expect(files({ modelCassette: "m" })).toBe(
      digest({ toolCassette: undefined, modelCassette: "m", attachments: undefined }),
    );
    expect(files({ attachments: { k: "d" } })).toBe(
      digest({ toolCassette: undefined, modelCassette: undefined, attachments: { k: "d" } }),
    );
  });

  it("the case's own contexts win over the suite's, each as a whole; the suite's are the default", () => {
    const written = evalCase({ name: "f", input: "x" });
    const inherited = caseSurfaceOf({ ...suite, tenant: { t: 1 }, execution: { e: 1 } }, written);
    expect(inherited.parts.contexts).toBe(digest({ tenant: { t: 1 }, execution: { e: 1 } }));
    const own = caseSurfaceOf(
      { ...suite, tenant: { t: 1 }, execution: { e: 1 } },
      evalCase({ name: "f", input: "x", tenant: { t: 2 }, execution: { e: 2 } }),
    );
    expect(own.parts.contexts).toBe(digest({ tenant: { t: 2 }, execution: { e: 2 } }));
  });

  it("a retrieval that expects nothing is no part", () => {
    expect(
      caseSurfaceOf(suite, evalCase({ name: "g", input: "x", retrieval: {} })).parts.retrieval,
    ).toBeUndefined();
  });

  it("a component under test in a case's world is its name alone: a fix in it moves nothing (decision 123)", () => {
    const written = evalCase({
      name: "h",
      input: "x",
      given: { tools: [{ tool: GetOrderTool, returns: [] }] },
    });
    const plain = caseSurfaceOf(suite, written);
    const digested = caseSurfaceOf(suite, written, { sourceDigestOf: () => "v1" });
    expect(plain.parts.world).toBe(digest(written.given));
    expect(digested.parts.world).toBe(plain.parts.world);
  });
});

describe("a suite policy's surface, part by part", () => {
  const sandboxToken = new InjectionToken<string>("clock-token");

  it("every part the suite states, with its value; the cases, the name and the files are none", () => {
    const hook = (): undefined => undefined;
    const meta = asFixture<Parameters<typeof suitePolicySurfaceOf>[0]>({
      name: "p-eval-suite",
      start: DeskAgent,
      target: GetOrderTool,
      toolEvalMode: ToolEvalMode.Mock,
      modelProvider: RefundTool,
      judges: [DeskAgent],
      tools: { forbidden: [RefundTool] },
      beforeAttempt: hook,
      afterAttempt: hook,
      runs: 3,
      cascade: EvalCascade.RunAll,
      slices: { plan: "tenant.plan" },
      sliceTolerance: 0.2,
      pareto: { cost: 1 },
      ratchetNoiseFloor: 0.05,
      maxCostDelta: 0.5,
      maxTokenDelta: 0.5,
      maxLatencyDelta: 0.5,
      maxRetryRate: 0.1,
      holdoutReference: "h@1",
      cases: [evalCase({ name: "a", input: "x" })],
      description: "ignored",
      toolCassette: "c.json",
    });
    const surface = suitePolicySurfaceOf(meta);
    expect(surface.itemId).toBe("suite-policy:p-eval-suite");
    const expected: Record<string, unknown> = {
      start: DeskAgent,
      target: GetOrderTool,
      toolEvalMode: ToolEvalMode.Mock,
      modelProvider: RefundTool,
      judges: [DeskAgent],
      tools: { forbidden: [RefundTool] },
      beforeAttempt: hook,
      afterAttempt: hook,
      runs: 3,
      cascade: EvalCascade.RunAll,
      slices: { plan: "tenant.plan" },
      sliceTolerance: 0.2,
      pareto: { cost: 1 },
      ratchetNoiseFloor: 0.05,
      maxCostDelta: 0.5,
      maxTokenDelta: 0.5,
      maxLatencyDelta: 0.5,
      maxRetryRate: 0.1,
      holdoutReference: "h@1",
    };
    expect(Object.keys(surface.parts).sort()).toEqual(Object.keys(expected).sort());
    for (const [name, value] of Object.entries(expected))
      expect([name, surface.parts[name]]).toEqual([name, digest(value)]);
  });

  it("a sandbox: a class with its source, a value bound to its token's name", () => {
    class Stub {
      readonly stub = true;
    }
    const meta = asFixture<Parameters<typeof suitePolicySurfaceOf>[0]>({
      name: "s-eval-suite",
      target: DeskAgent,
      toolEvalMode: ToolEvalMode.Sandbox,
      judges: [],
      cascade: EvalCascade.StopAtFirstFailure,
      sandbox: [Stub, { provide: sandboxToken, useValue: "v" }],
    });
    const withDigest = { sourceDigestOf: () => "v1" };
    expect(suitePolicySurfaceOf(meta, withDigest).parts.sandbox).toBe(
      canonicalDigest([
        { class: "Stub", source: "v1" },
        { provide: "clock-token", useValue: "v" },
      ]),
    );
    const other = asFixture<Parameters<typeof suitePolicySurfaceOf>[0]>({
      ...meta,
      sandbox: [Stub, { provide: new InjectionToken<string>("other-token"), useValue: "v" }],
    });
    expect(suitePolicySurfaceOf(other, withDigest).parts.sandbox).not.toBe(
      suitePolicySurfaceOf(meta, withDigest).parts.sandbox,
    );
    const valueOnly = { ...meta, sandbox: [{ provide: sandboxToken, useValue: "w" }] } as never;
    expect(suitePolicySurfaceOf(valueOnly).parts.sandbox).toBe(
      digest([{ provide: "clock-token", useValue: "w" }]),
    );
  });

  it("a stub with no source digest fails closed where the context digests sources, naming it", () => {
    class Stub {
      readonly stub = true;
    }
    const meta = asFixture<Parameters<typeof suitePolicySurfaceOf>[0]>({
      name: "s-eval-suite",
      target: DeskAgent,
      toolEvalMode: ToolEvalMode.Sandbox,
      judges: [],
      cascade: EvalCascade.StopAtFirstFailure,
      sandbox: [Stub],
    });
    expect(() => suitePolicySurfaceOf(meta, { sourceDigestOf: () => undefined })).toThrow(
      "[eval.surface-uncanonical] Stub: the class has no source digest: its code would be left out of the surface",
    );
    expect(() => suitePolicySurfaceOf(meta, { sourceDigestOf: () => "d" })).not.toThrow();
    expect(() => suitePolicySurfaceOf(meta)).not.toThrow();
  });
});

describe("a judge's surface, part by part", () => {
  const record = asFixture<Parameters<typeof judgeSurfaceOf>[0]>({
    name: "grounded-judge",
    deps: [],
    prompt: "./criterion.prompt.md",
    threshold: 0.8,
    model: "m-1",
    modelProvider: RefundTool,
  });

  it("every part of a declarative judge", () => {
    const surface = judgeSurfaceOf(record, {
      promptIdentityDigest: "p",
      modelIdentityDigest: "m",
      fixtures: ["f"],
      tolerances: { a: 1 },
    });
    expect(surface.itemId).toBe("judge:grounded-judge");
    expect(surface.parts).toEqual({
      form: digest("declarative"),
      threshold: digest(0.8),
      prompt: digest("p"),
      model: digest("m"),
      declaredModel: digest("m-1"),
      declaredProvider: digest(RefundTool),
      fixtures: digest(["f"]),
      tolerances: digest({ a: 1 }),
    });
  });

  it("every part of a code judge", () => {
    const code = asFixture<Parameters<typeof judgeSurfaceOf>[0]>({ name: "code-judge", deps: [] });
    const surface = judgeSurfaceOf(code, { sourceDigest: "s" });
    expect(surface.parts).toEqual({ form: digest("code"), code: digest("s") });
  });

  it("what is left out fails closed, naming the judge and what it needs", () => {
    const code = asFixture<Parameters<typeof judgeSurfaceOf>[0]>({ name: "code-judge", deps: [] });
    expect(() => judgeSurfaceOf(record, { modelIdentityDigest: "m" })).toThrow(
      "[eval.surface-uncanonical] judge:grounded-judge: a declarative judge needs its prompt identity",
    );
    expect(() => judgeSurfaceOf(record, { promptIdentityDigest: "p" })).toThrow(
      "[eval.surface-uncanonical] judge:grounded-judge: a declarative judge needs its model identity",
    );
    expect(() => judgeSurfaceOf(code, {})).toThrow(
      "[eval.surface-uncanonical] judge:code-judge: a judge with code needs its source digest",
    );
    expect(() =>
      judgeSurfaceOf(code, { promptIdentityDigest: "p", modelIdentityDigest: "m" }),
    ).toThrow(SurfaceError);
  });

  it("a code judge needs no prompt or model identity, a declarative one no source digest", () => {
    const code = asFixture<Parameters<typeof judgeSurfaceOf>[0]>({ name: "code-judge", deps: [] });
    expect(() => judgeSurfaceOf(code, { sourceDigest: "s" })).not.toThrow();
    expect(() =>
      judgeSurfaceOf(record, { promptIdentityDigest: "p", modelIdentityDigest: "m" }),
    ).not.toThrow();
  });
});

describe("the project policy's surface, part by part", () => {
  it("every part, and the defaults of the ones left out", () => {
    const bare = projectPolicySurfaceOf({});
    expect(bare.itemId).toBe("project-policy");
    expect(bare.parts).toEqual({ policy: digest(null), signature: digest("hardware") });
    const full = projectPolicySurfaceOf({
      policy: { a: 1 },
      files: { "vitest.config.ts": "a".repeat(64), "package-lock.json": "b".repeat(64) },
      signatureLevel: "none",
    });
    expect(full.parts).toEqual({
      "file:package-lock.json": digest("b".repeat(64)),
      "file:vitest.config.ts": digest("a".repeat(64)),
      policy: digest({ a: 1 }),
      signature: digest("none"),
    });
  });

  it("the runtime compiler options are the ones the manifest records", () => {
    expect([...RUNTIME_COMPILER_OPTIONS]).toEqual([
      "target",
      "module",
      "useDefineForClassFields",
      "experimentalDecorators",
      "emitDecoratorMetadata",
      "verbatimModuleSyntax",
      "jsx",
    ]);
  });
});

describe("what a context says", () => {
  it("a class is its declared name, or its own when nothing declares one", () => {
    class Plain {
      readonly p = 1;
    }
    expect(classIdOf(Plain)).toBe("Plain");
    expect(classIdOf(GetOrderTool)).toBe("get-order-tool");
  });

  it("a class is its name alone, whatever digest the context knows: a component under test is not its code (decision 123)", () => {
    expect(canonicalJson(GetOrderTool, canonicalOptionsOf({}))).toBe('{"$class":"get-order-tool"}');
    expect(
      canonicalJson(GetOrderTool, canonicalOptionsOf({ sourceDigestOf: () => undefined })),
    ).toBe('{"$class":"get-order-tool"}');
    expect(canonicalJson(GetOrderTool, canonicalOptionsOf({ sourceDigestOf: () => "v9" }))).toBe(
      '{"$class":"get-order-tool"}',
    );
  });

  it("a function is the digest of its text unless the context digests it itself", () => {
    const fn = (n: number): number => n * 2;
    expect(canonicalJson(fn, canonicalOptionsOf({}))).toBe(`{"$fn":"${functionSourceDigest(fn)}"}`);
    expect(canonicalJson(fn, canonicalOptionsOf({ functionDigest: () => "own" }))).toBe(
      '{"$fn":"own"}',
    );
  });

  it("a class whose code runs is its name with its digest, its name alone where none is asked, or a refusal without a digest", () => {
    expect(runnableClassOf(GetOrderTool, {})).toEqual({ class: "get-order-tool" });
    expect(runnableClassOf(GetOrderTool, { sourceDigestOf: () => "d" })).toEqual({
      class: "get-order-tool",
      source: "d",
    });
    expect(() => runnableClassOf(GetOrderTool, { sourceDigestOf: () => undefined })).toThrow(
      "[eval.surface-uncanonical] get-order-tool: the class has no source digest: its code would be left out of the surface",
    );
  });
});

describe("a declarative judge's identity", () => {
  const output = DeskAnswerDto;
  const identity = (
    texts: string[],
    slots: string[],
    rendered: string | undefined,
    schemaHash = dtoSchemaHashOf(output),
  ): string => {
    const template = canonicalDigest(texts);
    return promptIdentityDigest({
      templateDigest: template,
      variablesDigest: canonicalDigest(slots),
      renderedPromptDigest: rendered === undefined ? template : canonicalDigest(rendered),
      schemaHash,
    });
  };
  const readNothing = (): string => {
    throw new Error("no file expected");
  };

  it("a code judge has none", () => {
    expect(judgeEvidenceOf({ output }, readNothing)).toBeUndefined();
  });

  it("its texts, its variable slots sorted and once, and the schema of its output", () => {
    const text = "Is {{ b }} ok? {{a}} {{ b }} {{c d}} {{ }} { {x} } {{y}}";
    const found = judgeEvidenceOf({ prompt: inline(text), output }, readNothing);
    expect(found).toEqual({ promptIdentityDigest: identity([text], ["a", "b", "y"], undefined) });
  });

  it("the slots of every text of a list are one set", () => {
    const found = judgeEvidenceOf(
      { prompt: [inline("{{z}}"), inline("{{a}} {{z}}")], output } as never,
      readNothing,
    );
    expect(found).toEqual({
      promptIdentityDigest: identity(["{{z}}", "{{a}} {{z}}"], ["a", "z"], undefined),
    });
    expect(judgeEvidenceOf({ prompt: inline("none"), output }, readNothing)).toEqual({
      promptIdentityDigest: identity(["none"], [], undefined),
    });
  });

  it("a file is read next to the file that declares the judge, in the order of the list", () => {
    const seen: string[] = [];
    const read = (path: string): string => {
      seen.push(path);
      return `text of ${path}`;
    };
    const found = judgeEvidenceOf(
      {
        prompt: ["./a.prompt.md", inline("inline"), "../b.prompt.md"],
        source: "/project/judges/x.judge.ts",
        output,
      } as never,
      read,
    );
    expect(seen).toEqual(["/project/judges/a.prompt.md", "/project/b.prompt.md"]);
    expect(found).toEqual({
      promptIdentityDigest: identity(
        ["text of /project/judges/a.prompt.md", "inline", "text of /project/b.prompt.md"],
        [],
        undefined,
      ),
    });
    const without: string[] = [];
    judgeEvidenceOf({ prompt: "./c.prompt.md", output } as never, (path) => {
      without.push(path);
      return "t";
    });
    expect(without).toEqual([resolve(".", "./c.prompt.md")]);
  });

  it("the prompt as rendered for the workflow it is judged in is part of the identity", () => {
    const text = "Judge {{company}}.";
    const rendered = "Judge Acme.";
    expect(judgeEvidenceOf({ prompt: inline(text), output }, readNothing, rendered)).toEqual({
      promptIdentityDigest: identity([text], ["company"], rendered),
    });
    expect(
      judgeEvidenceOf({ prompt: inline(text), output }, readNothing, "Judge Beta."),
    ).not.toEqual({ promptIdentityDigest: identity([text], ["company"], rendered) });
    expect(judgeEvidenceOf({ prompt: inline(text), output }, readNothing, "")).toEqual({
      promptIdentityDigest: identity([text], ["company"], ""),
    });
  });

  it("an output that is no DTO is digested as it is, not left out", () => {
    const odd = { not: "a dto" };
    const found = judgeEvidenceOf({ prompt: inline("p"), output: odd } as never, readNothing);
    expect(found).toEqual({
      promptIdentityDigest: identity(["p"], [], undefined, canonicalDigest(odd)),
    });
  });
});

@Judge({ output: DeskAnswerDto, prompt: inline("Judge {{company}}."), threshold: 0.7 })
class TemplateJudge {}

@Judge({
  output: DeskAnswerDto,
  prompt: inline("Judge it."),
  model: "judge-model",
  modelProvider: RefundTool,
})
class OwnModelJudge {}

const chained = {
  timeout: seconds(5),
  maxStreamDuration: minutes(5),
  driver: OpenAiCompatibleDriver({ baseUrl: "http://x.test/v1" }),
};

@ModelProvider({ ...chained, name: "chained-backup", models: { default: "backup/judge" } })
class ChainedBackup {}

@ModelProvider({
  ...chained,
  name: "chained-provider",
  models: { default: "main/judge" },
  fallback: ChainedBackup,
})
class ChainedProvider {}

@Judge({
  output: DeskAnswerDto,
  prompt: inline("Judge it."),
  modelProvider: ChainedProvider,
})
class ChainedJudge {}

@Judge({ output: DeskAnswerDto })
class CodeOnlyJudge {
  judge(): never {
    throw new Error("not run");
  }
}

describe("the surfaces of a suite", () => {
  const written = evalCase({ name: "a", input: "x" });
  const metaOf = (extra: Partial<EvalSuiteMeta>): EvalSuiteMeta => ({
    name: "w-eval-suite",
    target: DeskAgent,
    toolEvalMode: ToolEvalMode.Mock,
    judges: [],
    cascade: EvalCascade.StopAtFirstFailure,
    cases: [written],
    ...extra,
  });
  const recordOf = (cls: object): JudgeRecord => asFixture<JudgeRecord>(componentOf(cls)?.meta);
  const reading =
    (files: Record<string, string>) =>
    (path: string): string => {
      const text = files[path];
      if (text === undefined) throw new Error(`no file ${path}`);
      return text;
    };

  it("the policy first, then each case, then each judge once whoever names it", () => {
    const meta = metaOf({
      judges: [TemplateJudge, CodeOnlyJudge],
      cases: [
        evalCase({ name: "a", input: "x", judges: [CodeOnlyJudge, OwnModelJudge] } as never),
        evalCase({ name: "b", input: "y" }),
      ],
    });
    const surfaces = surfacesOfSuite(meta, { sourceDigestOf: () => "d" });
    expect(surfaces.map((one) => one.itemId)).toEqual([
      "suite-policy:w-eval-suite",
      "case:w-eval-suite/a",
      "case:w-eval-suite/b",
      "judge:template-judge",
      "judge:code-only-judge",
      "judge:own-model-judge",
    ]);
  });

  it("a case is built with the suite's own files' digests", () => {
    const files = { dir: "/s", read: reading({ "/s/c.tool-cassette.json": "tools" }) };
    const meta = metaOf({ toolCassette: "c.tool-cassette.json" });
    const [, one] = surfacesOfSuite(meta, {}, files);
    expect(one?.hash).toBe(
      caseSurfaceOf(meta, written, {}, { toolCassette: sha256Hex("tools") }).hash,
    );
  });

  it("a judge with a context that resolves it: its identity, its rendered prompt, its code", () => {
    const meta = metaOf({ judges: [TemplateJudge] });
    const context = {
      sourceDigestOf: () => "src",
      judgeWorldOf: () => ({ renderedPrompt: "Judge Acme.", modelIdentityDigest: "resolved" }),
    };
    const surface = surfacesOfSuite(meta, context).at(-1);
    const record = recordOf(TemplateJudge);
    expect(surface).toEqual(
      judgeSurfaceOf(
        record,
        {
          ...judgeEvidenceOf(record, () => "", "Judge Acme."),
          modelIdentityDigest: "resolved",
          tolerances: JUDGE_GATE_TOLERANCES,
          sourceDigest: "src",
        },
        context,
      ),
    );
    expect(surface?.parts.code).toBe(digest("src"));
    expect(surface?.parts.tolerances).toBe(digest(JUDGE_GATE_TOLERANCES));
  });

  it("a judge the context does not resolve is the judge as it declares itself", () => {
    const meta = metaOf({ judges: [OwnModelJudge, TemplateJudge] });
    const [, own, plain] = surfacesOfSuite(meta, {}).slice(1);
    const ownRecord = recordOf(OwnModelJudge);
    expect(own).toEqual(
      judgeSurfaceOf(ownRecord, {
        ...judgeEvidenceOf(ownRecord, () => ""),
        modelIdentityDigest: modelIdentityDigest({
          provider: classIdOf(RefundTool),
          model: "judge-model",
        }),
        tolerances: JUDGE_GATE_TOLERANCES,
      }),
    );
    expect(own?.parts.code).toBeUndefined();
    const plainRecord = recordOf(TemplateJudge);
    expect(plain?.parts.model).toBe(
      digest(modelIdentityDigest({ provider: "default", model: "default" })),
    );
    expect(plain?.parts.prompt).toBe(
      digest(judgeEvidenceOf(plainRecord, () => "")?.promptIdentityDigest),
    );
  });

  it("a judge declared on a provider that falls back has the hops in its identity", () => {
    const [, surface] = surfacesOfSuite(metaOf({ judges: [ChainedJudge] }), {}).slice(1);
    expect(surface?.parts.model).toBe(
      digest(
        modelIdentityDigest({
          provider: classIdOf(ChainedProvider),
          model: "default",
          fallbackChain: [{ provider: "chained-backup", model: "backup/judge" }],
        }),
      ),
    );
  });

  it("a judge that is not a @Judge class fails with its name", () => {
    class NotAJudge {
      readonly n = 1;
    }
    expect(() => surfacesOfSuite(metaOf({ judges: [NotAJudge] }), {})).toThrow(
      new TypeError("NotAJudge: not a @Judge class"),
    );
  });

  it("a judge's fixtures file is read from the suite's folder and digested as the gate does", () => {
    const text = '{"id":"a"}\n  \n{"id":"b"}\n';
    const files = {
      dir: "/s",
      read: reading({ "/s/judges/code-only-judge.fixtures.jsonl": text }),
    };
    const surface = surfacesOfSuite(
      metaOf({ judges: [CodeOnlyJudge] }),
      { sourceDigestOf: () => "d" },
      files,
    ).at(-1);
    expect(surface?.parts.fixtures).toBe(judgeFixturesPartOf(text));
    expect(judgeFixturesPartOf(text)).toBe(
      canonicalDigest(canonicalDigest([{ id: "a" }, { id: "b" }])),
    );
    expect(judgeFixturesPartOf("")).toBe(canonicalDigest(canonicalDigest([])));
    const without = surfacesOfSuite(
      metaOf({ judges: [CodeOnlyJudge] }),
      { sourceDigestOf: () => "d" },
      { read: reading({}) },
    ).at(-1);
    expect(without?.parts.fixtures).toBeUndefined();
  });

  it("a fixtures file that cannot be read is an error, not a missing part", () => {
    const meta = metaOf({ judges: [CodeOnlyJudge] });
    expect(() =>
      surfacesOfSuite(meta, { sourceDigestOf: () => "d" }, { dir: "/s", read: reading({}) }),
    ).toThrow("no file /s/judges/code-only-judge.fixtures.jsonl");
  });

  it("without a folder or a file there are no fixtures, whatever is on the disk", () => {
    const surface = surfacesOfSuite(
      metaOf({ judges: [CodeOnlyJudge] }),
      { sourceDigestOf: () => "d" },
      { dir: "/definitely/not/there" },
    ).at(-1);
    expect(surface?.parts.fixtures).toBeUndefined();
  });

  it("the cassettes are digested by content, each under its own name and folder", () => {
    const seen: string[] = [];
    const read = (path: string): string => {
      seen.push(path);
      return `bytes of ${path}`;
    };
    const meta = metaOf({
      toolCassette: "tools.json",
      modelCassette: { name: "rec", dir: "recorded" },
    });
    const [, one] = surfacesOfSuite(meta, {}, { dir: "/s", read });
    expect(seen).toEqual(["/s/tools.json", resolve("/s", "recorded", "rec.cassette.json")]);
    expect(one?.parts.worldFiles).toBe(
      digest({
        toolCassette: sha256Hex("bytes of /s/tools.json"),
        modelCassette: sha256Hex(`bytes of ${resolve("/s", "recorded", "rec.cassette.json")}`),
        attachments: undefined,
      }),
    );
    seen.length = 0;
    surfacesOfSuite(metaOf({ modelCassette: {} }), {}, { dir: "/s", read });
    expect(seen).toEqual([resolve("/s", "__cassettes__", "w-eval-suite.cassette.json")]);
  });

  it("a model cassette not recorded yet is `absent`, and a tool cassette alone has no model part", () => {
    const [, one] = surfacesOfSuite(
      metaOf({ modelCassette: {} }),
      {},
      { dir: "/definitely/not/there" },
    );
    expect(one?.parts.worldFiles).toBe(
      digest({ toolCassette: undefined, modelCassette: "absent", attachments: undefined }),
    );
    const [, two] = surfacesOfSuite(
      metaOf({ toolCassette: "t.json" }),
      {},
      { dir: "/s", read: () => "t" },
    );
    expect(two?.parts.worldFiles).toBe(
      digest({ toolCassette: sha256Hex("t"), modelCassette: undefined, attachments: undefined }),
    );
    const [, none] = surfacesOfSuite(metaOf({}), {});
    expect(none?.parts.worldFiles).toBeUndefined();
  });

  it("cassettes with no folder to look in fail closed, naming the suite", () => {
    for (const extra of [{ toolCassette: "t.json" }, { modelCassette: {} }])
      expect(() => surfacesOfSuite(metaOf(extra), {}, {})).toThrow(
        "[eval.surface-uncanonical] suite:w-eval-suite: its cassettes cannot be found: no folder was given",
      );
    expect(() => surfacesOfSuite(metaOf({}), {}, {})).not.toThrow();
  });

  it("a file that cannot be read fails closed, naming the suite and no path", () => {
    const failing = (): string => {
      throw new Error("EACCES /secret/path");
    };
    for (const extra of [
      { toolCassette: "t.json" },
      { modelCassette: {} },
    ] as Partial<EvalSuiteMeta>[]) {
      const error = (() => {
        try {
          surfacesOfSuite(metaOf(extra), {}, { dir: "/s", read: failing });
        } catch (caught) {
          return caught as SurfaceError;
        }
        throw new Error("expected a failure");
      })();
      expect(error).toBeInstanceOf(SurfaceError);
      expect(error.message).toBe(
        "[eval.surface-uncanonical] suite:w-eval-suite: a file the suite reads is missing or unreadable",
      );
    }
  });
});
