/**
 * #871: the application's real judge as the Judge Gate's `judgeOnce`, the verdict cache and its ttl,
 * the coverage check, and the judge's surface holding what really runs.
 */
import { afterEach, describe, expect, it } from "vitest";
import { inline, Judge } from "../../src/index.js";
import type { Class } from "../../src/components/injection.js";
import type { JudgeRecord } from "../../src/components/judge-decorators.js";
import { componentOf } from "../../src/components/metadata.js";
import { judgeWorldsOf } from "../../src/eval/judge-gate/judge-world.js";
import type { EvalSuiteMeta } from "../../src/eval/suite/eval-suite.decorator.js";
import { applicationOf } from "../../src/internal.js";
import { resolveSettings } from "../../src/llm/registry.js";
import { ModelProvider, OpenAiCompatibleDriver } from "../../src/models/index.js";
import { modelIdentityDigest, type ModelIdentity } from "../../src/trust/digests.js";
import { minutes, seconds } from "../../src/units/index.js";
import { asFixture } from "../helpers/as-fixture.js";
import { DeskAnswerDto } from "../flow/fixtures/eval-desk.fixture.js";
import { EvalSuite, evalCase } from "../../src/eval/index.js";
import { DeskWorkflowStart } from "../flow/fixtures/eval-desk.fixture.js";
import { TestEnvironment } from "../../src/testing/environment.js";
import { replyWith } from "../../src/testing/index.js";
import { judgeKeyOf } from "../../src/testing/scripted-gateway.js";
import { gateSuiteJudges } from "../../src/eval/judge-gate/suite-gate.js";
import { checkEvalSuite } from "../../src/eval/suite/check-suite.js";
import { fixtureJudgeOf } from "../../src/eval/judge-gate/fixture-judge.js";
import {
  effectiveTtlOf,
  entryOf,
  hitOf,
  type JudgeGateCacheEntry,
  judgeGateCacheKey,
  JudgeGateTrigger,
  ttlOf,
} from "../../src/eval/judge-gate/cache.js";
import { unapprovedFixtureProblems } from "../../src/eval/judge-gate/coverage.js";
import { JudgeFixtureKind, type JudgeFixture } from "../../src/eval/judge-gate/fixtures.js";
import {
  evaluateJudgeGate,
  JudgeGateOutcome,
  JudgeGateProfile,
} from "../../src/eval/judge-gate/gate.js";
import { runJudgeGate } from "../../src/eval/judge-gate/run.js";
import {
  AnswerGroundedJudge,
  EvalDeskApplication,
  EvalDeskModelProvider,
} from "../flow/fixtures/eval-desk.fixture.js";
import { hopIdentitiesOf } from "../../src/models/fallback-chain.js";
import { judgeUseOf } from "../../src/eval/run/judge-use.js";
import { TsApplication } from "../config/fixtures/ts-app/ts.application.js";

const DESK = "eval-desk-model-provider";

@EvalSuite({
  name: "grounded-eval-suite",
  description: "A model judge",
  start: DeskWorkflowStart,
  judges: [AnswerGroundedJudge],
  cases: [
    evalCase({
      name: "one",
      tenant: { tenantId: "eval-acme", plan: "pro" },
      execution: { userId: "u" },
      input: { text: "hi" },
    }),
  ],
})
class GroundedEvalSuite {}

let environment: TestEnvironment | undefined;
afterEach(async () => {
  await environment?.close();
  environment = undefined;
});

const fixture = (
  id: string,
  kind: JudgeFixtureKind,
  finish = "desk-workflow-finish",
): JudgeFixture => ({
  id,
  kind,
  finish,
  output: { text: id },
  tenant: { tenantId: "eval-acme", plan: "pro" },
  execution: { userId: "eval-user-1" },
  task: "start desk-workflow-start: {}",
});

