/**
 * Review 0.1.4 Q2: `agboss describe` prints the temperature an agent's provider sends, as the build manifest records
 * it: on Azure OpenAI one that is set nowhere is `unset` (none is sent), on any other provider it is 0.
 */
import { describe, expect, it } from "vitest";
import type { Class } from "../../src/components/injection.js";
import { applicationOf } from "../../src/application/assemble.js";
import { describeWorkflow } from "../../src/describe/describe-workflow.js";
import { modelSlotsOf } from "../../src/manifest/manifest-profile.js";
import { Reasoning, ReasoningEffort } from "../../src/models/index.js";
import type { AssembledWorkflow } from "../../src/workflow.js";
import { JobSearchApplication } from "../app/fixtures/run-input.workflow.js";
import { AzureApplication } from "../models/azure/azure-app.workflow.js";

const workflowOf = async (application: Class): Promise<AssembledWorkflow> => {
  const [bundle] = (await applicationOf(application)).workflows;
  if (bundle === undefined) throw new Error("the application has a workflow");
  return bundle;
};

/** `bundle` with the temperature of its agents, and of its cascade, as given. */
const withTemperature = (
  bundle: AssembledWorkflow,
  set: { readonly own?: number; readonly inherited?: number },
): AssembledWorkflow => {
  const { defaults, agents } = bundle.config;
  return {
    ...bundle,
    config: {
      ...bundle.config,
      defaults: { ...defaults, models: { ...defaults.models, temperature: set.inherited } },
      agents: Object.fromEntries(
        Object.entries(agents).map(([name, agent]) => [name, { ...agent, temperature: set.own }]),
      ),
    },
  };
};

/** What describe prints of the one agent's temperature, and what the manifest records of it. */
function toldOf(bundle: AssembledWorkflow) {
  const line = describeWorkflow(bundle).find((one) => one.startsWith("    defaults: "));
  const slot = modelSlotsOf(bundle).find(([key]) => key.includes("/agent:"));
  return {
    described: /temperature (\S+) \(/.exec(line ?? "")?.[1],
    recorded: slot?.[1].parameters.temperature,
  };
}

describe("agboss describe: an agent's temperature is the one its provider sends", () => {
  it("on Azure one set nowhere is unset, as nothing is sent; the manifest records none", async () => {
    const bundle = await workflowOf(AzureApplication);

    expect(toldOf(bundle)).toEqual({ described: "unset", recorded: undefined });
    expect(describeWorkflow(bundle).join("\n")).toContain(
      "    defaults: temperature unset (built-in) · maxTokens 1000",
    );
  });

  it("on Azure a set one is printed, an explicit 0 too: the agent's own, else the cascade's", async () => {
    const bundle = await workflowOf(AzureApplication);

    expect(toldOf(withTemperature(bundle, { own: 0 }))).toEqual({ described: "0", recorded: 0 });
    expect(toldOf(withTemperature(bundle, { inherited: 0.3 }))).toEqual({
      described: "0.3",
      recorded: 0.3,
    });
    expect(toldOf(withTemperature(bundle, { own: 0.7, inherited: 0.3 }))).toEqual({
      described: "0.7",
      recorded: 0.7,
    });
  });

  it("beside reasoning Azure is sent none, so a set one is unset in both", async () => {
    const bundle = withTemperature(await workflowOf(AzureApplication), { own: 0.7 });
    const { defaults } = bundle.config;
    const thinking = Reasoning.on({ effort: ReasoningEffort.Low });
    const models = { ...defaults.models, thinking };

    expect(
      toldOf({ ...bundle, config: { ...bundle.config, defaults: { ...defaults, models } } }),
    ).toEqual({ described: "unset", recorded: undefined });
  });

  it("on a provider that always sends one, one set nowhere is 0", async () => {
    const bundle = await workflowOf(JobSearchApplication);

    expect(toldOf(withTemperature(bundle, {}))).toEqual({ described: "0", recorded: 0 });
  });
});
