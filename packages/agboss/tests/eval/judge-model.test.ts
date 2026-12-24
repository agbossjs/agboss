/**
 * #1466: the one place that says which model an evaluation's judge, or a generator of its drafts, is asked on: the
 * vendor's name of the role, the provider, and what wins over what.
 */
import { describe, expect, it } from "vitest";
import { inline, Judge } from "../../src/index.js";
import type { JudgeRecord } from "../../src/components/judge-decorators.js";
import { componentOf } from "../../src/components/metadata.js";
import { seedGeneratorOf } from "../../src/eval/judge-gate/seed-judge-world.js";
import { generatorModelOf, judgeModelOf } from "../../src/eval/judge-model.js";
import { variantGeneratorOf } from "../../src/eval/seed/variants-world.js";
import { FakeListChatModel } from "../../src/langchain-adapter/testing.js";
import { ModelProvider, OpenAiCompatibleDriver } from "../../src/models/index.js";
import { minutes, seconds } from "../../src/units/index.js";
import { DeskAnswerDto } from "../flow/fixtures/eval-desk.fixture.js";
import { asFixture } from "../helpers/as-fixture.js";
import { testConfig } from "../helpers.js";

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

@Judge({ output: DeskAnswerDto, prompt: inline("Is it?"), model: "quick", modelProvider: RunMain })
class QuickJudge {}
@Judge({ output: DeskAnswerDto, prompt: inline("Is it?") })
class PlainJudge {}

describe("the model of a judge", () => {
  const none = { profiled: undefined, suiteProvider: undefined, levels: undefined };

  it("with no provider anywhere it is as written, `default` for none, and names no provider", () => {
    expect(judgeModelOf({ model: "quick" }, none)).toStrictEqual({ model: "quick" });
    expect(judgeModelOf({}, none)).toStrictEqual({ model: "default" });
  });

  it("its own provider wins over the suite's, the suite's over the application's", () => {
    const levels = { application: RunMain };
    const own = { model: "quick", modelProvider: RunMain };
    expect(judgeModelOf(own, { ...none, suiteProvider: RunBackup })).toStrictEqual({
      model: "main/quick",
      modelProvider: "run-main",
    });
    expect(
      judgeModelOf({ model: "quick" }, { ...none, suiteProvider: RunBackup, levels }),
    ).toStrictEqual({ model: "backup/quick", modelProvider: "run-backup" });
    expect(judgeModelOf({}, { ...none, levels })).toStrictEqual({
      model: "main/standard",
      modelProvider: "run-main",
    });
  });

  it("a provider that names no default model leaves `default`", () => {
    expect(judgeModelOf({ modelProvider: RunBackup }, none)).toStrictEqual({
      model: "default",
      modelProvider: "run-backup",
    });
  });

  it("a profile's names are the provider's they are given for, and no other's", () => {
    const overlaid = (name: string) => ({
      ...none,
      levels: { application: RunMain, providerOverlays: { [name]: { models: { quick: "p/q" } } } },
    });
    expect(judgeModelOf({ model: "quick" }, overlaid("run-main")).model).toBe("p/q");
    expect(judgeModelOf({ model: "quick" }, overlaid("other")).model).toBe("main/quick");
  });

  it("its entry in the workflow's config wins, as resolved there; without a provider there, its own stays", () => {
    const own = { model: "quick", modelProvider: RunMain };
    const entry = { model: "quick", modelProvider: "elsewhere" };
    expect(judgeModelOf(own, { ...none, profiled: entry })).toStrictEqual(entry);
    expect(judgeModelOf(own, { ...none, profiled: { model: "quick" } })).toStrictEqual({
      model: "quick",
      modelProvider: "run-main",
    });
  });
});

describe("a generator's model, whole", () => {
  it("outside an application a chosen provider goes on as named, with the model as written or `default`", () => {
    expect(generatorModelOf({}, { provider: "p" }, undefined)).toStrictEqual({
      model: "default",
      modelProvider: "p",
    });
    expect(generatorModelOf({}, { model: "m", provider: "p" }, {})).toStrictEqual({
      model: "m",
      modelProvider: "p",
    });
    expect(generatorModelOf({}, {}, undefined)).toStrictEqual({ model: "default" });
  });
});

describe("the model of a generator: judge fixtures and case variants", () => {
  const levels = { application: RunMain, providers: [RunMain, RunBackup] };
  const deps = {
    config: testConfig,
    evaluation: {
      gateway: { chatModel: () => new FakeListChatModel({ responses: [] }) },
      judgeLevels: levels,
    },
  };
  const quick = asFixture<JudgeRecord>(componentOf(QuickJudge)?.meta);
  const plain = asFixture<JudgeRecord>(componentOf(PlainJudge)?.meta);

  it.each([
    ["the judge's own role", quick, {}, "main/quick"],
    ["no model anywhere: the application's", plain, {}, "main/standard"],
    ["a role given by --model", plain, { model: "quick" }, "main/quick"],
    ["the judge's role on --provider", quick, { provider: "run-backup" }, "backup/quick"],
    ["a vendor's name", quick, { model: "vendor/x" }, "vendor/x"],
    ["a provider nobody has: as given", quick, { provider: "nobody" }, "quick"],
  ])("of fixtures, %s", (_, judge, choice, model) => {
    expect(seedGeneratorOf(deps, judge, choice).model).toBe(model);
  });

  it("of fixtures, the judge's entry in the workflow's config, unless one is chosen", () => {
    const judges = { [quick.name]: { model: "config/judge", modelProvider: "run-backup" } };
    const configured = { ...deps, config: { ...testConfig, judges } };

    expect(seedGeneratorOf(configured, quick, {}).model).toBe("config/judge");
    expect(seedGeneratorOf(configured, quick, { model: "quick" }).model).toBe("main/quick");
  });

  it("the family warning compares the vendors' names, not the roles", () => {
    expect(seedGeneratorOf(deps, quick, {}).warning).toContain("main/quick, of the family");
    expect(seedGeneratorOf(deps, quick, { provider: "run-backup" }).warning).toBeUndefined();
  });

  it.each([
    ["the application's default", undefined, {}, "main/standard"],
    ["a role on the suite's provider", RunBackup, { model: "quick" }, "backup/quick"],
    ["a role on --provider", RunMain, { model: "quick", provider: "run-backup" }, "backup/quick"],
  ])("of variants, %s", (_, modelProvider, choice, model) => {
    const suite = { name: "s", ...(modelProvider === undefined ? {} : { modelProvider }) };
    expect(variantGeneratorOf(deps, suite, choice)?.model).toBe(model);
  });
});