describe("the application's judge as judgeOnce", () => {
  it("gives the verdict of the real judge on a fixture, and what it cost", async () => {
    const env = await TestEnvironment.of(EvalDeskApplication);
    environment = env;
    const key = judgeKeyOf("answer-grounded-judge");
    env.book.name(key, AnswerGroundedJudge.name);
    env.book.scriptOf(key).thenReturn(replyWith("yes"), replyWith("no"));
    const once = fixtureJudgeOf(await env.newApp(), AnswerGroundedJudge);

    const passed = await once(fixture("a", JudgeFixtureKind.MustPass), 0);
    const failed = await once(fixture("b", JudgeFixtureKind.MustFail), 0);

    expect([passed.passed, failed.passed]).toEqual([true, false]);
  });

  it("a fixture the judge does not judge gives no verdict: the gate is inconclusive, not satisfied", async () => {
    const env = await TestEnvironment.of(EvalDeskApplication);
    environment = env;
    const once = fixtureJudgeOf(await env.newApp(), AnswerGroundedJudge);

    const ran = await runJudgeGate({
      fixtures: [fixture("hand", JudgeFixtureKind.MustFail, "hand-over-workflow-finish")],
      profile: JudgeGateProfile.Bootstrap,
      judgeOnce: once,
    });

    expect(ran.report.problems.map((one) => one.code)).toContain("judge.trial-failed");
    expect(ran.report.tnr).toBeUndefined();
  });

  it("a finish no workflow has gives no verdict", async () => {
    const env = await TestEnvironment.of(EvalDeskApplication);
    environment = env;
    const once = fixtureJudgeOf(await env.newApp(), AnswerGroundedJudge);

    await expect(
      once(fixture("x", JudgeFixtureKind.MustPass, "nowhere-workflow-finish"), 0),
    ).rejects.toThrow(/no workflow/);
  });
});

describe("the verdict cache", () => {
  const reliable = evaluateJudgeGate(
    [
      ...["a", "b", "c"].map((id) => ({
        fixtureId: id,
        kind: JudgeFixtureKind.MustPass,
        passed: true,
      })),
      ...["d", "e", "f"].map((id) => ({
        fixtureId: id,
        kind: JudgeFixtureKind.MustFail,
        passed: false,
      })),
      ...["g", "h", "i"].map((id) => ({
        fixtureId: id,
        kind: JudgeFixtureKind.Adversarial,
        passed: false,
      })),
    ],
    JudgeGateProfile.Bootstrap,
  );
  const want = {
    itemId: "judge:j",
    surfaceHash: "h1",
    fixturesDigest: "f1",
    profile: JudgeGateProfile.Bootstrap,
  };
  const at = new Date("2026-12-04T10:00:00Z");
  const hour = 3_600_000;

  it("keeps only a reliable verdict", () => {
    const unreliable = { ...reliable, outcome: JudgeGateOutcome.Unreliable };
    expect(entryOf("judge:j", "h1", "f1", reliable, at)).toBeDefined();
    expect(entryOf("judge:j", "h1", "f1", unreliable, at)).toBeUndefined();
  });

  it("is a hit within the ttl for the same surface and profile only", () => {
    const entry = entryOf("judge:j", "h1", "f1", reliable, at);
    const later = new Date(at.getTime() + hour);

    expect(hitOf(entry, want, later, 2 * hour)).toBeDefined();
    expect(hitOf(entry, want, new Date(at.getTime() + 3 * hour), 2 * hour)).toBeUndefined();
    expect(hitOf(entry, { ...want, surfaceHash: "h2" }, later, 2 * hour)).toBeUndefined();
    expect(hitOf(entry, { ...want, fixturesDigest: "f2" }, later, 2 * hour)).toBeUndefined();
    expect(
      hitOf(entry, { ...want, profile: JudgeGateProfile.Strict }, later, 2 * hour),
    ).toBeUndefined();
    expect(hitOf(entry, want, new Date(at.getTime() - hour), 2 * hour)).toBeUndefined();
  });

  it("is never a hit under a ttl of 0, and a damaged entry is no hit", () => {
    const entry = entryOf("judge:j", "h1", "f1", reliable, at);

    expect(hitOf(entry, want, at, 0)).toBeUndefined();
    expect(hitOf({ at: "x" }, want, at, hour)).toBeUndefined();
    expect(hitOf(undefined, want, at, hour)).toBeUndefined();
  });

  it("keys by judge, surface and profile", () => {
    const base = judgeGateCacheKey("judge:j", "h1", "f1", JudgeGateProfile.Bootstrap);
    expect(judgeGateCacheKey("judge:j", "h2", "f1", JudgeGateProfile.Bootstrap)).not.toBe(base);
    expect(judgeGateCacheKey("judge:j", "h1", "f2", JudgeGateProfile.Bootstrap)).not.toBe(base);
    expect(judgeGateCacheKey("judge:k", "h1", "f1", JudgeGateProfile.Bootstrap)).not.toBe(base);
    expect(judgeGateCacheKey("judge:j", "h1", "f1", JudgeGateProfile.Strict)).not.toBe(base);
  });

  it("reads judgeGateTtl, and protected, release and schedule gates bypass it", () => {
    expect(ttlOf("24h")).toBe(24 * hour);
    expect(ttlOf("30m")).toBe(1_800_000);
    expect(ttlOf(0)).toBe(0);
    expect(ttlOf("soon")).toBeUndefined();
    expect(ttlOf(5)).toBeUndefined();
    for (const trigger of [
      JudgeGateTrigger.Protected,
      JudgeGateTrigger.Release,
      JudgeGateTrigger.Schedule,
      JudgeGateTrigger.PullRequest,
    ])
      expect(effectiveTtlOf(trigger, 24 * hour)).toBe(0);
    expect(effectiveTtlOf(JudgeGateTrigger.Local, 24 * hour)).toBe(24 * hour);
    // a pull request reads the cache only where an attester signed it (#863 part C); no other trigger ever does
    expect(effectiveTtlOf(JudgeGateTrigger.PullRequest, 24 * hour, true)).toBe(24 * hour);
    expect(effectiveTtlOf(JudgeGateTrigger.PullRequest, 24 * hour, false)).toBe(0);
    // ... for at most a day, whatever the policy says
    expect(effectiveTtlOf(JudgeGateTrigger.PullRequest, 90 * 24 * hour, true)).toBe(24 * hour);
    expect(effectiveTtlOf(JudgeGateTrigger.PullRequest, 2 * hour, true)).toBe(2 * hour);
    for (const trigger of [
      JudgeGateTrigger.Protected,
      JudgeGateTrigger.Release,
      JudgeGateTrigger.Schedule,
    ])
      expect(effectiveTtlOf(trigger, 24 * hour, true)).toBe(0);
    expect(effectiveTtlOf(JudgeGateTrigger.Local, 24 * hour, true)).toBe(24 * hour);
  });
});

