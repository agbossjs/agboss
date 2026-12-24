/**
 * #1625 AC1 — unit tests for `inspect`: `cassetteLinksOf` matches staleness by `component` (not `message.includes`),
 * `workflowCassetteLinksOf` deduplicates shared cassettes across nodes, and `targetsInWorkflow` disambiguates duplicate
 * component names across workflows before `singleTarget` runs.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import { openProjectSource } from "../../src/cli/project-source.js";
import { cassetteLinksOf, workflowCassetteLinksOf } from "../../src/inspect/eval-links.js";
import { singleTarget, targetsOf } from "../../src/targets/component-targets.js";
import { targetsInWorkflow } from "../../src/targets/workflow-scope.js";
import { freshRoot, removeRoots, writeFiles } from "../day2-project.js";

afterAll(() => {
  removeRoots();
});

type WorkflowSource = Parameters<typeof cassetteLinksOf>[1][number];

function agentNode(id: string) {
  return [
    id,
    {
      id,
      kind: "agent",
      component: class FakeAgent {
        readonly id = id;
      },
      declaration: {
        kind: "agent",
        options: { name: id, description: id, prompt: id },
      },
      fields: [],
      exits: { cases: new Map(), routes: new Map(), errors: [], launches: new Map() },
    },
  ] as const;
}

describe("#1625 AC1: cassette links", () => {
  it("matches stale entries by component field, not message substring, and deduplicates shared cassettes", () => {
    const root = freshRoot("inspect-cassette");
    writeFileSync(
      join(root, "shared.cassette.json"),
      `${JSON.stringify({
        version: 2,
        interactions: [
          {
            key: "agent:billing-agent",
            kind: "chat",
            request: "r1",
            component: "billing-agent",
            promptHash: "stale-hash",
            reply: { content: "hi" },
          },
          {
            key: "agent:billing",
            kind: "chat",
            request: "r2",
            component: "billing",
            reply: { content: "hi" },
          },
        ],
      })}\n`,
    );
    const workflow = asFixture<WorkflowSource>({
      prompts: { "billing-agent": "current prompt", billing: "other prompt" },
      routers: [],
      graph: {
        launches: [],
        nodes: new Map([agentNode("billing-agent"), agentNode("billing")]) as unknown,
      },
    });

    // "billing-agent" is stale because its promptHash changed; "billing" is a substring of "billing-agent"
    // in the stale message, so message.includes("billing") used to falsely mark "billing" stale.
    const billingLinks = cassetteLinksOf(root, [workflow], "billing");
    const agentLinks = cassetteLinksOf(root, [workflow], "billing-agent");
    expect(agentLinks).toEqual([{ file: "shared.cassette.json", interactions: 1, stale: true }]);
    expect(billingLinks).toEqual([{ file: "shared.cassette.json", interactions: 1, stale: false }]);

    // workflow slice must list shared.cassette.json once with combined interaction count
    expect(workflowCassetteLinksOf(root, [workflow], ["billing-agent", "billing"])).toEqual([
      { file: "shared.cassette.json", interactions: 2, stale: true },
    ]);
  });
});

describe("#1625 AC1: --workflow disambiguation", () => {
  it("filters duplicate component names by workflow before singleTarget runs", () => {
    const root = freshRoot("inspect-wf-scope");
    writeFiles(root, {
      "tsconfig.json": JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          experimentalDecorators: true,
        },
        include: ["src/**/*.ts"],
      }),
      "src/a/shared.agent.ts":
        'import { Agent } from "@agboss/core";\n@Agent({ name: "shared-agent", description: "a", prompt: "x" })\nexport class SharedAgent {}\n',
      "src/a/a.workflow.ts":
        'import { Workflow } from "@agboss/core";\nimport { SharedAgent } from "./shared.agent.js";\n@Workflow({ name: "alpha-workflow", version: "1", flow: [] })\nexport class AlphaWorkflow { ref = SharedAgent; }\n',
      "src/b/shared.agent.ts":
        'import { Agent } from "@agboss/core";\n@Agent({ name: "shared-agent", description: "b", prompt: "y" })\nexport class SharedAgent {}\n',
      "src/b/b.workflow.ts":
        'import { Workflow } from "@agboss/core";\nimport { SharedAgent } from "./shared.agent.js";\n@Workflow({ name: "beta-workflow", version: "1", flow: [] })\nexport class BetaWorkflow { ref = SharedAgent; }\n',
    });
    const project = openProjectSource({
      root,
      files: [
        "src/a/shared.agent.ts",
        "src/a/a.workflow.ts",
        "src/b/shared.agent.ts",
        "src/b/b.workflow.ts",
      ],
    });
    const all = targetsOf(project);

    expect(() => singleTarget(all, "shared-agent", "inspect.not-found")).toThrow(/2 components/);
    const alpha = singleTarget(
      targetsInWorkflow(project, all, "alpha-workflow", "inspect.not-found"),
      "shared-agent",
      "inspect.not-found",
    );
    const beta = singleTarget(
      targetsInWorkflow(project, all, "beta-workflow", "inspect.not-found"),
      "shared-agent",
      "inspect.not-found",
    );
    expect(alpha.file).toBe("src/a/shared.agent.ts");
    expect(beta.file).toBe("src/b/shared.agent.ts");
    let thrown: unknown;
    try {
      targetsInWorkflow(project, all, "alpha-workflw", "inspect.not-found");
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toMatchObject({
      message: "no workflow of the project is named alpha-workflw",
      advice: {
        hint: 'Did you mean "alpha-workflow"?',
        details: { closest: "alpha-workflow" },
      },
    });
  });
});
