/**
 * #866, decision 63: what a run ran on keeps an agent's explicit `modelSnapshot`, so a model pinned by a snapshot is not
 * listed as an alias a provider can change.
 */
import { describe, expect, it } from "vitest";
import { applicationOf } from "../../src/application/assemble.js";
import { unpinnedDependenciesOf } from "../../src/eval/drift/unpinned.js";
import { ComponentKind } from "../../src/flow/runtime/records.js";
import { ranOnOf } from "../../src/eval/run/ran-on.js";
import type { AssembledWorkflow } from "../../src/workflow.js";
import { EvalDeskApplication } from "../flow/fixtures/eval-desk.fixture.js";

async function bundleOf(): Promise<AssembledWorkflow> {
  const [bundle] = (await applicationOf(EvalDeskApplication)).workflows;
  if (bundle === undefined) throw new Error("no workflow");
  return bundle;
}

const pinned = (bundle: AssembledWorkflow, modelSnapshot: string): AssembledWorkflow => ({
  ...bundle,
  config: {
    ...bundle.config,
    agents: Object.fromEntries(
      Object.entries(bundle.config.agents).map(([name, agent]) => [
        name,
        { ...agent, modelSnapshot },
      ]),
    ),
  },
});

describe("what a run ran on: the model's explicit snapshot", () => {
  it("is absent for a model with none: its use has no modelSnapshot key, and the alias is listed", async () => {
    const { models } = ranOnOf(await bundleOf(), undefined);

    expect(models.length).toBeGreaterThan(0);
    for (const use of models) expect("modelSnapshot" in use).toBe(false);
    expect(unpinnedDependenciesOf({ models }).map((one) => one.kind)).toContain("model-alias");
  });

  it("is the agent's explicit `modelSnapshot`, and then the model is no alias", async () => {
    const { models } = ranOnOf(pinned(await bundleOf(), "desk-2026-01"), undefined);

    const agents = models.filter((use) => use.kind === ComponentKind.Agent);
    expect(agents.length).toBeGreaterThan(0);
    for (const use of agents) expect(use.modelSnapshot).toBe("desk-2026-01");
    expect(
      unpinnedDependenciesOf({ models: agents }).filter((one) => one.kind === "model-alias"),
    ).toEqual([]);
  });
});