describe("[judge.unapproved-fixtures]", () => {
  const many = (kind: JudgeFixtureKind, n: number) =>
    Array.from({ length: n }, (_, i) => fixture(`${kind}-${String(i)}`, kind));
  const full = (n: number) => [
    ...many(JudgeFixtureKind.MustPass, n),
    ...many(JudgeFixtureKind.MustFail, n),
    ...many(JudgeFixtureKind.Adversarial, n),
  ];

  it("names the kinds that lack fixtures, by profile", () => {
    const problems = unapprovedFixtureProblems(
      { judge: "j", isApproved: true, fixtures: full(3) },
      JudgeGateProfile.Strict,
    );
    expect(problems).toHaveLength(1);
    expect(problems[0]?.message).toContain("3 of 10 mustPass");
    expect(
      unapprovedFixtureProblems(
        { judge: "j", isApproved: true, fixtures: full(3) },
        JudgeGateProfile.Bootstrap,
      ),
    ).toEqual([]);
  });

  it("an unsigned judge is a problem; a project without signing is not asked for a signature", () => {
    const stale = unapprovedFixtureProblems(
      { judge: "j", isApproved: false, fixtures: full(10) },
      JudgeGateProfile.Strict,
    );
    expect(stale.map((one) => one.code)).toEqual(["judge.unapproved-fixtures"]);
    expect(
      unapprovedFixtureProblems(
        { judge: "j", isApproved: undefined, fixtures: full(10) },
        JudgeGateProfile.Strict,
      ),
    ).toEqual([]);
  });
});

