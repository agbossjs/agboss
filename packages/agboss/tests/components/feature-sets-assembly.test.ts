/**
 * #1703 AC1/AC2/AC6: a workflow lists the feature sets its components ask (`@Workflow({ features })`); assembly
 * collects them, refuses an id in two of them or a value that is no set, and their versions are part of the
 * workflow's prompt version and config hash — a changed feature is a changed build, a moved group is not.
 */
import { describe, expect, it } from "vitest";
import { applicationOf } from "../../src/application/assemble.js";
import {
  Agent,
  Application,
  DecidedBy,
  Decision,
  defineFeatures,
  inline,
  joinFeatures,
  Router,
  Ttl,
  Workflow,
  type FeatureSet,
} from "../../src/index.js";
import { executionVersions } from "../../src/run/versions.js";
import { WorkflowStartTextDto } from "../../src/dto/index.js";
import {
  TestModelProvider,
  TestDecisionsModelProvider,
} from "../../src/testing/test-model-provider.js";
import { days } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { fakeDeps, testDefaults } from "../helpers.js";
import { onStart, toAgent, toFinish } from "../helpers/flow.js";
import { NoAnswer, TestAnswer, TestChat } from "../fixtures/test-flow/test.flow.js";
import { memo } from "../helpers/memo.js";

const makeTone = () =>
  defineFeatures({
    group: "tone",
    features: {
      angry: Decision.boolean("Is the customer angry?"),
      topic: Decision.boolean("A topic?"),
    },
  });
const tone = memo(makeTone);
const makeIntent = () =>
  defineFeatures({ features: { refund: Decision.boolean("Does it ask a refund?") } });
const intent = memo(makeIntent);

/** An application whose one workflow lists `features`. */
function applicationWith(features: readonly unknown[] | undefined) {
  @Agent({
    name: "scout-agent",
    description: "Scouts",
    model: "test/alpha",
    prompt: inline("Scout."),
  })
  class Scout {}

  @Router({
    name: "main-router",
    description: "Routes",
    decidedBy: DecidedBy.Model,
    prompt: inline("Pick."),
    model: "typesafe/jev-1.13",
    modelProvider: TestDecisionsModelProvider,
    input: { message: WorkflowStartTextDto },
    maxVisits: 4,
    routes: [
      { prompt: "Scout", target: Scout },
      { prompt: "Stop", target: NoAnswer },
    ],
  })
  class Main {}

  @Workflow({
    name: "features-workflow",
    version: "1.0.0",
    runTtl: days(7),
    historyTtl: Ttl.Forever,
    defaults: testDefaults,
    flow: [
      onStart(TestChat)
        .toRouter(Main)
        .onRoute(toAgent(Scout).toFinish(TestAnswer))
        .onRoute(toFinish(NoAnswer)),
    ],
    ...(features === undefined ? {} : { features: features as readonly FeatureSet[] }),
  })
  class Flow {}

  @Application({
    name: "features-application",
    modelProvider: TestModelProvider,
    version: "1.0.0",
    workflows: [Flow],
    budgets: TEST_BUDGETS,
  })
  class FeaturesApplication {}

  return FeaturesApplication;
}

const assembledWith = async (features: readonly unknown[] | undefined) =>
  (await applicationOf(applicationWith(features), { processEnv: {} })).workflows[0];

describe("#1703 AC1/AC6: assembly collects the sets a workflow lists", () => {
  it("AC6: the listed sets are on the assembled workflow, a set listed twice is one", async () => {
    const workflow = await assembledWith([tone(), intent(), tone()]);

    expect(workflow?.featureSets).toEqual([tone(), intent()]);
  });

  it("AC6: a workflow that lists none has none (and its hashes stay as they were)", async () => {
    const workflow = await assembledWith(undefined);
    const empty = await assembledWith([]);

    expect(workflow).not.toHaveProperty("featureSets");
    expect(empty).not.toHaveProperty("featureSets");
  });

  it("AC1: an id in two of the sets fails assembly, naming both", async () => {
    const other = defineFeatures({ features: { angry: Decision.boolean("Is it furious?") } });

    await expect(assembledWith([tone(), other])).rejects.toThrow(
      /\[feature-set\.duplicate-id\] features-workflow: feature "angry" is in two of its feature sets \(features\[0\] and features\[1\]\)/u,
    );
  });

  it("AC1: a catalog joined from sets is one set: its ids are checked against the others", async () => {
    await expect(assembledWith([joinFeatures(tone(), intent())])).resolves.toMatchObject({
      featureSets: [expect.objectContaining({ ids: ["angry", "refund", "topic"] }) as unknown],
    });
    await expect(assembledWith([joinFeatures(tone(), intent()), intent()])).rejects.toThrow(
      /\[feature-set\.duplicate-id\].*"refund"/u,
    );
  });

  it("AC1: a value that is no feature set fails assembly", async () => {
    await expect(assembledWith([{ questions: {} }])).rejects.toThrow(
      /\[feature-set\.not-a-set\] features-workflow: features\[0\] is not a FeatureSet/u,
    );
  });
});

describe("#1703 AC2: the sets' versions are part of the workflow's versions", () => {
  const versionsWith = async (features: readonly FeatureSet[] | undefined) => {
    const deps = await fakeDeps({});
    return executionVersions({ ...deps, featureSets: features });
  };

  it("AC2: a workflow with no set keeps its hashes", async () => {
    const none = await versionsWith(undefined);

    expect(await versionsWith([])).toEqual(none);
  });

  it("AC2: a set changes the prompt version and the config hash; a changed feature changes them again", async () => {
    const none = await versionsWith(undefined);
    const withTone = await versionsWith([tone()]);
    const changed = await versionsWith([
      defineFeatures({
        group: "tone",
        features: {
          angry: Decision.boolean("Is the customer furious?"),
          topic: tone().questions.topic,
        },
      }),
    ]);

    expect(withTone.promptVersion).not.toBe(none.promptVersion);
    expect(withTone.configHash).not.toBe(none.configHash);
    expect(changed.promptVersion).not.toBe(withTone.promptVersion);
    expect(changed.configHash).not.toBe(withTone.configHash);
    expect(withTone.modelVersion).toBe(none.modelVersion);
  });

  it("AC2: moving a feature to another group or other tags, or sets in another order, change nothing", async () => {
    const base = await versionsWith([tone(), intent()]);
    const moved = defineFeatures({
      group: "elsewhere",
      tags: ["new"],
      features: { topic: tone().questions.topic, angry: tone().questions.angry },
    });

    expect(await versionsWith([moved, intent()])).toEqual(base);
    expect(await versionsWith([intent(), tone()])).toEqual(base);
  });
});
