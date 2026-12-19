/** A generated desk project for the Day-2 commands' tests (#1625): `agboss create` plus two `generate`s, in the scratch folder. */
import { specFromFlags } from "../src/scaffold/flags.js";
import { planGenerate } from "../src/scaffold/generate.js";
import type { WorkflowSpec } from "../src/scaffold/plan.js";
import { planProject } from "../src/scaffold/project.js";
import { applyChanges } from "../src/scaffold/write.js";
import { freshRoot } from "./day2-project.js";

/** The desk project: triage, answerer and billing agents, the search-orders and refund tools, each with its test. */
export async function makeDesk(prefix: string): Promise<string> {
  const root = freshRoot(prefix);
  const spec = specFromFlags("desk", {
    yes: true,
    agents: "triage-agent:Sorts requests,answerer-agent:Answers questions",
    tools: "answerer-agent:search-orders-tool",
  }) as WorkflowSpec;
  await applyChanges(root, { create: planProject(spec), modify: [] });
  const workflow = "desk-workflow";
  for (const plan of [
    () =>
      planGenerate("agent", "billing-agent", { workflow, description: "Handles invoices" }, root),
    () => planGenerate("tool", "refund-tool", { workflow, agent: "billing-agent" }, root),
  ])
    await applyChanges(root, await plan());
  return root;
}