describe("the judge's world", () => {
  it("a declarative judge's rendered prompt is in its prompt identity: a variable's value changes it", async () => {
    const { judgeEvidenceOf } = await import("../../src/eval/surface/judge-evidence.js");
    const record = {
      prompt: inline("Judge for {{company}}."),
      source: undefined,
      output: DeskAnswerDto,
    };
    const read = () => "";
    const acme = judgeEvidenceOf(record, read, "Judge for Acme.");
    const other = judgeEvidenceOf(record, read, "Judge for Other.");
    const bare = judgeEvidenceOf(record, read);

    expect(acme?.promptIdentityDigest).toBeDefined();
    expect(acme?.promptIdentityDigest).not.toBe(other?.promptIdentityDigest);
    expect(acme?.promptIdentityDigest).not.toBe(bare?.promptIdentityDigest);
  });

  it("the model identity of a model judge is resolved from the application, and never an endpoint", async () => {
    const { applicationOf } = await import("../../src/internal.js");
    const { judgeWorldsOf } = await import("../../src/eval/judge-gate/judge-world.js");
    const { checkEvalSuite } = await import("../../src/eval/suite/check-suite.js");
    const assembled = await applicationOf(EvalDeskApplication, {}, "test");
    const meta = checkEvalSuite(EvalDeskApplication, GroundedEvalSuite);

    const worlds = await judgeWorldsOf(assembled, meta, {});

    expect(worlds.get(AnswerGroundedJudge)?.modelIdentityDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(worlds.get(AnswerGroundedJudge)?.renderedPrompt).toBeUndefined();
  });
});

describe("the model identity of a judge", () => {
  const common = {
    timeout: seconds(5),
    maxStreamDuration: minutes(5),
    driver: OpenAiCompatibleDriver({ baseUrl: "http://x.test/v1" }),
  };
  @ModelProvider({ ...common, name: "judge-backup", models: { default: "backup/judge" } })
  class JudgeBackup {}
  @ModelProvider({
    ...common,
    name: "judge-main",
    models: { default: "main/judge" },
    fallback: JudgeBackup,
  })
  class JudgeMain {}
  @ModelProvider({ ...common, name: "judge-solo", models: { default: "main/judge" } })
  class JudgeSolo {}
  const CHAIN = [{ provider: "judge-backup", model: "backup/judge" }];

  @Judge({ output: DeskAnswerDto, prompt: inline("Is it so?"), modelProvider: JudgeMain })
  class RoleJudge {}

  /** The identity `judge` has in a suite of the desk, under a profile's entry for it. */
  const identityOf = async (
    judge: Class,
    suite: Partial<EvalSuiteMeta> = {},
    profiled?: { readonly model: string; readonly modelProvider?: string },
  ) => {
    const assembled = await applicationOf(EvalDeskApplication, {}, "test");
    const name = asFixture<JudgeRecord>(componentOf(judge)?.meta).name;
    const workflows = assembled.workflows.map((one) => ({
      ...one,
      modelProviders: [JudgeMain, JudgeSolo, JudgeBackup],
      config: { ...one.config, judges: profiled === undefined ? {} : { [name]: profiled } },
    }));
    const meta = {
      ...checkEvalSuite(EvalDeskApplication, GroundedEvalSuite),
      judges: [judge],
      ...suite,
    };
    const worlds = await judgeWorldsOf(
      asFixture({ ...assembled, workflows }),
      asFixture<EvalSuiteMeta>(meta),
      {},
    );
    return worlds.get(judge)?.modelIdentityDigest;
  };
  const digestOf = async (parts: Omit<ModelIdentity, "generationParameters">) => {
    const assembled = await applicationOf(EvalDeskApplication, {}, "test");
    const defaults = assembled.workflows[0]?.config.defaults.models;
    const { model: _model, ...generationParameters } = resolveSettings(
      { model: parts.model },
      asFixture<Parameters<typeof resolveSettings>[1]>(defaults ?? {}),
    );
    return modelIdentityDigest({ ...parts, generationParameters });
  };

  it("holds the hops its provider falls back to, and the vendor's model its role names", async () => {
    expect(await identityOf(RoleJudge)).toBe(
      await digestOf({ provider: "judge-main", model: "main/judge", fallbackChain: CHAIN }),
    );
  });

  it("is another one when the suite's provider has a fallback and when it has none", async () => {
    const withChain = await identityOf(AnswerGroundedJudge, { modelProvider: JudgeMain });
    const without = await identityOf(AnswerGroundedJudge, { modelProvider: JudgeSolo });
    expect(withChain).toBe(
      await digestOf({
        provider: "judge-main",
        model: "test/judge",
        fallbackChain: [{ provider: "judge-backup", model: "test/judge" }],
      }),
    );
    expect(without).toBe(await digestOf({ provider: "judge-solo", model: "test/judge" }));
  });

  it("is what the profile resolves for a judge of the workflow: its model, its provider and that provider's hops", async () => {
    expect(
      await identityOf(RoleJudge, {}, { model: "main/other", modelProvider: "judge-solo" }),
    ).toBe(await digestOf({ provider: "judge-solo", model: "main/other" }));
    expect(
      await identityOf(RoleJudge, {}, { model: "main/judge", modelProvider: "judge-main" }),
    ).toBe(await digestOf({ provider: "judge-main", model: "main/judge", fallbackChain: CHAIN }));
  });
});

describe("the model a judge's run asks for", () => {
  const common = {
    timeout: seconds(5),
    maxStreamDuration: minutes(5),
    driver: OpenAiCompatibleDriver({ baseUrl: "http://x.test/v1" }),
  };
  @ModelProvider({ ...common, name: "run-backup", models: { quick: "backup/quick" } })
  class RunBackup {}
  @ModelProvider({
    ...common,
    name: "run-main",
    model: "main/standard",
    models: { quick: "main/quick" },
    fallback: RunBackup,
  })
  class RunMain {}

  @Judge({
    output: DeskAnswerDto,
    prompt: inline("Is it?"),
    model: "quick",
    modelProvider: RunMain,
  })
  class QuickJudge {}
  @Judge({ output: DeskAnswerDto, prompt: inline("Is it?") })
  class PlainJudge {}

  it.each([
    ["a role of its own provider", QuickJudge, undefined, "run-main", "main/quick"],
    ["no model, on the suite's provider", PlainJudge, RunMain, "run-main", "main/standard"],
    ["no provider: the application's", AnswerGroundedJudge, undefined, DESK, "test/judge"],
  ] as const)(
    "%s: the vendor's name, with its provider",
    async (_, judge, pinned, provider, model) => {
      const env = await TestEnvironment.of(EvalDeskApplication);
      environment = env;
      const built = await env.newApp();
      const deps = built.workflows[0]?.deps;
      if (deps === undefined) throw new Error("the desk has a workflow");
      const suite = { ...checkEvalSuite(EvalDeskApplication, GroundedEvalSuite), judges: [judge] };
      const meta = asFixture<EvalSuiteMeta>({ ...suite, modelProvider: pinned });

      const asked = judgeUseOf(deps, judge, pinned);
      const worlds = await judgeWorldsOf(built.assembled, meta, {});

      expect(asked).toMatchObject({ provider, model });
      const { model: _model, ...generationParameters } = resolveSettings(
        { model },
        deps.config.defaults.models,
      );
      expect(worlds.get(judge)?.modelIdentityDigest).toBe(
        modelIdentityDigest({
          provider,
          model,
          generationParameters,
          fallbackChain: provider === DESK ? [] : hopIdentitiesOf(RunMain, model),
        }),
      );
    },
  );

  it("follows the model names a profile gives the provider, wherever it is read", async () => {
    const levels = {
      application: RunMain,
      providerOverlays: {
        "run-main": { model: "profile/standard", models: { quick: "profile/quick" } },
      },
    };
    const env = await TestEnvironment.of(EvalDeskApplication);
    environment = env;
    const built = await env.newApp();
    const deps = built.workflows[0]?.deps;
    if (deps === undefined) throw new Error("the desk has a workflow");
    const profiled = { ...deps, evaluation: { ...deps.evaluation, judgeLevels: levels } };
    const workflows = built.assembled.workflows.map((one) => ({ ...one, judgeLevels: levels }));
    const suite = checkEvalSuite(EvalDeskApplication, GroundedEvalSuite);
    const worlds = await judgeWorldsOf(
      { ...built.assembled, workflows },
      { ...suite, judges: [QuickJudge, PlainJudge] },
      {},
    );

    expect(judgeUseOf(profiled, QuickJudge, undefined)?.model).toBe("profile/quick");
    expect(judgeUseOf(profiled, PlainJudge, undefined)).toMatchObject({
      provider: "run-main",
      model: "profile/standard",
    });
    const { model: _model, ...generationParameters } = resolveSettings(
      { model: "profile/quick" },
      deps.config.defaults.models,
    );
    expect(worlds.get(QuickJudge)?.modelIdentityDigest).toBe(
      modelIdentityDigest({
        provider: "run-main",
        model: "profile/quick",
        generationParameters,
        fallbackChain: hopIdentitiesOf(RunMain, "profile/quick"),
      }),
    );
  });

  it("a workflow is assembled with the application's provider and the names its profile gives", async () => {
    const plain = await applicationOf(TsApplication);
    const economy = await applicationOf(TsApplication, { profile: "economy" });

    expect(plain.workflows[0]?.judgeLevels?.providerOverlays ?? {}).toEqual({});
    expect(economy.workflows[0]?.judgeLevels?.providerOverlays).toMatchObject({
      "config-models": { model: "economy/default" },
    });
    const desk = await applicationOf(EvalDeskApplication, {}, "test");
    expect(desk.workflows[0]?.judgeLevels?.application).toBe(EvalDeskModelProvider);
  });
});

describe("gateSuiteJudges", () => {
  const fixtures = [
    ...["a", "b", "c"].map((id) => fixture(id, JudgeFixtureKind.MustPass)),
    ...["d", "e", "f"].map((id) => fixture(id, JudgeFixtureKind.MustFail)),
    ...["g", "h", "i"].map((id) => fixture(id, JudgeFixtureKind.Adversarial)),
  ];

  it("runs the suite's model judge, caches a reliable verdict and reuses it within the ttl", async () => {
    const env = await TestEnvironment.of(EvalDeskApplication);
    environment = env;
    const key = judgeKeyOf("answer-grounded-judge");
    env.book.name(key, AnswerGroundedJudge.name);
    env.book
      .scriptOf(key)
      .thenReturn(
        ...["yes", "yes", "yes", "no", "no", "no", "no", "no", "no"].map((one) => replyWith(one)),
      );
    const built = await env.newApp();
    const meta = checkEvalSuite(EvalDeskApplication, GroundedEvalSuite);
    const files = new Map<string, unknown>();
    const store = {
      ttlMs: 3_600_000,
      now: new Date("2026-12-04T10:00:00Z"),
      read: (k: string) => files.get(k),
      write: (k: string, entry: unknown) => void files.set(k, entry),
    };
    const options = {
      profile: JudgeGateProfile.Bootstrap,
      fixturesOf: () => fixtures,
      surfaceHashOf: () => "h1",
      store,
    };

    const first = await gateSuiteJudges(built, meta, options);
    const second = await gateSuiteJudges(built, meta, options);
    const bypassed = await gateSuiteJudges(built, meta, {
      ...options,
      store: { ...store, ttlMs: 0 },
    });

    expect(first[0]).toMatchObject({
      source: "run",
      report: { outcome: JudgeGateOutcome.Reliable },
    });
    expect(second[0]?.source).toBe("cache");
    // the script is spent: a bypassed cache runs the judge again, which now has no answers left to give
    expect(bypassed[0]?.source).toBe("run");
    expect(bypassed[0]?.report.outcome).not.toBe(JudgeGateOutcome.Reliable);
  });

  it("ignores an entry written for other fixtures: a forged Reliable verdict under this key is no hit", async () => {
    const env = await TestEnvironment.of(EvalDeskApplication);
    environment = env;
    const key = judgeKeyOf("answer-grounded-judge");
    env.book.name(key, AnswerGroundedJudge.name);
    env.book.scriptOf(key).thenReturn(replyWith("yes"));
    const built = await env.newApp();
    const meta = checkEvalSuite(EvalDeskApplication, GroundedEvalSuite);
    const forged: JudgeGateCacheEntry[] = [];
    const reliableReport = evaluateJudgeGate(
      fixtures.map((one) => ({
        fixtureId: one.id,
        kind: one.kind,
        passed: one.kind === JudgeFixtureKind.MustPass,
      })),
      JudgeGateProfile.Bootstrap,
    );
    const store = {
      ttlMs: 3_600_000,
      now: new Date("2026-12-04T10:00:00Z"),
      read: (_key: string) =>
        entryOf(
          "judge:answer-grounded-judge",
          "h1",
          "some-other-fixtures",
          reliableReport,
          new Date("2026-12-04T09:30:00Z"),
        ),
      write: (_key: string, entry: unknown) => void forged.push(entry as JudgeGateCacheEntry),
    };

    const [verdict] = await gateSuiteJudges(built, meta, {
      profile: JudgeGateProfile.Bootstrap,
      fixturesOf: () => fixtures,
      surfaceHashOf: () => "h1",
      store,
    });

    expect(verdict?.source).toBe("run");
  });
});
